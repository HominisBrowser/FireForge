// SPDX-License-Identifier: EUPL-1.2
/**
 * What the tests that run whole gates share: a host home with the CLI run in
 * it and projects ready for a gate, a harness for the two browser test files,
 * and readers of a report, of the gate's refs and of the harness log.
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { expect } from 'vitest';

import { type HostPaths, hostPaths } from '../project/project.js';
import { cliJson, type CliResult, runCli } from './cli.js';
import { makeEngineProject, makeSourceProject, seedPristine, useMachSandbox } from './engine.js';
import { type MachScript, readMachLog } from './firefox.js';
import { commitAll, git, initRepo } from './git.js';
import { harnessScript, TEST_ENGINE_FILES, TEST_PATHS } from './harness.js';
import { type FileTree, useTempDir, writeTree } from './temp.js';

const { browserA: A, browserB: B } = TEST_PATHS;

/** An entry of a report, as `--json` prints it. */
export type Entry = Record<string, unknown> & { id: string };

/** A committed project and its engine. */
export interface GateProject {
  root: string;
  engine: string;
}

/** What a project for a gate holds besides its `gate` section. */
interface GateProjectOptions {
  /** What the stand-in plays for `mach mochitest`. Default: {@link harness}, all green. */
  script?: MachScript;
  /** Engine files added to those of the tests. */
  engine?: FileTree;
  /** Project files. */
  files?: FileTree;
  /** Further sections of `fireforge.json`. */
  config?: Readonly<Record<string, unknown>>;
}

/**
 * Gives each test of the file a temporary directory with a host home in it,
 * and keeps the stand-in `mach` away from the host.
 *
 * @returns The directory, the host's paths, the CLI run in a project against that host, and two
 *   projects on a pin with the tests of `TEST_PATHS`: `patchProject` in patch mode with its engine
 *   downloaded, `sourceProject` in source mode, built in this many pool workspaces from `w1` on
 */
export function useGateHost(): {
  dir: () => string;
  host: () => HostPaths;
  cli: (project: { root: string }, ...args: string[]) => Promise<CliResult>;
  patchProject: (
    gate: Record<string, unknown>,
    options?: GateProjectOptions
  ) => Promise<GateProject>;
  sourceProject: (
    gate: Record<string, unknown>,
    workspaces: number,
    options?: GateProjectOptions
  ) => Promise<{ root: string }>;
} {
  const dir = useTempDir();
  useMachSandbox();
  const host = (): HostPaths => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });
  const cli = (project: { root: string }, ...args: string[]): Promise<CliResult> =>
    runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: host().root } });
  const succeed = async (project: { root: string }, ...args: string[]): Promise<void> => {
    const { exitCode, stderr } = await cli(project, ...args);
    expect(exitCode, stderr).toBe(0);
  };
  const seed = ({ script = harness(), engine }: GateProjectOptions): Promise<string> =>
    seedPristine(host(), {
      ...TEST_ENGINE_FILES,
      '.mach-state/script-mochitest.json': JSON.stringify(script),
      ...engine,
    });
  const config = (
    gate: Record<string, unknown>,
    options: GateProjectOptions
  ): Record<string, unknown> => ({
    test: { mochitestPorts: 'auto' },
    gate,
    ...options.config,
  });
  return {
    dir,
    host,
    cli,
    patchProject: async (gate, options = {}) => {
      await seed(options);
      const { root } = await makeEngineProject(dir(), {
        config: config(gate, options),
        files: { '.gitignore': 'engine/\n.fireforge/\n', ...options.files },
      });
      await succeed({ root }, 'download');
      await initRepo(root);
      return { root, engine: join(root, 'engine') };
    },
    sourceProject: async (gate, workspaces, options = {}) => {
      await seed(options);
      const project = await makeSourceProject(dir(), {
        config: config(gate, options),
        files: options.files ?? {},
      });
      if (workspaces > 0) await succeed(project, 'build');
      for (let index = 2; index <= workspaces; index++) {
        await succeed(project, 'workspace', 'add', `w${index}`, '--build');
      }
      return project;
    },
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

/** Each of `files`, by default the two browser test files, passes unless `reds` names the assertion it fails at. */
export const harness = (
  reds: Readonly<Record<string, string>> = {},
  files: readonly string[] = [A, B]
): MachScript => ({
  byArg: Object.fromEntries(files.map((file) => [file, harnessScript([file], reds)])),
});

/** Which of `files`, by default the two browser test files, the harness of an engine was started for, in order. */
export const tests = async (engine: string, files: readonly string[] = [A, B]): Promise<string[]> =>
  (await readMachLog(engine)).flatMap((call) =>
    call.args[0] === 'mochitest' ? files.filter((file) => call.args.includes(file)) : []
  );

/** Commits a change to `files` and gives the commit. */
export async function commit(project: { root: string }, files: FileTree): Promise<string> {
  await writeTree(project.root, files);
  return commitAll(project.root, Object.keys(files).join(', '));
}

/** The tests a command ran, by the calls the stand-in logged while it did. */
export async function ranBy(
  project: GateProject,
  run: () => Promise<CliResult>,
  files?: readonly string[]
): Promise<[CliResult, string[]]> {
  const before = (await tests(project.engine, files)).length;
  const result = await run();
  return [result, (await tests(project.engine, files)).slice(before)];
}

/** A declared control whose diff is `tools/<id>.diff`. */
export const guard = (id: string, test: string, assertion: string): Record<string, unknown> => ({
  id,
  diff: `tools/${id}.diff`,
  test,
  assertions: [assertion],
});

/** A validator that is red while the file it is given exists, so a test can mend a lane without a new commit. */
export const JUDGE: FileTree = {
  'tools/judge.mjs':
    'import { existsSync } from "node:fs";\nprocess.exit(existsSync(process.argv[2]) ? 1 : 0);\n',
};

/** A script for `validate`: writes the file its first argument names, then holds the lane until the second exists. */
export const HOLD =
  'import { existsSync, writeFileSync } from "node:fs";\n' +
  'const [, , ready, go] = process.argv;\n' +
  'writeFileSync(ready, "ready");\n' +
  'const until = Date.now() + 90000;\n' +
  'while (!existsSync(go) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));\n';

/** A validator that writes the scenes of a lane, by copying what the commit holds under `shots/`. */
export const CAPTURE = [
  'import { cpSync, mkdirSync, readdirSync } from "node:fs";',
  'import { join } from "node:path";',
  'const out = process.argv[2];',
  'mkdirSync(out, { recursive: true });',
  'for (const name of readdirSync("shots")) cpSync(join("shots", name), join(out, name));',
  '',
].join('\n');

/**
 * Turns the recorded gate of the commit, with the check, the build and the
 * lanes `a` and `b`, into what a kill at lane `b` leaves: the entries that
 * ended before it, a process that is gone, and no result.
 */
export async function killAtB(project: { root: string }): Promise<void> {
  const run = join(project.root, '.fireforge', 'gate', await head(project));
  const { commit, tree, tool, declaration, entries } = JSON.parse(
    await readFile(join(run, 'result.json'), 'utf8')
  ) as { entries: Entry[] } & Record<string, unknown>;
  const now = new Date().toISOString();
  await rm(join(run, 'result.json'));
  await writeFile(
    join(run, 'progress.json'),
    JSON.stringify({
      ...{ commit, tree, tool, declaration },
      pid: 2 ** 22 - 1,
      startedAt: now,
      full: true,
      total: 4,
      running: [{ id: 'lane:b', position: 4, since: now }],
      entries: entries.filter((entry) => entry.id !== 'lane:b'),
    })
  );
}
