// SPDX-License-Identifier: EUPL-1.2
/**
 * The other FireForge commands at work on the host: who holds a pool
 * workspace, the display or a build slot besides this command. It reads the
 * locks without taking or changing one, so a red gate entry can say what ran
 * beside it. It informs only, and says nothing on any error.
 */
import { listWorkspaces, readHostLocks } from '../engine/index.js';
import type { HostPaths } from '../project/index.js';
import type { GateLoad } from './record.js';

/** Another FireForge command and what it holds. */
export type OtherRun = NonNullable<GateLoad['others']>[number];

/** Runs named per entry; a busier host says the same with fewer. */
const KEPT = 8;

/**
 * The commands other than `own` that hold a pool workspace, the display or a
 * build slot right now, in the order of their process IDs.
 *
 * @param host - The host locations
 * @param own - The process left out (default this one)
 */
export async function otherRuns(host: HostPaths, own: number = process.pid): Promise<OtherRun[]> {
  const found = new Map<number, OtherRun>();
  const other = (pid: number): OtherRun => {
    const known = found.get(pid) ?? { pid };
    found.set(pid, known);
    return known;
  };
  try {
    for (const workspace of await listWorkspaces(host)) {
      for (const holder of workspace.holders) {
        if (holder.pid === own) continue;
        const entry = other(holder.pid);
        // A gate holds one workspace per worker of its lanes or its controls.
        entry.workspace =
          entry.workspace === undefined ? workspace.name : `${entry.workspace}, ${workspace.name}`;
        const { command, checkout } = holder.info;
        if (command !== undefined) entry.command = command;
        if (checkout !== undefined) entry.checkout = checkout;
      }
    }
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
  return [...found.values()].sort((a, b) => a.pid - b.pid).slice(0, KEPT);
}

/**
 * One other command for a person: "gate from /work/browser in w2 (PID 4711,
 * compiling)".
 *
 * @param run - From {@link otherRuns}
 */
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
