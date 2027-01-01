// SPDX-License-Identifier: EUPL-1.2
/**
 * Runs the entries of a gate in a held workspace, each timed, watched and recorded as it ends. The
 * check only reads the engine source, so it runs beside the build and the lanes. A control, which
 * changes the engine, and a quiet entry, which measures a host at rest, start once the check has
 * ended.
 *
 * The lanes, stress runs and native tests are one block (`gateQueue.ts`), the controls the next
 * (`gateWorkers.ts`), and the smoke starts follow in turn. A block ends when every entry of it has
 * ended in every workspace, so no control compiles beside a lane. In a full gate a red entry keeps
 * the controls from starting ({@link controlsStopped}). In a run without controls, lanes can work
 * from a test copy beside the workspace, which is then given back before they end (`gateCopy.ts`).
 *
 * An entry that throws is red, unless what it threw says nothing about the commit: then it is
 * `blocked`.
 */
import { join } from 'node:path';

import { build, buildGtestVariant, ensureBuilt, judgeAfterBuild } from '../engine/build.js';
import { readHostConfig } from '../engine/hostLocks.js';
import type { Workspace } from '../engine/workspace.js';
import { auditCapture, captureWorktree } from '../git/capture.js';
import { diskReader, GIB, gib } from '../kernel/disk.js';
import { ExitCode, FireForgeError, invariant, toError } from '../kernel/errors.js';
import { ensureDir, move, remove } from '../kernel/fs.js';
import { COMMAND_WAIT_MS, tallyingWaits } from '../kernel/lock.js';
import { info, logWhole, step } from '../kernel/log.js';
import { isInterrupt, isShuttingDown } from '../kernel/signals.js';
import { inTurns } from '../kernel/turns.js';
import { refuseForeignFiles } from '../mode/foreign.js';
import { deployComponents } from '../mode/workspace.js';
import type { HostPaths, Project } from '../project/project.js';
import type { ControlSession } from '../test/control.js';
import { engineTree } from '../test/runDirectory.js';
import type { UnitBrowsers } from '../test/unitLine.js';
import { type CheckOptions, type CheckReport, renderCheck, runCheck, stoodCount } from './check.js';
import { readGreens } from './gateBaselines.js';
import { runWithCopy } from './gateCopy.js';
import { type Declared, type Judged, otherEngine, type RunContext } from './gateEntries.js';
import { rerunBudget } from './gateFlakes.js';
import { cleanHead, requireConsumed, requireUnmoved } from './gateHead.js';
import type { PassRecorder } from './gatePasses.js';
import { buildsInFull, laneWorkers, type QueueRun, runQueue } from './gateQueue.js';
import { type SparePool, type SpareRun, withSparePool } from './gateSpares.js';
import { hasActiveFullGate } from './gateTurn.js';
import { controlWorkers, runControls } from './gateWorkers.js';
import { loadReader, type LoadSample, type PeakLoad } from './hostLoad.js';
import { decide, type Decided, hostNotes, hostReaders, interrupted } from './hostWatch.js';
import { attributeLoad, hostLoad, renderLoad, watchPeakLoad } from './load.js';
import {
  type Blocked,
  type GateEntry,
  type GateLoad,
  isControl,
  outputName,
  recordedDurations,
  type RunRecorder,
} from './record.js';

/** Why a thrown error says nothing about the commit, from its code or the exit code of the failure. */
function blockedBy(error: unknown): Blocked | undefined {
  if (!(error instanceof FireForgeError)) return undefined;
  if (error.code === 'disk-low') return 'disk';
  if (error.exitCode === ExitCode.LOCK_TIMEOUT) return 'lock-timeout';
  return error.exitCode === ExitCode.INCONCLUSIVE ? 'inconclusive' : undefined;
}

/**
 * What a gate asks of a spare workspace for its lanes and its controls: the
 * checkout is at the commit right before the workspace is prepared from it
 * and again after, and what the preparation wrote is the commit's own files.
 */
function spareGuard(project: Project, commit: string): NonNullable<SpareRun['guard']> {
  return {
    before: () => requireUnmoved(project, commit),
    after: async (workspace) => {
      await requireUnmoved(project, commit);
      await requireConsumed(workspace, commit);
    },
  };
}

/** Says what the host was doing when an interrupt ended an entry, and records it with the run. */
async function noteInterrupt(
  id: string,
  host: HostPaths,
  startLoad: LoadSample | undefined,
  recorder: RunRecorder | undefined,
  peak?: PeakLoad
): Promise<void> {
  const load = await attributeLoad(startLoad, hostLoad(host), peak);
  const note = load === undefined ? '' : renderLoad(load);
  if (note !== '') info(`Gate: ${id} was interrupted; ${note}.`);
  await recorder?.interrupted(id, load);
}

/**
 * The error of a volume the run writes to that has less free space than the
 * host's floor, or undefined when the workspace and the checkout have room. A
 * volume that fills up while a negative control is applied cannot put the
 * engine back, so no entry starts below the floor. A volume whose free space
 * cannot be read is not held against the run.
 *
 * @param project - The project, whose checkout holds the run's outputs
 * @param workspace - The workspace the run mutates, once it holds one
 */
export async function lowDisk(
  project: Project,
  workspace?: Workspace
): Promise<FireForgeError | undefined> {
  const { minFreeGb } = await readHostConfig(project.host);
  for (const path of [workspace?.engineDir ?? project.host.workspaces, project.root]) {
    const free = await diskReader.free(path);
    if (free === undefined || free >= minFreeGb * GIB) continue;
    return new FireForgeError(
      'disk-low',
      `Only ${gib(free)} GB are free on the volume of ${path}; the gate starts no work below ${minFreeGb} GB ("minFreeGb" in host.json).`,
      {
        exitCode: ExitCode.INCONCLUSIVE,
        hint: 'Free disk space, then run "fireforge gate" again; what passed is not run again.',
      }
    );
  }
  return undefined;
}

function finish(
  id: string,
  artifacts: string | undefined,
  startedAt: number,
  outcome: Judged,
  extra: { hint?: string | undefined; load?: GateLoad | undefined; waitedMs?: number } = {}
): GateEntry {
  const { hint, load } = extra;
  const elapsed = Date.now() - startedAt;
  // The time in the line of a lock is none of the entry's run.
  const waitedMs = Math.min(extra.waitedMs ?? 0, elapsed);
  return {
    id,
    status: outcome.pass ? 'pass' : 'fail',
    detail: outcome.detail,
    durationMs: elapsed - waitedMs,
    ...(waitedMs === 0 ? {} : { waitedMs }),
    ranAt: new Date().toISOString(),
    ...(artifacts === undefined ? {} : { artifacts }),
    ...(outcome.blocked === undefined ? {} : { blocked: outcome.blocked }),
    ...(hint === undefined ? {} : { hint }),
    ...(outcome.findings === undefined || outcome.findings.length === 0
      ? {}
      : { findings: [...outcome.findings] }),
    ...(outcome.control === undefined ? {} : { control: outcome.control }),
    ...(outcome.baseline === undefined ? {} : { baseline: outcome.baseline }),
    ...(outcome.via === undefined ? {} : { via: outcome.via }),
    ...(outcome.scenes === undefined ? {} : { scenes: outcome.scenes }),
    ...(outcome.flaky === undefined || outcome.flaky.length === 0
      ? {}
      : { flaky: [...outcome.flaky] }),
    ...(load === undefined ? {} : { load }),
  };
}

/** What {@link timed} knows about the entry besides its work. */
interface Timing {
  project: Project;
  /** The workspace the entry runs in; absent for a check that leases its own. */
  workspace?: Workspace | undefined;
  /** The entry's directory of outputs, relative to the run's. */
  artifacts?: string | undefined;
  recorder?: RunRecorder | undefined;
  /** The entry runs with a window: input at the host is watched, and counts. */
  headed?: boolean | undefined;
  /** Keeps the output of a first run the host disturbed, and says where. */
  setAside?: (() => Promise<string | undefined>) | undefined;
}

/**
 * Runs one entry: timed, watched for a disturbed host, and recorded. The
 * entry is not started on a volume with too little free space, nor once the
 * recorder says the run halted.
 */
async function timed(
  id: string,
  body: (peakLoad: () => PeakLoad | undefined) => Promise<Judged>,
  timing: Timing
): Promise<GateEntry> {
  const { project, workspace, artifacts, recorder, setAside, headed } = timing;
  // An entry the run may no longer start ends as skipped, recorded like any other.
  const halted = await recorder?.halted?.();
  if (halted !== undefined) {
    const skipped = notStarted(id, `not started: ${halted}`);
    await recorder?.complete(skipped);
    return skipped;
  }
  const startedAt = Date.now();
  const startLoad = loadReader.sample();
  step(`Gate: ${id}`);
  await recorder?.begin(id, workspace?.name);
  let kept: string | undefined;
  let decided: Decided<{ outcome: Judged; hint: string | undefined }>;
  let waitedMs: number;
  let peakLoad: PeakLoad | undefined;
  const loadWatch = watchPeakLoad(startedAt);
  const work = async (): Promise<{ outcome: Judged; hint: string | undefined }> => {
    try {
      const low = await lowDisk(project, workspace);
      if (low !== undefined) throw low;
      // A signal that arrived while the entry was being set up starts no work.
      if (isShuttingDown()) throw interrupted();
      return { outcome: await body(() => loadWatch.current()), hint: undefined };
    } catch (error: unknown) {
      if (isInterrupt(error)) throw error;
      return {
        outcome: {
          pass: false,
          detail: toError(error).message.split('\n')[0] ?? '',
          blocked: blockedBy(error),
        },
        hint: error instanceof FireForgeError ? error.hint : undefined,
      };
    }
  };
  try {
    ({ value: decided, waitedMs } = await tallyingWaits(() =>
      decide(
        id,
        work,
        (ran) =>
          !ran.outcome.pass && ran.outcome.blocked === undefined && (ran.outcome.failed ?? true),
        async () => {
          kept = await setAside?.();
        },
        hostReaders(headed === true)
      )
    ));
  } catch (error: unknown) {
    peakLoad = loadWatch.stop();
    if (isInterrupt(error)) await noteInterrupt(id, project.host, startLoad, recorder, peakLoad);
    throw error;
  } finally {
    peakLoad ??= loadWatch.stop();
  }
  const { outcome, hint } = decided.result;
  const sampled = outcome.pass
    ? undefined
    : await attributeLoad(startLoad, hostLoad(project.host), peakLoad);
  const load =
    outcome.pass || decided.idle === undefined ? sampled : { ...sampled, idle: decided.idle };
  const entry = {
    ...finish(id, artifacts, startedAt, outcome, { hint, load, waitedMs }),
    ...hostNotes(decided, (ran) => ran.outcome.detail, kept),
  };
  await recorder?.complete(entry);
  return entry;
}

/**
 * What ends the file beside an entry's output directory that keeps the
 * output cut from the lines held while entries run side by side: a second
 * run moves that directory aside, and the file holds both.
 */
const PRINTED_FILE = 'printed.log';

/** A lane, a stress run or a native test entry: what runs from one queue in several workspaces. */
const isQueued = ({ id }: Declared): boolean => /^(?:lane|stress|gtest):/.test(id);

/**
 * What the run of an entry counts for: it says something about the commit
 * only when it tested the engine tree the gate's own workspace holds after
 * its build, in that workspace or another. Any other run is blocked, never a
 * pass.
 */
function judgedIn(entry: Declared, judged: Judged, where: Workspace, reference: string): Judged {
  return !isQueued(entry) || judged.tree === reference ? judged : otherEngine(where, entry.id);
}

/** Fails a gate that ends without a result for an entry it owed: nothing may drop one unseen. */
export function requireResults(
  entries: readonly Pick<Declared, 'id'>[],
  results: readonly Pick<GateEntry, 'id'>[]
): void {
  const missing = entries.filter((entry) => !results.some((result) => result.id === entry.id));
  invariant(
    missing.length === 0,
    () => `the gate ended without a result for ${missing.map((entry) => entry.id).join(', ')}`
  );
}

/** Where the output of a run the host disturbed is kept, in the run's directory. */
const DISTURBED_DIR = 'disturbed';

/** What a spare workspace is asked for, by the lanes and by the controls alike. */
function sparesFor(
  project: Project,
  context: Pick<RunContext, 'workspace' | 'waitMs' | 'waitWorkers' | 'source' | 'head'>,
  reference: string,
  fullGateActive: boolean
): SpareRun {
  const { waitMs } = context;
  // Feedback runs yield spare workspaces while a full gate is active, and take at most 1 spare otherwise unless --wait-workers is set.
  const maxSpares =
    context.source === 'feedback'
      ? fullGateActive
        ? 0
        : context.waitWorkers === true
          ? undefined
          : 1
      : undefined;
  return {
    project,
    ownWorkspace: context.workspace.name,
    waitMs,
    ...(context.waitWorkers === true ? { spareWaitMs: waitMs ?? COMMAND_WAIT_MS } : {}),
    ...(maxSpares === undefined ? {} : { maxSpares }),
    // A full gate judges one commit: a workspace prepared while the checkout moved is no workspace for it.
    ...(context.source === 'gate' && context.head !== undefined
      ? { guard: spareGuard(project, context.head.commit) }
      : {}),
    hasRoom: async (where) => (await lowDisk(project, where)) === undefined,
    reference,
    engineTree: (where) => captureWorktree(where.engineDir),
  };
}

/**
 * Refuses, in source mode, an engine that changed while it was built, also
 * when every file is still accounted for, as when a component's file was made
 * executable. Neither a pass nor a failure of that build says anything about
 * the commit.
 *
 * @param workspace - The workspace
 * @param before - The engine's tree when the build began
 * @param now - Its tree since the build ended
 */
async function refuseMoved(workspace: Workspace, before: string, now: string): Promise<void> {
  if (workspace.project.mode !== 'source' || now === before) return;
  await refuseForeignFiles(workspace, now);
  throw new FireForgeError(
    'engine-moved',
    'The engine changed while it was built, so no test ran.',
    { exitCode: ExitCode.INCONCLUSIVE, hint: 'Run it again and leave the workspace alone.' }
  );
}

/**
 * Deploys components in patch mode (source mode already deployed on lease)
 * and builds the held workspace. An engine with files nobody accounts for is
 * refused, and so is one that changed during the build ({@link refuseMoved}).
 *
 * In a full gate git looks at every file of the engine meanwhile and must
 * find what the scanner found: here the engine is at rest but for the build,
 * which hardly writes into it, and the look costs little beside the build.
 *
 * With `native` the gtest variant of the library is built as well. It is a
 * compile of its own, and one that runs beside the lanes takes the processors
 * from tests with time limits. One that fails is left to the native tests,
 * which build it again and are red for it.
 *
 * @returns The entry, the engine's tree after a build that passed, and whether the variant was built
 */
async function buildEntry(
  project: Project,
  context: Pick<RunContext, 'workspace' | 'waitMs' | 'recorder' | 'source'>,
  native: boolean
): Promise<{ built: GateEntry; reference: string; variant: boolean }> {
  const { workspace, waitMs, recorder } = context;
  let reference = '';
  let variant = false;
  const built = await timed(
    'build',
    async () => {
      if (project.mode === 'patches') await deployComponents(workspace, { waitMs });
      const tree = await captureWorktree(workspace.engineDir);
      await refuseForeignFiles(workspace, tree);
      // Both end before either's failure is thrown: no look at the engine outlives the entry.
      const [ended, audited] = await Promise.allSettled([
        project.config.gate?.build === 'full'
          ? build(workspace, { waitMs })
          : ensureBuilt(workspace, { build: true, waitMs, tree }),
        context.source === 'gate' ? auditCapture(workspace.engineDir) : undefined,
      ]);
      if (ended.status === 'rejected') {
        const error: unknown = ended.reason;
        if (isInterrupt(error) || blockedBy(error) !== undefined) throw error;
        // An engine that cannot be read excuses nothing: the error itself is what gets reported.
        const now = await captureWorktree(workspace.engineDir).catch(() => tree);
        await refuseMoved(workspace, tree, now);
        throw error;
      }
      if (audited.status === 'rejected') throw audited.reason;
      if (native) {
        try {
          await buildGtestVariant(workspace, { waitMs });
          variant = true;
        } catch (error: unknown) {
          if (isInterrupt(error)) throw error;
          info(`Gate: the gtest variant was not built: ${toError(error).message}`);
        }
      }
      reference = await captureWorktree(workspace.engineDir);
      if (project.mode === 'source' && reference !== tree && ended.value !== undefined) {
        await judgeAfterBuild(workspace, reference);
      }
      await refuseMoved(workspace, tree, reference);
      return {
        pass: true,
        detail: ended.value === undefined ? 'up to date' : `${ended.value.kind} build`,
      };
    },
    { project, workspace, recorder }
  );
  return { built, reference, variant };
}

/** Runs one declared entry in a workspace with its own artifacts directory and disturbance handling. */
function makeEntryRunner(
  project: Project,
  context: Omit<RunContext, 'session' | 'turns'>,
  dir: string,
  reference: string
): (
  entry: Declared,
  session: ControlSession | undefined,
  where?: Workspace,
  browsers?: UnitBrowsers
) => Promise<GateEntry> {
  const { workspace, recorder } = context;
  const turns = {
    validator: inTurns(),
    ports: inTurns(),
    reruns: rerunBudget(context.reuse?.values()),
  };
  return async (entry, session, where = workspace, browsers) => {
    const artifacts = outputName(entry);
    const output = join(dir, artifacts);
    const aside = `${DISTURBED_DIR}/${artifacts}`;
    let cleared = false;
    if (entry.quiet === true) await context.afterCheck?.(entry.id);
    return timed(
      entry.id,
      async (peakLoad) => {
        if (!cleared) await remove(join(dir, DISTURBED_DIR, artifacts));
        if (!cleared) await remove(join(dir, `${artifacts}.${PRINTED_FILE}`));
        cleared = true;
        await remove(output);
        await ensureDir(output);
        try {
          const judged = await entry.run(
            {
              ...context,
              workspace: where,
              session,
              turns,
              peakLoad,
              browsers,
              reference,
            },
            output
          );
          return judgedIn(entry, judged, where, reference);
        } catch (error: unknown) {
          if (isInterrupt(error) || blockedBy(error) !== undefined) throw error;
          // An engine that cannot be read excuses nothing: the error itself is what gets reported.
          const tree = await engineTree(where).catch(() => reference);
          if (tree === reference) throw error;
          // Such as a build older than the engine: it comes of the change, not of the commit.
          const { detail } = otherEngine(where, entry.id);
          const hint = error instanceof FireForgeError ? error.hint : undefined;
          throw new FireForgeError('engine-moved', `${detail}: ${toError(error).message}`, {
            exitCode: ExitCode.INCONCLUSIVE,
            ...(hint === undefined ? {} : { hint }),
          });
        }
      },
      {
        project,
        workspace: where,
        artifacts,
        recorder,
        headed: entry.headed,
        setAside: async () => {
          try {
            await ensureDir(join(dir, DISTURBED_DIR));
            await move(output, join(dir, DISTURBED_DIR, artifacts));
            return aside;
          } catch {
            return undefined;
          }
        },
      }
    );
  };
}

/** The record of a gate's run, which remembers that the checkout left the commit. */
export interface GateRecorder extends RunRecorder {
  /** Throws `gate-tree-moved` when the checkout was away from the commit as an entry ended, wherever it is by the end. */
  requireStayed(): void;
}

/**
 * Wraps a run record so results are persisted and passes shared only when the
 * checkout is still at `commit`, checking ref watches at every entry boundary.
 * Once the checkout was found at another commit or with a changed file, the run
 * halts and stays halted: what ran meanwhile may have read the other files.
 */
export function createGateRecorder(params: {
  project: Project;
  commit: string;
  opened: RunRecorder;
  passes: PassRecorder;
  watch?: { check(): Promise<string | undefined> } | undefined;
}): GateRecorder {
  const { project, commit, opened, passes, watch } = params;
  let left: string | undefined;
  const leave = (why: string): void => {
    if (left === undefined)
      info(`Gate: the checkout left the commit (${why}); nothing further starts.`);
    left ??= why;
  };
  const stillAtCommit = async (): Promise<boolean> => {
    if (left !== undefined) return false;
    try {
      const head = await cleanHead(project);
      if (head.commit === commit) return true;
      leave(`HEAD was at ${head.commit.slice(0, 12)}`);
    } catch (error: unknown) {
      // A git call that fails says nothing about the checkout: the pass is not kept, and the end of the run decides.
      if (!(error instanceof FireForgeError) || error.code !== 'gate-dirty-tree') return false;
      leave('files of the working tree were changed');
    }
    return false;
  };
  /** The entry as the record keeps it: what ended away from the commit says nothing about it, red or green. */
  const kept = async (entry: GateEntry): Promise<GateEntry> => {
    if (entry.status === 'skipped' || (await stillAtCommit())) return entry;
    return entry.status === 'pass' || left !== undefined ? { ...entry, status: 'skipped' } : entry;
  };
  return {
    begin: (id, workspace) => opened.begin(id, workspace),
    complete: async (entry) => {
      const ended = await kept(entry);
      await opened.complete(ended);
      await passes.record(ended);
      await watch?.check();
    },
    interrupted: (id, load) => opened.interrupted(id, load),
    close: () => opened.close(),
    halted: async () =>
      left === undefined ? watch?.check() : `the checkout left the commit (${left})`,
    requireStayed: () => {
      if (left === undefined) return;
      throw new FireForgeError(
        'gate-tree-moved',
        `The checkout left the commit while the gate ran (${left}), so its result says nothing about the commit.`,
        {
          exitCode: ExitCode.INCONCLUSIVE,
          hint: 'Run the gate again and leave the checkout alone.',
        }
      );
    },
  };
}

const notStarted = (id: string, detail: string): GateEntry => ({
  id,
  status: 'skipped',
  detail,
  durationMs: 0,
});

/**
 * Why the controls of a full gate are not started, or undefined when they
 * are: the check was interrupted, an entry that ended before them is red for
 * the commit, or the recorder says the run halted. One that could not run or
 * judge (`blocked`) says nothing about the commit. A feedback run always runs
 * what it named.
 */
async function controlsStopped(
  context: Pick<RunContext, 'source' | 'afterCheck' | 'recorder'>,
  results: readonly GateEntry[]
): Promise<string | undefined> {
  const checked = await context.afterCheck?.('the controls');
  if (context.source !== 'gate') return undefined;
  if (context.afterCheck !== undefined && checked === undefined) {
    return 'not started: the check was interrupted';
  }
  const reds = [...(checked === undefined ? [] : [checked]), ...results]
    .filter(({ status, blocked }) => status === 'fail' && blocked === undefined)
    .map(({ id }) => id);
  if (reds.length === 0) {
    // Asked before further workspaces are leased for them.
    const halted = await context.recorder?.halted?.();
    return halted === undefined ? undefined : `not started: ${halted}`;
  }
  return `not started: ${reds.join(', ')} ${reds.length === 1 ? 'is' : 'are'} red`;
}

/** What a run is given of the command that holds its workspace. */
type HeldContext = Omit<RunContext, 'session' | 'turns'> & {
  /** Gives the workspace back for good, as `withWorkspace` hands it out; without it nothing runs from a copy. */
  release?: (() => Promise<boolean>) | undefined;
};

/**
 * Builds the workspace and runs the declared entries of a gate or feedback
 * run. Any entry in `context.reuse` is taken as it stands; after a red build
 * the rest is skipped, and in a full gate so are the controls after any red.
 */
export async function buildAndRun(
  project: Project,
  entries: readonly Declared[],
  { release, ...context }: HeldContext,
  dir: string
): Promise<GateEntry[]> {
  const { workspace, reuse, recorder, earlier = [] } = context;
  const native = entries.some(({ id }) => id.startsWith('gtest:') && reuse?.has(id) !== true);
  const { built, reference, variant } = await buildEntry(project, context, native);
  const results = [built];
  /** Adds the entries of a kind in the order declared: as they stand from an earlier run, else as they ended. */
  const add = (
    kind: (entry: Declared) => boolean,
    ended: (entry: Declared) => GateEntry | undefined
  ): void => {
    for (const entry of entries.filter(kind)) {
      const result = reuse?.get(entry.id) ?? ended(entry);
      if (result !== undefined) results.push(result);
    }
  };
  if (built.status !== 'pass') {
    const blocked = built.blocked === undefined ? 'the build failed' : 'the build could not run';
    const detail = built.status === 'skipped' ? built.detail : blocked;
    add(
      () => true,
      (entry) => notStarted(entry.id, detail)
    );
    return results;
  }
  const { browserSlots } = await readHostConfig(project.host);
  const variantIn = variant ? workspace.name : undefined;
  const runEntry = makeEntryRunner(
    project,
    { ...context, browserSlots, variantIn },
    dir,
    reference
  );
  const fullGateActive = context.source === 'feedback' && (await hasActiveFullGate(project));
  const spares = sparesFor(project, context, reference, fullGateActive);
  const owed = entries.filter((entry) => reuse?.has(entry.id) !== true);
  const lanes = owed.filter(isQueued);
  const controls = owed.filter(({ id }) => isControl(id));
  const last = owed.filter((entry) => !isQueued(entry) && !isControl(entry.id));
  const runOwedControls = async (pool?: SparePool): Promise<Map<string, GateEntry>> => {
    if (controls.length === 0) return new Map();
    const stopped = await controlsStopped(context, results);
    if (stopped !== undefined) {
      info(`Gate: the controls are ${stopped}.`);
      return new Map(controls.map(({ id }) => [id, notStarted(id, stopped)]));
    }
    await pool?.trimTo(controlWorkers(project, controls, browserSlots) - 1);
    const ran =
      context.source === 'gate'
        ? await readGreens(dir, results, { reused: new Set(reuse?.keys()) })
        : [];
    // An entry of this run speaks for itself, red or green.
    const before = earlier.filter(({ from }) => !results.some(({ id }) => id === from));
    return runControls(controls, {
      ...spares,
      pool,
      workspace,
      browserSlots,
      greens: [...ran, ...before],
      fresh: context.fresh,
      run: (control, where, session) => runEntry(control, session, where),
      halted: async () => recorder?.halted?.(),
    });
  };
  const runAll = async (pool?: SparePool): Promise<void> => {
    const queue: QueueRun = {
      ...spares,
      pool,
      workspace,
      browserSlots,
      durations: await recordedDurations(project).catch(() => undefined),
      run: (entry, where, browsers) => runEntry(entry, undefined, where, browsers),
      keptAt: (entry) => join(dir, `${outputName(entry)}.${PRINTED_FILE}`),
    };
    // A control needs the workspace after the lanes.
    const ran =
      release === undefined || controls.length > 0
        ? await runQueue(lanes, queue)
        : await runWithCopy({ lanes, last }, queue, {
            ...context,
            release,
            outputOf: (entry) => join(dir, outputName(entry)),
          });
    add(isQueued, ({ id }) => ran.get(id));
    const judged = await runOwedControls(pool);
    add(
      ({ id }) => isControl(id),
      ({ id }) => judged.get(id)
    );
    // Smoke starts come last and use no further workspace: the spares are free for other work meanwhile.
    if (last.length > 0) await pool?.trimTo(0);
    for (const entry of last) {
      if (!ran.has(entry.id)) ran.set(entry.id, await runEntry(entry, undefined));
    }
    add(
      (entry) => !isQueued(entry) && !isControl(entry.id),
      ({ id }) => ran.get(id)
    );
  };
  // Spares both the lanes and the controls work in are held from one to the other.
  const forLanes = buildsInFull(project) ? 0 : laneWorkers(project, lanes, browserSlots) - 1;
  const forControls = controlWorkers(project, controls, browserSlots) - 1;
  if (forLanes > 0 && forControls > 0) {
    await withSparePool(spares, Math.max(forLanes, forControls), 'lanes', runAll);
  } else {
    await runAll();
  }
  requireResults(entries, results);
  return results;
}

/**
 * Runs the check as an entry of a gate: in the held workspace, or in one it
 * leases itself. A check whose only steps that did not pass could not judge
 * says nothing about the commit.
 *
 * @param project - The project
 * @param options - Of the check; `held` is the workspace the gate holds
 * @param recorder - Where the run records its progress
 * @returns The entry, and the report when the check ran to its end
 * @throws An interrupt
 */
export async function runCheckEntry(
  project: Project,
  options: CheckOptions,
  recorder?: RunRecorder
): Promise<{ check: CheckReport | undefined; checked: GateEntry }> {
  let check: CheckReport | undefined;
  const checked = await timed(
    'check',
    async () => {
      check = undefined;
      check = await runCheck(project, options);
      if (check.pass) {
        const stood = stoodCount(check);
        const detail = `${check.steps.length} step(s)${stood === 0 ? '' : `, ${stood} stood`}`;
        return { pass: true, detail };
      }
      return check.failed.length === 0
        ? {
            pass: false,
            detail: `inconclusive: ${check.inconclusive.join(', ')}`,
            blocked: 'inconclusive',
          }
        : { pass: false, detail: `failed: ${check.failed.join(', ')}` };
    },
    {
      project,
      workspace: options.held,
      recorder,
      // The report of the second run replaces the first one's, which is shown here.
      setAside: () => {
        for (const line of check === undefined ? [] : renderCheck(check)) info(line);
        return Promise.resolve(undefined);
      },
    }
  );
  return { check, checked };
}

/** A check that passed, for a further stretch of the same run on the same commit. */
export interface PassedCheck {
  check: CheckReport;
  checked: GateEntry;
}

/**
 * Runs the check and, beside it, component deployment, the build and
 * `entries` ({@link buildAndRun}). The check's lines are held back and
 * written as one block when it ends, apart from those of the build and the
 * lanes. A red check stops no lane; what interrupted it is thrown once the
 * build and the entries at work have ended.
 *
 * @param project - The project
 * @param entries - The declared entries to run, in order
 * @param context - The held workspace, what the run records, and the check
 *   that passed in an earlier stretch of the run, which is not repeated
 * @param dir - The run's directory of outputs
 * @returns The check's report and entry, and the entries of {@link buildAndRun}
 * @throws The interrupt of the check, else what {@link buildAndRun} threw
 */
export async function checkAndRun(
  project: Project,
  entries: readonly Declared[],
  context: Omit<HeldContext, 'afterCheck'> & {
    recorder: RunRecorder;
    passedCheck?: PassedCheck | undefined;
  },
  dir: string
): Promise<{ check: CheckReport | undefined; checked: GateEntry; entries: GateEntry[] }> {
  const { workspace, waitMs, recorder, passedCheck, fresh } = context;
  const checking =
    passedCheck === undefined
      ? logWhole(() => runCheckEntry(project, { held: workspace, waitMs, fresh }, recorder))
      : recorder.complete(passedCheck.checked).then(() => passedCheck);
  let ended = false;
  const settled = checking.then(
    ({ checked }) => {
      ended = true;
      return checked;
    },
    () => {
      ended = true;
      return undefined;
    }
  );
  const afterCheck = (who: string): Promise<GateEntry | undefined> => {
    if (!ended) info(`Gate: ${who} held until the check has ended.`);
    return settled;
  };
  const [checked, ran] = await Promise.allSettled([
    checking,
    buildAndRun(project, entries, { ...context, afterCheck }, dir),
  ]);
  if (checked.status === 'rejected') throw checked.reason;
  if (ran.status === 'rejected') throw ran.reason;
  return { ...checked.value, entries: ran.value };
}
