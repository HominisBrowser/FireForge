// SPDX-License-Identifier: EUPL-1.2
/**
 * The patch queue manifest, `patches/patches.json`: the one source of truth
 * for which patches exist, in which order, and what is known about each.
 *
 * A patch is identified by its `name` (lowercase words joined by hyphens,
 * the first word its category) and ordered by its `order` number. Nothing
 * else is stored that can be derived: the filename is
 * `<order, zero-padded to three digits>-<name>.patch`, the category is the
 * name's first word, and the files a patch touches are read from its body.
 *
 * The Firefox version a patch was last verified against is stored once for
 * the queue (the stamp most patches share) and on a row only where that row
 * differs, so restamping the whole queue after a rebase changes one line.
 */
import { FIREFOX_PRODUCTS } from '../config/schema/sections.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { stringifyJson } from '../kernel/json.js';
import { type Infer, s } from '../kernel/schema.js';

/** The manifest's file name inside the queue directory. */
export const MANIFEST_FILE = 'patches.json';

const NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

const patchName = s.string({
  pattern: NAME_PATTERN,
  format: 'lowercase words joined by hyphens, the first word the category, such as "ui-sidebar"',
});

/** The schema of a {@link FirefoxStamp}. */
export const firefoxStamp = s.object({
  product: s.enum(FIREFOX_PRODUCTS),
  version: s.string({ min: 1 }),
});

const lintCeiling = s
  .object({
    rule: s.string({ min: 1 }).describe('Rule the waiver applies to'),
    max: s.int({ min: 0 }).describe('Largest measurement the waiver still suppresses').optional(),
    reason: s.string({ min: 1 }).describe('Why the waiver exists'),
    share: s.enum(['test', 'product']).optional(),
    files: s
      .array(s.string({ min: 1 }), { min: 1 })
      .describe('Globs of engine paths: the waiver covers only findings in matching files')
      .optional(),
    meta: s.record(s.unknown()).optional(),
  })
  .refine((entry) =>
    entry.max === undefined && entry.files === undefined
      ? 'needs "max" or "files"; a waiver of the whole rule is the rule ID alone'
      : entry.files !== undefined && entry.share !== undefined
        ? 'sets both "files" and "share": a share bounds the whole group'
        : undefined
  );

const lintIgnoreEntry = s.union(s.string({ min: 1 }), lintCeiling);

const enginePath = s.string({ min: 1 });

const stagedDependency = s.object({
  file: enginePath.describe('File in this patch that imports or registers a later-created file'),
  creates: enginePath.describe('The file a later patch creates'),
  reason: s.string().optional(),
});

const patchRow = s.object({
  order: s.int({ min: 1 }).describe('Position in the apply order; gaps are allowed'),
  name: patchName,
  description: s.string().optional(),
  firefox: firefoxStamp.describe('Stamp when it differs from the queue stamp').optional(),
  tier: s.literal('branding').optional(),
  lintIgnore: s.array(lintIgnoreEntry).optional(),
  stagedDependencies: s.array(stagedDependency).optional(),
});

const retiredSlot = s.object({
  order: s.int({ min: 1 }),
  name: patchName,
  reason: s.string().optional(),
});

const queueSource = s.object({ snapshot: s.string({ min: 1 }) });

const manifestSchema = s.object({
  version: s.literal(2),
  source: queueSource.optional(),
  firefox: firefoxStamp.optional(),
  patches: s.array(patchRow),
  retired: s.array(retiredSlot).optional(),
});

/** The Firefox release a patch was last verified against. */
export type FirefoxStamp = Infer<typeof firefoxStamp>;

/** A `lintIgnore` entry: a bare rule ID, or a waiver narrowed by a ceiling, by files, or by both. */
export type LintIgnoreEntry = Infer<typeof lintIgnoreEntry>;

/**
 * A declared forward reference: `file`, in this patch, imports or registers
 * `creates`, which a later patch creates. Lint matches it against the
 * forward references it finds.
 */
export type StagedDependency = Infer<typeof stagedDependency>;

/** An order number a retired patch held, which no other patch may take. */
export type RetiredSlot = Infer<typeof retiredSlot>;

/** Where a generated queue came from. */
export type QueueSource = Infer<typeof queueSource>;

/** What the manifest records about one patch. */
export interface PatchEntry {
  order: number;
  /** Unique identity; its first word is the category. */
  name: string;
  description: string;
  firefox: FirefoxStamp;
  tier?: 'branding';
  lintIgnore?: LintIgnoreEntry[];
  stagedDependencies?: StagedDependency[];
}

/** A manifest in memory: rows sorted by order, every row with its stamp. */
export interface Manifest {
  source?: QueueSource;
  patches: PatchEntry[];
  retired: RetiredSlot[];
}

/**
 * The category of a patch: the first word of its name.
 *
 * @param name - The patch name
 */
export function categoryOf(name: string): string {
  return name.split('-', 1)[0] ?? name;
}

/**
 * The file a patch is stored in: `<order>-<name>.patch`, the order padded to
 * at least three digits.
 *
 * @param entry - The patch's order and name
 */
export function patchFilename(entry: { order: number; name: string }): string {
  return `${String(entry.order).padStart(3, '0')}-${entry.name}.patch`;
}

function isPatchName(name: string): boolean {
  return NAME_PATTERN.test(name);
}

const REFUSAL = {
  exitCode: ExitCode.PATCH_ERROR,
  hint: 'Generate the queue again with "fireforge export" in the source-mode project, or repair the manifest by hand; "git diff patches/patches.json" shows what changed.',
};

function invalid(source: string, message: string): FireForgeError {
  return new FireForgeError('queue-manifest-invalid', `${source}: ${message}`, REFUSAL);
}

function sameStamp(a: FirefoxStamp | undefined, b: FirefoxStamp | undefined): boolean {
  return a?.product === b?.product && a?.version === b?.version;
}

/**
 * What is wrong with a manifest beyond its schema: duplicate orders or
 * names, retired slots that collide with live patches.
 *
 * @param manifest - The manifest
 * @returns One sentence per problem; empty when consistent
 */
export function manifestProblems(manifest: Manifest): string[] {
  const problems: string[] = [];
  const orders = new Map<number, string>();
  const names = new Set<string>();
  for (const entry of manifest.patches) {
    const other = orders.get(entry.order);
    if (other !== undefined) problems.push(`${entry.name} and ${other} share order ${entry.order}`);
    orders.set(entry.order, entry.name);
    if (names.has(entry.name)) problems.push(`two patches are named ${entry.name}`);
    names.add(entry.name);
    if (!isPatchName(entry.name)) problems.push(`"${entry.name}" is not a valid patch name`);
  }
  for (const slot of manifest.retired) {
    const holder = orders.get(slot.order);
    if (holder !== undefined)
      problems.push(`retired order ${slot.order} is held by live patch ${holder}`);
  }
  return problems;
}

/** Sorts rows by order and validates them; throws on any problem. */
function finish(manifest: Manifest, source: string): Manifest {
  manifest.patches.sort((a, b) => a.order - b.order);
  manifest.retired.sort((a, b) => a.order - b.order);
  const problems = manifestProblems(manifest);
  if (problems.length > 0) throw invalid(source, problems.join('; '));
  return manifest;
}

/**
 * Validates a manifest document.
 *
 * @param raw - The parsed JSON
 * @param source - The file, for messages
 * @throws `queue-manifest-invalid` (exit code 6)
 */
export function parseManifest(raw: unknown, source: string): Manifest {
  const code = 'queue-manifest-invalid';
  const document = manifestSchema.parse(raw, { source, code, ...REFUSAL });
  const patches = document.patches.map((row): PatchEntry => {
    const firefox = row.firefox ?? document.firefox;
    if (firefox === undefined) {
      throw invalid(source, `patch ${row.name} has no Firefox stamp and the queue sets none`);
    }
    return {
      order: row.order,
      name: row.name,
      description: row.description ?? '',
      firefox,
      ...(row.tier === undefined ? {} : { tier: row.tier }),
      ...(row.lintIgnore === undefined ? {} : { lintIgnore: row.lintIgnore }),
      ...(row.stagedDependencies === undefined
        ? {}
        : { stagedDependencies: row.stagedDependencies }),
    };
  });
  return finish(
    {
      ...(document.source === undefined ? {} : { source: document.source }),
      patches,
      retired: document.retired ?? [],
    },
    source
  );
}

/** The stamp most patches share, earliest order winning a tie. */
function commonStamp(patches: readonly PatchEntry[]): FirefoxStamp | undefined {
  const counts = new Map<string, { stamp: FirefoxStamp; count: number }>();
  for (const { firefox } of patches) {
    const key = `${firefox.product} ${firefox.version}`;
    const seen = counts.get(key) ?? { stamp: firefox, count: 0 };
    seen.count += 1;
    counts.set(key, seen);
  }
  let best: { stamp: FirefoxStamp; count: number } | undefined;
  for (const candidate of counts.values()) {
    if (best === undefined || candidate.count > best.count) best = candidate;
  }
  return best?.stamp;
}

/**
 * Serialises a manifest canonically: keys in a fixed order, rows sorted by
 * order, the common stamp hoisted to the queue. Equal manifests give equal
 * bytes.
 *
 * @param manifest - The manifest
 */
export function formatManifest(manifest: Manifest): string {
  const patches = [...manifest.patches].sort((a, b) => a.order - b.order);
  const stamp = commonStamp(patches);
  const rows = patches.map((entry) => ({
    order: entry.order,
    name: entry.name,
    ...(entry.description === '' ? {} : { description: entry.description }),
    ...(sameStamp(entry.firefox, stamp) ? {} : { firefox: entry.firefox }),
    ...(entry.tier === undefined ? {} : { tier: entry.tier }),
    ...(entry.lintIgnore === undefined ? {} : { lintIgnore: entry.lintIgnore }),
    ...(entry.stagedDependencies === undefined
      ? {}
      : { stagedDependencies: entry.stagedDependencies }),
  }));
  const retired = [...manifest.retired].sort((a, b) => a.order - b.order);
  return stringifyJson({
    version: 2,
    ...(manifest.source === undefined ? {} : { source: manifest.source }),
    ...(stamp === undefined ? {} : { firefox: stamp }),
    patches: rows,
    ...(retired.length === 0 ? {} : { retired }),
  });
}
