// SPDX-License-Identifier: EUPL-1.2
/**
 * Running the entries of a gate in a held workspace: the check, and beside
 * it component deployment and the build, then the declared entries, every
 * one timed, watched and recorded as it ends. The check only reads the
 * engine source, which neither the build nor a lane changes, so it runs
 * while they do; a control, which changes the engine, and a quiet entry,
 * which measures a host at rest, start once the check has ended. The lanes, stress runs and native test
 * entries run as one block (`gateQueue.ts`), the negative controls as the
 * next (`gateWorkers.ts`), each in further workspaces too when some are
 * free, and the smoke starts in turn after them. A block ends only when
 * every entry of it has ended in every workspace, so no control compiles
 * beside a lane.
 *
 * In a full gate a red check, lane, stress run or native test entry keeps the
 * controls from starting ({@link controlsStopped}): the commit does not land,
 * so what they would prove is proven by the gate of the next one. The other
 * entries of the block still run, so one gate names every red of its lanes.
 *
 * An entry that throws is red, unless what it threw says nothing about the
 * commit: a lock that did not come free, an engine that changed, a workspace
 * that could not be set up, or a volume with too little free space, which is
 * read before every entry so that nothing is started, and no control is
 * applied, on a disk about to fill up. Such an entry is `blocked`.
 */
import { join } from 'node:path';

import { build } from '../engine/build.js';
import { readHostConfig } from '../engine/hostLocks.js';
import type { Workspace } from '../engine/workspace.js';
import { captureWorktree } from '../git/capture.js';
import { ExitCode, FireForgeError, invariant, toError } from '../kernel/errors.js';
import { ensureDir, move, remove } from '../kernel/fs.js';
import { COMMAND_WAIT_MS, tallyingWaits } from '../kernel/lock.js';
import { info, logWhole, step } from '../kernel/log.js';
import { isShuttingDown } from '../kernel/signals.js';
import { inTurns } from '../kernel/turns.js';
import { deployComponents } from '../mode/workspace.js';
import type { HostPaths, Project } from '../project/project.js';
import type { ControlSession } from '../test/control.js';
import type { ChunkWorkspacePool } from '../test/run.js';
import { writeResults } from '../test/verdict.js';
import { type CheckReport, renderCheck, runCheck } from './check.js';
import { diskLow } from './disk.js';
import { readGreens } from './gateBaselines.js';
import {
  type ControlWaveBatch,
  type Declared,
  type Judged,
  type RunContext,
} from './gateEntries.js';
import { cleanHead, requireConsumed, requireUnmoved } from './gateHead.js';
import type { PassRecorder } from './gatePasses.js';
import { runQueue } from './gateQueue.js';
import { isInterrupt, type SparePool, type SpareRun, withSparePool } from './gateSpares.js';
import { hasActiveFullGate } from './gateTurn.js';
import { type ControlRun, runControls } from './gateWorkers.js';
import { type LoadSample, type PeakLoad, sampleLoad } from './hostLoad.js';
import { decide, type Decided, HEADED_READERS, hostNotes, interrupted } from './hostWatch.js';
import { attributeLoad, hostLoad, renderLoad, watchPeakLoad } from './load.js';
import {
  type Blocked,
  type GateEntry,
  type GateLoad,
  recordedDurations,
  type RunRecorder,
} from './record.js';

/** Why a thrown error says nothing about the commit, from its code or the exit code of the failure. */
function blockedBy(error: unknown): Blocked | undefined {
  if (!(error instanceof FireForgeError)) return undefined;
  if (error.code === 'disk-low') return 'disk';
  if (error.code === 'workspace-setup-failed') return 'inconclusive';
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
 * host's floor, or undefined when the workspace and the checkout have room.
 *
 * @param project - The project, whose checkout holds the run's outputs
 * @param workspace - The workspace the run mutates, once it holds one
 */
export async function lowDisk(
  project: Project,
  workspace?: Workspace
): Promise<FireForgeError | undefined> {
  const { minFreeGb } = await readHostConfig(project.host);
  return diskLow([workspace?.engineDir ?? project.host.workspaces, project.root], minFreeGb);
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
  workspace: Workspace;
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
    const skipped: GateEntry = {
      id,
      status: 'skipped',
      detail: `not started: ${halted}`,
      durationMs: 0,
    };
    await recorder?.complete(skipped);
    return skipped;
  }
  const startedAt = Date.now();
  const startLoad = sampleLoad();
  step(`Gate: ${id}`);
  await recorder?.begin(id, workspace.name);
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
        headed === true ? HEADED_READERS : undefined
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
  if (outcome.provisional !== true) await recorder?.complete(entry);
  return entry;
}

/**
 * What ends the file beside an entry's output directory that keeps the
 * output cut from the lines held while entries run side by side: a second
 * run moves that directory aside, and the file holds both.
 */
const PRINTED_FILE = 'printed.log';

/** A lane, a stress run or a native test entry: what runs from one queue in several workspaces. */
const isQueued = (entry: Declared | undefined): boolean =>
  entry !== undefined && /^(?:lane|stress|gtest):/.test(entry.id);

/** A negative control: what runs as one block after the queue. */
const isControl = (entry: Declared | undefined): boolean =>
  entry?.id.startsWith('control:') === true;

/**
 * What an entry that ran in another workspace counts for: a run says
 * something about the commit only when it tested the engine tree the gate's
 * own workspace holds after its build. Any other run is blocked, never a pass.
 */
function judgedIn(
  entry: Declared,
  judged: Judged,
  at: { own: Workspace; where: Workspace; reference: string }
): Judged {
  const { own, where, reference } = at;
  if (where === own || !isQueued(entry) || (reference !== '' && judged.tree === reference)) {
    return judged;
  }
  return {
    pass: false,
    detail: `the engine of workspace "${where.name}" was not the gate's own when ${entry.id} ran in it, so the run says nothing about the commit`,
    blocked: 'inconclusive',
  };
}

/** Fails a gate that ends without a result for an entry it owed: nothing may drop one unseen. */
function requireResults(entries: readonly Declared[], results: readonly GateEntry[]): void {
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

/** Deploys components in patch mode (source mode already deployed on lease) and builds the held workspace. */
function buildEntry(
  project: Project,
  context: Pick<RunContext, 'workspace' | 'waitMs' | 'recorder'>
): Promise<GateEntry> {
  const { workspace, waitMs, recorder } = context;
  return timed(
    'build',
    async () => {
      if (project.mode === 'patches') await deployComponents(workspace, { waitMs });
      const result = await build(workspace, { ui: project.config.gate?.build !== 'full', waitMs });
      return { pass: true, detail: `${result.kind} build` };
    },
    { project, workspace, recorder }
  );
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
  waveBatch?: ControlWaveBatch,
  chunkWorkspaces?: ChunkWorkspacePool
) => Promise<GateEntry> {
  const { workspace, recorder } = context;
  const turns = { validator: inTurns(), ports: inTurns() };
  return async (entry, session, where = workspace, waveBatch, chunkWorkspaces) => {
    const artifacts = entry.id.replace(':', '-');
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
        const spare = where === workspace ? {} : { reference };
        const judged = await entry.run(
          {
            ...context,
            workspace: where,
            session,
            turns,
            peakLoad,
            waveBatch,
            ...(chunkWorkspaces === undefined ? {} : { chunkWorkspaces }),
            ...spare,
          },
          output
        );
        return judgedIn(entry, judged, { own: workspace, where, reference });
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

/**
 * Wraps a run record so passes are persisted and shared only when the checkout
 * is still at `commit`, checking ref watches at every entry boundary.
 */
export function createGateRecorder(params: {
  project: Project;
  commit: string;
  partial: boolean;
  opened: RunRecorder;
  passes: PassRecorder;
  watch?: { check(): Promise<string | undefined> } | undefined;
}): RunRecorder {
  const { project, commit, partial, opened, passes, watch } = params;
  const stillAtCommit = async (): Promise<boolean> =>
    (await cleanHead(project).catch(() => undefined))?.commit === commit;
  return {
    begin: (id, workspace) => opened.begin(id, workspace),
    complete: async (entry) => {
      const stands = entry.status !== 'pass' || (await stillAtCommit());
      await opened.complete(stands ? entry : { ...entry, status: 'skipped' });
      if (stands && !partial) await passes.record(entry);
      await watch?.check();
    },
    completeMany: async (batch) => {
      if (batch.length === 0) return;
      const stands = !batch.some((entry) => entry.status === 'pass') || (await stillAtCommit());
      const next = batch.map((entry) =>
        entry.status !== 'pass' || stands ? entry : { ...entry, status: 'skipped' as const }
      );
      await (opened.completeMany?.(next) ??
        Promise.all(next.map((entry) => opened.complete(entry))));
      if (stands && !partial) {
        for (const entry of batch) await passes.record(entry);
      }
      await watch?.check();
    },
    interrupted: (id, load) => opened.interrupted(id, load),
    close: () => opened.close(),
    halted: async () => watch?.check(),
  };
}

/** Builds the callbacks of `runControls` inside `buildAndRun` that go through the recorder. */
function controlPersistence(
  dir: string,
  recorder: RunRecorder | undefined
): Pick<ControlRun, 'commitWave' | 'amend' | 'halted'> {
  return {
    halted: async () => recorder?.halted?.(),
    commitWave: async (completedEntries) => {
      if (completedEntries.length === 0) return;
      if (recorder?.completeMany !== undefined) {
        await recorder.completeMany(completedEntries);
      } else {
        for (const completed of completedEntries) await recorder?.complete(completed);
      }
    },
    amend: async (amended) => {
      if (amended.artifacts !== undefined) {
        await writeResults(join(dir, amended.artifacts, 'results.json'), {
          schemaVersion: 1,
          verdict: 'fail',
          pass: false,
          control: 'inconclusive',
          why: amended.detail,
        }).catch(() => undefined);
      }
      await recorder?.complete(amended);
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
 * are: the check threw, which ends the gate without a result, an entry that
 * ended before them is red for the commit, or the recorder says the run
 * halted. One that could
 * not run or judge (`blocked`) says nothing about the commit. A feedback run
 * always runs what it named.
 */
async function controlsStopped(
  context: Pick<RunContext, 'source' | 'afterCheck' | 'recorder'>,
  results: readonly GateEntry[]
): Promise<string | undefined> {
  const checked = await context.afterCheck?.('the controls');
  if (context.source !== 'gate') return undefined;
  if (context.afterCheck !== undefined && checked === undefined) {
    return 'not started: the check could not run';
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

/** How many spares to hoist across lanes and controls, or 0 when hoisting is not needed. */
function hoistedSparesCount(
  project: Project,
  entries: readonly Declared[],
  reuse: ReadonlyMap<string, GateEntry> | undefined,
  buildPassed: boolean,
  browserSlots?: number
): number {
  if (!buildPassed) return 0;
  const gateConfig = project.config.gate;
  const queuedOwed = entries.filter((entry) => isQueued(entry) && reuse?.has(entry.id) !== true);
  const perWorkspace = Math.max(1, gateConfig?.browsers ?? 1);
  const queuedDemand = queuedOwed.reduce((sum, entry) => {
    const spread =
      browserSlots === undefined
        ? (entry.spreadBrowsers ?? 1)
        : Math.min(entry.spreadBrowsers ?? 1, browserSlots);
    return sum + Math.max(1, Math.ceil(spread / perWorkspace));
  }, 0);
  const controlsOwed = entries.filter(
    (entry) => isControl(entry) && reuse?.has(entry.id) !== true
  ).length;
  const lanesSpares =
    queuedDemand > 0 && !(gateConfig?.build === 'full' && project.mode === 'source')
      ? Math.max(0, Math.min(gateConfig?.laneWorkers ?? 1, queuedDemand) - 1)
      : 0;
  const controlsSpares =
    controlsOwed > 0 ? Math.max(0, Math.min(gateConfig?.controlWorkers ?? 2, controlsOwed) - 1) : 0;
  return lanesSpares > 0 && controlsSpares > 0 ? Math.max(lanesSpares, controlsSpares) : 0;
}

/**
 * Builds the workspace and runs the declared entries of a gate or feedback
 * run. Any entry in `context.reuse` is taken as it stands; after a red build
 * the rest is skipped, and in a full gate so are the controls after any red.
 */
export async function buildAndRun(
  project: Project,
  entries: readonly Declared[],
  context: Omit<RunContext, 'session' | 'turns'>,
  dir: string
): Promise<GateEntry[]> {
  const { workspace, reuse } = context;
  const built = await buildEntry(project, context);
  const results = [built];
  const reference = built.status === 'pass' ? await captureWorktree(workspace.engineDir) : '';
  const runEntry = makeEntryRunner(project, context, dir, reference);
  const fullGateActive = context.source === 'feedback' && (await hasActiveFullGate(project));
  const spares = sparesFor(project, context, reference, fullGateActive);
  const persistence = controlPersistence(dir, context.recorder);
  const runBlock = async (
    index: number,
    kind: (entry: Declared | undefined) => boolean,
    run: (owed: Declared[]) => Promise<Map<string, GateEntry>>
  ): Promise<number> => {
    let end = index;
    while (kind(entries[end])) end += 1;
    const block = entries.slice(index, end);
    const ran = await run(block.filter((entry) => reuse?.has(entry.id) !== true));
    for (const entry of block) {
      const result = reuse?.get(entry.id) ?? ran.get(entry.id);
      if (result !== undefined) results.push(result);
    }
    return end - 1;
  };
  const runAll = async (pool?: SparePool): Promise<void> => {
    const phaseSpares: SpareRun = pool === undefined ? spares : { ...spares, pool };
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry === undefined) continue;
      if (built.status === 'pass' && isQueued(entry)) {
        index = await runBlock(index, isQueued, async (owed) =>
          runQueue(owed, {
            ...phaseSpares,
            workspace,
            durations: await recordedDurations(project).catch(() => undefined),
            run: (queued, where, chunkWorkspaces) =>
              runEntry(queued, undefined, where, undefined, chunkWorkspaces),
            keptAt: (queued) => join(dir, `${queued.id.replace(':', '-')}.${PRINTED_FILE}`),
          })
        );
        continue;
      }
      if (built.status === 'pass' && isControl(entry)) {
        const stopped = await controlsStopped(context, results);
        if (stopped !== undefined) {
          index = await runBlock(index, isControl, (owed) => {
            if (owed.length > 0) info(`Gate: the controls are ${stopped}.`);
            return Promise.resolve(new Map(owed.map(({ id }) => [id, notStarted(id, stopped)])));
          });
          continue;
        }
        const reused = reuse === undefined ? undefined : new Set(reuse.keys());
        index = await runBlock(index, isControl, async (owed) => {
          const controlSpares = Math.max(
            0,
            Math.min(project.config.gate?.controlWorkers ?? 2, owed.length) - 1
          );
          if (pool !== undefined) await pool.trimTo(controlSpares);
          return runControls(owed, {
            ...phaseSpares,
            workspace,
            greens:
              context.source === 'gate'
                ? await readGreens(dir, results, reused === undefined ? {} : { reused })
                : [],
            run: (control, where, session, waveBatch) =>
              runEntry(control, session, where, waveBatch),
            ...persistence,
          });
        });
        continue;
      }
      const reused = reuse?.get(entry.id);
      if (reused !== undefined) {
        results.push(reused);
        continue;
      }
      if (built.status !== 'pass') {
        const detail =
          built.status === 'skipped'
            ? built.detail
            : built.blocked === undefined
              ? 'the build failed'
              : 'the build could not run';
        results.push(notStarted(entry.id, detail));
        continue;
      }
      results.push(await runEntry(entry, undefined));
    }
  };
  const host = (project as { host?: typeof project.host }).host;
  const browserSlots =
    host === undefined
      ? undefined
      : (await readHostConfig(host).catch(() => undefined))?.browserSlots;
  const hoisted = hoistedSparesCount(
    project,
    entries,
    reuse,
    built.status === 'pass',
    browserSlots
  );
  if (hoisted > 0) await withSparePool(spares, hoisted, 'lanes', runAll);
  else await runAll();
  requireResults(entries, results);
  return results;
}

function checkEntry(check: CheckReport): GateEntry {
  // A check whose only steps that did not pass could not judge says nothing about the commit.
  const unjudged = !check.pass && check.failed.length === 0;
  const detail = unjudged
    ? `inconclusive: ${check.inconclusive.join(', ')}`
    : `failed: ${check.failed.join(', ')}`;
  return {
    id: 'check',
    status: check.pass ? 'pass' : 'fail',
    detail: check.pass ? `${check.steps.length} step(s)` : detail,
    ...(unjudged ? { blocked: 'inconclusive' as const } : {}),
    durationMs: check.durationMs,
    ranAt: new Date().toISOString(),
  };
}

/**
 * Shows the report of a check that runs once more, since the report of the
 * second run replaces it.
 *
 * @param first - The first run's report
 */
export const showFirstCheck = (first: CheckReport): Promise<void> => {
  for (const line of renderCheck(first)) info(line);
  return Promise.resolve();
};

/**
 * The entry of a check that {@link decide} ran, with the time of both runs
 * when there were two.
 *
 * @param decided - From {@link decide}
 * @param startedAt - When the first run started
 */
export function decidedCheck(decided: Decided<CheckReport>, startedAt: number): GateEntry {
  return {
    ...checkEntry(decided.result),
    ...(decided.first === undefined ? {} : { durationMs: Date.now() - startedAt }),
    ...hostNotes(decided, (ran) => checkEntry(ran).detail),
  };
}

/**
 * Attaches what the host was doing to an entry that did not pass.
 *
 * @param entry - The entry of the check
 * @param startLoad - The load sample from when the entry started
 * @param host - The host locations
 * @returns The same entry
 */
export async function withLoadNote(
  entry: GateEntry,
  startLoad: LoadSample | undefined,
  host: HostPaths
): Promise<GateEntry> {
  if (entry.status === 'pass') return entry;
  const load = await attributeLoad(startLoad, hostLoad(host));
  if (load !== undefined) entry.load = load;
  return entry;
}

/**
 * Runs the check in the held workspace and records its entry. On a volume
 * with too little free space the check is not started and its entry is
 * blocked; once the recorder says the run halted, it is skipped.
 *
 * @param project - The project
 * @param workspace - The held workspace
 * @param waitMs - How long the check waits for a lock
 * @param recorder - Where the run records its progress
 * @returns The entry, and the report when the check ran
 */
async function checkInRun(
  project: Project,
  workspace: Workspace,
  waitMs: number | undefined,
  recorder: RunRecorder
): Promise<{ check: CheckReport | undefined; checked: GateEntry }> {
  const halted = await recorder.halted?.();
  if (halted !== undefined) {
    const skipped = notStarted('check', `not started: ${halted}`);
    await recorder.complete(skipped);
    return { check: undefined, checked: skipped };
  }
  step('Gate: check');
  await recorder.begin('check');
  const startedAt = Date.now();
  const startLoad = sampleLoad();
  const low = await lowDisk(project, workspace);
  if (low !== undefined) {
    const load = await attributeLoad(startLoad, hostLoad(project.host));
    const checked = finish(
      'check',
      undefined,
      startedAt,
      { pass: false, detail: low.message, blocked: 'disk' },
      { hint: low.hint, load }
    );
    await recorder.complete(checked);
    return { check: undefined, checked };
  }
  let decided: Decided<CheckReport>;
  try {
    decided = await decide(
      'check',
      () => runCheck(project, { held: workspace, waitMs }),
      (ran) => !ran.pass,
      showFirstCheck
    );
  } catch (error: unknown) {
    if (isInterrupt(error)) await noteInterrupt('check', project.host, startLoad, recorder);
    throw error;
  }
  const check = decided.result;
  const checked = await withLoadNote(decidedCheck(decided, startedAt), startLoad, project.host);
  await recorder.complete(checked);
  return { check, checked };
}

/**
 * Runs the check and, beside it, component deployment, the build and
 * `entries` ({@link buildAndRun}). The check's lines are held back and
 * written as one block when it ends, apart from those of the build and the
 * lanes. A red check stops no lane; a
 * check that throws (it could not run, or an interrupt) is thrown once the
 * build and the entries at work have ended.
 *
 * @param project - The project
 * @param entries - The declared entries to run, in order
 * @param context - The held workspace and what the run records
 * @param dir - The run's directory of outputs
 * @returns The check's report and entry, and the entries of {@link buildAndRun}
 * @throws What the check threw, else what {@link buildAndRun} threw
 */
export async function checkAndRun(
  project: Project,
  entries: readonly Declared[],
  context: Omit<RunContext, 'session' | 'turns' | 'afterCheck'> & { recorder: RunRecorder },
  dir: string
): Promise<{ check: CheckReport | undefined; checked: GateEntry; entries: GateEntry[] }> {
  const { workspace, waitMs, recorder } = context;
  const checking = logWhole(() => checkInRun(project, workspace, waitMs, recorder));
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
