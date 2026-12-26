// SPDX-License-Identifier: EUPL-1.2
/**
 * Earlier passes of lanes and stress runs, and which entries of a gate stand on one instead of
 * running. docs/gate.md has the rules.
 *
 * The newest passes lie under `refs/fireforge/passes` and the newest reds under
 * `refs/fireforge/reds`, for every worktree of the repository. Both refs move by compare-and-swap:
 * a writer that lost the race adds its own to what the winner wrote.
 *
 * A record that cannot be read stands for nothing, so the entry runs. A red counts against every
 * pass that does not answer it ({@link answers}). An entry whose output a person may look at stands
 * only while that output is as the pass left it.
 */
import { join } from 'node:path';

import { proofSemanticsVersion } from '../cli/version.js';
import { createRefStore } from '../git/refStore.js';
import { isAncestor, resolveRevision } from '../git/repo.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { cloneTree, ensureDir, listDir, pathInfo, remove, walkFiles } from '../kernel/fs.js';
import { hash, hashFile } from '../kernel/hash.js';
import { stringifyJson } from '../kernel/json.js';
import { info, verbose, warn } from '../kernel/log.js';
import { type Infer, s } from '../kernel/schema.js';
import { mapLimit } from '../kernel/time.js';
import type { Project } from '../project/project.js';
import { controlPin } from '../test/controlRecord.js';
import { evidenceOf } from './gateCarry.js';
import type { Declared } from './gateEntries.js';
import type { Head } from './gateHead.js';
import { type EntryState, owedSincePass, type RedSince, type RunScope } from './gateLanes.js';
import { compareLaneScenes, scenesLanes, sceneSuffix } from './gateScenes.js';
import { declaredLane } from './gateTakes.js';
import { gateDir, type GateEntry } from './record.js';

/** The ref holding the shared passes. */
const PASSES_REF = 'refs/fireforge/passes';
/** The ref holding the shared reds of the same entries. */
const REDS_REF = 'refs/fireforge/reds';

/** Files of an entry's output that a scene comparison writes, and that a later comparison replaces. */
const REWRITTEN = new Set(['scenes.json', 'scenes.html']);
/** Files hashed, and reds judged, at once. */
const AT_ONCE = 16;

export const entryPassSchema = s.object({
  /** The commit the gate judged, and its tree. */
  commit: s.string({ min: 1 }),
  tree: s.string({ min: 1 }),
  /** The rules it was judged by: what {@link proofSemanticsVersion} returned. */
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
  /** The test files whose red was excused in it, which every gate that stands on it names as well. */
  flaky: s.array(s.string()).optional(),
  /**
   * For an entry whose output a person may look at: the output directory as
   * the run left it, and a digest of its files.
   */
  output: s.object({ dir: s.string({ min: 1 }), digest: s.string({ min: 1 }) }).optional(),
  /** Whether the pass came from a full gate (default) or a clean feedback `--lane` run. */
  source: s.enum(['gate', 'feedback']).optional(),
});

/** One full run of a lane or stress run that passed in a gate. */
export type EntryPass = Infer<typeof entryPassSchema>;

type Passes = Record<string, EntryPass[]>;

const newestFirst = (a: { at: string }, b: { at: string }): number =>
  a.at < b.at ? 1 : a.at > b.at ? -1 : 0;

/** The shared passes, by entry ID. */
export const passStore = createRefStore<EntryPass>({
  ref: PASSES_REF,
  field: 'passes',
  version: 1,
  itemSchema: entryPassSchema,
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

export const entryRedSchema = s.object({
  /** The commit the entry was red on, and its tree. */
  commit: s.string({ min: 1 }),
  tree: s.string({ min: 1 }),
  /** The rules it was judged by and the host it ran on, as a pass names them. */
  tool: s.string({ min: 1 }),
  platform: s.string(),
  arch: s.string(),
  /** When it ended (ISO). */
  at: s.string(),
  /** Later commits it passed at, judged alike: they answer it for whoever judges alike and holds one of them. */
  passed: s.array(s.string({ min: 1 })).optional(),
});

/** One run of a lane or stress run that ended red for the verdict. */
export type EntryRed = Infer<typeof entryRedSchema>;

/**
 * The reds kept for each entry here, and the red deep runs kept in `gateDeep.ts`. One that falls
 * out counts as answered, and those of every branch count towards the bound, so it lies far above
 * what many branches leave open at once.
 */
export const KEPT_REDS = 200;

/** The shared reds, by entry ID. */
export const redStore = createRefStore<EntryRed>({
  ref: REDS_REF,
  field: 'reds',
  version: 1,
  itemSchema: entryRedSchema,
  maxPerKey: KEPT_REDS,
  maxKeys: 1000,
  identity: ({ commit, tool, platform, arch }) => JSON.stringify([commit, tool, platform, arch]),
});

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

/**
 * Reads the stored reds.
 *
 * @throws `gate-reds-unreadable` when any of them cannot be read, since a pass alone says too much.
 *   A merge keeps such a red, so the message says how to remove it
 */
export async function readStoredReds(repository: string): Promise<Record<string, EntryRed[]>> {
  const { entries, foreign, malformed, unreadable } = await redStore.read(repository);
  if (!foreign && !malformed && unreadable.size === 0) return entries;
  const what = foreign
    ? 'was written by a newer FireForge'
    : malformed
      ? 'holds no record of reds'
      : `holds reds of ${[...unreadable.keys()].join(', ')} in a form this FireForge does not know`;
  throw new FireForgeError(
    'gate-reds-unreadable',
    `${REDS_REF} ${what}. If a newer FireForge is in use here, use it in this checkout as well; ` +
      `if not, "git update-ref -d ${REDS_REF}" removes every red that was recorded.`,
    { exitCode: ExitCode.GIT_ERROR }
  );
}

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
  return (
    evidenceOf(project).has(id) || scenesLanes(project).some((lane) => `lane:${lane.id}` === id)
  );
}

/** Whether the passes and the reds of an entry are recorded: those of a lane or a stress run. */
export const isRecorded = ({ id }: Pick<Declared, 'id'>): boolean => /^(?:lane|stress):/.test(id);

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
    AT_ONCE,
    async (path) => `${path}\0${await hashFile(join(dir, path))}`
  );
  return hash(lines.join('\n'));
}

/** What a gate run records of its own passes and reds, one at a time, never failing the run. */
export interface PassRecorder {
  /**
   * Records `entry` when it is a pass or a red this record keeps; the output
   * is in the run's directory. Resolves to whether it was stored.
   */
  record(entry: GateEntry): Promise<boolean>;
  /** The IDs of the entries whose red could not be stored. */
  readonly unrecorded: ReadonlySet<string>;
}

/**
 * Starts recording the passes and the reds of a run of `head`, in its run
 * directory `dir`. Only a lane or stress run that ran to a judgement in this
 * run (not taken from an earlier one or stood on one) is recorded. The
 * caller records only what passed on a checkout still at the commit.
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
  const lanes = new Map(declared.filter(isRecorded).map((entry) => [entry.id, entry]));
  const source = options?.source;
  const unrecorded = new Set<string>();
  return {
    unrecorded,
    record(entry) {
      const lane = lanes.get(entry.id);
      if (lane === undefined || !judged(entry)) return Promise.resolve(false);
      const declaration = entryDeclaration(project, entry.id);
      if (declaration === undefined) return Promise.resolve(false);
      const at = entry.ranAt ?? new Date().toISOString();
      const what = entry.status === 'pass' ? 'pass' : 'red';
      const written = writing.then(async () => {
        try {
          const made = {
            commit: head.commit,
            tree: head.tree,
            tool: await proofSemanticsVersion(),
            platform: process.platform,
            arch: process.arch,
            at,
          };
          if (what === 'red') {
            unrecorded.add(entry.id);
            const stored = await redStore.merge(head.repository, { [entry.id]: [made] });
            if (stored) unrecorded.delete(entry.id);
            else warn(`The red of ${entry.id} was not recorded: ${REDS_REF} did not move.`);
            return stored;
          }
          const output =
            !lane.deep && outputLooked(project, entry.id) && entry.artifacts !== undefined
              ? join(dir, entry.artifacts)
              : undefined;
          const digest = output === undefined ? undefined : await outputDigest(output);
          const pass: EntryPass = {
            ...made,
            pin: controlPin(project),
            declaration,
            detail: entry.detail,
            ...(entry.flaky === undefined ? {} : { flaky: entry.flaky }),
            ...(output === undefined || digest === undefined
              ? {}
              : { output: { dir: output, digest } }),
            ...(source === undefined ? {} : { source }),
          };
          const stored = await passStore.merge(head.repository, { [entry.id]: [pass] });
          if (stored) await noteAnswered(head, entry.id, pass);
          else verbose(`The pass of ${entry.id} was not recorded: ${PASSES_REF} did not move.`);
          return stored;
        } catch (error: unknown) {
          warn(`The ${what} of ${entry.id} was not recorded: ${toError(error).message}`);
          return false;
        }
      });
      writing = written;
      return written;
    },
  };
}

/**
 * Has the store say which reds a pass of `head` answers ({@link answers}), so that they stay
 * answered once the pass is no longer among the kept ones. One made earlier on its own tree is
 * answered for every commit and goes. One of an older commit is answered for those that hold the
 * pass, and names it. One that was not made alike stays as it is: whoever made it does not take
 * this pass.
 */
async function noteAnswered(head: Head, id: string, pass: EntryPass): Promise<void> {
  const holds = historyOf(head);
  const note = async (red: EntryRed): Promise<EntryRed[]> => {
    if (!madeAlike(red, pass.tool)) return [red];
    if (red.tree === pass.tree) return pass.at > red.at ? [] : [red];
    const { passed = [] } = red;
    // Whoever holds this pass holds an earlier one in its history as well.
    const said = (await Promise.all(passed.map(holds))).includes(true);
    if (said || !(await holds(red.commit))) return [red];
    return [{ ...red, passed: [...passed, pass.commit] }];
  };
  try {
    await redStore.revise(head.repository, id, async (reds) =>
      (await mapLimit(reds, AT_ONCE, note)).flat()
    );
  } catch (error: unknown) {
    verbose(`The reds of ${id} that its pass answers were kept: ${toError(error).message}`);
  }
}

/** Whether an entry ran to a judgement of the commit in this run: passed, or red for the verdict. */
const judged = (entry: GateEntry): boolean =>
  entry.status !== 'skipped' &&
  entry.blocked === undefined &&
  entry.reused !== true &&
  entry.stood === undefined;

/** Number of commit-scoped feedback pass artifact directories kept under `.fireforge/gate/feedback-passes`. */
const KEPT_FEEDBACK_PASS_DIRS = 6;

/**
 * Records the lanes and stress runs of a `gate --lane` feedback run that
 * passed on a checkout still at the clean commit in `refs/fireforge/passes`,
 * with the output of an entry a person may look at copied into a
 * commit-scoped directory that survives later feedback runs.
 *
 * @returns Of the passes a landing gate can stand on, how many were stored and how many were not
 */
export async function recordFeedbackPasses(
  project: Project,
  head: Head,
  declared: readonly Declared[],
  entries: readonly GateEntry[],
  feedbackDir: string
): Promise<{ stored: number; lost: number }> {
  const lanes = new Map(declared.filter(isRecorded).map((entry) => [entry.id, entry]));
  const passesRoot = join(project.paths.stateDir, 'gate', 'feedback-passes');
  // Unique per-run directory so concurrent feedback runs never overwrite each other's preserved captures.
  const runDirName = `${head.commit}-${process.pid}-${Date.now()}`;
  const stableBase = join(passesRoot, runDirName);
  let copiedAny = false;
  const recorder = openPassRecorder(project, head, declared, stableBase, { source: 'feedback' });
  const count = { stored: 0, lost: 0 };
  for (const entry of entries) {
    const lane = lanes.get(entry.id);
    if (lane === undefined || entry.status !== 'pass' || !judged(entry)) continue;
    if (lane.deep) {
      await recorder.record(entry);
      continue;
    }
    // Lost until it is stored.
    count.lost += 1;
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
    if (await recorder.record(entry)) {
      count.stored += 1;
      count.lost -= 1;
    }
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

/** An entry a gate of HEAD does not run, because an earlier pass of it stands. */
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

/** Whether a pass or a red was judged by the rules `tool` names, on a host of this operating system and architecture. */
const madeAlike = (made: Pick<EntryPass, 'tool' | 'platform' | 'arch'>, tool: string): boolean =>
  made.tool === tool && made.platform === process.platform && made.arch === process.arch;

/** Whether git knows a commit and HEAD is that commit or descends from it. Rejects when git cannot say. */
type Holds = (commit: string) => Promise<boolean>;

/** Asks git once for each commit, however many reds and passes name it. */
function historyOf({ repository, commit: of }: Head): Holds {
  const asked = new Map<string, Promise<boolean>>();
  const ask = async (commit: string): Promise<boolean> =>
    (await resolveRevision(repository, commit, 'commit')) === commit &&
    (await isAncestor(repository, commit, of));
  return (commit) => {
    const answer = asked.get(commit) ?? ask(commit);
    asked.set(commit, answer);
    return answer;
  };
}

/**
 * The recorded reds of the entries that count for `head`: those of HEAD, of
 * a commit in its history, and of a commit with HEAD's tree. Throws when
 * they cannot be read.
 */
async function countedReds(
  head: Head,
  holds: Holds,
  entries: readonly Declared[]
): Promise<Map<string, EntryRed[]>> {
  const recorded = await readStoredReds(head.repository);
  const contains = async ({ commit, tree }: EntryRed): Promise<boolean> =>
    tree === head.tree || holds(commit);
  const counted = new Map<string, EntryRed[]>();
  for (const { id } of entries) {
    const reds = Object.hasOwn(recorded, id) ? (recorded[id] ?? []) : [];
    const own = await mapLimit(reds, AT_ONCE, contains);
    const here = reds.filter((_, index) => own[index]);
    if (here.length > 0) counted.set(id, here);
  }
  return counted;
}

/**
 * Whether a pass of an entry answers one of its reds for `head`. On the
 * red's own tree it does when it was made later, and a red on HEAD's tree is
 * answered by nothing else. A red on another tree is also answered by a pass
 * on HEAD's tree, or at a commit of HEAD's history that descends from the
 * red's, whenever that was made: it judged newer code, so testing an old
 * commit again owes no later one a run.
 */
async function answers(pass: EntryPass, red: EntryRed, head: Head, holds: Holds): Promise<boolean> {
  if (pass.tree === red.tree) return pass.at > red.at;
  if (red.tree === head.tree) return false;
  if (pass.tree === head.tree) return true;
  return (await holds(pass.commit)) && (await isAncestor(head.repository, red.commit, pass.commit));
}

/**
 * The reds of the lanes and stress runs of `head` that nothing answers,
 * neither a kept pass made alike nor one the red names, by entry ID: the
 * entry is owed a run whatever its `paths` say. No pass from before this look
 * stands: one that a result of HEAD holds is not among the kept ones, so only
 * a new run answers the red. While a record cannot be read, every entry counts
 * as red when the gate was asked.
 *
 * @param head - The commit
 * @param declared - The declared entries
 * @param scope - Whether the deep entries are asked about as well, and when a gate that runs what
 *   is owed was asked (ISO)
 */
export async function redsSince(
  head: Head,
  declared: readonly Declared[],
  scope: Pick<RunScope, 'deep'> & { askedAt?: string }
): Promise<Map<string, RedSince>> {
  const { repository, tree } = head;
  const entries = declared.filter((entry) => isRecorded(entry) && (scope.deep || !entry.deep));
  const found = new Map<string, RedSince>();
  if (entries.length === 0) return found;
  const holds = historyOf(head);
  let counted: Map<string, EntryRed[]>;
  let recorded: Passes;
  try {
    counted = await countedReds(head, holds, entries);
    if (counted.size === 0) return found;
    recorded = (await passStore.read(repository)).entries;
  } catch (error: unknown) {
    warn(`The reds of earlier runs were not read, so every lane runs: ${toError(error).message}`);
    const unread = {
      why: 'whether it was red before cannot be read',
      here: scope.askedAt ?? new Date().toISOString(),
    };
    return new Map(entries.map(({ id }) => [id, unread]));
  }
  const tool = await proofSemanticsVersion();
  for (const entry of entries) {
    const passes = (Object.hasOwn(recorded, entry.id) ? (recorded[entry.id] ?? []) : []).filter(
      (pass) => madeAlike(pass, tool)
    );
    const answered = async (red: EntryRed): Promise<boolean> => {
      const named = red.tree !== tree && madeAlike(red, tool) ? (red.passed ?? []) : [];
      for (const commit of named) {
        if (await holds(commit).catch(() => false)) return true;
      }
      for (const pass of passes) {
        if (await answers(pass, red, head, holds).catch(() => false)) return true;
      }
      return false;
    };
    const reds = (counted.get(entry.id) ?? []).sort(newestFirst);
    const done = await mapLimit(reds, AT_ONCE, answered);
    const last = reds.find((_, index) => done[index] !== true);
    if (last === undefined) continue;
    found.set(entry.id, {
      why: `it was red at ${last.commit.slice(0, 12)} and has not passed since`,
      here: new Date().toISOString(),
    });
  }
  return found;
}

/**
 * The owed entries among `owed` that stand on an earlier pass for `head`:
 * the newest pass of each that was judged by the same rules, on this pin, on
 * a host of this operating system and architecture and under this declaration
 * of the entry, and that answers every red of it. None from before the time
 * `scope.reds` gives for the entry stands. The pass was made on the gated
 * tree itself, or the entry declares `paths` and nothing it is owed by
 * changed since ({@link owedSincePass}). An entry whose output a person may
 * look at stands only while that output is there as the pass left it.
 *
 * A gate and `gate status` both choose by this function, so the status names
 * the pass the gate then brings. A gate whose copy of that output does not
 * hold what the pass left runs the entry ({@link bringStanding}).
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
  const candidates = owed.filter((entry) => isRecorded(entry) && !entry.deep);
  if (scope.fresh || scope.allLanes || candidates.length === 0) return standing;
  const holds = historyOf(head);
  let recorded: Passes;
  let reds: Map<string, EntryRed[]>;
  let hasVerifiedAncestor: boolean;
  try {
    hasVerifiedAncestor =
      scope.verified !== undefined &&
      (await isAncestor(head.repository, scope.verified, head.commit));
    recorded = (await passStore.read(head.repository)).entries;
    reds = await countedReds(head, holds, candidates);
  } catch (error: unknown) {
    warn(
      `The passes and reds of earlier runs were not read, so every entry runs: ${toError(error).message}`
    );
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
          madeAlike(pass, tool) &&
          pass.pin === pin &&
          pass.declaration === declaration &&
          pass.at > (scope.reds.get(entry.id)?.here ?? '') &&
          (!output || pass.output !== undefined)
      )
      .sort(newestFirst);
    for (const pass of passes) {
      const answered = await mapLimit(reds.get(entry.id) ?? [], AT_ONCE, (red) =>
        answers(pass, red, head, holds).catch(() => false)
      );
      if (answered.includes(false)) continue;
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
      if (entry.paths === undefined || judge === undefined) continue;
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
    ...(pass.flaky === undefined ? {} : { flaky: pass.flaky }),
    ...kept,
  };
}

/**
 * The entries of a gate of `head` that stand on an earlier pass, made into
 * entries of its report. An entry whose output a person may look at has that
 * output copied into the run's directory `dir` and checked against the digest
 * the pass recorded; a lane that declares scenes then has them compared for
 * `head`, as a lane that ran would. An entry whose output cannot be brought
 * runs.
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
): Promise<Map<string, GateEntry>> {
  const stood = new Map<string, GateEntry>();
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
  return stood;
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
