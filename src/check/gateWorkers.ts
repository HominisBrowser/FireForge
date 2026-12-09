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
 * passed in its workspace (`gateBaselines.ts`): the lane's result is their
 * baseline, which holds for that engine and build only, so a lane that ran
 * in a spare workspace gives a baseline to the worker of that workspace and
 * to no other. The other groups go, the largest first, to the worker with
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
import { toError } from '../kernel/errors.js';
import { info, logWhole, verbose } from '../kernel/log.js';
import type { InTurn } from '../kernel/turns.js';
import {
  adoptBaselines,
  type ControlSession,
  controlSession,
  type GreenRun,
  proveBaselines,
  settleControls,
} from '../test/control.js';
import type { TestPlan } from '../test/plan.js';
import { planKey } from '../test/run.js';
import type { Declared } from './gateEntries.js';
import { isInterrupt, type SpareRun, withSpares } from './gateSpares.js';
import type { GateEntry } from './record.js';

/** What {@link runControls} needs from the run it is part of. */
export interface ControlRun extends SpareRun {
  /** The workspace the gate holds. */
  workspace: Workspace;
  /** What the lanes of this gate passed; empty for a run that takes no baseline from them. */
  greens: readonly GreenRun[];
  /** Runs one control in a workspace and gives its entry. It throws only an interrupt. */
  run: (entry: Declared, workspace: Workspace, session: ControlSession) => Promise<GateEntry>;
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
 * passed, in the worker whose workspace the lane ran in: a lane speaks for
 * the engine and the build it tested, and for no other workspace.
 *
 * @throws An interrupt
 */
async function adopt(
  groups: readonly Group[],
  workers: readonly Worker[],
  options: ControlRun
): Promise<void> {
  const [own] = workers;
  for (const worker of workers) {
    const here = worker.workspace.engineDir;
    if (!options.greens.some((green) => green.engineDir === here)) continue;
    const open = groups.filter((group) => group.worker === undefined && group.own !== undefined);
    try {
      // A plan is made in the workspace whose engine it is asked about.
      const plans = await Promise.all(
        open.map(async (group) => (worker === own ? group.own : group.plan?.(worker.workspace)))
      );
      const known = plans.flatMap((plan) => (plan === undefined ? [] : [plan]));
      const taken = new Set(
        await adoptBaselines(worker.workspace, worker.session, known, options.greens)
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
  }
}

/**
 * Takes the lanes' results as baselines in the workspaces the lanes ran in,
 * and deals the controls to the workers by test file: controls with the same
 * plan go to the same worker. A worker first gets the groups whose baseline
 * it holds, then each remaining group, the largest first, goes to the worker
 * with the smallest share. A worker's groups keep the order of their first
 * control, and a group the order its controls were declared in.
 *
 * @throws An interrupt
 */
async function deal(
  controls: readonly Declared[],
  workers: readonly Worker[],
  options: ControlRun
): Promise<void> {
  const [own] = workers;
  if (own === undefined) return;
  const lanes = options.greens.length > 0;
  if (workers.length === 1 && !lanes) {
    own.groups = [[...controls]];
    return;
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
      `Gate: ${count} control(s) take the result of a lane of this gate as their baseline: the lane passed their test file in the workspace they run in, on its engine and build.`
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
      waitMs === undefined ? {} : { waitMs }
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
}

/** Engine work a control of a worker waits with: run when its turn comes, or given up on an interrupt. */
interface Parked {
  run: () => Promise<void>;
  cancel: (error: unknown) => void;
}

/**
 * Runs a worker's controls with several at work at once. Each control gets
 * the session's turn for what changes the engine: asking for it parks the
 * control and frees its place for the next. Once no control is left to
 * start, here or in a group another worker has not started, and none is at
 * work, the parked ones run in turn to their end.
 *
 * @throws The interrupt that ended a control
 */
async function runBeside(worker: Worker, shared: Shared): Promise<void> {
  const { workers, options, done, whole, browsers, halt } = shared;
  const parked: Parked[] = [];
  let atWork = 0;
  let notify: () => void = () => undefined;
  const changed = (): void => {
    notify();
  };
  const change = (): Promise<void> =>
    new Promise((resolve) => {
      notify = resolve;
    });
  worker.session.engineTurn = <T>(body: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      parked.push({ run: () => body().then(resolve, reject), cancel: reject });
      atWork -= 1;
      changed();
    });
  const start = (entry: Declared): void => {
    atWork += 1;
    void whole(() => options.run(entry, worker.workspace, worker.session))
      .then(
        (result) => {
          done.set(entry.id, result);
          worker.last = result;
        },
        (error: unknown) => {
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
  await whole(() => settle(worker, options));
}

/**
 * Runs the controls of a gate, each to its own entry, in as many workspaces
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
  await withSpares(options, wanted - 1, 'controls', async (spares) => {
    const workers = [own, ...spares.map((spare) => newWorker(spare, controlSession(spare)))];
    await deal(controls, workers, options);
    const gate = options.project.config.gate;
    const overlay = gate?.controlOverlay === 'on';
    const browsers = overlay ? (gate.controlBrowsers ?? gate.browsers) : 1;
    // A control laid over a clone may wait for its turn at the engine while others run: its output is kept whole too.
    const together = workers.length > 1 || overlay;
    if (workers.length > 1) {
      info(
        `Gate: ${controls.length} controls run in ${workers.length} workspaces at once ` +
          `(${workers.map((worker) => `"${worker.workspace.name}"`).join(', ')}); the output of each is printed whole when it ends.`
      );
    }
    const whole = <T>(body: () => Promise<T>): Promise<T> => (together ? logWhole(body) : body());
    const halt: Shared['halt'] = { stopped: false };
    const shared: Shared = { workers, options, done, whole, browsers, halt };
    const work = async (worker: Worker): Promise<void> => {
      try {
        // The first group is the worker's own from here on: the unmutated tests below are run for it.
        worker.current = worker.groups.shift() ?? [];
        await whole(() => prove(worker, options));
        if (overlay) {
          await runBeside(worker, shared);
          return;
        }
        while (!halt.stopped) {
          const entry = nextControl(worker, workers);
          if (entry === undefined) break;
          const result = await whole(() => options.run(entry, worker.workspace, worker.session));
          done.set(entry.id, result);
          worker.last = result;
        }
      } catch (error: unknown) {
        halt.stopped = true;
        throw error;
      }
      // An interrupted gate builds nothing more: the next build of the workspace catches up.
      if (!halt.stopped) await whole(() => settle(worker, options));
    };
    try {
      const ended = await Promise.allSettled(workers.map(work));
      const failed = ended.find((result) => result.status === 'rejected');
      if (failed !== undefined) throw toError(failed.reason);
    } finally {
      await Promise.all(
        workers.map((worker) => worker.session.overlayPool?.close() ?? Promise.resolve())
      );
    }
  });
  return done;
}
