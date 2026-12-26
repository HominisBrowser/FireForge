// SPDX-License-Identifier: EUPL-1.2
/**
 * Running a program at a lower priority than the rest of the host. What it is
 * started with lasts: everything it starts inherits it, and neither macOS nor
 * Linux lets this user raise it again. There are two steps down:
 *
 *  - background: what the rest of the host leaves. macOS has `taskpolicy -b`,
 *    which also throttles disk and network use and keeps the program off the
 *    performance cores; Linux has `nice`.
 *  - utility: behind what somebody waits for, and well ahead of background.
 *
 * Each replaces itself with the program, so the program keeps the process id
 * and the process group it was started with. Other platforms have neither
 * here.
 */
const TASKPOLICY = '/usr/sbin/taskpolicy';

/** A command line that runs a program at a lower priority. */
interface WrappedCommand {
  command: string;
  args: string[];
}

function wrapped(
  platform: NodeJS.Platform,
  policy: { darwin: readonly string[]; linux: readonly string[] },
  program: readonly string[]
): WrappedCommand | undefined {
  if (platform === 'darwin') return { command: TASKPOLICY, args: [...policy.darwin, ...program] };
  if (platform === 'linux') return { command: 'nice', args: [...policy.linux, ...program] };
  return undefined;
}

/**
 * The command line that runs `command` at background priority, or undefined
 * where this platform has no way to.
 *
 * @param command - The program
 * @param args - Its arguments
 * @param platform - `process.platform` (default this one)
 */
export function backgroundCommand(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform
): WrappedCommand | undefined {
  const policy = { darwin: ['-b'], linux: ['-n', '19'] };
  return wrapped(platform, policy, [command, ...args]);
}

/**
 * As {@link backgroundCommand}, at utility priority: for work that is long and
 * nobody watches, but that must not starve while the host is busy.
 *
 * @param command - The program
 * @param args - Its arguments
 * @param platform - `process.platform` (default this one)
 */
export function utilityCommand(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform
): WrappedCommand | undefined {
  const policy = { darwin: ['-c', 'utility'], linux: ['-n', '10'] };
  return wrapped(platform, policy, [command, ...args]);
}
