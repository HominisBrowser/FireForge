// SPDX-License-Identifier: EUPL-1.2
/**
 * Runs the negative controls of a gate, one worker per workspace. Controls with the same tests form
 * a group and stay together, so their unmutated tests run once. A group goes first to the workspace
 * where a lane passed those tests, otherwise to the worker with the least, the largest group first.
 * An idle worker takes a whole group that has not started from another.
 *
 * A worker mutates its engine for one control at a time and builds the restored engine once at the
 * end. With `gate.controlOverlay`, controls laid over a clone of the application run beside each
 * other. What changes the engine waits until no clone is at work, because a clone links into the
 * engine source.
 */
import type { GateConfig } from '../config/schema/gate.js';
import type { Workspace } from '../engine/workspace.js';
import { toError } from '../kernel/errors.js';
import { captureWait } from '../kernel/lock.js';
import { info, logWhole, verbose } from '../kernel/log.js';
import { isInterrupt } from '../kernel/signals.js';
import type { InTurn } from '../kernel/turns.js';
import type { Project } from '../project/project.js';
import {
  adoptBaselines,
  type ControlSession,
  controlSession,
  type GreenRun,
  proveBaselines,
  settleControls,
} from '../test/control.js';
import { reapLeftovers } from '../test/host.js';
import type { TestPlan } from '../test/plan.js';
import { planKey } from '../test/runDirectory.js';
import type { Declared } from './gateEntries.js';
import { type SpareRun, withSpares } from './gateSpares.js';
import type { GateEntry } from './record.js';

/** What {@link runControls} needs from the run it is part of. */
export interface ControlRun extends SpareRun {
  /** The workspace the gate holds. */
  workspace: Workspace;
  /** The browser slots of the host, when it sets them. */
  browserSlots?: number | undefined;
  /** What lanes passed on the gate's commit, in this gate or an earlier one; empty for a run that takes no baseline from them. */
  greens: readonly GreenRun[];
  /** Take no green a workspace has on record from before: the gate starts over (`--fresh`). */
  fresh?: boolean | undefined;
  /** Runs one control in a workspace and gives its entry. It throws only an interrupt. */
  run: (entry: Declared, workspace: Workspace, session: ControlSession) => Promise<GateEntry>;
  /** Why the run starts nothing further, or undefined while it does. */
  halted?: () => Promise<string | undefined>;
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
const newWorker = (workspace: Workspace, { project, fresh }: ControlRun): Worker => ({
  workspace,
  session: controlSession(workspace, {
    // A workspace does not say which run left a green: it can be a lane's, which "run" takes none of.
    takesRecorded: fresh !== true && project.config.gate?.controlBaseline !== 'run',
  }),
  groups: [],
  current: [],
});

/** The controls that run the same tests, and the worker a lane's result makes them belong to. */
interface Group {
  controls: Declared[];
  /** Plans the tests of the group in a workspace; absent when no control of it could be planned. */
  plan?: NonNullable<Declared['plan']>;
  /** The worker in whose workspace a lane passed the group's tests. */
  worker?: Worker | undefined;
}

/**
 * Takes what the lanes passed as the baselines of the groups in a worker's
 * session: first what a lane passed in this workspace, then what one passed in
 * another workspace of the gate on the same engine tree. Asked for every
 * group, so one the worker takes from another repeats no unmutated run either.
 *
 * @returns The groups a lane passed in this workspace, and those one passed elsewhere
 * @throws An interrupt
 */
async function adopt(
  { workspace, session }: Worker,
  groups: readonly Group[],
  options: ControlRun
): Promise<{ here: Group[]; elsewhere: Group[] }> {
  try {
    const plans = await Promise.all(groups.map(async (group) => group.plan?.(workspace)));
    const known = plans.filter((plan): plan is TestPlan => plan !== undefined);
    const passed = async (crossWorkspace: boolean): Promise<Group[]> => {
      const taken = new Set(
        await adoptBaselines(workspace, session, known, options.greens, { crossWorkspace })
      );
      return groups.filter((_, index) => {
        const plan = plans[index];
        return plan !== undefined && taken.has(plan);
      });
    };
    return { here: await passed(false), elsewhere: await passed(true) };
  } catch (error: unknown) {
    if (isInterrupt(error)) throw error;
    verbose(
      `No lane result was taken as a baseline in workspace "${workspace.name}": ${toError(error).message}`
    );
    return { here: [], elsewhere: [] };
  }
}

/**
 * Takes the lanes' results as baselines ({@link adopt}) and deals the
 * controls to the workers by test file: controls with the same plan go to the
 * same worker. A worker first gets the groups whose tests a lane passed in its
 * workspace, then each remaining group, the largest first, goes to the worker
 * with the smallest share. A worker's groups keep the order of their first
 * control, and a group the order its controls were declared in.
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
    if (plan !== undefined && control.plan !== undefined) group.plan ??= control.plan;
    groups.set(key, group);
  }
  const all = [...groups.values()];
  const adopted = new Set<Group>();
  if (lanes) {
    const taken = await Promise.all(workers.map((worker) => adopt(worker, all, options)));
    for (const [index, { here, elsewhere }] of taken.entries()) {
      for (const group of here) group.worker ??= workers[index];
      for (const group of [...here, ...elsewhere]) adopted.add(group);
    }
  }
  const count = [...adopted].reduce((sum, group) => sum + group.controls.length, 0);
  if (count > 0) {
    info(
      `Gate: ${count} control(s) take the result of a lane as their baseline: the lane passed their test file on the same engine tree.`
    );
  }
  const size = (worker: Worker): number =>
    worker.groups.reduce((sum, group) => sum + group.length, 0);
  for (const group of all) group.worker?.groups.push(group.controls);
  // The largest group first; groups of one size stay in the order they were first declared.
  const rest = all
    .filter((group) => group.worker === undefined)
    .sort((a, b) => b.controls.length - a.controls.length);
  for (const group of rest) {
    const least = workers.reduce((a, b) => (size(b) < size(a) ? b : a));
    least.groups.push(group.controls);
  }
  const position = new Map(controls.map((control, index) => [control.id, index]));
  const first = (group: Declared[]): number => position.get(group[0]?.id ?? '') ?? 0;
  for (const worker of workers) worker.groups.sort((a, b) => first(a) - first(b));
  return all;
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
}

/** Engine work a control of a worker waits with: run when its turn comes, or given up on an interrupt. */
interface Parked {
  run: () => Promise<void>;
  cancel: (error: unknown) => void;
}

/**
 * Runs a worker's controls with several at work at once. Each control gets
 * the session's turn for what changes the engine: asking for it parks the
 * control and frees its place for the next.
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
      const wait = captureWait();
      parked.push({
        run: () => {
          wait.record();
          return wait.enter(body).then(resolve, reject);
        },
        cancel: reject,
      });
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

/** How many controls laid over clones one workspace has at work at once. */
const besideEachOther = (gate: GateConfig): number => gate.controlBrowsers ?? gate.browsers;

/**
 * How many workspaces the controls may run in. Controls laid over clones wait
 * for the browser slots of the host, so they get only the workspaces it takes
 * to fill the slots: a further one would repeat the unmutated runs of the
 * tests it takes over. A control that cannot be planned ahead, such as one on
 * a native test, may use a workspace of its own.
 *
 * @param project - The project
 * @param controls - The controls to run
 * @param browserSlots - The browser slots of the host, when it sets them
 */
export function controlWorkers(
  project: Project,
  controls: readonly Declared[],
  browserSlots: number | undefined
): number {
  const gate = project.config.gate;
  const most = Math.min(gate?.controlWorkers ?? 2, controls.length);
  if (gate?.controlOverlay !== 'on' || browserSlots === undefined) return most;
  const alone = controls.filter((control) => control.plan === undefined).length;
  return Math.min(most, Math.max(alone, Math.ceil(browserSlots / besideEachOther(gate))));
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
  const wanted = controlWorkers(options.project, controls, options.browserSlots);
  const own = newWorker(options.workspace, options);
  await withSpares(options, wanted - 1, 'controls', async (spares, late) => {
    const workers = [own, ...spares.map((spare) => newWorker(spare, options))];
    const mayGrow = late.waiting;
    const gate = options.project.config.gate;
    const overlay = gate?.controlOverlay === 'on';
    const groups = await deal(controls, workers, options, mayGrow);
    const browsers = overlay ? besideEachOther(gate) : 1;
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
    const shared: Shared = { workers, options, done, whole, browsers, halt };
    const work = async (worker: Worker): Promise<void> => {
      try {
        // The first group is the worker's own from here on: engine-mutating workers prove baselines upfront,
        // while overlay workers pipeline baselines per group beside already-baselined overlay mutations.
        worker.current = worker.groups.shift() ?? [];
        if (overlay) {
          await reapLeftovers(worker.workspace).catch(() => undefined);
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
      !halt.stopped && !phase.done && workers.some((worker) => worker.groups.length > 0);
    /** Has the phase wait for `job` and end with its failure. */
    const track = (job: Promise<void>): Promise<void> => {
      const task = job
        .catch((error: unknown) => {
          failure ??= error;
        })
        .finally(() => {
          running.delete(task);
        });
      running.add(task);
      return task;
    };
    const launch = (worker: Worker): Promise<void> =>
      work(worker).finally(() => worker.session.overlayPool?.close().catch(() => undefined));
    const join = async (spare: Workspace): Promise<void> => {
      if (!canJoin()) return;
      const joined = newWorker(spare, options);
      try {
        if (options.greens.length > 0) await adopt(joined, groups, options);
      } catch (error: unknown) {
        halt.stopped = true;
        halt.error ??= error;
        throw error;
      }
      if (!canJoin()) return;
      info(`Gate: workspace "${spare.name}" joined the controls.`);
      workers.push(joined);
      await launch(joined);
    };
    late.onSpare((spare) => track(join(spare)));
    for (const worker of workers) void track(launch(worker));
    try {
      while (running.size > 0) await Promise.all([...running]);
    } finally {
      phase.done = true;
    }
    if (failure !== undefined) throw toError(failure);
  });
  return done;
}
