// SPDX-License-Identifier: EUPL-1.2
/**
 * How long ago the host last had input (a key, the pointer, a button). A
 * headed gate entry runs with a window that a key press or a pointer move
 * reaches, so a red that came while a person worked at the host can be a
 * test the person disturbed, not the commit.
 *
 * It is read on macOS from `IOHIDSystem`, whose `HIDIdleTime` counts
 * nanoseconds since the last input. Other platforms give no answer, and so
 * does a host that does not print it: no input is then ever held against a
 * run, and nothing changes.
 */
import { run } from '../kernel/process/index.js';

/** How long one reading may take. */
const READ_TIMEOUT_MS = 5_000;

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
