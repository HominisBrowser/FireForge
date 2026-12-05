// SPDX-License-Identifier: EUPL-1.2
/**
 * Running a program at background priority: the scheduler gives it what the
 * rest of the host leaves, and everything it starts inherits that.
 *
 * macOS has `taskpolicy -b`, which also throttles disk and network use and
 * keeps the program off the performance cores; Linux has `nice`. Each
 * replaces itself with the program, so the program keeps the process id and
 * the process group it was started with. Other platforms have neither here.
 */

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
): { command: string; args: string[] } | undefined {
  if (platform === 'darwin') {
    return { command: '/usr/sbin/taskpolicy', args: ['-b', command, ...args] };
  }
  if (platform === 'linux') return { command: 'nice', args: ['-n', '19', command, ...args] };
  return undefined;
}
