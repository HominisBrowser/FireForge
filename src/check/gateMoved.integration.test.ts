// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` and `test --control` in source mode on a checkout that is switched
 * to another commit and back: while the workspace is prepared from it, the
 * engine then holds the other commit's files, or while a lane runs. The
 * checkout looks unmoved afterwards.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_LICENSE } from '../config/schema/sections.js';
import { ExitCode } from '../kernel/errors.js';
import { licenseHeader } from '../project/license.js';
import { type CliResult } from '../testing/cli.js';
import { makeSourceProject, seedPristine } from '../testing/engine.js';
import { useGateHost } from '../testing/gate.js';
import { commitAll, git } from '../testing/git.js';
import {
  harnessScript,
  scratchMutation,
  TEST_ENGINE_FILES,
  TEST_PATHS,
} from '../testing/harness.js';
import { writeTree } from '../testing/temp.js';

/** What the stand-in for materialization does around the real one, once. */
const around = vi.hoisted(() => ({
  hook: undefined as { before: () => Promise<void>; after: () => Promise<void> } | undefined,
  /** Runs right before the check a command asks of its checkout before the workspace is prepared. */
  beforeCheck: undefined as (() => Promise<void>) | undefined,
  /** What is done around the next deployments of the components, one after another. */
  deployments: [] as { before?: () => Promise<void>; after?: () => Promise<void> }[],
  /** Runs when the work in the workspace has ended, before a command looks at its checkout again. */
  afterWork: undefined as (() => Promise<void>) | undefined,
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
        async (workspace) => {
          try {
            return await body(workspace);
          } finally {
            await around.afterWork?.();
            around.afterWork = undefined;
          }
        }
      );
    },
  };
});

vi.mock('../furnace/deploy.js', async (original) => {
  const real = await original<typeof import('../furnace/deploy.js')>();
  return {
    ...real,
    applyComponents: async (...args: Parameters<typeof real.applyComponents>) => {
      const hook = around.deployments.shift();
      await hook?.before?.();
      try {
        return await real.applyComponents(...args);
      } finally {
        await hook?.after?.();
      }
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

const { dir, host, cli } = useGateHost();

const { browserA: A } = TEST_PATHS;
const PANEL = 'browser/base/content/panel.mjs';
const HEADER = `${licenseHeader(DEFAULT_LICENSE, 'js')}\n`;
const panel = (version: number): string => `${HEADER}export const panel = ${version};\n`;

/** A component of a project, whose one file holds `version`. */
const CHIP = 'components/custom/moz-test-chip/moz-test-chip.mjs';
const chip = (version: number): string => `${HEADER}export const chip = ${version};
`;
const FURNACE = JSON.stringify({
  version: 1,
  custom: {
    'moz-test-chip': {
      description: 'A test chip',
      targetPath: 'toolkit/content/widgets/moz-test-chip',
      register: true,
      localized: false,
    },
  },
});

const COMPONENT = { 'furnace.json': FURNACE, [CHIP]: chip(1) };

describe('fireforge gate and a checkout switched away and back during preparation', () => {
  /** A source project with a commit and another one on a side branch that writes `files`, and the way to read the verified ref. */
  async function twoCommits(
    files: Record<string, string> = { [`src/${PANEL}`]: panel(2) },
    more: Record<string, string> = {},
    gate: Record<string, unknown> = {}
  ): Promise<{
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
      files: { [`src/${PANEL}`]: panel(1), ...more },
      config: {
        test: { mochitestPorts: 'auto' },
        gate: { lanes: [{ id: 'a', files: [A] }], ...gate },
      },
    });
    const main = (await git(project.root, ['branch', '--show-current'])).trim();
    const commit = (await git(project.root, ['rev-parse', 'HEAD'])).trim();
    await git(project.root, ['checkout', '--quiet', '-b', 'other']);
    await writeTree(project.root, files);
    const other = await commitAll(project.root, 'the other commit');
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
    expect(moved.stderr).toContain(
      `The working tree or HEAD changed during the run, so its result says nothing about the commit: HEAD is at ${other.slice(0, 12)}, not ${commit.slice(0, 12)}.`
    );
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
    expect(moved.stderr).toContain(
      `was prepared while the checkout was not at ${commit.slice(0, 12)}: browser/base/content/panel.mjs`
    );
    expect(await verified()).toBe('');
    expect((await git(project.root, ['rev-parse', 'HEAD'])).trim()).toBe(commit);

    // The same gate on a checkout left alone verifies, and the engine holds the commit's panel.
    const quiet = await cli(project, 'gate', '--json');
    expect(quiet.exitCode).toBe(ExitCode.SUCCESS);
    expect(await verified()).toBe(commit);
    expect(await readFile(join(host().workspaces, 'w1', 'engine', PANEL), 'utf8')).toBe(panel(1));
  }, 180_000);

  it('neither verifies nor shares a pass for a commit whose components are another commit`s', async () => {
    const { project, main, commit, other, verified } = await twoCommits(
      { [CHIP]: chip(2) },
      COMPONENT
    );
    const switched = {
      before: () => git(project.root, ['checkout', '--quiet', other]).then(() => undefined),
      after: () => git(project.root, ['checkout', '--quiet', main]).then(() => undefined),
    };
    around.deployments = [switched];
    const moved = await cli(project, 'gate', '--json');
    expect(moved.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(moved.stderr).toContain(
      `was prepared while the checkout was not at ${commit.slice(0, 12)}: its component(s) moz-test-chip are not the checkout's`
    );
    expect(await verified()).toBe('');

    // A feedback run of the lane passes and says nothing for the commit.
    around.deployments = [switched];
    const feedback = await cli(project, 'gate', '--lane', 'a');
    expect(feedback.exitCode).toBe(ExitCode.SUCCESS);
    expect(feedback.stderr).not.toContain('Shared ');
    expect(around.deployments).toEqual([]);
    expect((await cli(project, 'gate', '--lane', 'a')).stderr).toContain('Shared 1 passing');
  }, 180_000);

  it('takes no `test --control` run on another commit`s components as a proof for the commit', async () => {
    const plain = { byArg: { [A]: harnessScript([A]) } };
    const { project, main, commit, other } = await twoCommits(
      { [CHIP]: chip(2) },
      {
        ...COMPONENT,
        'tools/one.diff': await scratchMutation(
          join(dir(), 'scratch'),
          plain,
          { byArg: { [A]: harnessScript([A], { [A]: 'one holds' }) } },
          'one holds'
        ),
      },
      { controls: [{ id: 'one', diff: 'tools/one.diff', test: A, assertions: ['one holds'] }] }
    );
    const control = (): Promise<CliResult> =>
      cli(project, 'test', A, '--control', 'tools/one.diff', '--expect', 'one holds');
    // Away as the lease is prepared, and back once the run has deployed the components again.
    around.deployments = [
      { before: () => git(project.root, ['checkout', '--quiet', other]).then(() => undefined) },
      { after: () => git(project.root, ['checkout', '--quiet', main]).then(() => undefined) },
    ];
    const moved = await control();
    expect(moved.exitCode).toBe(ExitCode.SUCCESS);
    expect(around.deployments).toEqual([]);
    expect(moved.stderr).toContain('This run proves nothing for a commit: The workspace');
    expect(moved.stderr).toContain(`the checkout was not at ${commit.slice(0, 12)}`);
    expect(moved.stderr).not.toContain('Recorded shared proof');

    const quiet = await control();
    expect(quiet.exitCode).toBe(ExitCode.SUCCESS);
    expect(quiet.stderr).toContain('Recorded shared proof for declared control(s): one.');
  }, 180_000);

  it('stops the gate and verifies nothing when the checkout was away as a lane ended', async () => {
    const tool = `${HEADER}import { execFileSync } from 'node:child_process';\nimport { existsSync } from 'node:fs';\nif (existsSync('leave')) execFileSync('git', ['checkout', '--quiet', 'other']);\n`;
    const { project, main, commit, verified } = await twoCommits(
      undefined,
      { 'tools/leave.mjs': tool, '.gitignore': '.fireforge/\nleave\n' },
      {
        lanes: [
          { id: 'a', files: [A], validate: { command: ['node', 'tools/leave.mjs'] } },
          { id: 'b', files: [A] },
        ],
      }
    );
    await writeTree(project.root, { leave: '' });
    around.afterWork = () => git(project.root, ['checkout', '--quiet', main]).then(() => undefined);
    const moved = await cli(project, 'gate');
    expect(moved.stderr).toContain('error[gate-tree-moved]');
    expect(moved.stderr).toContain('HEAD was at');
    expect(moved.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(moved.stdout + moved.stderr).not.toContain('Gate: lane:b');
    expect((await git(project.root, ['rev-parse', 'HEAD'])).trim()).toBe(commit);
    expect(await verified()).toBe('');
  }, 180_000);
});
