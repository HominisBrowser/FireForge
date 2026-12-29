// SPDX-License-Identifier: EUPL-1.2
/**
 * The native look at a working tree. `scan.c`, beside this file, reads size,
 * times, inode and mode of every file of a tree a directory at a time and
 * names those that differ from an earlier scan: one to three seconds for a
 * Firefox checkout, where git asks for each file by itself and takes ten to
 * twenty.
 *
 * It ships as source and is compiled once per host, with the system's own
 * compiler, into FireForge's host cache under a name made of the source's
 * hash. It only ever saves time: where it cannot be had, or cannot see
 * everything, the answer is undefined and the caller has git look.
 */
import { constants } from 'node:os';
import { dirname, join } from 'node:path';

import { packageRoot } from '../cli/version.js';
import { FireForgeError, toError } from '../kernel/errors.js';
import { ensureDir, exists, move, readText, remove, tempPathFor } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { hostRoot } from '../kernel/home.js';
import { verbose } from '../kernel/log.js';
import { findExecutable, run, runBytes } from '../kernel/process/spawn.js';
import { nulFields } from './run.js';

/** Catches a compiler that hangs; compiling takes under a second. */
const COMPILE_TIMEOUT_MS = 120_000;

/** The scanner's exits that say nothing against it: it could not see everything, or a signal from outside ended it. */
const SOUND_EXITS: ReadonlySet<number> = new Set([
  2,
  128 + constants.signals.SIGHUP,
  128 + constants.signals.SIGINT,
  128 + constants.signals.SIGTERM,
]);

/** Where the compiled scanner is kept. One object, so that tests keep it away from the user's. */
export const scannerCache: { directory: () => string } = {
  directory: () => join(hostRoot(), 'cache'),
};

/** The compiled scanner, or why this host has none. */
export type Scanner = { program: string } | { reason: string };

/**
 * The system's C compiler. Those in `/usr/bin` are Apple's stand-ins, which
 * open an installer window when no developer tools are there, so the tools are
 * asked for first.
 */
async function findCompiler(): Promise<string | undefined> {
  for (const name of ['cc', 'clang']) {
    const compiler = await findExecutable(name);
    if (compiler === undefined) continue;
    if (dirname(compiler) !== '/usr/bin') return compiler;
    if ((await run('/usr/bin/xcode-select', ['-p'])).exitCode === 0) return compiler;
  }
  return undefined;
}

/**
 * The scanner in `directory`, compiled when it is not there. It is compiled
 * under a name of its own and renamed, so commands that start at once each
 * find a whole program or none.
 */
async function build(directory: string): Promise<Scanner> {
  // The cache is made inside a host directory only: a look at a project must not create one.
  if (!(await exists(dirname(directory))))
    return { reason: `${dirname(directory)} does not exist` };
  const source = join(await packageRoot(), 'src', 'git', 'scan.c');
  const program = join(directory, `worktree-scan-${hash(await readText(source)).slice(0, 16)}`);
  if (await exists(program)) return { program };
  const compiler = await findCompiler();
  if (compiler === undefined) return { reason: 'no C compiler (cc or clang) is installed' };
  await ensureDir(directory);
  const output = tempPathFor(program);
  try {
    const result = await run(compiler, ['-std=c11', '-O2', '-o', output, source], {
      timeoutMs: COMPILE_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) {
      return { reason: `${compiler} could not compile it: ${result.stderr.trim()}` };
    }
    await move(output, program);
    return { program };
  } finally {
    await remove(output);
  }
}

const found = new Map<string, Promise<Scanner>>();

/**
 * Finds the scanner, and compiles it the first time a host needs it. Never
 * throws: what stands in the way is the `reason`, told with `--verbose` and
 * by `fireforge doctor`.
 */
export function findScanner(): Promise<Scanner> {
  if (process.platform !== 'darwin') return Promise.resolve({ reason: 'it works on macOS only' });
  let directory: string;
  try {
    directory = scannerCache.directory();
  } catch (error: unknown) {
    return Promise.resolve({ reason: toError(error).message });
  }
  const known = found.get(directory);
  if (known !== undefined) return known;
  const scanner = build(directory)
    .catch((error: unknown): Scanner => ({ reason: toError(error).message }))
    .then((result) => {
      if ('reason' in result) verbose(`No engine scanner: ${result.reason}. Git looks instead.`);
      return result;
    });
  found.set(directory, scanner);
  return scanner;
}

/** A file or link that differs between a tree and an earlier scan of it. */
export interface ScannedChange {
  path: string;
  /** Nothing is there under this name; otherwise it is new or changed. */
  gone: boolean;
}

/** What a scan found since an earlier one. */
export interface Scan {
  files: ScannedChange[];
  /** Nothing came, went or changed in between, not even an entry that was there for a moment only. */
  still: boolean;
}

/**
 * Scans a working tree.
 *
 * @param root - Its top directory
 * @param options - `skip`: directories directly below `root` that are left
 *   out; `before`: the snapshot of an earlier scan with the same `skip`;
 *   `after`: where the new snapshot goes, a file that must not exist
 * @returns What differs from `before` (nothing without one), or undefined when
 *   there is no scanner or it could not see everything. `after` is not
 *   written when the scan finds the tree still
 */
export async function scanWorktree(
  root: string,
  options: { skip: readonly string[]; before?: string; after: string }
): Promise<Scan | undefined> {
  const scanner = await findScanner();
  if ('reason' in scanner) return undefined;
  const args = [root, options.after, options.before ?? '-', ...options.skip];
  try {
    const { exitCode, stdout, stderr } = await runBytes(scanner.program, args);
    if (exitCode === 0) {
      const changes = nulFields(stdout).map((field) => ({
        gone: field[0] === 'D',
        path: field.slice(1),
      }));
      // The path of a directory ends in a slash, and that of the top one is empty.
      const files = changes.filter(({ path }) => path !== '' && !path.endsWith('/'));
      return { files, still: changes.length === 0 };
    }
    verbose(`The engine scanner could not say what changed in ${root}: ${stderr.trim()}`);
    if (SOUND_EXITS.has(exitCode)) return undefined;
  } catch (error: unknown) {
    // The command is ending; that says nothing against the program.
    if (error instanceof FireForgeError && error.code === 'interrupted') throw error;
    verbose(`The engine scanner did not run: ${toError(error).message}`);
  }
  // A damaged program: the next command compiles it again.
  await remove(scanner.program).catch(() => undefined);
  return undefined;
}
