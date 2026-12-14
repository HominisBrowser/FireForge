// SPDX-License-Identifier: EUPL-1.2
/** Shared validators and configuration sections for fireforge.json. */
import { isAbsolute, posix } from 'node:path';

import { toError } from '../../kernel/errors.js';
import { isInside } from '../../kernel/fs.js';
import { type Infer, s, type Schema } from '../../kernel/schema.js';

// --- common ---

const WINDOWS_ABSOLUTE = /^[a-zA-Z]:[\\/]/;

/**
 * Whether a path is relative and stays inside whatever directory it is
 * resolved against: not absolute on any platform, no `..` that climbs out,
 * no NUL.
 *
 * @param path - The path as written in the configuration
 */
function isContainedRelative(path: string): boolean {
  return (
    path.trim() !== '' &&
    !isAbsolute(path) &&
    !WINDOWS_ABSOLUTE.test(path) &&
    isInside('/fireforge-root', path)
  );
}

/** A string with at least one non-whitespace character. */
export const text: Schema<string> = s.string({ pattern: /\S/, format: 'a non-empty string' });

function relative(root: 'project' | 'engine'): Schema<string> {
  const noun = `${root === 'engine' ? 'an' : 'a'} ${root}-relative path`;
  return s
    .string({ pattern: /\S/, format: noun })
    .refine((path) =>
      isContainedRelative(path) ? undefined : `must be ${noun} inside the ${root}`
    );
}

/** A path relative to the project root that stays inside it. */
export const projectPath: Schema<string> = relative('project');

/** A path or glob relative to the engine root that stays inside it. */
export const enginePath: Schema<string> = relative('engine');

/** How loudly an opt-in rule reports; `off` disables it. */
export const severity: Schema<'off' | 'warning' | 'error'> = s.enum(['off', 'warning', 'error']);

/** A whole number of at least one. */
export const positive: Schema<number> = s.int({ min: 1 });

/**
 * A `refine` test refusing a list in which two entries share a name.
 *
 * @param name - Picks the name of an entry
 * @param noun - What the name is, for the message: "group name", "step name"
 */
export function uniqueBy<T>(
  name: (entry: T) => string,
  noun: string
): (entries: T[]) => string | undefined {
  return (entries) => {
    const seen = new Set<string>();
    for (const entry of entries) {
      const key = name(entry);
      if (seen.has(key)) return `repeats the ${noun} "${key}"`;
      seen.add(key);
    }
    return undefined;
  };
}

/**
 * A `refine` test refusing a string that is not a valid regular expression.
 *
 * @param pattern - The pattern source
 */
function validRegExp(pattern: string): string | undefined {
  try {
    new RegExp(pattern);
    return undefined;
  } catch (error: unknown) {
    return `must be a valid regular expression: ${toError(error).message}`;
  }
}

// --- identity ---

/** SPDX identifiers a project can be licensed under. */
export const PROJECT_LICENSES = ['EUPL-1.2', 'MPL-2.0', '0BSD', 'GPL-2.0-or-later'] as const;

/** The license of a project that names none, and the one `setup` proposes. */
export const DEFAULT_LICENSE: (typeof PROJECT_LICENSES)[number] = 'EUPL-1.2';

const PRINTABLE = /^\P{Cc}*[^\s\p{Cc}]\P{Cc}*$/u;

/** The identity keys, spread into the root of the schema. */
export const identityKeys = {
  name: s
    .string({ pattern: PRINTABLE, format: 'a non-empty name without control characters' })
    .describe('Display name of the browser'),
  vendor: s
    .string({ pattern: PRINTABLE, format: 'a non-empty name without control characters' })
    .describe('Vendor or company name'),
  appId: s
    .string({
      pattern: /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/,
      format: 'a reverse-domain identifier such as "org.example.browser"',
    })
    .describe('Application ID in reverse-domain form'),
  binaryName: s
    .string({
      pattern: /^[a-z][a-z0-9-]*$/,
      format: 'a lowercase letter followed by lowercase letters, digits and hyphens',
    })
    .describe('Executable name of the built browser'),
  license: s
    .enum(PROJECT_LICENSES)
    .describe('SPDX identifier of the project license')
    .default(DEFAULT_LICENSE),
  markerComment: s
    .string({
      pattern: /^(?!\s)(?!.*\*\/)\P{Cc}*[^\s\p{Cc}]$/u,
      format: 'a one-line marker without surrounding whitespace or "*/"',
    })
    .describe(
      'Marker appended as a comment to lines FireForge writes into upstream files, such as "MYBROWSER"'
    )
    .optional(),
};

/**
 * The marker word on the lines FireForge and the fork write into upstream
 * files, such as `MYBROWSER` (lines carry it as `// MYBROWSER:`):
 * `markerComment` when set, else the binary name in upper case.
 *
 * @param config - The project configuration
 */
export function markerComment(config: {
  readonly markerComment?: string | undefined;
  readonly binaryName: string;
}): string {
  return config.markerComment ?? config.binaryName.toUpperCase();
}

// --- firefox ---

/** The Mozilla products a project can pin. */
export const FIREFOX_PRODUCTS = [
  'firefox',
  'firefox-esr',
  'firefox-beta',
  'firefox-devedition',
] as const;

/** One of {@link FIREFOX_PRODUCTS}. */
export type FirefoxProduct = (typeof FIREFOX_PRODUCTS)[number];

/**
 * Why a version cannot be released as a product, or undefined when they pair:
 * an ESR product takes an `esr` version, beta and Developer Edition take a
 * beta version, and the stable product takes neither.
 *
 * @param version - Such as `153.4.0esr` or `147.0b1`
 * @param product - One of {@link FIREFOX_PRODUCTS}
 */
function productVersionProblem(version: string, product: FirefoxProduct): string | undefined {
  const esr = /esr$/i.test(version);
  const beta = /b\d+$/.test(version);
  if (product === 'firefox-esr' && !esr) {
    return `must pair product firefox-esr with an ESR version such as 128.0esr (got "${version}")`;
  }
  if ((product === 'firefox-beta' || product === 'firefox-devedition') && !beta) {
    return `must pair product ${product} with a beta version such as 147.0b1 (got "${version}")`;
  }
  if (product === 'firefox' && (esr || beta)) {
    const instead = esr ? 'firefox-esr' : 'firefox-beta';
    return `must use product ${instead} for version "${version}"; product firefox takes release versions only`;
  }
  return undefined;
}

/**
 * The product a version is released as, by its shape: an `esr` version is
 * ESR, a beta version is the beta product, anything else the stable one.
 *
 * @param version - Such as `153.4.0esr` or `147.0b1`
 */
export function inferFirefoxProduct(version: string): FirefoxProduct {
  if (/esr$/i.test(version)) return 'firefox-esr';
  return /b\d+$/.test(version) ? 'firefox-beta' : 'firefox';
}

/** The `firefox` section. */
export const firefoxSection = s
  .object({
    version: s
      .string({
        pattern: /^[1-9]\d{0,2}\.\d+(?:b[1-9]\d*|\.\d+(?:esr)?|esr)?$/,
        format: 'a Firefox version such as 153.4.0esr or 147.0b1',
      })
      .describe('Firefox release to build on, such as 153.4.0esr'),
    product: s.enum(FIREFOX_PRODUCTS).describe('Mozilla product the version belongs to'),
    sha256: s
      .string({ pattern: /^[a-f0-9]{64}$/, format: 'a lowercase 64-character SHA-256 digest' })
      .describe('Pinned digest of the source archive; wins over the published SHA256SUMS')
      .optional(),
    allowUnverifiedDownload: s
      .boolean()
      .describe(
        'Accept a download whose published digest cannot be fetched, trusting TLS alone; ignored when sha256 is set'
      )
      .default(false),
    candidate: s
      .string({ pattern: /^build[1-9]\d{0,3}$/, format: 'a candidate directory such as build2' })
      .describe('Release-candidate build directory, for pre-release verification')
      .optional(),
  })
  .refine(({ version, product }) => productVersionProblem(version, product))
  .describe('The Firefox release the project builds on');

/** The validated `firefox` section. */
export type FirefoxConfig = Infer<typeof firefoxSection>;

// --- source ---

/** The storage modes a project can be in. */
export const PROJECT_MODES = ['patches', 'source'] as const;

/** One of {@link PROJECT_MODES}. */
export type ProjectMode = (typeof PROJECT_MODES)[number];

/** Top-level directories the tool or the workspace own, which a source root may not claim. */
const RESERVED_ROOTS = [
  'engine',
  '.git',
  '.fireforge',
  'node_modules',
  'patches',
  'secrets',
  'components',
  'configs',
];

/**
 * Why a path cannot be a source directory, or undefined: it must be one
 * canonical spelling of a relative directory (no `.`, `..`, backslash,
 * control character, trailing slash or surrounding whitespace) outside the
 * reserved top-level directories, compared case-insensitively as a
 * case-insensitive file system would.
 */
function directoryProblem(path: string): string | undefined {
  const canonical =
    path !== '' &&
    path.trim() === path &&
    !posix.isAbsolute(path) &&
    !/^[A-Za-z]:/.test(path) &&
    !/[\\\p{Cc}]/u.test(path) &&
    posix.normalize(path) === path &&
    !path.endsWith('/') &&
    !path.split('/').some((part) => part === '.' || part === '..' || foldCase(part) === '.git');
  if (!canonical) return 'must be a canonical relative directory inside the project';
  const top = foldCase(path).split('/')[0] ?? '';
  return RESERVED_ROOTS.includes(top)
    ? `must not be inside the reserved "${top}" directory`
    : undefined;
}

function foldCase(path: string): string {
  return path.normalize('NFC').toLocaleLowerCase('en-US');
}

const directory = s
  .string({ pattern: /\S/, format: 'a relative directory' })
  .refine(directoryProblem);

/** The `source` section, present exactly when `mode` is `source`. */
export const sourceSection = s
  .object({
    root: directory.describe('Directory whose files supply the engine files of the same path'),
    metadataRoot: directory.describe(
      'Directory holding the upstream identity of every overridden upstream file'
    ),
    pristineCommit: s
      .string({
        pattern: /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/,
        format: 'a complete lowercase Git object ID',
      })
      .describe('Commit of the pristine repository the pin resolves to'),
  })
  .refine(({ root, metadataRoot }) => {
    const [a, b] = [foldCase(root), foldCase(metadataRoot)];
    return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
      ? 'must keep root and metadataRoot apart: neither may contain the other'
      : undefined;
  })
  .describe('Source mode: where the owned files and their upstream records live');

/** The validated `source` section. */
export type SourceConfig = Infer<typeof sourceSection>;

/** The `mode` key. */
export const modeKey = s
  .enum(PROJECT_MODES)
  .describe('Where owned changes live: a patch queue (patches) or tracked files (source)')
  .default('patches');

/**
 * The root-level rule tying `mode` to `source`, for the root schema's
 * `refine`: source mode needs the block, and patch mode refuses a stale one.
 *
 * @param config - The root document, already valid key by key
 */
export function modeProblem(config: {
  mode: ProjectMode;
  source?: SourceConfig;
}): string | undefined {
  if (config.mode === 'source' && config.source === undefined) {
    return 'needs a "source" block when "mode" is "source"';
  }
  if (config.mode === 'patches' && config.source !== undefined) {
    return 'has a "source" block, which applies only when "mode" is "source"';
  }
  return undefined;
}

// --- build ---

/** One spelling per path: relative, normalized, forward slashes, no trailing slash. */
function isCanonical(path: string): boolean {
  return (
    isContainedRelative(path) &&
    path !== '.' &&
    !path.includes('\\') &&
    !path.endsWith('/') &&
    posix.normalize(path) === path
  );
}

const releaseOutput = s
  .string({ pattern: /\S/, format: 'a path in the release object directory' })
  .refine((path) =>
    isCanonical(path) && !posix.dirname(path).includes('*')
      ? undefined
      : 'must be a canonical path in the object directory, with * only in the last segment'
  );

const release = s
  .object({
    overlay: projectPath.describe('Captured mozconfig fragment appended last for a release build'),
    secrets: s
      .object({
        variable: s
          .string({ pattern: /^[A-Z][A-Z0-9_]{0,63}$/, format: 'an environment variable name' })
          .describe('Environment variable naming the directory the overlay reads secrets from'),
        files: s
          .array(s.string({ pattern: /^[\w.-]+$/, format: 'a file name' }))
          .describe('Files that must be in that directory; a release missing one refuses'),
      })
      .describe('Secret files the overlay reads, which are never committed')
      .optional(),
    outputs: s
      .array(releaseOutput, { min: 1 })
      .describe('Paths in the release object directory to collect, such as dist/*.dmg')
      .optional(),
  })
  .describe('How a release build differs from a development build');

/** The `build` section. */
export const buildSection = s
  .object({
    jobs: positive.describe('Parallel jobs for mach build').optional(),
    release: release.optional(),
  })
  .describe('Build settings');

const unpackaged = s.object({
  path: enginePath
    .refine((path) =>
      path.includes('**')
        ? 'must not use "**": a carve-out may glob within one path segment only'
        : undefined
    )
    .describe('Engine-relative path, exact or with * inside one segment'),
  reason: text.describe('Why the file is never packaged'),
});

/** The `buildAudit` section. */
export const buildAuditSection = s
  .object({
    unpackaged: s
      .array(unpackaged)
      .refine(uniqueBy((entry) => entry.path, 'path'))
      .describe('Sources the post-build audit treats as intentionally unpackaged')
      .optional(),
  })
  .describe('Post-build packaging audit');

// --- test ---

/** The `test` section. Every key is optional. */
export const testSection = s
  .object({
    mochitestPorts: s
      .enum(['fixed', 'auto'])
      .describe(
        'auto lets a run use other mochitest server ports while the usual ones are taken, where the harness can move; fixed keeps the usual ports and makes runs that need them take turns'
      )
      .default('auto'),
    browsers: s
      .int({ min: 1 })
      .describe(
        'How many headless browsers "fireforge test" spreads its files over at once in one workspace, each with a chunk of them; 1 runs one harness at a time; --browsers overrides it'
      )
      .default(1),
    directHarness: s
      .enum(['auto', 'off'])
      .describe(
        'auto invokes the installed Python mochitest/xpcshell runner directly on an already-built object directory to bypass mach startup overhead (falling back to mach automatically); off always runs through mach'
      )
      .default('auto'),
    affected: s
      .array(
        s.object({
          paths: s
            .array(text, { min: 1 })
            .describe(
              'Globs of project paths (a pattern without a slash matches a file name at any depth): a change to one makes the tests affected'
            ),
          tests: s
            .array(enginePath, { min: 1 })
            .describe(
              'Engine-relative test files, directories, manifests or globs that a change to one of the paths affects'
            ),
        }),
        { min: 1 }
      )
      .describe(
        'Product code that no declared control reaches, mapped to the tests that guard it: "fireforge test --affected" runs those tests when a path changed'
      )
      .optional(),
    harnessFailurePatterns: s
      .array(s.string({ min: 1 }).refine(validRegExp), { min: 1 })
      .describe(
        'Regular expressions of output lines meaning the browser failed before any test ran; such a run reads crash, not no-tests'
      )
      .optional(),
    runAlone: s
      .array(enginePath, { min: 1 })
      .describe(
        'Engine-relative mochitest files or globs that must always run in a browser of their own, even under --no-shard / --affected'
      )
      .optional(),
  })
  .describe('Test command settings');

// --- policy ---

const category = s.string({
  pattern: /^[a-z][a-z0-9-]*$/,
  format: 'a lowercase category identifier (letters, digits, hyphens)',
});

const regExpSource = s.string().refine(validRegExp);

function bounded<T extends { from: number; to: number }>(schema: Schema<T>): Schema<T> {
  return schema.refine(({ from, to }) =>
    to < from ? `must have "to" (${to}) at or above "from" (${from})` : undefined
  );
}

function disjoint(ranges: readonly { from: number; to: number }[]): string | undefined {
  const sorted = [...ranges].sort((a, b) => a.from - b.from || a.to - b.to);
  for (const [index, current] of sorted.entries()) {
    const previous = sorted[index - 1];
    if (previous !== undefined && current.from <= previous.to) {
      return `must not overlap (${previous.from}-${previous.to} overlaps ${current.from}-${current.to})`;
    }
  }
  return undefined;
}

const range = bounded(
  s.object({
    from: positive.describe('Inclusive lower bound'),
    to: positive.describe('Inclusive upper bound'),
    category: category.describe('Category that owns the range'),
  })
);

const reservedRange = bounded(
  s.object({
    from: positive,
    to: positive,
    allowed: s
      .array(
        s.object({
          filename: text.describe('Exact patch filename allowed in the reserved range'),
          files: s.array(s.string()).describe('Exact files the patch may affect').optional(),
          adr: projectPath.describe('Decision record documenting the exception').optional(),
          documentation: projectPath.describe('Documentation of the exception').optional(),
        })
      )
      .describe('The exceptions allowed in the range'),
  })
);

const upstreamEntry = s.object({
  path: text.describe('Engine-relative glob'),
  addOnly: s
    .boolean()
    .describe('Owned changes may only add lines carrying the marker to a matching file')
    .optional(),
  marker: text.describe('Marker an added line must carry; overrides addOnlyMarker').optional(),
  retiredPaths: s
    .array(text, { min: 1 })
    .describe('With addOnly: paths whose registration lines may be removed')
    .optional(),
});

const scopeRule = s.object({
  group: regExpSource.describe(
    'Regular expression over group IDs (patch filenames, component names) the rule scopes'
  ),
  files: s
    .array(text, { min: 1 })
    .describe('Engine-relative globs every file such a group touches must match'),
});

const patchPolicyObject = s.object({
  filenamePattern: regExpSource
    .describe('Regular expression with named captures order, category and slug')
    .optional(),
  requireDescription: s
    .boolean()
    .describe('An empty patch description is a violation')
    .default(false),
  allowGaps: s.boolean().describe('Allow numeric gaps within a category range').default(true),
  mutationMode: s
    .enum(['error', 'warn'])
    .describe('Whether queue operations refuse a policy violation they would add or report it')
    .default('error'),
  ranges: s.array(range, { min: 1 }).refine(disjoint).describe('Order bands owned by categories'),
  reservedRanges: s
    .array(reservedRange)
    .refine(disjoint)
    .describe('Order bands for listed exceptional patches')
    .optional(),
  upstreamAllowlist: s
    .array(s.union(text, upstreamEntry))
    .describe('Globs (or entries) naming the upstream files owned changes may modify')
    .optional(),
  addOnlyMarker: text.describe('Marker for addOnly entries that set none').optional(),
  scopeRules: s
    .array(scopeRule)
    .describe('File scopes per class of group, chosen by group ID')
    .optional(),
  verifyDocumentPaths: s
    .boolean()
    .describe('Require the adr and documentation paths of reserved exceptions to exist')
    .default(false),
});

/** The validated `patchPolicy` section. */
export type PatchPolicyConfig = Infer<typeof patchPolicyObject>;

/** The `patchPolicy` section. */
export const patchPolicySection = patchPolicyObject
  .refine(({ upstreamAllowlist = [], addOnlyMarker }) => {
    for (const [index, entry] of upstreamAllowlist.entries()) {
      if (typeof entry === 'string') continue;
      if (entry.retiredPaths !== undefined && entry.addOnly !== true) {
        return `sets retiredPaths on upstreamAllowlist[${index}], which applies only with addOnly: true`;
      }
      if (entry.addOnly === true && entry.marker === undefined && addOnlyMarker === undefined) {
        return `sets addOnly on upstreamAllowlist[${index}] without a marker: set its marker or addOnlyMarker`;
      }
    }
    return undefined;
  })
  .describe('Patch queue ordering and upstream-touch policy');

// --- typecheck ---

const typecheckObject = s.object({
  projects: s
    .array(projectPath, { min: 1 })
    .describe('Project-relative jsconfig or tsconfig files checked as whole projects'),
  extraShim: projectPath
    .describe('Project-relative .d.ts added to the Firefox globals shim of every project')
    .optional(),
  projectOverrides: s
    .record(s.union(s.literal(null), projectPath))
    .describe(
      'Per project (keyed as in projects): another .d.ts instead of extraShim, or null for none'
    )
    .optional(),
  undefinedIdentifiers: severity
    .describe('How undefined identifiers are reported')
    .default('warning'),
  litTypes: s.boolean().describe('Type Lit in the shim with closed member lists').default(false),
});

/** The validated `typecheck` section. */
export type TypecheckConfig = Infer<typeof typecheckObject>;

/** The `typecheck` section. */
export const typecheckSection = typecheckObject
  .refine(({ projects, projectOverrides }) => {
    const stray = Object.keys(projectOverrides ?? {}).find((key) => !projects.includes(key));
    return stray === undefined
      ? undefined
      : `overrides "${stray}", which is not one of its projects`;
  })
  .describe('Whole-project type checking');

// --- check ---

/** The built-in steps of `fireforge check`, in table order. */
export const CHECK_STEPS = [
  'status',
  'verify',
  'lint',
  'typecheck',
  'furnace-validate',
  'token-coverage',
  'token-lint',
  'controls',
] as const;

/** One built-in step. */
export type CheckStep = (typeof CHECK_STEPS)[number];

const isBuiltin = (name: string): boolean => CHECK_STEPS.some((step) => step === name);

const extraStep = s.object({
  name: s
    .string({
      pattern: /^[a-z0-9][a-z0-9-]*$/,
      format: 'lowercase letters, digits and dashes, such as "policy-audit"',
    })
    .refine((name) => (isBuiltin(name) ? `must not reuse the built-in step "${name}"` : undefined))
    .describe('Step name shown in the report'),
  command: s
    .array(text, { min: 1 })
    .describe('Argument vector run from the project root; the step passes on exit 0'),
  timeout: positive.describe('Seconds before the step is killed and fails').default(600),
  engine: s
    .boolean()
    .describe('The step reads the engine: it runs holding the workspace, with FIREFORGE_ENGINE set')
    .default(false),
  after: s.array(text).describe('Steps that must finish first, whatever their outcome').optional(),
});

type ExtraStep = Infer<typeof extraStep>;

/** Every `after` names a known step, and the ordering has no cycle (whose steps would wait forever). */
function orderingProblem(steps: ExtraStep[]): string | undefined {
  const extras = new Map(steps.map((step) => [step.name, step]));
  for (const step of steps) {
    for (const dependency of step.after ?? []) {
      if (dependency === step.name) return `orders step "${step.name}" after itself`;
      if (!isBuiltin(dependency) && !extras.has(dependency)) {
        return `orders step "${step.name}" after unknown step "${dependency}"`;
      }
    }
  }
  const state = new Map<string, 'visiting' | 'done'>();
  const cycle = (name: string, path: readonly string[]): string | undefined => {
    if (state.get(name) === 'done') return undefined;
    if (state.get(name) === 'visiting') return [...path, name].join(' -> ');
    state.set(name, 'visiting');
    for (const dependency of extras.get(name)?.after ?? []) {
      const found = extras.has(dependency) ? cycle(dependency, [...path, name]) : undefined;
      if (found !== undefined) return found;
    }
    state.set(name, 'done');
    return undefined;
  };
  for (const step of steps) {
    const found = cycle(step.name, []);
    if (found !== undefined) return `orders its steps in a cycle: ${found}`;
  }
  return undefined;
}

const uniqueCheckStep = uniqueBy((step: ExtraStep) => step.name, 'step name');

/** The `check` section. Every key is optional. */
export const checkSection = s
  .object({
    skip: s
      .array(s.enum(CHECK_STEPS))
      .describe('Built-in steps this project never runs')
      .optional(),
    status: s
      .object({
        failOn: s
          .array(text)
          .describe('Status codes that fail the status step; every code when unset')
          .optional(),
        allow: s.array(text).describe('Status codes the status step accepts').optional(),
      })
      .describe("The status step's policy")
      .optional(),
    maxWarnings: s
      .object({
        lint: s.int({ min: 0 }).describe('Warnings the lint step tolerates').optional(),
        furnace: s
          .int({ min: 0 })
          .describe('Warnings the furnace-validate step tolerates')
          .optional(),
      })
      .describe('Warning ceilings of the lint and furnace-validate steps')
      .optional(),
    extraSteps: s
      .array(extraStep)
      .refine((steps) => uniqueCheckStep(steps) ?? orderingProblem(steps))
      .describe('Project commands run as further steps')
      .optional(),
    minTokenCoverage: s
      .int({ min: 0, max: 100 })
      .describe('Percentage below which the token-coverage step fails')
      .optional(),
    failOnSkipped: s
      .boolean()
      .describe('Fail when a built-in step is skipped for having nothing to run')
      .default(false),
    lintReport: projectPath
      .describe('Project-relative path the lint step writes its JSON report to')
      .optional(),
  })
  .describe('The composed static check');

/** One `check.extraSteps` entry. */
export type CheckExtraStep = ExtraStep;

// --- export-queue ---

const tier = s
  .literal('branding')
  .describe('Size tier the group is held to instead of the one its files imply');

const group = s.object({
  name: s
    .string({
      pattern: /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/,
      format: 'lowercase words joined by hyphens, such as "ui-sidebar"',
    })
    .describe('Patch name; its first word is the category'),
  paths: s
    .array(enginePath, { min: 1 })
    .describe('Engine-relative globs; a created file joins the first group it matches'),
  tier: tier.optional(),
});

/** The `exportQueue` section. Every key is optional. */
export const exportQueueSection = s
  .object({
    groups: s
      .array(group)
      .refine(uniqueBy((entry) => entry.name, 'group name'))
      .describe('Named groups of created files, matched in order')
      .optional(),
    componentTiers: s
      .record(tier)
      .describe('Size tier per component of upstream changes')
      .optional(),
    maxGroupBytes: positive
      .describe('Byte budget of a directory group for created files no group matches')
      .default(1_048_576),
  })
  .describe('How an exported patch queue groups created files');

/** The validated `exportQueue` section. */
export type ExportQueueConfig = Infer<typeof exportQueueSection>;

// --- toolchains ---

const tool = s.object({
  name: text.describe('Tool name, and the PATH or xcrun lookup key when no path is set'),
  path: text.describe('Absolute or project-relative executable path').optional(),
  xcrun: s.boolean().describe('Resolve with xcrun -find instead of PATH').optional(),
  required: s.boolean().describe('A missing tool is an error rather than a warning').default(true),
});

/** The `externalToolchains` section. */
export const toolchainsSection = s
  .array(
    s.object({
      name: text.describe('Toolchain name, such as "seasonal-branding"'),
      tools: s.array(tool, { min: 1 }).describe('The tools it needs'),
    })
  )
  .describe('Named groups of external tools the project needs');

// --- wire ---

/** The `wire` section. */
export const wireSection = s
  .object({
    subscriptDir: enginePath
      .describe('Engine-relative directory of wired chrome subscripts')
      .default('browser/base/content'),
    domTarget: enginePath
      .describe(
        'Engine-relative top-level chrome document that wired DOM fragments are included into'
      )
      .default('browser/base/content/browser.xhtml'),
  })
  .describe('Chrome subscript wiring');

// --- workspace ---

const setupStep = s.object({
  name: s
    .string({
      pattern: /^[a-z0-9][a-z0-9-]*$/,
      format: 'lowercase letters, digits and dashes, such as "engine-npm"',
    })
    .describe('Step name shown while it runs and in a failure'),
  command: s
    .array(text, { min: 1 })
    .describe('Argument vector run in the engine directory; the step is done on exit 0'),
  inputs: s
    .array(enginePath)
    .describe('Engine files whose content the step depends on; it runs again when one changes')
    .optional(),
  timeout: positive.describe('Seconds before the step is killed and fails').default(1800),
});

/** One declared setup step. */
export type WorkspaceSetupStep = Infer<typeof setupStep>;

const uniqueSetupStep = uniqueBy((step: WorkspaceSetupStep) => step.name, 'step name');

/** The `workspace` section. Every key is optional. */
export const workspaceSection = s
  .object({
    setup: s
      .array(setupStep)
      .refine(uniqueSetupStep)
      .describe(
        'Steps run once in the engine of each workspace before a command works in it, such as installing the tools a check step reads'
      )
      .optional(),
    renew: s
      .enum(['auto', 'manual'])
      .describe(
        'Who replaces the pool workspaces left on a Firefox no checkout builds on: "auto" lets a command that needs a build and finds no workspace on the pin remove them first, "manual" leaves them to "fireforge workspace renew"'
      )
      .default('auto'),
  })
  .describe('Workspace settings');

// --- worktree ---

/** The `worktree` section. Every key is optional. */
export const worktreeSection = s
  .object({
    clear: s
      .enum(['manual', 'after-gate'])
      .describe(
        'When landed, clean, idle worktrees and merged branches are removed: "manual" only by "fireforge worktree clear", "after-gate" also as the last step of a full gate that ends verified'
      )
      .default('manual'),
  })
  .describe('Worktree settings');
