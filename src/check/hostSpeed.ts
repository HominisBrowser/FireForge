// SPDX-License-Identifier: EUPL-1.2
/**
 * How fast the host runs short processes and file operations, which the load
 * average does not show. A host that has become slow that way makes every
 * test hit its timeout, so a gate that starts on it ends red an hour in for a
 * reason that has nothing to do with the commit. The gate reads the speed
 * before it starts work and stops on a host that is slow twice in a row; an
 * entry that ends red carries a reading taken when it ended. A reading that
 * cannot be taken is never held against a run.
 */
import { tmpdir } from 'node:os';

import { readHostConfig } from '../engine/hostLocks.js';
import { speedReader } from '../git/speed.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import type { HostPaths } from '../project/project.js';

/** How long the gate waits before it reads a slow host again. */
export const SLOW_RECHECK_MS = 3_000;

/** What one `git status` takes on a healthy host, in milliseconds, for the message. */
const USUAL_CALL_MS = 10;

/**
 * The milliseconds one `git status` takes, measured on the volume of the
 * workspace pool, or on the system temporary directory's when the pool does
 * not exist yet.
 *
 * @param host - The host locations
 * @returns Undefined when it cannot be read
 */
export async function readCallMs(host: Pick<HostPaths, 'workspaces'>): Promise<number | undefined> {
  try {
    const where = (await exists(host.workspaces)) ? host.workspaces : tmpdir();
    return await speedReader.callMs(where);
  } catch {
    return undefined;
  }
}

/**
 * The error for a host whose git calls are slower than `slowCallMs` of
 * `host.json` twice in a row, three seconds apart, or undefined when the
 * first reading is within the limit, the second is, or either cannot be read.
 * A limit of 0 turns the check off and takes no reading.
 *
 * @param host - The host locations
 */
export async function slowHost(host: HostPaths): Promise<FireForgeError | undefined> {
  const { slowCallMs } = await readHostConfig(host);
  if (slowCallMs === 0) return undefined;
  const first = await readCallMs(host);
  if (first === undefined || first <= slowCallMs) return undefined;
  await speedReader.pause(SLOW_RECHECK_MS);
  const second = await readCallMs(host);
  if (second === undefined || second <= slowCallMs) return undefined;
  return new FireForgeError(
    'host-slow',
    `This host is slow: a git call took ${first} ms and ${second} ms three seconds later (limit ${slowCallMs} ms, usual about ${USUAL_CALL_MS} ms); the gate starts no work on it.`,
    {
      exitCode: ExitCode.INCONCLUSIVE,
      hint: 'Restart the host or close what loads it, then run "fireforge gate" again. "slowCallMs" in host.json changes the limit; 0 turns the check off.',
    }
  );
}
