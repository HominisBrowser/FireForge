// SPDX-License-Identifier: EUPL-1.2
/**
 * What every project and checkout on one host shares besides the workspace
 * pool: the host configuration file, and the locks that keep parallel
 * sessions from fighting over the screen and the CPU: the display, the build
 * slots, the quiet lock a test run holds to keep compiles off the host, and
 * the browser slots that bound how many test browsers are at work at once.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isAbsolute, join } from 'node:path';

import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { readJsonIfExists } from '../kernel/json.js';
import {
  acquireLock,
  COMMAND_WAIT_MS,
  countWait,
  type HeldLock,
  type LockStatus,
  readLockStatus,
  tallyingWaits,
  withLock,
} from '../kernel/lock.js';
import { verbose, warn } from '../kernel/log.js';
import { holdAwake } from '../kernel/process/awake.js';
import { type Infer, s } from '../kernel/schema.js';
import { isShuttingDown, onShutdown } from '../kernel/signals.js';
import { type InTurn, inTurns } from '../kernel/turns.js';
import type { HostPaths } from '../project/project.js';

const HostConfigShape = {
  buildSlots: s
    .int({ min: 1 })
    .describe('How many compiles may run at once on this host')
    .default(1),
  browserSlots: s
    .int({ min: 1 })
    .describe(
      'How many test browsers may be at work at once on this host; without it nothing counts them'
    )
    .optional(),
  releaseSecrets: s
    .string({ min: 1 })
    .refine((path) => (isAbsolute(path) ? undefined : 'must be an absolute path'))
    .describe('Directory holding the secret files release builds read')
    .optional(),
  keepAwake: s
    .boolean()
    .describe('Whether gate and test hold the host awake while they work')
    .default(true),
  staticWorkspaces: s
    .int({ min: 0 })
    .describe('How many static workspaces FireForge makes per Firefox by itself; 0 makes none')
    .default(2),
  maxWorkspaces: s
    .int({ min: 1 })
    .describe('The most workspaces per Firefox that can be built; static ones do not count')
    .optional(),
  minFreeGb: s.number({ min: 0 }).describe('Gigabytes a volume must keep free').default(10),
  slowCallMs: s
    .int({ min: 0 })
    .describe('Milliseconds a git call may take before the host counts as slow; 0 turns it off')
    .default(75),
  keepRunsHours: s
    .int({ min: 0 })
    .describe(
      'Hours a test run log, a check run log and a gate run are kept at least, beyond the counts below; 0 keeps by count alone'
    )
    .default(24),
  keepTestRuns: s
    .int({ min: 1 })
    .describe('Test runs a workspace keeps, and check runs a project keeps, whatever their age')
    .default(10),
  keepGateRuns: s
    .int({ min: 1 })
    .describe('Gate runs a checkout keeps whatever their age')
    .default(5),
  yieldToGate: s
    .boolean()
    .describe(
      'When true, standalone test and feedback gate --lane runs wait for an active landing gate to finish before starting, and check and typecheck for its quiet lanes'
    )
    .default(false),
  maxLoadFactor: s
    .number({ min: 0.5 })
    .describe(
      'Maximum one-minute load-to-CPU ratio (e.g. 2.0) at which standalone test and feedback runs start without waiting for host load to drop'
    )
    .optional(),
};

const HostConfigSchema = s.object(HostConfigShape);

/**
 * The file as it is read: a key this FireForge does not know is let through,
 * since every checkout on the host reads the one file with the version it
 * pins, and a key a later version added must not stop the earlier ones.
 */
const HostConfigFile = s.object(HostConfigShape, { unknownKeys: 'keep' });

/** The files whose unknown keys this process has named, so each is named once per command. */
const namedUnknown = new Set<string>();

/** The host configuration, `host.json` in the FireForge home. */
export type HostConfig = Infer<typeof HostConfigSchema>;

/**
 * Reads `host.json`. A host without one has the defaults. A key this
 * FireForge does not know is ignored, with one warning that names it; a key
 * it knows must hold a valid value.
 *
 * @param host - The host locations
 * @throws `host-config-invalid` (exit code 2) when a known key holds an invalid value, or the file is not a JSON object
 */
export async function readHostConfig(host: Pick<HostPaths, 'root'>): Promise<HostConfig> {
  const path = join(host.root, 'host.json');
  const file = await readJsonIfExists(path, HostConfigFile, {
    code: 'host-config-invalid',
    exitCode: ExitCode.CONFIG_ERROR,
    hint: `Fix ${path}: it takes "buildSlots", "browserSlots", "staticWorkspaces" and "maxWorkspaces" (counts), "minFreeGb" and "maxLoadFactor" (numbers), "slowCallMs" (milliseconds), "keepRunsHours", "keepTestRuns" and "keepGateRuns" (counts), "releaseSecrets" (a directory), "keepAwake" and "yieldToGate" (true or false).`,
  });
  if (file === undefined) return HostConfigSchema.parse({});
  const unknown = Object.keys(file).filter((key) => !Object.hasOwn(HostConfigShape, key));
  if (unknown.length > 0 && !namedUnknown.has(path)) {
    namedUnknown.add(path);
    warn(
      `${path} holds ${unknown.length === 1 ? 'a key' : 'keys'} this FireForge does not know and ignores: ${unknown.map((key) => `"${key}"`).join(', ')}. ` +
        'Another FireForge version may read it; every checkout on this host should use the same version.'
    );
  }
  return Object.fromEntries(
    Object.entries(file).filter(([key]) => Object.hasOwn(HostConfigShape, key))
  ) as HostConfig;
}

/**
 * Runs `body` with the host held awake, unless `host.json` turns that off:
 * the display, the system and the disk do not sleep until the body ends. A
 * platform without a helper for this is not held.
 *
 * @param host - The host locations
 * @param body - The work
 * @throws `host-config-invalid` (exit code 2) when `host.json` does not match its schema
 */
export async function withHostAwake<T>(
  host: Pick<HostPaths, 'root'>,
  body: () => Promise<T>
): Promise<T> {
  const hold = (await readHostConfig(host)).keepAwake ? holdAwake() : undefined;
  if (hold?.pid !== undefined) verbose(`Holding the host awake until this command ends.`);
  try {
    return await body();
  } finally {
    hold?.release();
  }
}

/**
 * Runs `body` as the one command on this host showing a browser window.
 *
 * @param host - The host locations
 * @param waitMs - How long to wait for the display (default {@link COMMAND_WAIT_MS})
 * @param body - The work
 * @throws `lock-timeout` (exit code 15) naming the holder when the wait expires
 */
export function withDisplay<T>(
  host: Pick<HostPaths, 'locks'>,
  waitMs: number | undefined,
  body: () => Promise<T>
): Promise<T> {
  return withLock(
    join(host.locks, 'display'),
    { label: 'display', waitMs: waitMs ?? COMMAND_WAIT_MS },
    body
  );
}

/**
 * Takes one of the host's build slots, so no more compiles run at once than
 * `host.json` allows.
 *
 * @param host - The host locations
 * @param waitMs - How long to wait for a slot (default {@link COMMAND_WAIT_MS}); zero does not wait
 * @param info - What the holder tells whoever waits on it
 * @returns The held slot. The caller must release it
 * @throws `lock-timeout` (exit code 15) naming the holders when the wait expires
 */
async function holdBuildSlot(
  host: Pick<HostPaths, 'root' | 'locks'>,
  waitMs: number | undefined,
  info?: Readonly<Record<string, string>>
): Promise<HeldLock> {
  const { buildSlots } = await readHostConfig(host);
  return acquireLock(join(host.locks, 'build'), {
    mode: 'shared',
    limit: buildSlots,
    label: 'build',
    waitMs: waitMs ?? COMMAND_WAIT_MS,
    ...(info === undefined ? {} : { info }),
  });
}

/**
 * Runs `body` holding one of the host's build slots, so no more compiles run
 * at once than `host.json` allows. A compile takes {@link holdCompileLocks}
 * instead, which also keeps it apart from a quiet run.
 *
 * @param host - The host locations
 * @param waitMs - How long to wait for a slot (default {@link COMMAND_WAIT_MS})
 * @param body - The work
 * @throws `lock-timeout` (exit code 15) naming the holders when the wait expires
 */
export async function withBuildSlot<T>(
  host: Pick<HostPaths, 'root' | 'locks'>,
  waitMs: number | undefined,
  body: () => Promise<T>
): Promise<T> {
  const slot = await holdBuildSlot(host, waitMs);
  try {
    return await body();
  } finally {
    await slot.release();
  }
}

/** What a hold of a host lock gives back. */
export interface HostHold {
  /** Lets the hold go. Safe to call more than once. */
  release(): Promise<void>;
}

/** What a quiet run holds: the quiet lock, and every browser slot of a host that counts them. */
interface QuietHeld extends HostHold {
  /** Whether the hold took the exclusive host browser lock, switching in-process browsers onto the quiet slot pool. */
  browsers: boolean;
}

/** One browser waiting for an in-process slot inside an active quiet hold. */
interface QuietSlotWaiter {
  wake: () => void;
  cancel: () => void;
}

/** In-process FIFO semaphore bounding concurrent browsers inside a quiet hold to `host.browserSlots`. */
interface QuietBrowserSlots {
  limit: number;
  active: number;
  waiters: QuietSlotWaiter[];
}

/**
 * The hold of the quiet lock the quiet runs of this process share: the lock
 * is taken alone once, by the first of them, and let go when the last ends.
 */
interface QuietHold {
  /** The quiet runs that share the hold, those still waiting for the lock included. */
  runs: number;
  lock: Promise<QuietHeld>;
  /** The compiles that passed the lock inside the hold's only quiet run, while they run. */
  compiles: Set<Promise<unknown>>;
  /** In-process browser slot semaphore when the host sets `browserSlots`. */
  slots?: QuietBrowserSlots;
}

const quietHolds = new Map<string, QuietHold>();

/** Set inside a quiet run: the hold it shares and the lock path it was taken for. */
const insideQuiet = new AsyncLocalStorage<{ path: string; hold: QuietHold }>();

/** Waits until the compiles that passed the hold have ended. */
const compilesEnd = async (hold: QuietHold): Promise<void> => {
  while (hold.compiles.size > 0) await Promise.allSettled([...hold.compiles]);
};

/** The options of a quiet hold, as for {@link withQuiet}. */
interface QuietOptions {
  waitMs?: number | undefined;
  info?: Readonly<Record<string, string>>;
}

const quietOptions = (
  hold: QuietOptions
): { label: string; waitMs: number; info?: Readonly<Record<string, string>> } => ({
  label: 'quiet host',
  waitMs: hold.waitMs ?? COMMAND_WAIT_MS,
  ...(hold.info === undefined ? {} : { info: hold.info }),
});

/**
 * Takes the quiet lock shared, as a compile does; inside the only quiet run
 * of this process sharing a hold, the compile passes that hold instead (see
 * {@link withQuiet}).
 */
async function holdQuietShared(
  host: Pick<HostPaths, 'locks'>,
  hold: QuietOptions
): Promise<HostHold> {
  const path = join(host.locks, 'quiet');
  const inside = insideQuiet.getStore();
  const sharing = inside?.path === path ? inside.hold : undefined;
  if (sharing === undefined || quietHolds.get(path) !== sharing || sharing.runs !== 1) {
    return acquireLock(path, { ...quietOptions(hold), mode: 'shared' });
  }
  let ended = (): void => undefined;
  const compile = new Promise<void>((resolve) => (ended = resolve));
  sharing.compiles.add(compile);
  return {
    release() {
      sharing.compiles.delete(compile);
      ended();
      return Promise.resolve();
    },
  };
}

/**
 * Takes what a compile holds: the quiet lock shared, then a build slot. The
 * order is the point: a compile that waits for a quiet run holds no slot, so
 * a compile of another checkout that could run meanwhile is not kept from
 * one.
 *
 * @param host - The host locations
 * @param hold - How long to wait for each lock (default {@link COMMAND_WAIT_MS}; zero does not wait), and what the holder tells whoever waits on it
 * @returns Both, held. The caller must release them
 * @throws `lock-timeout` (exit code 15) naming the holders when a wait expires; nothing is held then
 */
export async function holdCompileLocks(
  host: Pick<HostPaths, 'root' | 'locks'>,
  hold: QuietOptions
): Promise<HostHold> {
  const quiet = await holdQuietShared(host, hold);
  try {
    const slot = await holdBuildSlot(host, hold.waitMs, hold.info);
    return {
      async release() {
        await slot.release();
        await quiet.release();
      },
    };
  } catch (error: unknown) {
    await quiet.release();
    throw error;
  }
}

/**
 * Runs `body` as a compile: holding the quiet lock shared and a build slot,
 * taken as {@link holdCompileLocks} takes them.
 *
 * @param host - The host locations
 * @param hold - As for {@link holdCompileLocks}
 * @param body - The compile
 * @throws `lock-timeout` (exit code 15) naming the holders when a wait expires
 */
export async function withCompileLocks<T>(
  host: Pick<HostPaths, 'root' | 'locks'>,
  hold: QuietOptions,
  body: () => Promise<T>
): Promise<T> {
  const held = await holdCompileLocks(host, hold);
  try {
    return await body();
  } finally {
    await held.release();
  }
}

const NOTHING_HELD: HostHold = { release: () => Promise.resolve() };

/**
 * The browsers of this process ask for a slot one at a time: two that ask in
 * the same instant meet in the lock's gate, and one that does not wait would
 * be refused for the other though a slot is free. A quiet run's own browsers
 * use the quiet hold's in-process semaphore instead of this file-lock line.
 */
interface SlotLine {
  turn: InTurn;
  /** When the last browser that found no slot free got one, in milliseconds since the epoch. */
  waitEnded: number;
}

const slotLines = new Map<string, SlotLine>();

/**
 * Takes a slot in this process's turn. The lock counts a wait only for the
 * one that asked it; a browser that asked while the one before it stood in
 * line stood in line as well, so its wait is counted from when it asked.
 */
async function takeSlotInTurn(
  path: string,
  options: Parameters<typeof acquireLock>[1]
): Promise<HeldLock> {
  const line = slotLines.get(path) ?? { turn: inTurns(), waitEnded: 0 };
  slotLines.set(path, line);
  const asked = Date.now();
  return line.turn(async () => {
    const behind = line.waitEnded > asked;
    const { value, waitedMs } = await tallyingWaits(() => acquireLock(path, options));
    if (waitedMs > 0) line.waitEnded = Date.now();
    if (behind || waitedMs > 0) countWait(asked);
    return value;
  });
}

const browsersLock = (host: Pick<HostPaths, 'locks'>): string => join(host.locks, 'browsers');

const browserOptions = (
  hold: QuietOptions
): { label: string; waitMs: number; info?: Readonly<Record<string, string>> } => ({
  label: 'browser slots',
  waitMs: hold.waitMs ?? COMMAND_WAIT_MS,
  ...(hold.info === undefined ? {} : { info: hold.info }),
});

const quietInterrupted = (): FireForgeError =>
  new FireForgeError('interrupted', 'Interrupted while waiting for a quiet browser slot.', {
    exitCode: ExitCode.TERMINATED,
  });

/**
 * Acquires one in-process browser slot inside an exclusive quiet hold so quiet
 * multi-browser lanes never exceed `host.browserSlots` while still excluding
 * all other processes via the exclusive host `browsers` lock. Because the host
 * lock is already held by this process, sibling browsers queue in FIFO order
 * without a lock-timeout expiry and cancel immediately on shutdown.
 */
async function acquireQuietSlot(quietHold: QuietHold, limit: number): Promise<HostHold> {
  if (isShuttingDown()) throw quietInterrupted();
  const pool = (quietHold.slots ??= { limit, active: 0, waiters: [] });
  const makeHold = (): HostHold => {
    let released = false;
    return {
      release() {
        if (released) return Promise.resolve();
        released = true;
        if (isShuttingDown()) {
          pool.active = Math.max(0, pool.active - 1);
          while (pool.waiters.length > 0) pool.waiters.shift()?.cancel();
          return Promise.resolve();
        }
        const next = pool.waiters.shift();
        if (next !== undefined) next.wake();
        else pool.active = Math.max(0, pool.active - 1);
        return Promise.resolve();
      },
    };
  };
  if (pool.active < pool.limit) {
    pool.active += 1;
    return makeHold();
  }
  const since = Date.now();
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let unsub: () => void = () => undefined;
    const entry: QuietSlotWaiter = {
      wake: (): void => {
        if (settled) return;
        settled = true;
        unsub();
        if (isShuttingDown()) {
          pool.active = Math.max(0, pool.active - 1);
          reject(quietInterrupted());
          return;
        }
        resolve();
      },
      cancel: (): void => {
        if (settled) return;
        settled = true;
        unsub();
        reject(quietInterrupted());
      },
    };
    unsub = onShutdown('stop', () => {
      const idx = pool.waiters.indexOf(entry);
      if (idx >= 0) pool.waiters.splice(idx, 1);
      entry.cancel();
    });
    pool.waiters.push(entry);
  });
  countWait(since);
  return makeHold();
}

/**
 * Takes one of the host's browser slots, for one test browser at work: a
 * test run takes one per browser it has at work at once, before the display
 * and the ports of that browser, and holds it until that browser's tests
 * have ended. On a host whose `host.json` sets no `browserSlots` nothing
 * counts browsers and nothing is taken.
 *
 * Inside a quiet run of this process, callers share an in-process pool bounded
 * by `host.browserSlots` while the exclusive host `browsers` lock keeps all
 * other processes out. A callback that outlives its quiet run has no such pass.
 *
 * @param host - The host locations
 * @param hold - How long to wait for a slot (default {@link COMMAND_WAIT_MS}; zero does not wait), and what the holder tells whoever waits on it
 * @returns The held slot. The caller must release it
 * @throws `lock-timeout` (exit code 15) naming the holders when the wait expires,
 *   `host-config-invalid` (exit code 2) when `host.json` does not match its schema
 */
export async function holdBrowserSlot(
  host: Pick<HostPaths, 'root' | 'locks'>,
  hold: QuietOptions
): Promise<HostHold> {
  const { browserSlots } = await readHostConfig(host);
  if (browserSlots === undefined) return NOTHING_HELD;
  const quiet = join(host.locks, 'quiet');
  const inside = insideQuiet.getStore();
  if (inside?.path === quiet && quietHolds.get(quiet) === inside.hold) {
    if ((await inside.hold.lock).browsers) {
      return acquireQuietSlot(inside.hold, browserSlots);
    }
  }
  return takeSlotInTurn(browsersLock(host), {
    ...browserOptions(hold),
    mode: 'shared',
    limit: browserSlots,
  });
}

/**
 * Takes what a quiet run holds: the quiet lock alone and then, on a host
 * that counts browsers, every browser slot. The slots come second: no test
 * browser waits for the quiet lock while it holds one, so the two never wait
 * on each other.
 *
 * @throws `lock-timeout` (exit code 15) when a wait expires; nothing is held then
 */
async function holdHostQuiet(
  host: Pick<HostPaths, 'root' | 'locks'>,
  hold: QuietOptions
): Promise<QuietHeld> {
  const quiet = await acquireLock(join(host.locks, 'quiet'), {
    ...quietOptions(hold),
    mode: 'exclusive',
  });
  try {
    const { browserSlots } = await readHostConfig(host);
    if (browserSlots === undefined) return { release: () => quiet.release(), browsers: false };
    const slots = await acquireLock(browsersLock(host), {
      ...browserOptions(hold),
      mode: 'exclusive',
    });
    return {
      browsers: true,
      async release() {
        await slots.release();
        await quiet.release();
      },
    };
  } catch (error: unknown) {
    await quiet.release();
    throw error;
  }
}

/**
 * Runs `body` holding the host's quiet lock. A compile holds it shared, so
 * compiles overlap each other as the build slots allow. A test run that must
 * not share the host with a compile holds it exclusively: it waits for the
 * compiles under way, and a compile that starts meanwhile waits for it. On a
 * host that counts browsers (`browserSlots`) such a run also takes every
 * browser slot on the host: it waits for other commands' browsers to finish,
 * keeps other commands out while it runs, and paces its own browsers through
 * an in-process pool bounded by `browserSlots`.
 *
 * The quiet runs of one process share one exclusive hold, so a gate runs two
 * quiet entries at once, and a compile waits until the last of them has
 * ended; the lock names the run that took it. A quiet run of another process
 * waits as a compile does. A compile that a quiet run starts itself passes
 * the hold only while that run is the only one sharing it, and for the lock
 * the hold was taken for; no quiet run joins the hold while such a compile
 * runs, and the hold is not let go before it ends. Any other compile of the
 * process waits for the hold like a stranger's, one that outlives its hold
 * included.
 *
 * @param host - The host locations
 * @param hold - `mode`, how long to wait (default {@link COMMAND_WAIT_MS}), and what the holder tells whoever waits on it
 * @param body - The work
 * @throws `lock-timeout` (exit code 15) naming the holders when the wait expires
 */
export async function withQuiet<T>(
  host: Pick<HostPaths, 'root' | 'locks'>,
  hold: {
    mode: 'exclusive' | 'shared';
    waitMs?: number | undefined;
    info?: Readonly<Record<string, string>>;
  },
  body: () => Promise<T>
): Promise<T> {
  const path = join(host.locks, 'quiet');
  if (hold.mode === 'shared') {
    const held = await holdQuietShared(host, hold);
    try {
      return await body();
    } finally {
      await held.release();
    }
  }
  let shared = quietHolds.get(path);
  // A compile that passed the hold is under way: no run joins until it has ended.
  while (shared !== undefined && shared.compiles.size > 0) {
    await compilesEnd(shared);
    shared = quietHolds.get(path);
  }
  const joins = shared !== undefined;
  if (shared === undefined) {
    const taking: QuietHold = {
      runs: 0,
      lock: holdHostQuiet(host, hold),
      compiles: new Set(),
    };
    quietHolds.set(path, taking);
    // A hold that never came is no hold to join: the next quiet run asks for the lock itself.
    taking.lock.catch(() => {
      if (quietHolds.get(path) === taking) quietHolds.delete(path);
    });
    shared = taking;
  }
  shared.runs += 1;
  try {
    const since = Date.now();
    await shared.lock;
    // A run that joined the hold waited for the lock another run of the process asked for.
    if (joins) countWait(since);
    return await insideQuiet.run({ path, hold: shared }, body);
  } finally {
    shared.runs -= 1;
    if (shared.runs === 0) {
      // Forgotten before it is let go, so a quiet run that starts meanwhile asks for the lock anew, behind whoever waits.
      if (quietHolds.get(path) === shared) quietHolds.delete(path);
      await compilesEnd(shared);
      await shared.lock.then(
        (lock) => lock.release(),
        () => undefined
      );
    }
  }
}

/** Who holds the host's locks right now. */
export interface HostLockState {
  /** The display lock. */
  display: LockStatus;
  /** The build slots: `slots` is the limit of `host.json`, the holders are the compiles using one. */
  build: LockStatus & { slots: number };
  /** The quiet lock: compiles hold it shared, the quiet entries of one gate exclusively. */
  quiet: LockStatus;
  /**
   * The browser slots: `slots` is the limit of `host.json`, absent on a host
   * that counts no browsers; the holders are the test browsers at work, or
   * the quiet entries of one gate holding every slot.
   */
  browsers: LockStatus & { slots: number | undefined };
}

/**
 * Reports who holds the display, the build slots, the quiet lock and the
 * browser slots, without taking or changing any of them.
 *
 * @param host - The host locations
 * @throws `host-config-invalid` (exit code 2) when `host.json` does not match its schema
 */
export async function readHostLocks(
  host: Pick<HostPaths, 'root' | 'locks'>
): Promise<HostLockState> {
  const { buildSlots, browserSlots } = await readHostConfig(host);
  return {
    display: await readLockStatus(join(host.locks, 'display')),
    build: { ...(await readLockStatus(join(host.locks, 'build'))), slots: buildSlots },
    quiet: await readLockStatus(join(host.locks, 'quiet')),
    browsers: { ...(await readLockStatus(browsersLock(host))), slots: browserSlots },
  };
}
