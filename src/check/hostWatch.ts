// SPDX-License-Identifier: EUPL-1.2
/**
 * Watches the host while a gate entry runs for the things that make a red say
 * nothing about the commit: the process did not run for a while (the host
 * slept, or the process was stopped), the host lost its network, no display
 * was awake, and, for an entry with a window, input reached the host (a key
 * press or the pointer: a person at the machine).
 *
 * A suspension is read from the watch's own timer: a tick that comes much
 * later than it was due means nothing ran in between. The network is read
 * from the interfaces: it is there while an interface other than loopback or
 * a tunnel has an address beyond link-local. The display is read from the
 * operating system where it says ({@link readDisplayAwake}). A loss of the
 * network or the display counts only once a sample saw it there, so a run
 * that started offline or with a sleeping display is not excused by it.
 * Input is read from the time since the host last had any ({@link readInputIdle}):
 * it fell inside the run when that last input came after the watch began.
 */
import { networkInterfaces } from 'node:os';

import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { info } from '../kernel/log.js';
import { wakeDisplay } from '../kernel/process/awake.js';
import { run } from '../kernel/process/spawn.js';
import { isShuttingDown } from '../kernel/signals.js';
import { formatDuration, sleep } from '../kernel/time.js';
import type { GateEntry } from './record.js';

/** Something the host did during a run. */
export interface Disturbance {
  kind: 'suspended' | 'network-lost' | 'display-asleep' | 'input';
  /** Seconds into the run when it began. */
  after: number;
  /** How long it lasted, in seconds (for input, until the last one seen); absent for a network or display still away when the run ended. */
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
  /**
   * The least time, in seconds, between a reading and the host's last input
   * while the watch ran, when input was watched and the host says; stops
   * changing once the watch is stopped.
   */
  leastIdle?(): number | undefined;
}

/** Where the watch reads the host. */
export interface WatchSources {
  now: () => number;
  /** Whether the host has a network. */
  online: () => boolean;
  /** Whether a display is awake; undefined when the host does not say. */
  display: () => Promise<boolean | undefined>;
  /** Seconds since the host last had input; undefined when the host does not say. Absent when input is not read. */
  idle?: () => Promise<number | undefined>;
  /** Wakes the display, for a run that follows one the display slept through. */
  wake: () => void;
  /** How often the clock and the network are sampled, in milliseconds. */
  tickMs: number;
  /** How often the display is read, in milliseconds. */
  displayMs: number;
  /** How often the input is read, in milliseconds. */
  inputMs?: number;
}

const TICK_MS = 2_000;
/** A display reading starts two programs, so it is taken less often than a tick. */
const DISPLAY_MS = 10_000;
/** Input is a single process's reading, and a key press is short: it is read twice as often as the display. */
const INPUT_MS = 5_000;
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
  idle: sharedReading(() => readInputIdle()),
  wake: () => {
    wakeDisplay();
  },
  tickMs: TICK_MS,
  displayMs: DISPLAY_MS,
  inputMs: INPUT_MS,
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
 * @param options - `input` also watches for input, for an entry with a window
 */
export function watchHost(
  sources: WatchSources = HOST,
  options: { input?: boolean; display?: boolean } = {}
): HostWatch {
  const started = sources.now();
  const seen: Disturbance[] = [];
  const network = tracked('network-lost', started, seen);
  const watchDisplay = options.display !== false;
  const display = tracked('display-asleep', started, seen);
  let last = started;
  let displayRead = Number.NEGATIVE_INFINITY;
  let reading: Promise<void> = Promise.resolve();
  let busy = false;
  const idleOf = options.input === true ? sources.idle : undefined;
  let inputRead = Number.NEGATIVE_INFINITY;
  let inputReading: Promise<void> = Promise.resolve();
  let inputBusy = false;
  let leastIdle: number | undefined;
  let input: { entry: Disturbance; firstAt: number; lastAt: number } | undefined;

  const readInput = (): void => {
    if (idleOf === undefined) return;
    const at = sources.now();
    inputRead = at;
    inputBusy = true;
    inputReading = idleOf()
      .then(
        (idle) => {
          if (idle === undefined) return;
          leastIdle = leastIdle === undefined ? idle : Math.min(leastIdle, idle);
          const inputAt = at - idle * 1000;
          // The last input came after the watch began: it fell inside the run.
          if (inputAt <= started) return;
          if (input === undefined) {
            input = {
              entry: { kind: 'input', after: seconds(inputAt - started), seconds: 0 },
              firstAt: inputAt,
              lastAt: inputAt,
            };
            if (seen.length < KEPT) seen.push(input.entry);
          } else if (inputAt > input.lastAt) {
            input.lastAt = inputAt;
            input.entry.seconds = seconds(inputAt - input.firstAt);
          }
        },
        () => undefined
      )
      .finally(() => {
        inputBusy = false;
      });
  };

  const readDisplay = (): void => {
    if (!watchDisplay) return;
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
    if (watchDisplay && !busy && now - displayRead >= sources.displayMs) readDisplay();
    if (!inputBusy && now - inputRead >= (sources.inputMs ?? INPUT_MS)) readInput();
  };

  sample();
  const timer = setInterval(sample, sources.tickMs);
  timer.unref();
  return {
    async stop(thorough = false) {
      clearInterval(timer);
      sample();
      await reading;
      if (watchDisplay && thorough && sources.now() > displayRead) {
        readDisplay();
        await reading;
      }
      await inputReading;
      if (idleOf !== undefined && sources.now() > inputRead) {
        readInput();
        await inputReading;
      }
      return [...seen].sort((a, b) => a.after - b.after);
    },
    leastIdle: () => (leastIdle === undefined ? undefined : Math.round(leastIdle * 10) / 10),
  };
}

/**
 * Waits for the host to have its network and (for headed entries) an awake
 * display, for a run that follows one they left. A display that sleeps is woken once.
 *
 * @param limitMs - How long to wait at most
 * @param sources - Where the host is read (default the host)
 * @param options - Set `display: false` for headless entries that do not require an awake display
 * @returns Whether the host is ready
 */
export async function hostBack(
  limitMs: number = HOST_BACK_MS,
  sources: WatchSources = HOST,
  options: { display?: boolean } = {}
): Promise<boolean> {
  const checkDisplay = options.display !== false;
  const deadline = sources.now() + limitMs;
  let woken = false;
  for (;;) {
    let online = true;
    let awake: boolean | undefined;
    try {
      online = sources.online();
      awake = checkDisplay ? await sources.display() : true;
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
      if (entry.kind === 'input') {
        return (entry.seconds ?? 0) === 0
          ? `input reached the host ${at}`
          : `input reached the host ${at} and went on for ${formatDuration((entry.seconds ?? 0) * 1000)}`;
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
  /** The least time in seconds since the host's last input at any reading during the runs; set only for an entry whose input was watched and read. */
  idle?: number;
}

/** What one run of an entry gave under the watch. */
interface Watched<T> {
  result: T;
  seen: Disturbance[];
  began: number;
  idle: number | undefined;
}

/** The least idle time of the runs that read one, as the part of a decision that says it. */
function idleOf(...runs: readonly { idle: number | undefined }[]): { idle?: number } {
  const read = runs.flatMap((run) => (run.idle === undefined ? [] : [run.idle]));
  return read.length === 0 ? {} : { idle: Math.min(...read) };
}

/** How {@link decide} reads the host. */
export interface HostReaders {
  /** Starts a watch; `input` also watches for input, which only an entry with a window has reason to. */
  watch: (options?: { input?: boolean }) => HostWatch;
  /** Whether the entry has a window, so that input is watched and counts. */
  input?: boolean;
  /** Waits for the network and the display, `limitMs` at most (default ten minutes); whether they are there. */
  back: (limitMs?: number) => Promise<boolean>;
}

const READERS: HostReaders = {
  watch: (options) => watchHost(HOST, { ...options, display: options?.input === true }),
  back: (limitMs) => hostBack(limitMs, HOST, { display: false }),
};

/**
 * The readers for an entry that runs with a window: the host's, with display
 * and input watched as well.
 */
export const HEADED_READERS: HostReaders = {
  watch: (options) => watchHost(HOST, { ...options, display: true }),
  input: true,
  back: (limitMs) => hostBack(limitMs, HOST, { display: true }),
};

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
  const watched = async (): Promise<Watched<T>> => {
    const began = Date.now();
    const watch = host.watch({ input: host.input === true });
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
    const seen = await watch.stop(red(result) !== false);
    return { result, seen, began, idle: watch.leastIdle?.() };
  };
  const first = await watched();
  const was = red(first.result);
  if (was === false || first.seen.length === 0) return { result: first.result, ...idleOf(first) };
  const what = renderDisturbed(first.seen);
  const ended =
    was === true ? undefined : `${was.what} ended ${formatDuration(was.endedAt - first.began)} in`;
  if (ended !== undefined && !explains(was, first)) {
    info(`Gate: ${id} was red, and ${ended}, before ${what}; it is not run again.`);
    return {
      result: first.result,
      notExcused: `the host was disturbed only after the failing tests had ended: ${ended}, and ${what}`,
      ...idleOf(first),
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
      return { result: first.result, disturbed: first.seen, ...idleOf(first) };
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
    ...idleOf(first, second),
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

/** How long one reading may take. */
const READ_TIMEOUT_MS = 5_000;
/** The graphics bit of the root power domain's `System Capabilities`. */
const GRAPHICS_CAPABILITY = 0x2;

const property = (text: string, key: string): string | undefined =>
  new RegExp(`"${key}"\\s*=\\s*([^\\n]+)`).exec(text)?.[1]?.trim();

interface Display {
  asleep: boolean;
  internal: boolean;
}

/** The displays `system_profiler SPDisplaysDataType` lists as online: each is a name line and its rows. */
function onlineDisplays(profile: string): Display[] {
  const entries: (Display & { online: boolean })[] = [];
  for (const line of profile.split('\n')) {
    const row = line.trim();
    if (/^[^:]+:$/.test(row)) entries.push({ online: false, asleep: false, internal: false });
    const entry = entries.at(-1);
    if (entry === undefined) continue;
    if (row === 'Online: Yes') entry.online = true;
    else if (row === 'Display Asleep: Yes') entry.asleep = true;
    else if (row === 'Connection Type: Internal') entry.internal = true;
  }
  return entries.filter((entry) => entry.online);
}

/**
 * Whether a display is awake: graphics on, and a display online that neither
 * sleeps nor sits behind a closed lid. A closed lid takes out only the
 * built-in panel, so a docked laptop keeps its external display.
 *
 * @param rootDomain - `ioreg -r -k AppleClamshellState -d1`, or undefined when it could not be read
 * @param profile - `system_profiler SPDisplaysDataType`, or undefined when it could not be read
 * @returns Undefined when nothing readable says either way
 */
export function displayAwake(
  rootDomain: string | undefined,
  profile: string | undefined
): boolean | undefined {
  const capabilities =
    rootDomain === undefined ? undefined : property(rootDomain, 'System Capabilities');
  if (
    capabilities !== undefined &&
    /^\d+$/.test(capabilities) &&
    (Number(capabilities) & GRAPHICS_CAPABILITY) === 0
  ) {
    return false;
  }
  const lidClosed =
    rootDomain !== undefined && property(rootDomain, 'AppleClamshellState') === 'Yes';
  if (profile === undefined) return undefined;
  const displays = onlineDisplays(profile);
  // A profile that names no online display may be one this reader does not understand.
  if (displays.length === 0) return undefined;
  return displays.some((display) => !display.asleep && !(lidClosed && display.internal));
}

/** A host program's output, or undefined when it failed or took too long. */
async function reading(program: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const result = await run(program, args, { timeoutMs: READ_TIMEOUT_MS, timeoutIsResult: true });
    return result.exitCode === 0 && !result.timedOut && !result.truncated
      ? result.stdout
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a display of this host is awake right now.
 *
 * @param platform - The platform to read (default this one)
 * @returns Undefined off macOS, and when the displays could not be read
 */
export async function readDisplayAwake(
  platform: NodeJS.Platform = process.platform
): Promise<boolean | undefined> {
  if (platform !== 'darwin') return undefined;
  const rootDomain = await reading('/usr/sbin/ioreg', ['-r', '-k', 'AppleClamshellState', '-d1']);
  // Avoid spawning system_profiler when root power domain already reports graphics disabled.
  if (displayAwake(rootDomain, undefined) === false) return false;
  return displayAwake(
    rootDomain,
    await reading('/usr/sbin/system_profiler', ['SPDisplaysDataType'])
  );
}

/**
 * The seconds since the last input an `ioreg` listing of `IOHIDSystem` says.
 *
 * @param listing - `ioreg -r -d 4 -c IOHIDSystem`
 * @returns The least idle time it lists, or undefined when it lists none
 */
export function parseIdleSeconds(listing: string): number | undefined {
  const idle = [...listing.matchAll(/"HIDIdleTime"\s*=\s*(\d+)/g)]
    .map((match) => Number(match[1]) / 1e9)
    .filter((seconds) => Number.isFinite(seconds));
  return idle.length === 0 ? undefined : Math.min(...idle);
}

/**
 * Seconds since the host last had input.
 *
 * @param platform - The platform to read (default this one)
 * @returns Undefined off macOS, and when the host does not say
 */
export async function readInputIdle(
  platform: NodeJS.Platform = process.platform
): Promise<number | undefined> {
  if (platform !== 'darwin') return undefined;
  try {
    const result = await run('/usr/sbin/ioreg', ['-r', '-d', '4', '-c', 'IOHIDSystem'], {
      timeoutMs: READ_TIMEOUT_MS,
      timeoutIsResult: true,
    });
    if (result.exitCode !== 0 || result.timedOut || result.truncated) return undefined;
    return parseIdleSeconds(result.stdout);
  } catch {
    return undefined;
  }
}
