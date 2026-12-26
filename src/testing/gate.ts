// SPDX-License-Identifier: EUPL-1.2
/**
 * What the tests that run whole gates share: a host home with the CLI run in
 * it, a harness for the two browser test files, and readers of a report, of
 * the gate's refs and of the harness log.
 */
import { join } from 'node:path';

import { type HostPaths, hostPaths } from '../project/project.js';
import { cliJson, type CliResult, runCli } from './cli.js';
import { useMachSandbox } from './engine.js';
import { type MachScript, readMachLog } from './firefox.js';
import { git } from './git.js';
import { harnessScript, TEST_PATHS } from './harness.js';
import { useTempDir } from './temp.js';

const { browserA: A, browserB: B } = TEST_PATHS;

/** An entry of a report, as `--json` prints it. */
export type Entry = Record<string, unknown> & { id: string };

/**
 * Gives each test of the file a temporary directory with a host home in it,
 * and keeps the stand-in `mach` away from the host.
 *
 * @returns The directory, the host's paths, and the CLI run in a project against that host
 */
export function useGateHost(): {
  dir: () => string;
  host: () => HostPaths;
  cli: (project: { root: string }, ...args: string[]) => Promise<CliResult>;
} {
  const dir = useTempDir();
  useMachSandbox();
  const host = (): HostPaths => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });
  return {
    dir,
    host,
    cli: (project, ...args) =>
      runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: host().root } }),
  };
}

/** The last line a command printed. */
export const verdict = (result: CliResult): string =>
  result.stdout.trimEnd().split('\n').at(-1) ?? '';

/** The entries of a report printed under `--json`. */
export const entries = (result: CliResult): Entry[] => cliJson(result)['entries'] as Entry[];

/** One entry of a report printed under `--json`. */
export const entry = (result: CliResult, id: string): Entry | undefined =>
  entries(result).find((candidate) => candidate.id === id);

/** The commit a project stands at. */
export const head = async (project: { root: string }): Promise<string> =>
  (await git(project.root, ['rev-parse', 'HEAD'])).trim();

/** What a ref points at, by default the verified commit; empty when there is none. */
export const refAt = async (
  project: { root: string },
  ref = 'refs/fireforge/verified'
): Promise<string> =>
  (await git(project.root, ['rev-parse', '--verify', '--quiet', ref]).catch(() => '')).trim();

/** Each of the two browser test files passes unless `reds` names the assertion it fails at. */
export const harness = (reds: Readonly<Record<string, string>> = {}): MachScript => ({
  byArg: { [A]: harnessScript([A], reds), [B]: harnessScript([B], reds) },
});

/** The browser test files the harness of an engine was started for, in order. */
export const tests = async (engine: string): Promise<string[]> =>
  (await readMachLog(engine)).flatMap((call) =>
    (call.args[0] === 'mochitest' ? [A, B] : []).filter((file) => call.args.includes(file))
  );
