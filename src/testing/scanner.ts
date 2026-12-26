// SPDX-License-Identifier: EUPL-1.2
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { findScanner, scannerCache } from '../git/scan.js';

/**
 * Puts a shell script in the place of the compiled engine scanner for the
 * rest of the test. It gets the scanner's arguments.
 *
 * @param directory - A directory of the test
 * @param script - Makes the script's lines from the path of the compiled scanner
 */
export async function replaceScanner(
  directory: string,
  script: (compiled: string) => readonly string[]
): Promise<void> {
  const scanner = await findScanner();
  if ('reason' in scanner) throw new Error(`No scanner to replace: ${scanner.reason}`);
  const cache = join(directory, 'scanner');
  await mkdir(cache, { recursive: true });
  const program = join(cache, basename(scanner.program));
  await writeFile(program, `#!/bin/sh\n${script(scanner.program).join('\n')}\n`);
  await chmod(program, 0o755);
  scannerCache.directory = () => cache;
}

/**
 * Counts, for the rest of the test, how often the scanner runs.
 *
 * @param directory - A directory of the test
 * @returns Reads how often it ran since the last reading
 */
export async function countScans(directory: string): Promise<() => Promise<number>> {
  const log = join(directory, 'scans.log');
  await writeFile(log, '');
  await replaceScanner(directory, (compiled) => [
    `echo scan >> '${log}'`,
    `exec '${compiled}' "$@"`,
  ]);
  return async () => {
    const lines = (await readFile(log, 'utf8')).split('\n').length - 1;
    await writeFile(log, '');
    return lines;
  };
}
