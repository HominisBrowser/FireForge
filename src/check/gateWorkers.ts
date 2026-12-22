// SPDX-License-Identifier: EUPL-1.2
/**
 * Running the negative controls of a gate, in the workspace the gate holds
 * and in further built workspaces of the pool that are free.
 *
 * Each workspace is a worker with a session of its own: it runs the
 * unmutated tests of its controls before its first mutation, then applies,
 * builds, tests and restores one control after another, and builds its
 * restored engine once at the end. The gate's own workspace is one worker,
 * and each spare workspace that is free and can be made ready is another
 * (`gateSpares.ts`), so a gate that finds no second workspace free runs its
 * controls in turn.
 *
 * The controls are dealt to the workers before the first runs, so each
 * worker knows whose unmutated tests to run while its build is still the
 * engine's. The controls that run the same tests are dealt together, so the
 * unmutated tests of a test file run once in a worker and not once in each.
 * A worker takes first the groups whose test file a lane of the same gate
 * passed in its own workspace (`gateBaselines.ts`), preserving locality; any
 * remaining groups can also adopt a passing lane baseline from another
 * workspace of the same gate invocation when both hold the exact same verified
 * engine tree. The remaining groups go, the largest first, to the worker with
 * the least. A worker that has run its share takes the last group not yet
 * started from the worker with the most such groups; a group is only ever
 * taken whole, so a group that a worker has started stays with it and its
 * unmutated tests do not run again in another workspace.
 *
 * Compiles stay one at a time through the host's build slot and windows
 * through the display lock, as for controls run in turn. While more than one
 * worker runs, the output of each control is held back and printed whole
 * when the control ends.
 *
 * With `gate.controlOverlay` on, a control whose mutation travels over a
 * clone of the built application changes nothing in its workspace, so a
 * worker has up to `gate.browsers` of its controls at work at once
 * (`runBeside`). What changes the engine or the build (a control that takes
 * the engine, and the second run of one a clone did not read as caught)
 * waits until the worker has nothing else at work and nothing left to start,
 * and then runs in turn as above: a clone links into the engine source, so
 * no clone may be at work while the engine holds a mutation.
 */
import type { Workspace } from '../engine/workspace.js';
import { captureWorktree } from '../git/capture.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { captureWait } from '../kernel/lock.js';
import { info, logWhole, verbose, warn } from '../kernel/log.js';
import type { InTurn } from '../kernel/turns.js';
import {
  adoptBaselines,
  type ControlSession,
  controlSession,
  type GreenRun,
  proveBaselines,
  settleControls,
} from '../test/control.js';
import {
  type ControlRun as RecordedControlRun,
  type ControlRunInput,
  recordControlRuns,
} from '../test/controlRecord.js';
import { reapLeftovers } from '../test/host.js';
import type { TestPlan } from '../test/plan.js';
import { planKey } from '../test/run.js';
import type { ControlWaveBatch, Declared } from './gateEntries.js';
import { isInterrupt, type SpareRun, withSpares } from './gateSpares.js';
import type { GateEntry } from './record.js';

/** What {@link runControls} needs from the run it is part of. */
export interface ControlRun extends SpareRun {
  /** The workspace the gate holds. */
  workspace: Workspace;
  /** What the lanes of this gate passed; empty for a run that takes no baseline from them. */
  greens: readonly GreenRun[];
  /** Runs one control in a workspace and gives its entry. It throws only an interrupt. */
  run: (
    entry: Declared,
    workspace: Workspace,
    session: ControlSession,
    waveBatch?: ControlWaveBatch
  ) => Promise<GateEntry>;
  /** Why the run starts nothing further, or undefined while it does. */
  halted?: () => Promise<string | undefined>;
  /** Commits provisional passing entries of a verified overlay wave as one batch. */
  commitWave?: (entries: readonly GateEntry[]) => Promise<void>;
  /** Persists a rewritten control entry when post-wave verification invalidates an earlier pass. */
  amend?: (entry: GateEntry) => Promise<void>;
}

/** One workspace the controls run in. */
interface Worker {
  workspace: Workspace;
  session: ControlSession;
  /**
   * The groups it has not started, in the order their first control was
   * declared; the controls of a group run the same tests. Another worker may
   * take a group from here whole.
   */
  groups: Declared[][];
  /** The group it works through, in the order declared; it stays with the worker. */
  current: Declared[];
  /** The control it ran last. */
  last?: GateEntry;
}

/** A worker of a workspace, with nothing dealt to it. */
const newWorker = (workspace: Workspace, session: ControlSession): Worker => ({
  workspace,
  session,
  groups: [],
  current: [],
});

/** The controls that run the same tests, and the worker a lane's result makes them belong to. */
interface Group {
  controls: Declared[];
  /** Plans the tests of the group in a workspace; absent when no control of it could be planned. */
  plan?: NonNullable<Declared['plan']>;
  /** The plan in the gate's own workspace. */
  own?: TestPlan;
  /** The worker in whose workspace a lane passed the group's tests. */
  worker?: Worker;
}

/**
 * Takes the result of a lane as the baseline of the groups whose tests it
 * passed. First matches same-workspace lanes (preserving locality), then
 * matches remaining groups against any passing lane of the same gate whose
 * engine tree equals the worker's own so workers stay balanced without
 * repeating unmutated baseline runs.
 *
 * @throws An interrupt
 */
async function adopt(
  groups: readonly Group[],
  workers: readonly Worker[],
  options: ControlRun
): Promise<void> {
  const [own] = workers;
  const adoptIn = async (
    worker: Worker,
    open: readonly Group[],
    crossWorkspace: boolean
  ): Promise<void> => {
    if (open.length === 0) return;
    try {
      const plans = await Promise.all(
        open.map(async (group) => (worker === own ? group.own : group.plan?.(worker.workspace)))
      );
      const known = plans.flatMap((plan) => (plan === undefined ? [] : [plan]));
      const taken = new Set(
        await adoptBaselines(worker.workspace, worker.session, known, options.greens, {
          crossWorkspace,
        })
      );
      for (const [index, group] of open.entries()) {
        const plan = plans[index];
        if (plan !== undefined && taken.has(plan)) group.worker = worker;
      }
    } catch (error: unknown) {
      if (isInterrupt(error)) throw error;
      verbose(
        `No lane result was taken as a baseline in workspace "${worker.workspace.name}": ${toError(error).message}`
      );
    }
  };
  // Pass 1: same-workspace lanes keep groups local to the workspace that ran them.
  for (const worker of workers) {
    const here = worker.workspace.engineDir;
    if (!options.greens.some((green) => green.engineDir === here)) continue;
    const open = groups.filter((group) => group.worker === undefined && group.own !== undefined);
    await adoptIn(worker, open, false);
  }
  // Pass 2: cross-workspace lanes in the same gate (identical verified engineTree) avoid redundant baselines.
  if (options.greens.length > 0) {
    const remaining = groups
      .filter((group) => group.worker === undefined && group.own !== undefined)
      .sort((a, b) => b.controls.length - a.controls.length);
    if (remaining.length > 0) {
      const assigned = new Map<Worker, Group[]>(workers.map((worker) => [worker, []]));
      const load = (worker: Worker): number =>
        groups
          .filter((group) => group.worker === worker)
          .reduce((sum, group) => sum + group.controls.length, 0) +
        (assigned.get(worker) ?? []).reduce((sum, group) => sum + group.controls.length, 0);
      for (const group of remaining) {
        const least = workers.reduce((a, b) => (load(b) < load(a) ? b : a));
        assigned.get(least)?.push(group);
      }
      await Promise.all(workers.map((worker) => adoptIn(worker, assigned.get(worker) ?? [], true)));
    }
  }
  // Pre-populate cross-workspace lane baselines in every worker's session so stolen groups keep them.
  if (workers.length > 1 && options.greens.length > 0) {
    await Promise.all(
      workers.map(async (worker) => {
        const others = groups.filter((group) => group.worker !== worker && group.own !== undefined);
        if (others.length === 0) return;
        try {
          const plans = await Promise.all(
            others.map(async (group) =>
              worker === own ? group.own : group.plan?.(worker.workspace)
            )
          );
          const known = plans.flatMap((plan) => (plan === undefined ? [] : [plan]));
          await adoptBaselines(worker.workspace, worker.session, known, options.greens, {
            crossWorkspace: true,
          });
        } catch (error: unknown) {
          if (isInterrupt(error)) throw error;
          verbose(
            `Cross-workspace lane baselines were not pre-populated in workspace "${worker.workspace.name}": ${toError(error).message}`
          );
        }
      })
    );
  }
}

/**
 * Takes the lanes' results as baselines (same-workspace first for locality,
 * then cross-workspace across the same gate invocation where verified engine
 * trees match) and deals the controls to the workers by test file: controls
 * with the same plan go to the same worker. A worker first gets the groups
 * whose baseline it holds, then each remaining group, the largest first, goes
 * to the worker with the smallest share. A worker's groups keep the order of
 * their first control, and a group the order its controls were declared in.
 *
 * @throws An interrupt
 */
async function deal(
  controls: readonly Declared[],
  workers: readonly Worker[],
  options: ControlRun,
  mayGrow = false
): Promise<Group[]> {
  const [own] = workers;
  if (own === undefined) return [];
  const lanes = options.greens.length > 0;
  if (workers.length === 1 && !lanes && !mayGrow) {
    own.groups = [[...controls]];
    return [];
  }
  const planned = await Promise.all(
    controls.map(async (control) => ({
      control,
      // A control whose plan cannot be made is dealt alone and plans for itself when it runs.
      plan: await control.plan?.(own.workspace).catch((error: unknown) => {
        if (isInterrupt(error)) throw error;
        return undefined;
      }),
    }))
  );
  const groups = new Map<string, Group>();
  for (const { control, plan } of planned) {
    const key = plan === undefined ? `control:${control.id}` : planKey(plan);
    const group = groups.get(key) ?? { controls: [] };
    group.controls.push(control);
    if (plan !== undefined && control.plan !== undefined && group.own === undefined) {
      group.own = plan;
      group.plan = control.plan;
    }
    groups.set(key, group);
  }
  if (lanes) await adopt([...groups.values()], workers, options);
  const adopted = [...groups.values()].filter((group) => group.worker !== undefined);
  const count = adopted.reduce((sum, group) => sum + group.controls.length, 0);
  if (count > 0) {
    info(
      `Gate: ${count} control(s) take the result of a lane of this gate as their baseline: the lane passed their test file on the same engine tree.`
    );
  }
  const size = (worker: Worker): number =>
    worker.groups.reduce((sum, group) => sum + group.length, 0);
  for (const group of adopted) group.worker?.groups.push(group.controls);
  // The largest group first; groups of one size stay in the order they were first declared.
  const rest = [...groups.values()]
    .filter((group) => group.worker === undefined)
    .sort((a, b) => b.controls.length - a.controls.length);
  for (const group of rest) {
    const least = workers.reduce((a, b) => (size(b) < size(a) ? b : a));
    least.groups.push(group.controls);
  }
  const position = new Map(controls.map((control, index) => [control.id, index]));
  const first = (group: Declared[]): number => position.get(group[0]?.id ?? '') ?? 0;
  for (const worker of workers) worker.groups.sort((a, b) => first(a) - first(b));
  return [...groups.values()];
}

/**
 * The group a worker that has none left takes: the last one not yet started
 * of the worker with the most of them, whole.
 */
function steal(workers: readonly Worker[]): Declared[] | undefined {
  const richest = workers.reduce((a, b) => (b.groups.length > a.groups.length ? b : a));
  return richest.groups.pop();
}

/**
 * Runs the unmutated tests of a worker's controls before its first mutation,
 * so no control needs the engine rebuilt between two mutations to get its
 * baseline. A failure here only means each control runs its own baseline.
 */
async function prove(worker: Worker, options: ControlRun): Promise<void> {
  const planners = [worker.current, ...worker.groups]
    .flat()
    .flatMap((entry) => (entry.plan === undefined ? [] : [entry.plan]));
  // Like an entry, it starts no test on a volume with too little free space.
  if (planners.length < 2 || !(await options.hasRoom(worker.workspace))) return;
  try {
    const plans = await Promise.all(planners.map((plan) => plan(worker.workspace)));
    const { waitMs } = options;
    await proveBaselines(
      worker.workspace,
      plans,
      worker.session,
      waitMs === undefined ? {} : { waitMs },
      options.halted
    );
  } catch (error: unknown) {
    // An interrupt ends the gate: no control is applied after it.
    if (isInterrupt(error)) throw error;
    verbose(`The tests of the controls were not run first: ${toError(error).message}`);
  }
}

/** Builds the restored engine a worker's controls left owed, and says so on its last control when that build failed. */
async function settle(worker: Worker, options: ControlRun): Promise<void> {
  const { waitMs } = options;
  const settled = await settleControls(
    worker.workspace,
    worker.session,
    waitMs === undefined ? {} : { waitMs }
  );
  if (settled !== 'failed' || worker.last === undefined) return;
  const where =
    worker.workspace === options.workspace
      ? 'the workspace'
      : `workspace "${worker.workspace.name}"`;
  worker.last.detail = `${worker.last.detail}; the build of the restored engine failed, so ${where} needs "fireforge build"`;
}

/** The next control of a worker: of its group, of its next group, or of a group taken from another worker. */
function nextControl(worker: Worker, workers: readonly Worker[]): Declared | undefined {
  for (;;) {
    const entry = worker.current.shift();
    if (entry !== undefined) return entry;
    const group = worker.groups.shift() ?? steal(workers);
    if (group === undefined) return undefined;
    worker.current = group;
  }
}

/** What the workers of one run share while their controls run. */
interface Shared {
  workers: readonly Worker[];
  options: ControlRun;
  done: Map<string, GateEntry>;
  /** Holds the output of a body back and prints it whole when the body ends. */
  whole: InTurn;
  /** The most controls a worker has at work at once. */
  browsers: number;
  /** Set once an interrupt ended a control: nothing is started after it. */
  halt: { stopped: boolean; error?: unknown };
  /** Statically engine-mutating controls grouped by test plan, drained across all workers after each worker's overlay wave. */
  engineGroups: Declared[][];
}

/** Engine work a control of a worker waits with: run when its turn comes, or given up on an interrupt. */
interface Parked {
  id: string;
  run: () => Promise<void>;
  cancel: (error: unknown) => void;
}

/** Rewrites provisional overlay-wave entries as inconclusive when post-wave tree verification fails or is interrupted. */
async function rejectOverlayWave(
  worker: Worker,
  shared: Shared,
  waveIds: readonly string[],
  reason: string
): Promise<void> {
  const { options, done } = shared;
  for (const id of waveIds) {
    const previous = done.get(id);
    if (previous === undefined || previous.status !== 'pass') continue;
    const rewritten: GateEntry = {
      ...previous,
      status: 'fail',
      blocked: 'inconclusive',
      control: 'inconclusive',
      detail: `inconclusive: ${reason}`,
    };
    done.set(id, rewritten);
    await options.amend?.(rewritten);
  }
  worker.session.engineTree = undefined;
  worker.session.buildFreshFor = undefined;
  worker.session.buildIdentity = undefined;
  worker.session.green.clear();
}

interface DeferredRecord {
  input: ControlRunInput;
  onRecorded?: (run: RecordedControlRun) => void;
}

/** Persists queued overlay control records and provisional gate passes in one verified batch. */
async function commitOverlayWave(
  shared: Shared,
  pendingRecords: readonly DeferredRecord[],
  provisionalIds: ReadonlySet<string>
): Promise<void> {
  const { options, done } = shared;
  if (pendingRecords.length > 0) {
    const recorded = await recordControlRuns(
      options.project,
      pendingRecords.map((item) => item.input)
    );
    for (let i = 0; i < recorded.length; i += 1) {
      const run = recorded[i];
      if (run !== undefined) pendingRecords[i]?.onRecorded?.(run);
    }
  }
  const verifiedEntries = [...provisionalIds]
    .map((id) => done.get(id))
    .filter((entry): entry is GateEntry => entry !== undefined);
  if (verifiedEntries.length > 0) await options.commitWave?.(verifiedEntries);
}

/** Verifies the worker's engine tree after an overlay wave, either committing pending passes or rejecting drifted/interrupted ones. */
async function verifyOverlayWave(
  worker: Worker,
  shared: Shared,
  wave: {
    ids: readonly string[];
    provisionalIds: ReadonlySet<string>;
    pendingRecords: DeferredRecord[];
    parked: Parked[];
    cancelParked: (error: FireForgeError) => Promise<readonly Parked[]>;
  }
): Promise<void> {
  const { options, done, halt } = shared;
  if (wave.ids.length === 0 || worker.session.engineTree === undefined) {
    if (!halt.stopped) await commitOverlayWave(shared, wave.pendingRecords, wave.provisionalIds);
    return;
  }
  const isStopped = (): boolean => halt.stopped;
  if (isStopped()) {
    wave.pendingRecords.length = 0;
    await rejectOverlayWave(
      worker,
      shared,
      wave.ids,
      'the overlay wave was interrupted before the engine tree was verified'
    );
    return;
  }
  const after = await captureWorktree(worker.workspace.engineDir).catch(() => undefined);
  if (isStopped()) {
    wave.pendingRecords.length = 0;
    await rejectOverlayWave(
      worker,
      shared,
      wave.ids,
      'the overlay wave was interrupted before the engine tree was verified'
    );
    return;
  }
  if (after === worker.session.engineTree) {
    await commitOverlayWave(shared, wave.pendingRecords, wave.provisionalIds);
    return;
  }
  wave.pendingRecords.length = 0;
  const reason = 'the engine changed while overlay controls ran';
  warn(
    `Gate: workspace "${worker.workspace.name}" engine tree changed during overlay controls; marking those overlay controls inconclusive.`
  );
  await rejectOverlayWave(worker, shared, wave.ids, reason);
  // Parked controls captured baselines against the drifted tree; cancel them as inconclusive instead of running.
  const driftError = new FireForgeError('inconclusive', reason, {
    exitCode: ExitCode.INCONCLUSIVE,
  });
  const cancelled = await wave.cancelParked(driftError);
  // Ensure parked controls caught by `timed()` also carry `control: 'inconclusive'` consistently.
  for (const turn of cancelled) {
    const entry = done.get(turn.id);
    if (entry !== undefined && entry.control === undefined) {
      const normalized: GateEntry = { ...entry, control: 'inconclusive' };
      done.set(turn.id, normalized);
      await options.amend?.(normalized);
    }
  }
}

/**
 * Runs a worker's controls with several at work at once. Each control gets
 * the session's turn for what changes the engine: asking for it parks the
 * control and frees its place for the next. Passing overlay controls remain
 * provisional until the worker verifies its engine tree at the end of the
 * wave, committing their local records and resumable passes in one batch.
 *
 * @throws The interrupt that ended a control
 */
async function runBeside(worker: Worker, shared: Shared): Promise<void> {
  const { workers, options, done, whole, browsers, halt } = shared;
  const parked: Parked[] = [];
  const waveIds: string[] = [];
  const provisionalIds = new Set<string>();
  const pendingRecords: DeferredRecord[] = [];
  const waveBatch: ControlWaveBatch = {
    deferRecord: (input, onRecorded) => {
      pendingRecords.push(onRecorded === undefined ? { input } : { input, onRecorded });
    },
    markProvisional: (id) => {
      provisionalIds.add(id);
    },
  };
  let driftError: FireForgeError | undefined;
  let atWork = 0;
  let notify: () => void = () => undefined;
  const changed = (): void => {
    notify();
  };
  const change = (): Promise<void> =>
    new Promise((resolve) => {
      notify = resolve;
    });
  const sessionFor = (id: string): ControlSession => {
    const turn: NonNullable<ControlSession['engineTurn']> = <T>(
      body: () => Promise<T>
    ): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const parkedWait = captureWait();
        parked.push({
          id,
          run: () => {
            parkedWait.record();
            return parkedWait.enter(body).then(resolve, reject);
          },
          cancel: reject,
        });
        atWork -= 1;
        changed();
      });
    return new Proxy(worker.session, {
      get: (target, prop, receiver): unknown =>
        prop === 'engineTurn' ? turn : Reflect.get(target, prop, receiver),
    });
  };
  const start = (entry: Declared): void => {
    atWork += 1;
    waveIds.push(entry.id);
    void whole(() => options.run(entry, worker.workspace, sessionFor(entry.id), waveBatch))
      .then(
        (result) => {
          done.set(entry.id, result);
          worker.last = result;
        },
        (error: unknown) => {
          if (driftError !== undefined && error === driftError) {
            const blocked: GateEntry = {
              id: entry.id,
              status: 'fail',
              blocked: 'inconclusive',
              control: 'inconclusive',
              detail: `inconclusive: ${driftError.message}`,
              durationMs: 0,
            };
            done.set(entry.id, blocked);
            worker.last = blocked;
            return;
          }
          halt.stopped = true;
          halt.error ??= error;
        }
      )
      .finally(() => {
        atWork -= 1;
        changed();
      });
  };
  for (;;) {
    while (!halt.stopped && atWork < browsers) {
      const entry = nextControl(worker, workers);
      if (entry === undefined) break;
      start(entry);
    }
    // With none at work, the loop above found no control left to start.
    if (atWork === 0) break;
    await change();
  }
  await verifyOverlayWave(worker, shared, {
    ids: waveIds,
    provisionalIds,
    pendingRecords,
    parked,
    cancelParked: async (error) => {
      driftError = error;
      const cancelled = parked.splice(0);
      for (const turn of cancelled) {
        atWork += 1;
        turn.cancel(error);
      }
      while (atWork > 0) await change();
      return cancelled;
    },
  });
  while (!halt.stopped) {
    const turn = parked.shift();
    if (turn === undefined) break;
    // The control goes on from here: it counts as at work again until it ends, and the next waits for that.
    atWork += 1;
    await turn.run();
    while (atWork > 0) await change();
  }
  // An interrupted gate changes no engine: the controls still parked end with it.
  for (const turn of parked.splice(0)) {
    atWork += 1;
    turn.cancel(halt.error);
  }
  while (atWork > 0) await change();
  if (halt.stopped) throw toError(halt.error);
  if (driftError === undefined) await drainEngineGroups(worker, shared);
  await whole(() => settle(worker, options));
}

/** Drains shared engine-only control groups on a worker after its overlay wave finishes. */
async function drainEngineGroups(worker: Worker, shared: Shared): Promise<void> {
  const { options, done, whole, halt } = shared;
  const isStopped = (): boolean => halt.stopped;
  const engineSession: ControlSession = new Proxy(worker.session, {
    get: (target, prop, receiver): unknown =>
      prop === 'forceEngine' ? true : Reflect.get(target, prop, receiver),
  });
  while (!isStopped()) {
    const group = shared.engineGroups.shift();
    if (group === undefined) break;
    for (const entry of group) {
      if (isStopped()) break;
      const result = await whole(() => options.run(entry, worker.workspace, engineSession));
      done.set(entry.id, result);
      worker.last = result;
    }
  }
  if (isStopped()) throw toError(halt.error);
}

/** Partitions statically engine-only controls into plan-grouped queues and adopts their lane baselines. */
async function partitionEngineControls(
  controls: readonly Declared[],
  own: Worker,
  workers: readonly Worker[],
  options: ControlRun
): Promise<{
  overlayControls: Declared[];
  engineGroups: Declared[][];
  adoptedPlans: Group[];
}> {
  const classified = await Promise.all(
    controls.map(async (entry) => ({
      entry,
      engineOnly: (await entry.engineOnly?.().catch(() => false)) === true,
    }))
  );
  const overlayControls = classified.filter((c) => !c.engineOnly).map((c) => c.entry);
  const engineOnly = classified.filter((c) => c.engineOnly).map((c) => c.entry);
  const engineGroups: Declared[][] = [];
  if (engineOnly.length > 0) {
    const byPlan = new Map<string, Declared[]>();
    for (const entry of engineOnly) {
      const plan = await entry.plan?.(own.workspace).catch(() => undefined);
      const key = plan === undefined ? `control:${entry.id}` : planKey(plan);
      const list = byPlan.get(key) ?? [];
      list.push(entry);
      byPlan.set(key, list);
    }
    engineGroups.push(...byPlan.values());
  }
  const adoptedPlans: Group[] = [];
  if (engineGroups.length > 0 && options.greens.length > 0) {
    const plans = (
      await Promise.all(
        engineGroups.map(async (group): Promise<Group | undefined> => {
          const first = group[0];
          const ownPlan = await first?.plan?.(own.workspace).catch(() => undefined);
          return first?.plan === undefined || ownPlan === undefined
            ? undefined
            : { controls: group, plan: first.plan, own: ownPlan };
        })
      )
    ).filter((group): group is Group => group !== undefined);
    if (plans.length > 0) {
      await adopt(plans, workers, options);
      adoptedPlans.push(...plans);
    }
  }
  return { overlayControls, engineGroups, adoptedPlans };
}

/** Marks any undrained engine-only controls as inconclusive when all workers retired after drift. */
async function markUndrainedEngineGroups(
  engineGroups: Declared[][],
  done: Map<string, GateEntry>,
  options: ControlRun
): Promise<void> {
  for (const group of engineGroups.splice(0)) {
    for (const entry of group) {
      if (done.has(entry.id)) continue;
      const blocked: GateEntry = {
        id: entry.id,
        status: 'fail',
        blocked: 'inconclusive',
        control: 'inconclusive',
        detail:
          'inconclusive: no healthy worker remained to run engine-only control after engine drift',
        durationMs: 0,
      };
      done.set(entry.id, blocked);
      await options.amend?.(blocked);
    }
  }
}

/** Runs the controls of a gate, each to its own entry, in as many workspaces
 * as `gate.controlWorkers` allows and are free. A red control does not stop
 * the next. Every workspace is left with its engine restored and built.
 *
 * @param controls - The declared controls to run, in the order declared
 * @param options - See {@link ControlRun}
 * @returns The entry of each control, by ID
 * @throws The interrupt that ended a control
 */
export async function runControls(
  controls: readonly Declared[],
  options: ControlRun
): Promise<Map<string, GateEntry>> {
  const done = new Map<string, GateEntry>();
  if (controls.length === 0) return done;
  const wanted = Math.min(options.project.config.gate?.controlWorkers ?? 2, controls.length);
  const own = newWorker(options.workspace, controlSession(options.workspace));
  await withSpares(options, wanted - 1, 'controls', async (spares, late) => {
    const workers = [own, ...spares.map((spare) => newWorker(spare, controlSession(spare)))];
    const mayGrow = late.waiting;
    const gate = options.project.config.gate;
    const overlay = gate?.controlOverlay === 'on';
    const partitioned = overlay
      ? await partitionEngineControls(controls, own, workers, options)
      : { overlayControls: [...controls], engineGroups: [] as Declared[][], adoptedPlans: [] };
    const { overlayControls, engineGroups, adoptedPlans } = partitioned;
    const groups = await deal(overlayControls, workers, options, mayGrow);
    const allGroups = [...groups, ...adoptedPlans];
    const browsers = overlay ? (gate.controlBrowsers ?? gate.browsers) : 1;
    // A control laid over a clone may wait for its turn at the engine while others run: its output is kept whole too.
    const together = workers.length > 1 || mayGrow || overlay;
    if (workers.length > 1) {
      info(
        `Gate: ${controls.length} controls run in ${workers.length} workspaces at once ` +
          `(${workers.map((worker) => `"${worker.workspace.name}"`).join(', ')}); the output of each is printed whole when it ends.`
      );
    }
    const whole = <T>(body: () => Promise<T>): Promise<T> => (together ? logWhole(body) : body());
    const halt: Shared['halt'] = { stopped: false };
    const shared: Shared = { workers, options, done, whole, browsers, halt, engineGroups };
    const work = async (worker: Worker): Promise<void> => {
      try {
        // The first group is the worker's own from here on: engine-mutating workers prove baselines upfront,
        // while overlay workers pipeline baselines per group beside already-baselined overlay mutations.
        worker.current = worker.groups.shift() ?? [];
        if (overlay) {
          if (typeof worker.workspace.objDir === 'string') {
            await reapLeftovers(worker.workspace).catch(() => undefined);
          }
          await runBeside(worker, shared);
          return;
        }
        await whole(() => prove(worker, options));
        while (!halt.stopped) {
          const entry = nextControl(worker, workers);
          if (entry === undefined) break;
          const result = await whole(() => options.run(entry, worker.workspace, worker.session));
          done.set(entry.id, result);
          worker.last = result;
        }
      } catch (error: unknown) {
        halt.stopped = true;
        halt.error ??= error;
        throw error;
      }
      // An interrupted gate builds nothing more: the next build of the workspace catches up.
      if (!halt.stopped) await whole(() => settle(worker, options));
    };
    const running = new Set<Promise<void>>();
    let failure: unknown;
    const phase = { done: false };
    const canJoin = (): boolean =>
      !halt.stopped &&
      !phase.done &&
      (workers.some((w) => w.groups.length > 0) || engineGroups.length > 0);
    const launch = (worker: Worker): Promise<void> => {
      const task = work(worker)
        .catch((error: unknown) => {
          failure ??= error;
        })
        .finally(async () => {
          await worker.session.overlayPool?.close().catch(() => undefined);
          running.delete(task);
        });
      running.add(task);
      return task;
    };
    late.onSpare(async (spare) => {
      if (!canJoin()) return;
      const joined = newWorker(spare, controlSession(spare));
      if (options.greens.length > 0) {
        try {
          const plans = (
            await Promise.all(allGroups.map(async (group) => group.plan?.(spare)))
          ).filter((plan): plan is TestPlan => plan !== undefined);
          await adoptBaselines(spare, joined.session, plans, options.greens, {
            crossWorkspace: true,
          });
        } catch (error: unknown) {
          if (isInterrupt(error)) {
            halt.stopped = true;
            halt.error ??= error;
            failure ??= error;
            return;
          }
          verbose(
            `Cross-workspace lane baselines were not pre-populated in workspace "${spare.name}": ${toError(error).message}`
          );
        }
      }
      if (!canJoin()) return;
      info(`Gate: workspace "${spare.name}" joined the controls.`);
      workers.push(joined);
      await launch(joined);
    });
    for (const worker of workers) void launch(worker);
    try {
      while (running.size > 0) await Promise.all([...running]);
    } finally {
      phase.done = true;
    }
    if (failure !== undefined) throw toError(failure);
    await markUndrainedEngineGroups(engineGroups, done, options);
  });
  return done;
}
