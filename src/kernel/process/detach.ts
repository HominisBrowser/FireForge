// SPDX-License-Identifier: EUPL-1.2
/**
 * Starting a program that outlives this process: the leader of a session of
 * its own, so no terminal and no shell above this process reaches it, with
 * nothing to read and with what it prints appended to a file. It is not this
 * process's to stop, so the interrupt pipeline does not know it.
 */
import { spawn } from 'node:child_process';
import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * Starts `command` detached and returns once it runs. When this process then
 * ends, the program has no parent left.
 *
 * @param command - The program
 * @param args - Its argument vector
 * @param options - `cwd` is its working directory; `output` the file its
 *   stdout and stderr are appended to, made with its directory when missing
 * @returns Its process id
 * @throws The spawn error when the program could not be started
 */
export async function startDetached(
  command: string,
  args: readonly string[],
  options: { cwd: string; output: string }
): Promise<number> {
  await mkdir(dirname(options.output), { recursive: true });
  const file = await open(options.output, 'a');
  try {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      detached: true,
      stdio: ['ignore', file.fd, file.fd],
    });
    await new Promise<void>((started, failed) => {
      child.once('error', failed);
      child.once('spawn', started);
    });
    child.unref();
    return child.pid ?? 0;
  } finally {
    await file.close();
  }
}
