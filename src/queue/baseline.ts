// SPDX-License-Identifier: EUPL-1.2
/**
 * The queue baseline: what every engine path holds when the queue is cleanly
 * applied, and how the engine's actual state compares with it.
 *
 * The projection is the queue replayed index-only onto the engine's HEAD
 * ({@link projectQueue}). It gives, for every path the queue touches, the
 * state at the base and after the whole queue, binary files included (states
 * are blob ids). It is cached under `.fireforge/` by queue digest and base
 * commit.
 *
 * The engine's state is read through a private index (`captureWorktree`),
 * so judging it never writes the engine's own index.
 *
 * Every write of engine files (`import`) is one `kernel/journal` transaction
 * on the engine journal, and records in the project state the state it left
 * each path in (the applied record). A path still holding that state is not
 * an edit: when the queue changes underneath (a pulled patch, another branch
 * of the project), the engine is merely behind, and the next import brings it
 * up to date.
 */
import { basename, dirname, join } from 'node:path';

import { engineMissing } from '../engine/workspace.js';
import { captureWorktree } from '../git/capture.js';
import { readBlobs } from '../git/objects.js';
import { isRepository, resolveRevision } from '../git/repo.js';
import { status } from '../git/status.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { resolveContained, TEMP_PATH_PATTERN, writeLink } from '../kernel/fs.js';
import { removeEmptied, type Transaction } from '../kernel/journal.js';
import { readJsonIfExists, writeJson } from '../kernel/json.js';
import { verbose } from '../kernel/log.js';
import { type Infer, s } from '../kernel/schema.js';
import { JOURNALS, type PatchProject } from '../project/project.js';
import { defineStateSection, readState, updateState } from '../project/state.js';
import {
  replay,
  type ReplayFailure,
  type ReplayStep,
  sparseTree,
  statesIn,
  type TreeState,
} from './apply.js';
import { pathsOf, type Queue, queueError } from './queue.js';

/**
 * The engine's HEAD commit, the pristine Firefox the queue applies to.
 *
 * @throws `engine-missing` (exit code 1) when `engine/` is not a git checkout with a commit
 */
export async function engineHead(project: PatchProject): Promise<string> {
  const engine = project.paths.engine;
  const head = (await isRepository(engine))
    ? await resolveRevision(engine, 'HEAD', 'commit')
    : undefined;
  if (head === undefined) throw engineMissing(engine);
  return head;
}

/** The queue replayed onto the engine's HEAD. */
export interface Projection {
  /** The commit the queue was replayed onto. */
  readonly base: string;
  /** The base commit cut down to the queue's paths. */
  readonly start: string;
  /** One per patch that applied, in queue order: a prefix of the queue. */
  readonly steps: readonly ReplayStep[];
  /** The first patch that did not apply, when the replay stopped early. */
  readonly failure: ReplayFailure | undefined;
  /** Every path some patch touches, sorted. */
  readonly paths: readonly string[];
  /** The state at the base. */
  upstream(path: string): TreeState | null;
  /** The state after every patch that applied. */
  final(path: string): TreeState | null;
  /** The patches whose bodies touch a path, as filenames in apply order. */
  owners(path: string): readonly string[];
}

const stateSchema = s.object({ oid: s.string({ min: 1 }), mode: s.string({ min: 1 }) });

/** The state the last engine write left each path in, where that differs from HEAD. */
const appliedSchema = s.object({
  /** The engine commit the record belongs to. */
  base: s.string({ min: 1 }),
  states: s.record(s.union(stateSchema, s.literal(null))),
});
const APPLIED = defineStateSection('queueApplied', appliedSchema);

/**
 * The engine journal: one transaction at a time changes engine files, under
 * the engine lock.
 */
export function engineJournal(project: PatchProject): string {
  return join(project.paths.stateDir, JOURNALS.engine);
}

/**
 * The states the last engine write left paths in, for an engine still at
 * `base`. A path not listed holds (or was left at) its HEAD state.
 */
export async function readApplied(
  project: PatchProject,
  base: string
): Promise<ReadonlyMap<string, TreeState | null>> {
  const record = await readState(project, APPLIED);
  return new Map(record?.base === base ? Object.entries(record.states) : []);
}

/**
 * Records, inside the engine transaction, the states an engine write left
 * paths in. A path left at its HEAD state is dropped from the record.
 *
 * @param tx - The engine transaction
 * @param project - A patch-mode project
 * @param written - `base`, and for each path its new state and its HEAD state
 */
export async function recordApplied(
  tx: Transaction,
  project: PatchProject,
  written: {
    base: string;
    states: ReadonlyMap<string, TreeState | null>;
    head: ReadonlyMap<string, TreeState | null>;
  }
): Promise<void> {
  await updateState(
    project,
    APPLIED,
    (record) => {
      const states = record?.base === written.base ? { ...record.states } : {};
      for (const [path, state] of written.states) {
        if (sameState(state, written.head.get(path))) Reflect.deleteProperty(states, path);
        else states[path] = state;
      }
      return Object.keys(states).length === 0 ? undefined : { base: written.base, states };
    },
    { tx }
  );
}

const cacheSchema = s.object({
  version: s.literal(1),
  digest: s.string(),
  base: s.string(),
  start: s.string(),
  baseStates: s.record(stateSchema),
  steps: s.array(
    s.object({
      patch: s.string(),
      tree: s.string(),
      replaced: s.array(s.string()),
      changes: s.array(
        s.object({ path: s.string(), state: s.union(stateSchema, s.literal(null)) })
      ),
    })
  ),
  failure: s
    .object({
      patch: s.string(),
      conflicts: s.array(
        s.object({ path: s.string(), reason: s.string(), line: s.int().optional() })
      ),
      message: s.string(),
    })
    .optional(),
});
type ProjectionCache = Infer<typeof cacheSchema>;

function cachePath(project: PatchProject): string {
  return join(project.paths.stateDir, 'queue-projection.json');
}

function buildProjection(queue: Queue, cache: ProjectionCache): Projection {
  const owners = new Map<string, string[]>();
  for (const patch of queue.patches) {
    for (const path of patch.files) owners.set(path, [...(owners.get(path) ?? []), patch.filename]);
  }
  const finals = new Map<string, TreeState | null>(Object.entries(cache.baseStates));
  for (const { path, state } of cache.steps.flatMap((step) => step.changes)) {
    finals.set(path, state);
  }
  return {
    base: cache.base,
    start: cache.start,
    steps: cache.steps,
    failure: cache.failure,
    paths: [...owners.keys()].sort(),
    upstream: (path) => cache.baseStates[path] ?? null,
    final: (path) => finals.get(path) ?? null,
    owners: (path) => owners.get(path) ?? [],
  };
}

async function readCache(project: PatchProject): Promise<ProjectionCache | undefined> {
  try {
    return await readJsonIfExists(cachePath(project), cacheSchema);
  } catch (error: unknown) {
    verbose(`Ignoring an unreadable queue projection cache: ${String(error)}`);
    return undefined;
  }
}

/**
 * Replays the queue onto the engine's HEAD (exactly, no reduced context) and
 * records what each patch changed. Cached by queue digest and base.
 */
export async function projectQueue(project: PatchProject, queue: Queue): Promise<Projection> {
  const engine = project.paths.engine;
  const base = await engineHead(project);
  const cached = await readCache(project);
  if (
    cached?.digest === queue.digest &&
    cached.base === base &&
    // A replaced engine lacks the trees. git gives an empty final tree in any repository, so both are asked for.
    (await resolveRevision(engine, cached.start, 'tree')) !== undefined &&
    (await resolveRevision(engine, cached.steps.at(-1)?.tree ?? cached.start, 'tree')) !== undefined
  ) {
    return buildProjection(queue, cached);
  }
  const paths = pathsOf(queue.patches);
  const start = await sparseTree(engine, base, paths);
  const result = await replay(engine, start, queue.patches);
  const baseStates: Record<string, TreeState> = {};
  for (const [path, state] of await statesIn(engine, start, paths)) {
    if (state !== null) baseStates[path] = state;
  }
  const { failure } = result;
  const cache: ProjectionCache = {
    version: 1,
    digest: queue.digest,
    base,
    start,
    baseStates,
    steps: result.steps.map((step) => ({
      ...step,
      replaced: [...step.replaced],
      changes: [...step.changes],
    })),
    ...(failure === undefined
      ? {}
      : { failure: { ...failure, conflicts: [...failure.conflicts] } }),
  };
  await writeJson(cachePath(project), cache);
  return buildProjection(queue, cache);
}

/**
 * The engine's current state of each path, read through a private index.
 *
 * @param engine - The engine checkout
 * @param base - A tree holding the paths' expected states (a sparse tree)
 * @param paths - Engine paths
 */
export async function engineStates(
  engine: string,
  base: string,
  paths: readonly string[]
): Promise<Map<string, TreeState | null>> {
  if (paths.length === 0) return new Map();
  const tree = await captureWorktree(engine, { base, paths });
  return statesIn(engine, tree, paths);
}

/** Whether two path states are the same: both absent, or the same blob and mode. */
export function sameState(
  a: TreeState | null | undefined,
  b: TreeState | null | undefined
): boolean {
  return (a ?? null) === null ? (b ?? null) === null : a?.oid === b?.oid && a?.mode === b?.mode;
}

/**
 * How an engine path compares with the queue baseline:
 *  - `clean`: holds what the fully applied queue leaves there.
 *  - `unapplied`: holds the pristine state (absence included), and the queue changes it.
 *  - `outdated`: holds what the last import left there, and the queue has
 *    changed since (a pulled patch, a removed one). Not an edit;
 *    `import` brings it up to date.
 *  - `modified`: holds something else (an edit not exported yet).
 *  - `missing`: absent, where the queue leaves a file and upstream or the last
 *    engine write left one.
 *  - `unmanaged`: differs from HEAD, and no patch touches it.
 */
export type EngineState = 'clean' | 'unapplied' | 'outdated' | 'modified' | 'missing' | 'unmanaged';

/** One classified engine path. */
export interface EnginePath {
  readonly path: string;
  readonly state: EngineState;
  /** The patches touching the path, as filenames in apply order. Empty for `unmanaged`. */
  readonly owners: readonly string[];
}

/**
 * Compares the engine with the queue baseline: every path the queue touches,
 * and every other path that differs from HEAD.
 *
 * @returns One entry per path, sorted by path
 */
export async function classifyEngine(
  project: PatchProject,
  projection: Projection
): Promise<EnginePath[]> {
  const engine = project.paths.engine;
  const applied = await readApplied(project, projection.base);
  const owned = new Set(projection.paths);
  const changed = (await status(engine))
    .map((entry) => entry.path)
    // A build or another command may be replacing a file of the engine at this
    // moment: the staging file of that write is no change of anyone's.
    .filter((path) => !owned.has(path) && !TEMP_PATH_PATTERN.test(path));
  const current = await engineStates(engine, projection.start, [
    ...owned,
    ...changed.filter((path) => applied.has(path)),
  ]);
  const outdated = (path: string): boolean =>
    applied.has(path) && sameState(current.get(path), applied.get(path));
  // Absent where the last import left a file: deleted since, not waiting to be applied.
  const deleted = (path: string, state: TreeState | null): boolean =>
    state === null && (applied.get(path) ?? null) !== null;
  const result: EnginePath[] = [];
  for (const path of owned) {
    const state = current.get(path) ?? null;
    const verdict: EngineState = sameState(state, projection.final(path))
      ? 'clean'
      : sameState(state, projection.upstream(path)) && !deleted(path, state)
        ? 'unapplied'
        : outdated(path)
          ? 'outdated'
          : state === null
            ? 'missing'
            : 'modified';
    result.push({ path, state: verdict, owners: projection.owners(path) });
  }
  for (const path of changed) {
    result.push({ path, state: outdated(path) ? 'outdated' : 'unmanaged', owners: [] });
  }
  return result.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The permission bits a regular file of git mode `mode` gets, or 'symlink'. */
function writableMode(path: string, mode: string): number | 'symlink' {
  if (mode === '100755') return 0o755;
  if (mode === '100644') return 0o644;
  if (mode === '120000') return 'symlink';
  throw queueError(
    'queue-unsupported-mode',
    `${path} has git mode ${mode}; only files, executables and symlinks can be written into the engine.`
  );
}

/**
 * An engine path's absolute location, refusing one that leaves the engine
 * or passes through a symlink. The path itself may be a symlink: writes
 * replace it and the journal saves it as a link, never following it.
 */
async function locate(engine: string, path: string): Promise<string> {
  const parent = dirname(path);
  return join(await resolveContained(engine, parent === '.' ? '' : parent), basename(path));
}

const depth = (path: string): number => path.split('/').length;

/**
 * Writes target states into the engine inside a transaction: the blob's
 * bytes and mode, a symlink, or removal (pruning directories that empties).
 * Removals are made before any write, so a path may turn from a directory
 * into a file or the reverse. Only paths whose current state differs are
 * touched. A refusal undoes the transaction, so it changes nothing.
 *
 * @returns The paths written or removed, sorted
 */
export async function writeStates(
  tx: Transaction,
  engine: string,
  target: ReadonlyMap<string, TreeState | null>,
  current: ReadonlyMap<string, TreeState | null>
): Promise<string[]> {
  const changed = [...target]
    .filter(([path, state]) => !sameState(state, current.get(path)))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const blobs = await readBlobs(
    engine,
    changed.flatMap(([, state]) => (state === null ? [] : [state.oid]))
  );
  const plan: Array<{
    path: string;
    write: { mode: number | 'symlink'; bytes: Buffer } | undefined;
  }> = [];
  for (const [path, state] of changed) {
    if (state === null) {
      plan.push({ path, write: undefined });
      continue;
    }
    const mode = writableMode(path, state.mode);
    const bytes = blobs.get(state.oid);
    if (bytes === undefined) {
      throw new FireForgeError(
        'queue-blob-missing',
        `Blob ${state.oid} for ${path} is missing from the engine.`,
        {
          exitCode: ExitCode.GIT_ERROR,
          hint: 'Run the command again; the queue projection will be recomputed.',
        }
      );
    }
    plan.push({ path, write: { mode, bytes } });
  }
  // Removals come first, deepest first, and the directories they empty go before
  // anything is written, so a path can change between file and directory.
  const removals = plan
    .filter(({ write }) => write === undefined)
    .sort((a, b) => depth(b.path) - depth(a.path) || (a.path < b.path ? -1 : 1));
  for (const { path } of removals) {
    await tx.remove(await locate(engine, path));
  }
  await removeEmptied(
    tx,
    engine,
    removals.map(({ path }) => path)
  );
  for (const { path, write } of plan) {
    if (write === undefined) continue;
    // Located only now: a link in the way may have been removed above, and one
    // written a moment ago can be this path's parent under another spelling.
    const absolute = await locate(engine, path);
    if (write.mode === 'symlink') {
      await tx.change([absolute], () => writeLink(absolute, write.bytes.toString('utf8')));
    } else {
      await tx.write(absolute, write.bytes, { mode: write.mode });
    }
  }
  return changed.map(([path]) => path);
}
