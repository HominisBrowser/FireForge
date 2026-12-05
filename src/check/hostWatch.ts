// SPDX-License-Identifier: EUPL-1.2
/**
 * Watches the host while a gate entry runs for the three things that make a
 * red say nothing about the commit: the process did not run for a while (the
 * host slept, or the process was stopped), the host lost its network, and no
 * display was awake.
 *
 * A suspension is read from the watch's own timer: a tick that comes much
 * later than it was due means nothing ran in between. The network is read
 * from the interfaces: it is there while an interface other than loopback or
 * a tunnel has an address beyond link-local. The display is read from the
 * operating system where it says ({@link readDisplayAwake}). A loss of the
 * network or the display counts only once a sample saw it there, so a run
 * that started offline or with a sleeping display is not excused by it.
 */
import { networkInterfaces } from 'node:os';

import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { info } from '../kernel/log.js';
import { wakeDisplay } from '../kernel/process/index.js';
import { isShuttingDown } from '../kernel/signals.js';
import { formatDuration, sleep } from '../kernel/time.js';
import { readDisplayAwake } from './hostDisplay.js';
import type { GateEntry } from './record.js';

/** Something the host did during a run. */
export interface Disturbance {
  kind: 'suspended' | 'network-lost' | 'display-asleep';
  /** Seconds into the run when it began. */
  after: number;
  /** How long it lasted, in seconds; absent for a network or display still away when the run ended. */
  seconds?: number;
}

/** A watch on the host. */
export interface HostWatch {
  /**
   * Stops watching and gives what happened, in the order it began.
   *
   * @param thorough - Read the display once more first, for a run whose result the host could explain
   */
  stop(thorough?: boolean): Promise<Disturbance[]>;
}

/** Where the watch reads the host. */
export interface WatchSources {
  now: () => number;
  /** Whether the host has a network. */
  online: () => boolean;
  /** Whether a display is awake; undefined when the host does not say. */
  display: () => Promise<boolean | undefined>;
  /** Wakes the display, for a run that follows one the display slept through. */
  wake: () => void;
  /** How often the clock and the network are sampled, in milliseconds. */
  tickMs: number;
  /** How often the display is read, in milliseconds. */
  displayMs: number;
}

const TICK_MS = 2_000;
/** A display reading starts two programs, so it is taken less often than a tick. */
const DISPLAY_MS = 10_000;
/** A tick this much later than due means the process did not run in between. */
const SUSPENDED_MS = 30_000;
/** Disturbances kept per run; a host that flaps says the same with fewer. */
const KEPT = 8;
/** How long a rerun waits for a network or a display that went away to come back. */
const HOST_BACK_MS = 10 * 60_000;

/** Link-local addresses, which an interface carries with no network at all. */
const LINK_LOCAL = /^(?:169\.254\.|fe[89ab][0-9a-f]:)/i;
/** Tunnels ride on another interface: a VPN's address can outlast the link under it. */
const TUNNEL = /^(?:utun|ipsec|ppp|gif|stf|tun|tap|wg)\d/;

/**
 * Whether an interface other than loopback or a tunnel has an address beyond
 * link-local.
 *
 * @param interfaces - `os.networkInterfaces()`
 */
export function hasNetwork(interfaces: ReturnType<typeof networkInterfaces>): boolean {
  return Object.entries(interfaces).some(
    ([name, addresses]) =>
      !TUNNEL.test(name) &&
      (addresses ?? []).some((entry) => !entry.internal && !LINK_LOCAL.test(entry.address))
  );
}

/**
 * A reading that the callers who ask while one is under way share. The
 * watches of entries that run at once then start one reading of the host
 * between them, not one each, and every watch still keeps what it saw for
 * its own entry.
 *
 * @param read - Takes one reading
 * @returns A reader that joins the reading under way, if there is one
 */
export function sharedReading<T>(read: () => Promise<T>): () => Promise<T> {
  let underWay: Promise<T> | undefined;
  return () => {
    underWay ??= read().finally(() => {
      underWay = undefined;
    });
    return underWay;
  };
}

const HOST: WatchSources = {
  now: Date.now,
  online: () => hasNetwork(networkInterfaces()),
  display: sharedReading(() => readDisplayAwake()),
  wake: () => {
    wakeDisplay();
  },
  tickMs: TICK_MS,
  displayMs: DISPLAY_MS,
};

const seconds = (ms: number): number => Math.max(0, Math.round(ms / 1000));

/** Something the host has that a run can lose: it counts as lost only after it was seen there. */
function tracked(
  kind: Disturbance['kind'],
  started: number,
  seen: Disturbance[]
): (there: boolean | undefined, at: number) => void {
  let wasThere = false;
  let away: { entry: Disturbance; since: number } | undefined;
  return (there, at) => {
    if (there === undefined) return;
    if (there) {
      wasThere = true;
      if (away !== undefined) away.entry.seconds = seconds(at - away.since);
      away = undefined;
    } else if (wasThere && away === undefined) {
      away = { entry: { kind, after: seconds(at - started) }, since: at };
      if (seen.length < KEPT) seen.push(away.entry);
    }
  };
}

/**
 * Starts watching the host. The timer never keeps the process alive.
 *
 * @param sources - Where the host is read (default the host)
 */
export function watchHost(sources: WatchSources = HOST): HostWatch {
  const started = sources.now();
  const seen: Disturbance[] = [];
  const network = tracked('network-lost', started, seen);
  const display = tracked('display-asleep', started, seen);
  let last = started;
  let displayRead = Number.NEGATIVE_INFINITY;
  let reading: Promise<void> = Promise.resolve();
  let busy = false;

  const readDisplay = (): void => {
    const at = sources.now();
    displayRead = at;
    busy = true;
    reading = sources
      .display()
      .then(
        (awake) => {
          display(awake, at);
        },
        () => undefined
      )
      .finally(() => {
        busy = false;
      });
  };

  const sample = (): void => {
    const now = sources.now();
    if (now - last >= sources.tickMs + SUSPENDED_MS && seen.length < KEPT) {
      seen.push({
        kind: 'suspended',
        after: seconds(last - started),
        seconds: seconds(now - last),
      });
    }
    last = now;
    try {
      network(sources.online(), now);
    } catch {
      // A host whose interfaces cannot be read says nothing about its network.
    }
    if (!busy && now - displayRead >= sources.displayMs) readDisplay();
  };

  sample();
  const timer = setInterval(sample, sources.tickMs);
  timer.unref();
  return {
    async stop(thorough = false) {
      clearInterval(timer);
      sample();
      await reading;
      if (thorough && sources.now() > displayRead) {
        readDisplay();
        await reading;
      }
      return [...seen].sort((a, b) => a.after - b.after);
    },
  };
}

/**
 * Waits for the host to have its network and an awake display, for a run
 * that follows one they left. A display that sleeps is woken once.
 *
 * @param limitMs - How long to wait at most
 * @param sources - Where the host is read (default the host)
 * @returns Whether the host is ready
 */
export async function hostBack(
  limitMs: number = HOST_BACK_MS,
  sources: WatchSources = HOST
): Promise<boolean> {
  const deadline = sources.now() + limitMs;
  let woken = false;
  for (;;) {
    let online = true;
    let awake: boolean | undefined;
    try {
      online = sources.online();
      awake = await sources.display();
    } catch {
      // A host that cannot be read is not waited for.
    }
    if (online && awake !== false) return true;
    if (sources.now() >= deadline || isShuttingDown()) return false;
    if (awake === false && !woken) {
      woken = true;
      sources.wake();
    }
    await sleep(Math.min(sources.tickMs, Math.max(0, deadline - sources.now())));
  }
}

/**
 * What the host did, for a person: "the host did not run for 12m 3s, 25m 0s
 * in, and the network went away 25m 10s in for 40s, and no display was awake
 * 26m 0s in for 2m 5s".
 *
 * @param seen - From a watch
 */
export function renderDisturbed(seen: readonly Disturbance[]): string {
  return seen
    .map((entry) => {
      const at = `${formatDuration(entry.after * 1000)} in`;
      if (entry.kind === 'suspended') {
        return `the host did not run for ${formatDuration((entry.seconds ?? 0) * 1000)}, ${at}`;
      }
      if (entry.kind === 'display-asleep') {
        return entry.seconds === undefined
          ? `no display was awake ${at} and none woke`
          : `no display was awake ${at} for ${formatDuration(entry.seconds * 1000)}`;
      }
      return entry.seconds === undefined
        ? `the network went away ${at} and stayed away`
        : `the network went away ${at} for ${formatDuration(entry.seconds * 1000)}`;
    })
    .join(', and ');
}

/** The test files a red failed in, for a person, and when the last of them ended, in milliseconds since the epoch. */
export interface Failed {
  what: string;
  endedAt: number;
}

/** What an entry's work came to under the host watch. */
export interface Decided<T> {
  result: T;
  /** The first run, when it was red on a disturbed host and the work ran again; `ended` says when its failing tests ended. */
  first?: { result: T; disturbed: Disturbance[]; ended?: string | undefined };
  /** Set when `result` is red and the host was disturbed during the run it came from. */
  disturbed?: Disturbance[];
  /** Set when `result` is a red that was not run again though the host was disturbed: why. */
  notExcused?: string;
}

/** How {@link decide} reads the host. */
export interface HostReaders {
  watch: () => HostWatch;
  /** Waits for the network and the display, `limitMs` at most (default ten minutes); whether they are there. */
  back: (limitMs?: number) => Promise<boolean>;
}

const READERS: HostReaders = { watch: () => watchHost(), back: (limitMs) => hostBack(limitMs) };

/** The error of an entry whose work a signal ended: an interrupt, not a result. */
export const interrupted = (): FireForgeError =>
  new FireForgeError('interrupted', 'The command was interrupted while an entry ran.', {
    exitCode: ExitCode.TERMINATED,
  });

/** What to do about an entry the host kept from judging the commit. */
const HOST_HINT = 'Run it again on a host that stays awake and online.';

/**
 * Whether what the host did can have caused a red: it did something, and
 * not only after every failing test file had ended. The watch notes a
 * disturbance up to one reading of the display after it began.
 */
const explains = (
  was: true | Failed,
  run: { seen: readonly Disturbance[]; began: number }
): boolean =>
  was === true
    ? run.seen.length > 0
    : run.seen.some((entry) => run.began + entry.after * 1000 - DISPLAY_MS < was.endedAt);

/**
 * Runs an entry's work with the host watched. A red that came while the host
 * slept, lost its network or had no display awake says nothing about the
 * commit, so the work runs once more, after the network and the display are
 * back, and that run decides: its pass
 * stands, and its red is the commit's unless the host was disturbed again.
 * A pass is never run again, and a red on a quiet host is never excused. A
 * red that says when its failing test files ended is excused only by a
 * disturbance that began before the last of them ended: a file that began
 * after a disturbance ended counts too, since what the host did can outlast it.
 *
 * @param id - The entry, for the messages
 * @param work - One run of the entry
 * @param red - Whether a result is a red the host could have caused, or what failed in it and when that ended
 * @param between - Runs before the second run, given the first result, to keep what the first left
 * @param host - How the host is read (default the host)
 */
export async function decide<T>(
  id: string,
  work: () => Promise<T>,
  red: (result: T) => boolean | Failed,
  between?: (first: T) => Promise<void>,
  host: HostReaders = READERS
): Promise<Decided<T>> {
  const watched = async (): Promise<{ result: T; seen: Disturbance[]; began: number }> => {
    const began = Date.now();
    const watch = host.watch();
    let result: T;
    try {
      result = await work();
    } catch (error: unknown) {
      await watch.stop();
      throw error;
    }
    // What work a signal ended came to says nothing, and nothing runs again while the command ends.
    if (isShuttingDown()) {
      await watch.stop();
      throw interrupted();
    }
    return { result, seen: await watch.stop(red(result) !== false), began };
  };
  const first = await watched();
  const was = red(first.result);
  if (was === false || first.seen.length === 0) return { result: first.result };
  const what = renderDisturbed(first.seen);
  const ended =
    was === true ? undefined : `${was.what} ended ${formatDuration(was.endedAt - first.began)} in`;
  if (ended !== undefined && !explains(was, first)) {
    info(`Gate: ${id} was red, and ${ended}, before ${what}; it is not run again.`);
    return {
      result: first.result,
      notExcused: `the host was disturbed only after the failing tests had ended: ${ended}, and ${what}`,
    };
  }
  if (!(await host.back(0))) {
    info(
      `Gate: ${id} was red while ${what}; waiting for the network and the display before it runs once more.`
    );
    const back = await host.back();
    if (isShuttingDown()) throw interrupted();
    if (!back) {
      info(`Gate: the host did not come back, so ${id} is not run again.`);
      return { result: first.result, disturbed: first.seen };
    }
  }
  info(
    `Gate: ${id} was red while ${what}, which says nothing about the commit; it runs once more.`
  );
  await between?.(first.result);
  const second = await watched();
  const again = red(second.result);
  return {
    result: second.result,
    first: { result: first.result, disturbed: first.seen, ended },
    ...(again !== false && explains(again, second) ? { disturbed: second.seen } : {}),
  };
}

/** What {@link decide} adds to the entry of a result. */
export function hostNotes<T>(
  decided: Decided<T>,
  detail: (result: T) => string,
  kept?: string
): Pick<GateEntry, 'rerun' | 'disturbed' | 'blocked' | 'hint' | 'notExcused'> {
  return {
    ...(decided.notExcused === undefined ? {} : { notExcused: decided.notExcused }),
    ...(decided.first === undefined
      ? {}
      : {
          rerun: {
            detail:
              detail(decided.first.result) +
              (decided.first.ended === undefined ? '' : `; ${decided.first.ended}`),
            disturbed: decided.first.disturbed,
            ...(kept === undefined ? {} : { artifacts: kept }),
          },
        }),
    ...(decided.disturbed === undefined
      ? {}
      : { disturbed: decided.disturbed, blocked: 'host' as const, hint: HOST_HINT }),
  };
}
