// SPDX-License-Identifier: EUPL-1.2
/**
 * Earlier passes of a lane or a stress run, and the gates they spare.
 *
 * A full gate records every lane and stress run that passed in it, as it
 * ends, for every worktree of the repository: the git ref
 * `refs/fireforge/passes` points at one JSON blob holding the newest passes
 * of each entry. A pass says on what it was made: the commit and its tree,
 * the FireForge build, the pinned Firefox, the host's operating system and
 * processor architecture, and the entry's own declaration.
 * For an entry whose output a person may have to look at (a lane that
 * declares scenes, or one an acceptance names as evidence) it also says
 * where that output lies and what it held.
 *
 * A later gate of a commit that descends from the commit of such a pass does
 * not run the entry again when nothing the entry is owed by changed between
 * the two commits, judged by the one rule that decides `not-owed` against
 * the verified commit, and nothing its test files take (`owedSincePass` in
 * `gateLanes.ts`, `gateTakes.ts`). The entry then
 * stands on that pass: it is a pass of the gate, marked `stood` with the
 * commit it stands on. An entry whose output a person may look at stands only
 * when that output is still where the pass left it, as it was: it is copied
 * into the gate's own directory and its scenes are compared there for the
 * gated commit, so what a person accepts was produced for a tree whose inputs
 * to it equal the gated tree's. Otherwise the entry runs.
 *
 * What takes no part: an entry without `paths`, which is always owed (the
 * native test entries and the smoke starts declare none); a deep entry,
 * whose proof is the deep ref and the deep run's own rule; and every entry
 * of a gate asked for every lane (`--all-lanes`) or for a fresh run
 * (`--fresh`), or of a commit that does not descend from a verified commit,
 * for which the paths of an entry say nothing. A record that cannot be read
 * stands for nothing, and every entry runs.
 *
 * The ref moves by compare-and-swap. A writer that lost the race reads the
 * winner's passes and adds its own to them.
 */
import { join } from 'node:path';

import { isCompatibleProofTool, proofSemanticsVersion } from '../cli/version.js';
import { createRefStore } from '../git/refStore.js';
import { isAncestor, resolveRevision } from '../git/repo.js';
import { toError } from '../kernel/errors.js';
import { cloneTree, ensureDir, listDir, pathInfo, remove, walkFiles } from '../kernel/fs.js';
import { hash, hashFile } from '../kernel/hash.js';
import { stringifyJson } from '../kernel/json.js';
import { info, verbose } from '../kernel/log.js';
import { type Infer, s } from '../kernel/schema.js';
import { mapLimit } from '../kernel/time.js';
import type { Project } from '../project/project.js';
import { controlPin } from '../test/controlRecord.js';
import type { Declared } from './gateEntries.js';
import type { Head } from './gateHead.js';
import { type EntryState, owedSincePass, type RunScope } from './gateLanes.js';
import { compareLaneScenes, scenesLanes, sceneSuffix } from './gateScenes.js';
import { declaredLane } from './gateTakes.js';
import { gateDir, type GateEntry } from './record.js';

/** The ref holding the shared passes. */
const PASSES_REF = 'refs/fireforge/passes';

/** Files of an entry's output that a scene comparison writes, and that a later comparison replaces. */
const REWRITTEN = new Set(['scenes.json', 'scenes.html']);
/** Concurrent file hashes in {@link outputDigest}. */
const HASH_CONCURRENCY = 16;

const passSchema = s.object({
  /** The commit the gate judged, and its tree. */
  commit: s.string({ min: 1 }),
  tree: s.string({ min: 1 }),
  /** The FireForge build that ran it, as `fireforge version` prints it. */
  tool: s.string({ min: 1 }),
  /** The pinned Firefox it ran on. */
  pin: s.string(),
  /**
   * The operating system and the processor architecture of the host it ran
   * on, as Node names them. A pass without them stands for nothing.
   */
  platform: s.string().optional(),
  arch: s.string().optional(),
  /** A hash of the entry's own declaration and of the gate keys that change how it runs. */
  declaration: s.string({ min: 1 }),
  /** When it ended (ISO). */
  at: s.string(),
  /** Its detail as the gate printed it. */
  detail: s.string(),
  /**
   * For an entry whose output a person may look at: the output directory as
   * the run left it, and a digest of its files.
   */
  output: s.object({ dir: s.string({ min: 1 }), digest: s.string({ min: 1 }) }).optional(),
  /** Whether the pass came from a full gate (default) or a clean feedback `--lane` run. */
  source: s.enum(['gate', 'feedback']).optional(),
});

/** One full run of a lane or stress run that passed in a gate. */
export type EntryPass = Infer<typeof passSchema>;

type Passes = Record<string, EntryPass[]>;

const newestFirst = (a: EntryPass, b: EntryPass): number =>
  a.at < b.at ? 1 : a.at > b.at ? -1 : 0;

const passStore = createRefStore<EntryPass>({
  ref: PASSES_REF,
  field: 'passes',
  version: 1,
  itemSchema: passSchema,
  maxPerKey: 6,
  maxKeys: 1000,
  identity: (pass) =>
    JSON.stringify([
      pass.commit,
      pass.tree,
      pass.tool,
      pass.pin,
      pass.platform ?? null,
      pass.arch ?? null,
      pass.declaration,
    ]),
});

export const entryPassSchema = passSchema;

/** Reads stored passes from `refs/fireforge/passes`, returning an empty map when absent or unreadable. */
export async function readStoredPasses(repository: string): Promise<Record<string, EntryPass[]>> {
  try {
    const { entries, foreign } = await passStore.read(repository);
    if (foreign) {
      info(
        `refs/fireforge/passes was written by a newer FireForge version; skipping export of passes.`
      );
    }
    return entries;
  } catch (error: unknown) {
    info(
      `refs/fireforge/passes could not be read (${toError(error).message}); exporting no passes.`
    );
    return {};
  }
}

/** Merges imported passes into `refs/fireforge/passes` via compare-and-swap. */
export function mergeStoredPasses(
  repository: string,
  added: Readonly<Record<string, readonly EntryPass[]>>
): Promise<boolean> {
  return passStore.merge(repository, added);
}

const readRef = async (
  repository: string
): Promise<{ blob: string | undefined; passes: Record<string, EntryPass[]>; foreign: boolean }> => {
  const { blob, entries, foreign } = await passStore.read(repository);
  return { blob, passes: entries, foreign };
};

const sharePasses = (
  repository: string,
  added: Readonly<Record<string, readonly EntryPass[]>>
): Promise<boolean> => passStore.merge(repository, added);

/**
 * A hash of how an entry runs: its own declaration, and the keys of the gate
 * that change how its tests run (the kind of build, and how many browsers a
 * workspace has at once). Undefined for an entry that is no lane or stress run.
 *
 * @param project - The project
 * @param id - `kind:id`
 */
function entryDeclaration(project: Project, id: string): string | undefined {
  const declared = declaredLane(project, id);
  if (declared === undefined) return undefined;
  const gate = project.config.gate;
  const keys = { id, declared, build: gate?.build ?? 'ui', browsers: gate?.browsers ?? 1 };
  return hash(stringifyJson(keys, { sortKeys: true })).slice(0, 16);
}

/** Whether a person may look at an entry's output: a lane that declares scenes, or one an acceptance names. */
function outputLooked(project: Project, id: string): boolean {
  const evidence = (project.config.gate?.acceptance ?? []).flatMap((entry) => entry.evidence ?? []);
  return evidence.includes(id) || scenesLanes(project).some((lane) => `lane:${lane.id}` === id);
}

/** Whether an entry records passes: any non-deep lane or stress run (exact-tree carry works without `paths`). */
const recordsPass = (entry: Pick<Declared, 'id' | 'deep'>): boolean =>
  /^(?:lane|stress):/.test(entry.id) && !entry.deep;

/** Whether an entry takes part in ancestor-commit carry: a lane or stress run with `paths` that is not deep. */
const takesPart = (entry: Pick<Declared, 'id' | 'paths' | 'deep'>): boolean =>
  recordsPass(entry) && entry.paths !== undefined;

/**
 * A digest of an entry's output directory: every file's path and content,
 * leaving out what a later scene comparison replaces. A directory that
 * holds no file has none.
 */
async function outputDigest(dir: string): Promise<string | undefined> {
  const files = await walkFiles(dir, (path) => REWRITTEN.has(path));
  if (files.length === 0) return undefined;
  const lines = await mapLimit(
    files,
    HASH_CONCURRENCY,
    async (path) => `${path}\0${await hashFile(join(dir, path))}`
  );
  return hash(lines.join('\n'));
}

/** What a gate run records of its own passes, one at a time, never failing the run. */
export interface PassRecorder {
  /** Records `entry` when it is a pass this record keeps; the output is in the run's directory. */
  record(entry: GateEntry): Promise<void>;
}

/**
 * Starts recording the passes of a full run of `head`, in its run directory
 * `dir`. Only a lane or stress run with `paths` that is not deep, run in this
 * gate (not taken from an earlier run or stood on one), and passed, is
 * recorded. The caller records only what passed on a checkout still at the
 * commit.
 *
 * @param project - The project
 * @param head - The commit the run judges
 * @param declared - The declared entries
 * @param dir - The run's directory of outputs
 */
export function openPassRecorder(
  project: Project,
  head: Head,
  declared: readonly Declared[],
  dir: string,
  options?: { source?: 'gate' | 'feedback' }
): PassRecorder {
  let writing: Promise<unknown> = Promise.resolve();
  const eligible = new Set(declared.filter(recordsPass).map((entry) => entry.id));
  const source = options?.source;
  return {
    record(entry) {
      if (
        entry.status !== 'pass' ||
        !eligible.has(entry.id) ||
        entry.reused === true ||
        entry.stood !== undefined ||
        entry.blocked !== undefined
      ) {
        return Promise.resolve();
      }
      const declaration = entryDeclaration(project, entry.id);
      if (declaration === undefined) return Promise.resolve();
      const written = writing.then(async () => {
        try {
          const output =
            outputLooked(project, entry.id) && entry.artifacts !== undefined
              ? join(dir, entry.artifacts)
              : undefined;
          const digest = output === undefined ? undefined : await outputDigest(output);
          const pass: EntryPass = {
            commit: head.commit,
            tree: head.tree,
            tool: await proofSemanticsVersion(),
            pin: controlPin(project),
            platform: process.platform,
            arch: process.arch,
            declaration,
            at: entry.ranAt ?? new Date().toISOString(),
            detail: entry.detail,
            ...(output === undefined || digest === undefined
              ? {}
              : { output: { dir: output, digest } }),
            ...(source === undefined ? {} : { source }),
          };
          if (!(await sharePasses(head.repository, { [entry.id]: [pass] }))) {
            verbose(`The pass of ${entry.id} was not recorded: ${PASSES_REF} did not move.`);
          }
        } catch (error: unknown) {
          verbose(`The pass of ${entry.id} was not recorded: ${toError(error).message}`);
        }
      });
      writing = written;
      return written.then(() => undefined);
    },
  };
}

/** Number of commit-scoped feedback pass artifact directories kept under `.fireforge/gate/feedback-passes`. */
const KEPT_FEEDBACK_PASS_DIRS = 6;

/**
 * Records passing lane/stress entries from a clean, unmoved `gate --lane`
 * feedback run into `refs/fireforge/passes`, copying output-bearing lane
 * artifacts into a commit-scoped directory that survives later feedback runs.
 *
 * @returns How many passes were recorded
 */
export async function recordFeedbackPasses(
  project: Project,
  head: Head,
  declared: readonly Declared[],
  entries: readonly GateEntry[],
  feedbackDir: string
): Promise<number> {
  const eligible = new Set(declared.filter(recordsPass).map((entry) => entry.id));
  const passing = entries.filter(
    (entry) =>
      entry.status === 'pass' &&
      entry.blocked === undefined &&
      entry.reused !== true &&
      entry.stood === undefined &&
      eligible.has(entry.id)
  );
  if (passing.length === 0) return 0;
  const passesRoot = join(project.paths.stateDir, 'gate', 'feedback-passes');
  // Unique per-run directory so concurrent feedback runs never overwrite each other's preserved captures.
  const runDirName = `${head.commit}-${process.pid}-${Date.now()}`;
  const stableBase = join(passesRoot, runDirName);
  let copiedAny = false;
  const recorder = openPassRecorder(project, head, declared, stableBase, { source: 'feedback' });
  let count = 0;
  for (const entry of passing) {
    if (outputLooked(project, entry.id)) {
      if (entry.artifacts === undefined) continue;
      const from = join(feedbackDir, entry.artifacts);
      const to = join(stableBase, entry.artifacts);
      if ((await pathInfo(from))?.kind !== 'directory') continue;
      try {
        await ensureDir(stableBase);
        await remove(to);
        await cloneTree(from, to, { allowCopy: true });
        copiedAny = true;
      } catch (error: unknown) {
        verbose(
          `The feedback output of ${entry.id} could not be preserved: ${toError(error).message}`
        );
        continue;
      }
    }
    await recorder.record(entry);
    count += 1;
  }
  if (copiedAny) await pruneFeedbackPassDirs(passesRoot, runDirName);
  return count;
}

/** Keeps the newest {@link KEPT_FEEDBACK_PASS_DIRS} feedback pass output directories, never removing `keep`. */
async function pruneFeedbackPassDirs(root: string, keep: string): Promise<void> {
  try {
    const names = (await listDir(root))
      .filter((entry) => entry.kind === 'directory')
      .map((entry) => entry.name);
    if (names.length <= KEPT_FEEDBACK_PASS_DIRS) return;
    const dated = await Promise.all(
      names.map(async (name) => ({
        name,
        mtimeMs: (await pathInfo(join(root, name)).catch(() => undefined))?.mtimeMs ?? 0,
      }))
    );
    dated.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of dated.slice(KEPT_FEEDBACK_PASS_DIRS)) {
      if (item.name !== keep) await remove(join(root, item.name)).catch(() => undefined);
    }
  } catch {
    // Best-effort pruning never fails a feedback run.
  }
}

/** An entry a gate of HEAD does not run, because a pass of it at an ancestor stands. */
export interface Standing {
  /** `kind:id`. */
  id: string;
  pass: EntryPass;
  /** Why nothing it is owed by changed since that pass. */
  why: string;
  /** Whether its output must be brought into the gate's directory before it can stand. */
  output: boolean;
}

/** What a gate asks of the passes it may stand on. */
export interface PassScope extends RunScope {
  /** Run every entry: stand on no pass. */
  fresh: boolean;
}

/**
 * The owed entries among `owed` that stand on an earlier pass for `head`:
 * the newest pass of each, by this FireForge build, on this pin, on a host
 * of this operating system and architecture and under this declaration of
 * the entry, at a commit that is a strict ancestor of
 * HEAD, since which nothing the entry is owed by changed. An entry whose
 * output a person may look at stands only on a pass whose output is still
 * there as it was, read now. A gate and `gate status` both choose by this
 * function, so the status names the pass the gate then brings; a gate whose
 * copy of that output no longer holds what the pass left runs the entry
 * ({@link bringStanding}).
 *
 * @param project - The project
 * @param head - The commit
 * @param owed - The entries a gate of HEAD owes against the verified commit
 * @param scope - See {@link PassScope}
 */
export async function standingPasses(
  project: Project,
  head: Head,
  owed: readonly Declared[],
  scope: PassScope
): Promise<Map<string, Standing>> {
  const standing = new Map<string, Standing>();
  const candidates = owed.filter(recordsPass);
  if (scope.fresh || scope.allLanes || candidates.length === 0) return standing;
  let recorded: Passes;
  let hasVerifiedAncestor: boolean;
  try {
    hasVerifiedAncestor =
      scope.verified !== undefined &&
      (await isAncestor(head.repository, scope.verified, head.commit));
    recorded = (await readRef(head.repository)).passes;
  } catch (error: unknown) {
    verbose(`${PASSES_REF} was not read, so every entry runs: ${toError(error).message}`);
    return standing;
  }
  const tool = await proofSemanticsVersion();
  const pin = controlPin(project);
  const judge = hasVerifiedAncestor ? owedSincePass(project, head, scope) : undefined;
  for (const entry of candidates) {
    const declaration = entryDeclaration(project, entry.id);
    const output = outputLooked(project, entry.id);
    const passes = (Object.hasOwn(recorded, entry.id) ? (recorded[entry.id] ?? []) : [])
      .filter(
        (pass) =>
          (pass.commit !== head.commit || pass.source === 'feedback') &&
          isCompatibleProofTool(pass.tool, tool) &&
          pass.pin === pin &&
          pass.platform === process.platform &&
          pass.arch === process.arch &&
          pass.declaration === declaration &&
          (!output || pass.output !== undefined)
      )
      .sort(newestFirst);
    for (const pass of passes) {
      // Exact-tree carry: identical tree on a distinct commit needs no diff check and works even without `paths`.
      if (pass.tree === head.tree) {
        const tree = await resolveRevision(head.repository, pass.commit, 'tree').catch(
          () => undefined
        );
        if (tree !== pass.tree) continue;
        if (output && !(await outputIntact(pass))) continue;
        standing.set(entry.id, {
          id: entry.id,
          pass,
          why: 'passed on this exact tree',
          output,
        });
        break;
      }
      if (!takesPart(entry) || judge === undefined) continue;
      const state = await judge(entry, pass.commit).catch(() => undefined);
      if (state?.state !== 'not-owed') continue;
      // A pass names the tree its commit had; a commit rewritten under the same name is no such pass.
      const tree = await resolveRevision(head.repository, pass.commit, 'tree').catch(
        () => undefined
      );
      if (tree !== pass.tree) continue;
      if (output && !(await outputIntact(pass))) continue;
      standing.set(entry.id, { id: entry.id, pass, why: state.why, output });
      break;
    }
  }
  return standing;
}

/** Whether the output a pass names is still where it was, holding what it held. */
async function outputIntact(pass: EntryPass): Promise<boolean> {
  if (pass.output === undefined) return false;
  try {
    return (await outputDigest(pass.output.dir)) === pass.output.digest;
  } catch {
    return false;
  }
}

/**
 * The entry of the report for an entry that stands on an earlier pass.
 *
 * @param standing - From {@link standingPasses}
 * @param extra - The output directory it was brought to, relative to the run's directory, and its scenes
 */
function stoodEntry(
  standing: Standing,
  extra: Pick<GateEntry, 'artifacts' | 'scenes'> & { compared?: boolean } = {}
): GateEntry {
  const { pass, id, why } = standing;
  const { compared, ...kept } = extra;
  // A detail that ends in what the pass's comparison said is replaced by what the comparison of this commit says.
  const base = pass.detail.replace(
    /, (?:scenes not compared|no scene baseline|scenes-changed=\d+(?:, scenes-renamed=\d+)?(?:, scenes-small=\d+)?)$/,
    ''
  );
  return {
    id,
    status: 'pass',
    detail: compared === true ? `${base}${sceneSuffix(kept.scenes)}` : base,
    durationMs: 0,
    ranAt: pass.at,
    stood: { commit: pass.commit, tree: pass.tree, at: pass.at, why },
    ...kept,
  };
}

/**
 * The entries of a gate of `head` that stand on an earlier pass, made into
 * entries of its report, and the ones that must run after all. An entry
 * whose output a person may look at has that output copied into the run's
 * directory `dir` and checked against the digest the pass recorded; a lane
 * that declares scenes then has them compared for `head`, as a lane that ran
 * would. An entry whose output cannot be brought runs.
 *
 * @param project - The project
 * @param head - The commit
 * @param standing - From {@link standingPasses}
 * @param dir - The run's directory of outputs, prepared
 */
export async function bringStanding(
  project: Project,
  head: Head,
  standing: ReadonlyMap<string, Standing>,
  dir: string
): Promise<{ stood: Map<string, GateEntry>; run: string[] }> {
  const stood = new Map<string, GateEntry>();
  const run: string[] = [];
  for (const entry of standing.values()) {
    const short = entry.pass.commit.slice(0, 12);
    if (!entry.output) {
      stood.set(entry.id, stoodEntry(entry));
      info(`${entry.id} stands on its pass at ${short}: ${entry.why}.`);
      continue;
    }
    const artifacts = entry.id.replace(':', '-');
    const target = join(dir, artifacts);
    const brought = await bringOutput(entry.pass, target);
    if (brought !== undefined) {
      await remove(target).catch(() => undefined);
      info(`${entry.id} runs: the output of its pass at ${short} ${brought}.`);
      run.push(entry.id);
      continue;
    }
    const lane = scenesLanes(project).find((candidate) => `lane:${candidate.id}` === entry.id);
    const scenes =
      lane === undefined ? undefined : await compareLaneScenes(project, lane, target, head);
    stood.set(
      entry.id,
      stoodEntry(entry, {
        artifacts,
        ...(scenes === undefined ? {} : { scenes }),
        ...(lane === undefined ? {} : { compared: true }),
      })
    );
    info(
      `${entry.id} stands on its pass at ${short}, whose output was brought here: ${entry.why}.`
    );
  }
  return { stood, run };
}

/** Copies the output a pass names to `target`; undefined when it is there as it was, else why not. */
async function bringOutput(pass: EntryPass, target: string): Promise<string | undefined> {
  if (pass.output === undefined) return 'was not recorded';
  if ((await pathInfo(pass.output.dir))?.kind !== 'directory') return 'is no longer there';
  try {
    await remove(target);
    await cloneTree(pass.output.dir, target, { allowCopy: true });
    // The copy is what is judged and looked at: it must hold what the pass left.
    return (await outputDigest(target)) === pass.output.digest
      ? undefined
      : 'is no longer what the pass left';
  } catch (error: unknown) {
    return `could not be copied (${toError(error).message.split('\n')[0] ?? ''})`;
  }
}

/**
 * The commits whose run directories in this checkout hold the output of a
 * pass the gate is about to bring, which the pruning of old runs keeps.
 *
 * @param project - The project
 * @param standing - From {@link standingPasses}
 */
export function standingSources(
  project: Project,
  standing: ReadonlyMap<string, Standing>
): string[] {
  return [...standing.values()].flatMap((entry) =>
    entry.output && entry.pass.output?.dir.startsWith(gateDir(project, entry.pass.commit)) === true
      ? [entry.pass.commit]
      : []
  );
}

/**
 * The lane states of a status with the owed entries that stand on an
 * earlier pass marked `stood`, with the commit of that pass.
 *
 * @param states - From `entryStates`
 * @param standing - From {@link standingPasses}
 */
export function markStanding(
  states: readonly EntryState[],
  standing: ReadonlyMap<string, Standing>
): EntryState[] {
  return states.map((state) => {
    const found = standing.get(state.id);
    return found === undefined || state.state !== 'owed'
      ? state
      : {
          id: state.id,
          state: 'stood',
          why: `${found.why}; it passed at ${found.pass.commit.slice(0, 12)} on ${found.pass.at}`,
          commit: found.pass.commit,
        };
  });
}
