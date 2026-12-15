// SPDX-License-Identifier: EUPL-1.2
/**
 * Running the lanes, stress runs and native test entries of a gate, in the
 * workspace the gate holds and in further built workspaces of the pool that
 * are free.
 *
 * The entries run in up to two waves: non-quiet entries first (so they
 * overlap with `check` and never contend with `withQuiet()`'s exclusive hold
 * on host browser slots), followed by quiet entries once the non-quiet wave
 * finishes. Because the wave barrier waits for every non-quiet entry before
 * starting quiet entries, an idle workspace waits out the tail of the
 * non-quiet wave rather than starting a quiet entry early. Within each wave,
 * a workspace has `gate.browsers` browsers to give, one by default. It takes
 * the first entry of the wave that fits the browsers it has free, so nothing
 * is dealt in advance and a slow entry holds back no other: a lane or a
 * stress run takes as many as it may spread its files over, and an entry that
 * runs alone (a headed or quiet one, a native test entry) takes them all. A
 * workspace that passes over such an entry because it is not idle starts
 * nothing further and runs it once its entries at work have ended, unless
 * another workspace was idle first, so the entries that fit beside others
 * never keep it waiting to the end. Where one entry runs at a time in one
 * workspace each wave keeps the order declared; otherwise the entries that
 * took longest when they last ran come first, so the longest does not start
 * last and run alone at the end. A spare workspace takes
 * entries only once it is prepared from the gate's commit as the spare of
 * the controls is (`gateSpares.ts`); with none ready the entries run in turn
 * in the gate's own, as they do with `gate.laneWorkers` at 1 and in a
 * patch-mode project, which has one engine.
 *
 * A red entry does not stop the others. An interrupt does: no workspace
 * takes another entry, whether or not a sibling has recorded the interrupt
 * yet, and the gate ends once every entry at work has ended.
 * The host locks apply as they do in turn: a headed entry holds the display,
 * so headed entries follow each other whichever workspace runs them; the
 * quiet entries of the gate share the quiet lock, and a compile waits for
 * the last of them.
 *
 * While more than one entry can run at once, the output of each entry is
 * held back and printed whole when the entry ends. What the harness and the
 * builds of the entry printed is held only up to a limit: an entry that
 * prints more shows the lines the gate itself wrote, and one line naming the
 * file in the entry's output directory that holds all of what was printed
 * since the entry began, the build and the set-up of the test backend
 * included, which the harness log does not have.
 */
import { readHostConfig } from '../engine/hostLocks.js';
import type { Workspace } from '../engine/workspace.js';
import { toError } from '../kernel/errors.js';
import { info, logWhole } from '../kernel/log.js';
import { isShuttingDown, onShutdown } from '../kernel/signals.js';
import type { ChunkWorkspacePool } from '../test/run.js';
import type { Declared } from './gateEntries.js';
import { type SpareRun, withSpares } from './gateSpares.js';
import { interrupted } from './hostWatch.js';
import type { GateEntry } from './record.js';

/**
 * The most characters of harness and build output held for one entry while
 * entries run side by side: about what one test file and a build print.
 */
const HELD_OUTPUT = 512 * 1024;

/** What {@link runQueue} needs from the run it is part of. */
export interface QueueRun extends SpareRun {
  /** The workspace the gate holds. */
  workspace: Workspace;
  /** Runs one entry in a workspace and gives its entry of the result. It throws only an interrupt. */
  run: (
    entry: Declared,
    workspace: Workspace,
    chunkWorkspaces?: ChunkWorkspacePool
  ) => Promise<GateEntry>;
  /** The file, in the entry's output directory, that keeps the output cut from the held lines. */
  keptAt: (entry: Declared) => string;
  /** How long each entry took when it last ran, in milliseconds, by entry ID, where a result says. */
  durations?: ReadonlyMap<string, number> | undefined;
}

/** The entries with the longest recorded time first; one without a time keeps its declared place after them. */
function longestFirst(entries: readonly Declared[], times: QueueRun['durations']): Declared[] {
  const time = (entry: Declared): number => times?.get(entry.id) ?? -1;
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => time(b.entry) - time(a.entry) || a.index - b.index)
    .map(({ entry }) => entry);
}

/**
 * How many workspaces the entries may run in: `gate.laneWorkers`, and one
 * where the gate builds in full, since a spare is not given the full build
 * the gate's own workspace gets. A lane that requests more browsers than one
 * workspace's `gate.browsers` demands multiple workspaces even when alone.
 */
function workersWanted(
  options: QueueRun,
  entries: readonly Declared[],
  browserSlots?: number
): number {
  const gate = options.project.config.gate;
  const perWorkspace = Math.max(1, gate?.browsers ?? 1);
  const demand = entries.reduce((sum, entry) => {
    const spread =
      browserSlots === undefined
        ? (entry.spreadBrowsers ?? 1)
        : Math.min(entry.spreadBrowsers ?? 1, browserSlots);
    return sum + Math.max(1, Math.ceil(spread / perWorkspace));
  }, 0);
  const wanted = Math.min(gate?.laneWorkers ?? 1, demand);
  if (wanted > 1 && gate?.build === 'full' && options.project.mode === 'source') {
    info(
      'Gate: the lanes run in turn in the workspace of the gate: gate.build is "full", and a further workspace is not given a full build.'
    );
    return 1;
  }
  return wanted;
}

/**
 * How many of a workspace's browsers each entry takes while it runs: what
 * the entry says for the gate's workspace, whose tree every workspace of the
 * queue holds, and all of them for an entry that runs alone or cannot say.
 * Where a workspace has one browser nothing is asked: each entry takes it.
 */
async function browsersTaken(
  entries: readonly Declared[],
  workspace: Workspace,
  browsers: number
): Promise<Map<Declared, number>> {
  const costs = new Map<Declared, number>();
  if (browsers < 2) return costs;
  for (const entry of entries) {
    // An entry whose tests cannot be planned says so when it runs.
    const taken = await entry.browsers?.(workspace).catch(() => undefined);
    costs.set(entry, Math.max(1, Math.min(taken ?? browsers, browsers)));
  }
  return costs;
}

/** One chunk waiting for either its owner pool or an idle helper workspace in the wave. */
interface ChunkWaiter {
  poolId: symbol;
  resolve: (lease: { workspace: Workspace; release: () => void }) => void;
  reject: (error: unknown) => void;
}

/** Coordinates dynamic chunk stealing across workspaces within a single wave. */
interface ChunkStealer {
  activeSpread: number;
  /** Whether `workspace` can currently steal a waiting chunk. */
  canSteal: (workspace: Workspace) => boolean;
  /** Whether `workspace` was quarantined from stealing further chunks in this wave. */
  isQuarantined: (workspace: Workspace) => boolean;
  /** Creates a chunk pool for one multi-browser entry running on `owner` with `ownerSlots` reserved slots. */
  poolFor: (owner: Workspace, ownerSlots: number) => { pool: ChunkWorkspacePool; end: () => void };
  /** Claims the next waiting chunk for an idle helper `workspace`, returning a promise settled on release. */
  stealOne: (workspace: Workspace, onRelease: () => void) => Promise<void> | undefined;
  /** Waits until a new chunk waiter arrives, a spread entry finishes, or the wave stops. */
  waitSignal: () => Promise<void>;
  /** Wakes idle helpers and rejects pending chunk waiters when the wave stops. */
  stop: () => void;
  /** Wakes idle helpers without stopping. */
  wake: () => void;
}

/** Resolves one waiting chunk onto a helper workspace and returns a promise settled on release. */
function claimWaiter(
  waiter: ChunkWaiter,
  workspace: Workspace,
  onRelease: () => void,
  onFreed: () => void
): Promise<void> {
  let done!: () => void;
  const held = new Promise<void>((resolve) => {
    done = resolve;
  });
  let released = false;
  waiter.resolve({
    workspace,
    release: () => {
      if (released) return;
      released = true;
      onRelease();
      done();
      onFreed();
    },
  });
  return held;
}

/** Builds one owner-scoped chunk pool wired into a wave's shared {@link ChunkStealer} state. */
function buildOwnerPool(params: {
  owner: Workspace;
  ownerSlots: number;
  waiters: ChunkWaiter[];
  ownerDrainers: Set<() => boolean>;
  halted: () => boolean;
  hasSlot: () => boolean;
  takeSlot: () => void;
  onChunkFreed: () => void;
  onEnd: () => void;
  maxWorkspaces: () => number;
  quarantine: (workspace: Workspace) => void;
  wake: () => void;
}): { pool: ChunkWorkspacePool; end: () => void } {
  const {
    owner,
    ownerSlots,
    waiters,
    ownerDrainers,
    halted,
    hasSlot,
    takeSlot,
    onChunkFreed,
    onEnd,
    maxWorkspaces,
    quarantine,
    wake,
  } = params;
  const poolId = Symbol(owner.name);
  let ownerFree = Math.max(1, ownerSlots);
  const makeOwnerLease = (): { workspace: Workspace; release: () => void } => {
    let released = false;
    return {
      workspace: owner,
      release: () => {
        if (released) return;
        released = true;
        ownerFree += 1;
        onChunkFreed();
      },
    };
  };
  const drainOwn = (): boolean => {
    if (halted() || ownerFree <= 0 || !hasSlot()) return false;
    const nextIdx = waiters.findIndex((candidate) => candidate.poolId === poolId);
    if (nextIdx < 0) return false;
    const [next] = waiters.splice(nextIdx, 1);
    ownerFree -= 1;
    takeSlot();
    next?.resolve(makeOwnerLease());
    return true;
  };
  ownerDrainers.add(drainOwn);
  const pool: ChunkWorkspacePool = {
    get maxWorkspaces() {
      return maxWorkspaces();
    },
    quarantine,
    acquire: () => {
      if (halted()) return Promise.reject(interrupted());
      if (ownerFree > 0 && hasSlot()) {
        ownerFree -= 1;
        takeSlot();
        return Promise.resolve(makeOwnerLease());
      }
      return new Promise((resolve, reject) => {
        waiters.push({ poolId, resolve, reject });
        if (hasSlot()) wake();
      });
    },
  };
  return {
    pool,
    end: () => {
      ownerDrainers.delete(drainOwn);
      onEnd();
    },
  };
}

function createChunkStealer(
  isStopped: () => boolean,
  maxWorkspaces: () => number,
  maxInFlight?: number
): ChunkStealer {
  const waiters: ChunkWaiter[] = [];
  const signals = new Set<() => void>();
  const ownerDrainers = new Set<() => boolean>();
  const quarantined = new Set<string>();
  let activeSpread = 0;
  let activeChunks = 0;

  const halted = (): boolean => isStopped() || isShuttingDown();
  const hasSlot = (): boolean => maxInFlight === undefined || activeChunks < maxInFlight;
  const wake = (): void => {
    for (const resolve of signals) resolve();
    signals.clear();
  };
  const drainOwners = (): void => {
    while (!halted() && hasSlot() && waiters.length > 0) {
      let granted = false;
      for (const drain of ownerDrainers) {
        if (drain()) {
          granted = true;
          break;
        }
      }
      if (!granted) break;
    }
  };
  const stop = (): void => {
    while (waiters.length > 0) waiters.shift()?.reject(interrupted());
    wake();
  };
  const onChunkFreed = (): void => {
    activeChunks = Math.max(0, activeChunks - 1);
    if (halted()) {
      stop();
      return;
    }
    drainOwners();
    if (hasSlot()) wake();
  };
  const quarantine = (workspace: Workspace): void => {
    quarantined.add(workspace.engineDir);
    wake();
  };
  const waitSignal = (): Promise<void> =>
    new Promise<void>((resolve) => {
      signals.add(resolve);
    });

  const poolFor = (
    owner: Workspace,
    ownerSlots: number
  ): { pool: ChunkWorkspacePool; end: () => void } => {
    activeSpread += 1;
    return buildOwnerPool({
      owner,
      ownerSlots,
      waiters,
      ownerDrainers,
      halted,
      hasSlot,
      takeSlot: () => {
        activeChunks += 1;
      },
      onChunkFreed,
      onEnd: () => {
        activeSpread = Math.max(0, activeSpread - 1);
        if (halted()) stop();
        else wake();
      },
      maxWorkspaces,
      quarantine,
      wake,
    });
  };

  const stealOne = (workspace: Workspace, onRelease: () => void): Promise<void> | undefined => {
    if (halted() || quarantined.has(workspace.engineDir) || waiters.length === 0 || !hasSlot()) {
      return undefined;
    }
    const waiter = waiters.shift();
    if (waiter === undefined) return undefined;
    activeChunks += 1;
    return claimWaiter(waiter, workspace, onRelease, onChunkFreed);
  };

  return {
    get activeSpread() {
      return activeSpread;
    },
    canSteal: (workspace) =>
      !halted() && !quarantined.has(workspace.engineDir) && waiters.length > 0 && hasSlot(),
    isQuarantined: (workspace) => quarantined.has(workspace.engineDir),
    poolFor,
    stealOne,
    waitSignal,
    stop,
    wake,
  };
}

/** Runs one workspace worker loop inside a wave, pulling queued entries and stealing spread chunks when idle. */
async function workWaveWorkspace(params: {
  workspace: Workspace;
  queue: Declared[];
  kept: Set<Declared>;
  browsers: number;
  maySpread: () => boolean;
  stealer: ChunkStealer;
  cost: (entry: Declared) => number;
  one: (
    entry: Declared,
    workspace: Workspace,
    chunkWorkspaces?: ChunkWorkspacePool
  ) => Promise<GateEntry>;
  done: Map<string, GateEntry>;
  state: { stopped: boolean };
}): Promise<void> {
  const { workspace, queue, kept, browsers, maySpread, stealer, cost, one, done, state } = params;
  let free = browsers;
  let waiting: Declared | undefined;
  let failure: unknown;
  const atWork = new Set<Promise<void>>();
  const start = (entry: Declared): void => {
    const takes = cost(entry);
    free -= takes;
    const spread =
      maySpread() && entry.browsers !== undefined ? stealer.poolFor(workspace, takes) : undefined;
    const running: Promise<void> = one(entry, workspace, spread?.pool)
      .then(
        (result) => {
          done.set(entry.id, result);
        },
        (error: unknown) => {
          state.stopped = true;
          failure ??= error;
          stealer.stop();
        }
      )
      .finally(() => {
        free += takes;
        atWork.delete(running);
        spread?.end();
      });
    atWork.add(running);
  };
  const next = (): Declared | undefined => {
    if (waiting !== undefined && !queue.includes(waiting)) waiting = undefined;
    if (waiting !== undefined && free < browsers) return undefined;
    const index =
      waiting === undefined
        ? queue.findIndex((entry) => cost(entry) <= free)
        : queue.indexOf(waiting);
    const [entry] = index < 0 ? [] : queue.splice(index, 1);
    if (entry !== undefined) {
      kept.delete(entry);
      waiting = undefined;
      return entry;
    }
    waiting = queue.find((entry) => cost(entry) === browsers && !kept.has(entry));
    if (waiting !== undefined) kept.add(waiting);
    return undefined;
  };
  const stealChunks = (): boolean => {
    let stole = false;
    while (free > 0 && waiting === undefined && !state.stopped && stealer.canSteal(workspace)) {
      free -= 1;
      const box: { held?: Promise<void> } = {};
      const claimed = stealer.stealOne(workspace, () => {
        free += 1;
        if (box.held !== undefined) atWork.delete(box.held);
      });
      if (claimed === undefined) {
        free += 1;
        break;
      }
      box.held = claimed;
      atWork.add(claimed);
      stole = true;
    }
    return stole;
  };
  while (!state.stopped) {
    if (isShuttingDown()) {
      state.stopped = true;
      failure ??= interrupted();
      stealer.stop();
      break;
    }
    const entry = next();
    if (entry !== undefined) {
      start(entry);
      continue;
    }
    if (stealChunks()) continue;
    const canHelp = !stealer.isQuarantined(workspace) && stealer.activeSpread > 0;
    if (atWork.size === 0) {
      if (queue.length === 0 && !canHelp) break;
      await stealer.waitSignal();
      continue;
    }
    if (free > 0 && waiting === undefined && canHelp) {
      await Promise.race([...atWork, stealer.waitSignal()]);
    } else {
      await Promise.race(atWork);
    }
  }
  await Promise.all(atWork);
  if (failure !== undefined) throw toError(failure);
}

/** Runs one wave of entries across all currently active and dynamically joining workspaces. */
async function executeWave(params: {
  queue: Declared[];
  workspaces: readonly Workspace[];
  browsers: number;
  maxWorkspaces: () => number;
  maxInFlight?: number | undefined;
  maySpread: () => boolean;
  cost: (entry: Declared) => number;
  one: (
    entry: Declared,
    workspace: Workspace,
    chunkWorkspaces?: ChunkWorkspacePool
  ) => Promise<GateEntry>;
  done: Map<string, GateEntry>;
  state: { stopped: boolean; addWorkspace: ((workspace: Workspace) => void) | undefined };
}): Promise<void> {
  const {
    queue,
    workspaces,
    browsers,
    maxWorkspaces,
    maxInFlight,
    maySpread,
    cost,
    one,
    done,
    state,
  } = params;
  /** Entries a workspace is emptying for; another workspace that is idle first still takes them. */
  const kept = new Set<Declared>();
  const stealer = createChunkStealer(() => state.stopped, maxWorkspaces, maxInFlight);
  const running = new Set<Promise<void>>();
  let waveFailure: unknown;
  const unsubShutdown = onShutdown('stop', () => {
    state.stopped = true;
    waveFailure ??= interrupted();
    stealer.stop();
  });
  const add = (workspace: Workspace): void => {
    const task = workWaveWorkspace({
      workspace,
      queue,
      kept,
      browsers,
      maySpread,
      stealer,
      cost,
      one,
      done,
      state,
    })
      .catch((error: unknown) => {
        waveFailure ??= error;
      })
      .finally(() => {
        running.delete(task);
      });
    running.add(task);
  };
  state.addWorkspace = add;
  for (const ws of workspaces) add(ws);
  try {
    while (running.size > 0) await Promise.all([...running]);
  } finally {
    unsubShutdown();
    state.addWorkspace = undefined;
  }
  if (waveFailure !== undefined) throw toError(waveFailure);
}

/**
 * Runs the lanes, stress runs and native test entries of a gate, each to its
 * own entry of the result, in as many workspaces as `gate.laneWorkers`
 * allows and are free. A red entry does not stop the others. It returns once
 * every entry has ended in every workspace.
 *
 * @param entries - The declared entries to run, in the order declared
 * @param options - See {@link QueueRun}
 * @returns The entry of each, by ID
 * @throws The interrupt that ended an entry
 */
export async function runQueue(
  entries: readonly Declared[],
  options: QueueRun
): Promise<Map<string, GateEntry>> {
  const done = new Map<string, GateEntry>();
  if (entries.length === 0) return done;
  const host = (options.project as { host?: typeof options.project.host }).host;
  const maxInFlight =
    host === undefined
      ? undefined
      : (await readHostConfig(host).catch(() => undefined))?.browserSlots;
  const wanted = workersWanted(options, entries, maxInFlight);
  const maxPossible =
    options.maxSpares === undefined ? wanted : Math.min(wanted, options.maxSpares + 1);
  await withSpares(options, wanted - 1, 'lanes', async (spares, late) => {
    const workspaces = [options.workspace, ...spares];
    const browsers = options.project.config.gate?.browsers ?? 1;
    const state = {
      stopped: false,
      allDone: false,
      addWorkspace: undefined as ((workspace: Workspace) => void) | undefined,
    };
    let finishLate!: () => void;
    const queueFinished = new Promise<void>((resolve) => {
      finishLate = resolve;
    });
    // Register before async cost calculation so spares arriving during planning are never missed.
    late.onSpare(async (spare) => {
      if (state.stopped || state.allDone) return;
      info(`Gate: workspace "${spare.name}" joined the lanes.`);
      workspaces.push(spare);
      state.addWorkspace?.(spare);
      await queueFinished;
    });
    const costs = await browsersTaken(entries, options.workspace, browsers);
    const cost = (entry: Declared): number => costs.get(entry) ?? browsers;
    const maySpread = (): boolean => workspaces.length > 1 || late.waiting;
    const maxWorkspaces = (): number =>
      late.waiting ? Math.max(workspaces.length, maxPossible) : workspaces.length;
    const together = workspaces.length > 1 || late.waiting || (browsers > 1 && entries.length > 1);
    if (workspaces.length > 1 || (browsers > 1 && entries.length > 1)) {
      const names = workspaces.map((workspace) => `"${workspace.name}"`).join(', ');
      const where =
        workspaces.length > 1
          ? `in ${workspaces.length} workspaces at once (${names})`
          : `in workspace ${names}`;
      const many = browsers > 1 ? `, up to ${browsers} browsers at work in each` : '';
      info(
        `Gate: ${entries.length} entries run ${where}${many}, each taking the next when it is free; the output of each is printed whole when it ends.`
      );
    }
    const order = (batch: readonly Declared[]): Declared[] =>
      together ? longestFirst(batch, options.durations) : [...batch];
    const nonQuiet = entries.filter((entry) => entry.quiet !== true);
    const quiet = entries.filter((entry) => entry.quiet === true);
    // Non-quiet entries run in a first wave so they overlap with `check` and never
    // ping-pong against `withQuiet()`'s exclusive hold on host browser slots.
    const waves = [nonQuiet, quiet].filter((wave) => wave.length > 0).map(order);
    const one = (
      entry: Declared,
      workspace: Workspace,
      chunkWorkspaces?: ChunkWorkspacePool
    ): Promise<GateEntry> => {
      if (!together) return options.run(entry, workspace, chunkWorkspaces);
      info(`Gate: ${entry.id} runs in workspace "${workspace.name}".`);
      return logWhole(() => options.run(entry, workspace, chunkWorkspaces), {
        limit: HELD_OUTPUT,
        keep: options.keptAt(entry),
        dropped: (lines, kept) =>
          `Gate: ${entry.id} printed ${lines} line(s) of output, more than are held while entries run side by side; ` +
          (kept === undefined ? 'they could not be written to a file.' : `they are in ${kept}.`),
      });
    };
    try {
      for (const wave of waves) {
        if (isShuttingDown()) throw interrupted();
        await executeWave({
          queue: wave,
          workspaces,
          browsers,
          maxWorkspaces,
          maxInFlight,
          maySpread,
          cost,
          one,
          done,
          state,
        });
      }
    } finally {
      state.allDone = true;
      finishLate();
    }
  });
  return done;
}
