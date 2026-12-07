// SPDX-License-Identifier: EUPL-1.2
/**
 * Says what the host was doing around a gate entry that did not pass, so a
 * red that came with a loaded host reads as one. It informs only: nothing here
 * changes a verdict or an exit code.
 */
import { readHostConfig } from '../engine/index.js';
import type { HostPaths } from '../project/index.js';
import { type Busiest, busiestOutsider, type LoadSample, sampleLoad } from './hostLoad.js';
import { type OtherRun, otherRuns, renderOther } from './hostOthers.js';
import { readCallMs } from './hostSpeed.js';
import type { GateLoad } from './record.js';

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
    sample: sampleLoad,
    busiest: busiestOutsider,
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

/**
 * The host load over an entry, from the sample taken when it started and one
 * taken now. The busiest process outside this command is named only when the
 * load was above the CPU count at either end; the other FireForge commands
 * at work and the speed reading are taken whatever the load, and where the
 * platform has no load average they stand alone.
 *
 * @param start - The sample from when the entry started
 * @param sources - Where samples come from
 * @returns Undefined when nothing could be read
 */
export async function attributeLoad(
  start: LoadSample | undefined,
  sources: LoadSources
): Promise<GateLoad | undefined> {
  const end = (() => {
    try {
      return sources.sample();
    } catch {
      return undefined;
    }
  })();
  const load = start === undefined || end === undefined ? undefined : { start, end };
  const high = load !== undefined && Math.max(load.start.load, load.end.load) > load.end.cpus;
  const busiest = high ? await sources.busiest().catch(() => undefined) : undefined;
  const others = (await sources.others?.().catch(() => undefined)) ?? [];
  const speed = await sources.speed?.().catch(() => undefined);
  const note: GateLoad = {
    ...(load === undefined
      ? {}
      : { cpus: load.end.cpus, start: rounded(load.start.load), end: rounded(load.end.load) }),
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
    const high = Math.max(load.start, load.end) > load.cpus;
    parts.push(
      `host load ${load.start} at the start, ${load.end} at the end, on ${load.cpus} CPUs${high ? ' (above the CPU count)' : ''}`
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
