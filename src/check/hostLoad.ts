// SPDX-License-Identifier: EUPL-1.2
/**
 * Cheap, bounded samples of how busy the host is: the load average against
 * the CPU count, and the busiest process outside this command's own tree.
 * Both read nothing but the operating system and say nothing on a platform or
 * an error that gives no answer.
 */
import { availableParallelism, loadavg } from 'node:os';
import { basename } from 'node:path';

import { listProcesses } from '../kernel/process/identity.js';

/** The one-minute load average and the CPU count it is read against. */
export interface LoadSample {
  load: number;
  cpus: number;
}

/** The highest mid-entry one-minute load average and when it was sampled. */
export interface PeakLoad {
  load: number;
  /** Seconds into the entry when this peak was sampled. */
  at: number;
}

/** A process using the CPU. */
export interface Busiest {
  pid: number;
  name: string;
  /** Its CPU use in percent of one CPU, as `ps` reports it. */
  cpu: number;
}

/**
 * The process using the most CPU that is not `own` or one of its descendants.
 *
 * @param rows - The process table with `pid`, `ppid`, `pcpu` and `comm`
 * @param own - The process whose tree is left out
 */
export function parseBusiest(
  rows: readonly { pid: number; ppid: number; pcpu: string; comm: string }[],
  own: number
): Busiest | undefined {
  const tree = new Set([own]);
  for (let grown = true; grown;) {
    grown = false;
    for (const row of rows) {
      if (!tree.has(row.pid) && tree.has(row.ppid)) {
        tree.add(row.pid);
        grown = true;
      }
    }
  }
  let busiest: Busiest | undefined;
  for (const row of rows) {
    const cpu = Number(row.pcpu);
    if (tree.has(row.pid) || !(cpu > 0)) continue;
    if (busiest === undefined || cpu > busiest.cpu) {
      busiest = { pid: row.pid, name: basename(row.comm) || row.comm, cpu };
    }
  }
  return busiest;
}

/**
 * The reader of the host's load. It is one object so that tests give every
 * host the same load, whatever machine they run on.
 */
export const loadReader: {
  /** The load right now, or undefined where the platform has no load average (Windows). */
  sample: () => LoadSample | undefined;
  /** The busiest process outside this command's own tree, with one `ps` call; undefined on Windows or when the listing fails. */
  busiest: () => Promise<Busiest | undefined>;
} = {
  sample: () => {
    if (process.platform === 'win32') return undefined;
    const [load] = loadavg();
    return load === undefined ? undefined : { load, cpus: Math.max(1, availableParallelism()) };
  },
  busiest: async () => {
    if (process.platform === 'win32') return undefined;
    return parseBusiest(await listProcesses(['pid', 'ppid', 'pcpu', 'comm']), process.pid);
  },
};
