// SPDX-License-Identifier: EUPL-1.2
/**
 * Says what the host was doing around a gate entry that did not pass, so a
 * red that came with a loaded host reads as one. It informs only: nothing here
 * changes a verdict or an exit code.
 */
import { readHostConfig, readHostLocks } from '../engine/hostLocks.js';
import { listWorkspaces } from '../engine/pool.js';
import type { HostPaths } from '../project/project.js';
import { listTestCopies } from '../test/testCopy.js';
import { type Busiest, loadReader, type LoadSample, type PeakLoad } from './hostLoad.js';
import { readCallMs } from './hostSpeed.js';
import type { GateLoad } from './record.js';

/** Another FireForge command and what it holds. */
export type OtherRun = NonNullable<GateLoad['others']>[number];

const KEPT_OTHERS = 8;

/** The commands other than `own` that hold pool workspaces or test copies, each by its process. */
export async function workspaceRuns(
  host: HostPaths,
  own: number = process.pid
): Promise<Map<number, OtherRun>> {
  const found = new Map<number, OtherRun>();
  for (const workspace of [...(await listWorkspaces(host)), ...(await listTestCopies(host))]) {
    for (const { pid, info } of workspace.holders) {
      if (pid === own) continue;
      const entry = found.get(pid) ?? { pid };
      found.set(pid, entry);
      entry.workspace =
        entry.workspace === undefined ? workspace.name : `${entry.workspace}, ${workspace.name}`;
      const { command, checkout } = info;
      if (command !== undefined) entry.command = command;
      if (checkout !== undefined) entry.checkout = checkout;
    }
  }
  return found;
}

/** Commands other than `own` that currently hold a pool workspace, a test copy, the display, or a build slot. */
export async function otherRuns(host: HostPaths, own: number = process.pid): Promise<OtherRun[]> {
  const found = await workspaceRuns(host, own).catch(() => new Map<number, OtherRun>());
  const other = (pid: number): OtherRun => {
    const known = found.get(pid) ?? { pid };
    found.set(pid, known);
    return known;
  };
  try {
    const locks = await readHostLocks(host);
    for (const holder of locks.display.holders) {
      if (holder.pid !== own) other(holder.pid).display = true;
    }
    for (const holder of locks.build.holders) {
      if (holder.pid !== own) other(holder.pid).build = true;
    }
  } catch {
    // What could be read stands.
  }
  return [...found.values()].sort((a, b) => a.pid - b.pid).slice(0, KEPT_OTHERS);
}

/** Formats one other running command for diagnostics. */
export function renderOther(run: OtherRun): string {
  const holds = [
    `PID ${run.pid}`,
    ...(run.display === true ? ['holding the display'] : []),
    ...(run.build === true ? ['compiling'] : []),
  ];
  return (
    (run.command ?? 'a command') +
    (run.checkout === undefined ? '' : ` from ${run.checkout}`) +
    (run.workspace === undefined ? '' : ` in ${run.workspace}`) +
    ` (${holds.join(', ')})`
  );
}

/** Where the samples come from. */
export interface LoadSources {
  sample: () => LoadSample | undefined;
  busiest: () => Promise<Busiest | undefined>;
  /** The other FireForge commands at work on the host; none when absent. */
  others?: () => Promise<OtherRun[]>;
  /** How long a git call takes now, with the limit it is held against; none when absent or not read. */
  speed?: () => Promise<{ callMs: number; limitMs: number } | undefined>;
}

/**
 * The host as the place the samples come from.
 *
 * @param host - The host locations, for the other FireForge commands at work
 */
export function hostLoad(host: HostPaths): LoadSources {
  return {
    sample: loadReader.sample,
    busiest: loadReader.busiest,
    others: () => otherRuns(host),
    speed: async () => {
      const { slowCallMs } = await readHostConfig(host);
      if (slowCallMs === 0) return undefined;
      const callMs = await readCallMs(host);
      return callMs === undefined ? undefined : { callMs, limitMs: slowCallMs };
    },
  };
}

const rounded = (value: number): number => Math.round(value * 100) / 100;

/** Default interval for mid-entry host-load sampling (15s). */
const PEAK_SAMPLE_MS = 15_000;

/**
 * Periodically samples the host's one-minute load average while an entry runs,
 * returning the highest mid-entry reading on `stop()`. The timer is unref'd so
 * it never keeps the process alive.
 */
export function watchPeakLoad(
  startedAt: number,
  options: { intervalMs?: number; sample?: () => LoadSample | undefined; now?: () => number } = {}
): { current: () => PeakLoad | undefined; stop: () => PeakLoad | undefined } {
  const read = options.sample ?? loadReader.sample;
  const now = options.now ?? Date.now;
  let peak: PeakLoad | undefined;
  const tick = (): void => {
    try {
      const current = read();
      if (current === undefined) return;
      if (peak === undefined || current.load > peak.load) {
        peak = { load: current.load, at: Math.max(0, Math.round((now() - startedAt) / 1000)) };
      }
    } catch {
      // A sample failure never disturbs the entry.
    }
  };
  const timer = setInterval(tick, options.intervalMs ?? PEAK_SAMPLE_MS);
  timer.unref();
  return {
    current: () => {
      tick();
      return peak;
    },
    stop: () => {
      clearInterval(timer);
      return peak;
    },
  };
}

/** Computes rounded load fields and high-load flag from start, end, and optional mid-entry peak. */
function loadMetrics(
  start: LoadSample | undefined,
  end: LoadSample | undefined,
  peak: PeakLoad | undefined
): { fields: Partial<GateLoad>; high: boolean } {
  if (start === undefined || end === undefined) return { fields: {}, high: false };
  const startRounded = rounded(start.load);
  const endRounded = rounded(end.load);
  const peakRounded = peak === undefined ? undefined : rounded(peak.load);
  const showPeak = peakRounded !== undefined && peakRounded > Math.max(startRounded, endRounded);
  const high = Math.max(start.load, end.load, peak?.load ?? 0) > end.cpus;
  return {
    high,
    fields: {
      cpus: end.cpus,
      start: startRounded,
      end: endRounded,
      ...(showPeak && peak !== undefined ? { peak: peakRounded, peakAt: peak.at } : {}),
    },
  };
}

/**
 * The host load over an entry, from the sample taken when it started, any
 * mid-entry peak, and one taken now. The busiest process outside this command
 * is named only when the load was above the CPU count; the other FireForge
 * commands at work and the speed reading are taken whatever the load, and
 * where the platform has no load average they stand alone.
 *
 * @param start - The sample from when the entry started
 * @param sources - Where samples come from
 * @param peak - Optional mid-entry peak sample
 * @returns Undefined when nothing could be read
 */
export async function attributeLoad(
  start: LoadSample | undefined,
  sources: LoadSources,
  peak?: PeakLoad
): Promise<GateLoad | undefined> {
  const end = (() => {
    try {
      return sources.sample();
    } catch {
      return undefined;
    }
  })();
  const { fields, high } = loadMetrics(start, end, peak);
  const busiest = high ? await sources.busiest().catch(() => undefined) : undefined;
  const others = (await sources.others?.().catch(() => undefined)) ?? [];
  const speed = await sources.speed?.().catch(() => undefined);
  const note: GateLoad = {
    ...fields,
    ...(busiest === undefined ? {} : { busiest }),
    ...(others.length === 0 ? {} : { others }),
    ...(speed === undefined ? {} : speed),
  };
  return Object.keys(note).length === 0 ? undefined : note;
}

/**
 * The note for a person: the load against the CPU count when it was sampled,
 * the busiest process outside the command when the load was high, the other
 * FireForge commands that were at work, and a git call slower than the host's
 * limit. Empty when the entry carries none of these.
 *
 * @param load - From an entry
 */
export function renderLoad(load: GateLoad): string {
  const parts: string[] = [];
  if (load.cpus !== undefined && load.start !== undefined && load.end !== undefined) {
    const high = Math.max(load.start, load.end, load.peak ?? 0) > load.cpus;
    const peakText =
      load.peak === undefined
        ? ''
        : `, peak ${load.peak}${load.peakAt === undefined ? '' : ` at ${load.peakAt}s`}`;
    parts.push(
      `host load ${load.start} at the start${peakText}, ${load.end} at the end, on ${load.cpus} CPUs${high ? ' (above the CPU count)' : ''}`
    );
  }
  if (load.busiest !== undefined) {
    parts.push(
      `busiest process outside this command: ${load.busiest.name} (PID ${load.busiest.pid}, ${load.busiest.cpu}% CPU)`
    );
  }
  if (load.others !== undefined && load.others.length > 0) {
    parts.push(`other FireForge commands at work: ${load.others.map(renderOther).join(', ')}`);
  }
  if (load.idle !== undefined) {
    parts.push(
      `least time since the host's last input while it ran: ${load.idle} s` +
        (load.idle < 60 ? ' (someone may have been at the host)' : '')
    );
  }
  if (load.callMs !== undefined && load.limitMs !== undefined && load.callMs > load.limitMs) {
    parts.push(`host slow: a git call takes ${load.callMs} ms (limit ${load.limitMs})`);
  }
  return parts.join('; ');
}
