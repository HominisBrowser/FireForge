// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` in source mode on a checkout that is switched to another commit and
 * back while the workspace is prepared from it: the checkout looks unmoved
 * afterwards, and the engine holds the other commit's files.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_LICENSE } from '../config/schema/sections.js';
import { ExitCode } from '../kernel/errors.js';
import { licenseHeader } from '../project/license.js';
import { type HostPaths, hostPaths } from '../project/project.js';
import { type CliResult, runCli } from '../testing/cli.js';
import { makeSourceProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import { commitAll, git } from '../testing/git.js';
import { harnessScript, TEST_ENGINE_FILES, TEST_PATHS } from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';

/** What the stand-in for materialization does around the real one, once. */
const around = vi.hoisted(() => ({
  hook: undefined as { before: () => Promise<void>; after: () => Promise<void> } | undefined,
  /** Runs right before the check a command asks of its checkout before the workspace is prepared. */
  beforeCheck: undefined as (() => Promise<void>) | undefined,
}));

vi.mock('../mode/workspace.js', async (original) => {
  const real = await original<typeof import('../mode/workspace.js')>();
  return {
    ...real,
    withWorkspace: (
      ...[project, options, body]: Parameters<typeof real.withWorkspace>
    ): ReturnType<typeof real.withWorkspace> => {
      const { before } = options;
      const hook = around.beforeCheck;
      return real.withWorkspace(
        project,
        before === undefined || hook === undefined
          ? options
          : {
              ...options,
              before: async () => {
                around.beforeCheck = undefined;
                await hook();
                await before();
              },
            },
        body
      );
    },
  };
});

vi.mock('../source/materialize.js', async (original) => {
  const real = await original<typeof import('../source/materialize.js')>();
  return {
    ...real,
    materialize: async (...args: Parameters<typeof real.materialize>) => {
      const hook = around.hook;
      around.hook = undefined;
      await hook?.before();
      try {
        return await real.materialize(...args);
      } finally {
        await hook?.after();
      }
    },
  };
});

const dir = useTempDir();
useMachSandbox();

const { browserA: A } = TEST_PATHS;
const PANEL = 'browser/base/content/panel.mjs';
const HEADER = `${licenseHeader(DEFAULT_LICENSE, 'js')}\n`;
const panel = (version: number): string => `${HEADER}export const panel = ${version};\n`;

const host = (): HostPaths => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });

const cli = (project: { root: string }, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: host().root } });

describe('fireforge gate and a checkout switched away and back during preparation', () => {
  /** A source project with a commit and another one on a side branch, and the way to read the verified ref. */
  async function twoCommits(): Promise<{
    project: { root: string };
    main: string;
    commit: string;
    other: string;
    verified: () => Promise<string>;
  }> {
    await seedPristine(host(), {
      ...TEST_ENGINE_FILES,
      '.mach-state/script-mochitest.json': JSON.stringify({ byArg: { [A]: harnessScript([A]) } }),
    });
    const project = await makeSourceProject(dir(), {
      files: { [`src/${PANEL}`]: panel(1) },
      config: { test: { mochitestPorts: 'auto' }, gate: { lanes: [{ id: 'a', files: [A] }] } },
    });
    const main = (await git(project.root, ['branch', '--show-current'])).trim();
    const commit = (await git(project.root, ['rev-parse', 'HEAD'])).trim();
    await git(project.root, ['checkout', '--quiet', '-b', 'other']);
    await writeTree(project.root, { [`src/${PANEL}`]: panel(2) });
    const other = await commitAll(project.root, 'another panel');
    await git(project.root, ['checkout', '--quiet', main]);
    const verified = async (): Promise<string> =>
      (
        await git(project.root, [
          'rev-parse',
          '--verify',
          '--quiet',
          'refs/fireforge/verified',
        ]).catch(() => '')
      ).trim();
    return { project, main, commit, other, verified };
  }

  it('is stopped before the preparation reads a checkout that is not at the commit', async () => {
    const { project, main, commit, other, verified } = await twoCommits();
    // The checkout is switched away as the gate is about to prepare, and back when the preparation is over.
    around.beforeCheck = () =>
      git(project.root, ['checkout', '--quiet', other]).then(() => undefined);
    around.hook = {
      before: () => Promise.resolve(),
      after: () => git(project.root, ['checkout', '--quiet', main]).then(() => undefined),
    };
    const moved = await cli(project, 'gate', '--json');
    expect(moved.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(moved.stderr).toContain('error[gate-tree-moved]');
    expect(moved.stderr).toContain('The working tree or HEAD changed while the gate ran');
    // The preparation never read it.
    expect(around.hook).toBeDefined();
    expect(await verified()).toBe('');
    around.hook = undefined;
    await git(project.root, ['checkout', '--quiet', main]);
    expect((await git(project.root, ['rev-parse', 'HEAD'])).trim()).toBe(commit);
  }, 180_000);

  it('does not verify a commit whose workspace was prepared from another commit', async () => {
    const { project, main, commit, other, verified } = await twoCommits();

    // The checkout is at the other commit while the preparation reads it, and back at the commit after.
    around.hook = {
      before: () => git(project.root, ['checkout', '--quiet', other]).then(() => undefined),
      after: () => git(project.root, ['checkout', '--quiet', main]).then(() => undefined),
    };
    const moved = await cli(project, 'gate', '--json');
    expect(moved.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(moved.stderr).toContain('error[gate-tree-moved]');
    expect(moved.stderr).toContain('was prepared while the checkout was not at the commit');
    expect(moved.stderr).toContain('browser/base/content/panel.mjs');
    expect(await verified()).toBe('');
    expect((await git(project.root, ['rev-parse', 'HEAD'])).trim()).toBe(commit);

    // The same gate on a checkout left alone verifies, and the engine holds the commit's panel.
    const quiet = await cli(project, 'gate', '--json');
    expect(quiet.exitCode).toBe(ExitCode.SUCCESS);
    expect(await verified()).toBe(commit);
    expect(await readFile(join(host().workspaces, 'w1', 'engine', PANEL), 'utf8')).toBe(panel(1));
  }, 180_000);
});
