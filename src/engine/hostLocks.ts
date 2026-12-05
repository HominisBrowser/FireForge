// SPDX-License-Identifier: EUPL-1.2
/**
 * What every project and checkout on one host shares besides the workspace
 * pool: the host configuration file, and the locks that keep parallel
 * sessions from fighting over the screen and the CPU: the display, the build
 * slots, and the quiet lock a test run holds to keep compiles off the host.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isAbsolute, join } from 'node:path';

import { ExitCode } from '../kernel/errors.js';
import { readJsonIfExists } from '../kernel/json.js';
import {
  acquireLock,
  COMMAND_WAIT_MS,
  countWait,
  type HeldLock,
  type LockStatus,
  readLockStatus,
  withLock,
} from '../kernel/lock.js';
import { verbose, warn } from '../kernel/log.js';
import { holdAwake } from '../kernel/process/index.js';
import { type Infer, s } from '../kernel/schema.js';
import type { HostPaths } from '../project/index.js';

const HostConfigShape = {
  buildSlots: s
    .int({ min: 1 })
    .describe('How many compiles may run at once on this host')
    .default(1),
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
    hint: `Fix ${path}: it takes "buildSlots", "staticWorkspaces" and "maxWorkspaces" (counts), "minFreeGb" (a number), "slowCallMs" (milliseconds), "releaseSecrets" (a directory) and "keepAwake" (true or false).`,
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
 * Runs `body` holding one of the host's build slots, so no more compiles run
 * at once than `host.json` allows.
 *
 * @param host - The host locations
 * @param waitMs - How long to wait for a slot (default {@link COMMAND_WAIT_MS})
 * @param body - The compile
 * @throws `lock-timeout` (exit code 15) naming the holders when the wait expires
 */
export async function withBuildSlot<T>(
  host: Pick<HostPaths, 'root' | 'locks'>,
  waitMs: number | undefined,
  body: () => Promise<T>
): Promise<T> {
  const { buildSlots } = await readHostConfig(host);
  return withLock(
    join(host.locks, 'build'),
    {
      mode: 'shared',
      limit: buildSlots,
      label: 'build',
      waitMs: waitMs ?? COMMAND_WAIT_MS,
    },
    body
  );
}

/**
 * The hold of the quiet lock the quiet runs of this process share: the lock
 * is taken alone once, by the first of them, and let go when the last ends.
 */
interface QuietHold {
  /** The quiet runs that share the hold, those still waiting for the lock included. */
  runs: number;
  lock: Promise<HeldLock>;
  /** The compiles that passed the lock inside the hold's only quiet run, while they run. */
  compiles: Set<Promise<unknown>>;
}

const quietHolds = new Map<string, QuietHold>();

/** Set inside a quiet run: the hold it shares and the lock path it was taken for. */
const insideQuiet = new AsyncLocalStorage<{ path: string; hold: QuietHold }>();

/** Waits until the compiles that passed the hold have ended. */
const compilesEnd = async (hold: QuietHold): Promise<void> => {
  while (hold.compiles.size > 0) await Promise.allSettled([...hold.compiles]);
};

/**
 * Runs `body` holding the host's quiet lock. A compile holds it shared, so
 * compiles overlap each other as the build slots allow. A test run that must
 * not share the host with a compile holds it exclusively: it waits for the
 * compiles under way, and a compile that starts meanwhile waits for it.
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
  host: Pick<HostPaths, 'locks'>,
  hold: {
    mode: 'exclusive' | 'shared';
    waitMs?: number | undefined;
    info?: Readonly<Record<string, string>>;
  },
  body: () => Promise<T>
): Promise<T> {
  const path = join(host.locks, 'quiet');
  const options = {
    label: 'quiet host',
    waitMs: hold.waitMs ?? COMMAND_WAIT_MS,
    ...(hold.info === undefined ? {} : { info: hold.info }),
  };
  if (hold.mode === 'shared') {
    const inside = insideQuiet.getStore();
    const sharing = inside?.path === path ? inside.hold : undefined;
    if (sharing === undefined || quietHolds.get(path) !== sharing || sharing.runs !== 1) {
      return withLock(path, { ...options, mode: 'shared' }, body);
    }
    const compile = body();
    sharing.compiles.add(compile);
    try {
      return await compile;
    } finally {
      sharing.compiles.delete(compile);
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
      lock: acquireLock(path, { ...options, mode: 'exclusive' }),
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
}

/**
 * Reports who holds the display, the build slots and the quiet lock, without
 * taking or changing any of them.
 *
 * @param host - The host locations
 * @throws `host-config-invalid` (exit code 2) when `host.json` does not match its schema
 */
export async function readHostLocks(
  host: Pick<HostPaths, 'root' | 'locks'>
): Promise<HostLockState> {
  const { buildSlots } = await readHostConfig(host);
  return {
    display: await readLockStatus(join(host.locks, 'display')),
    build: { ...(await readLockStatus(join(host.locks, 'build'))), slots: buildSlots },
    quiet: await readLockStatus(join(host.locks, 'quiet')),
  };
}
