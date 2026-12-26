// SPDX-License-Identifier: EUPL-1.2
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { addWorkspace, workspaceLockPath } from '../engine/pool.js';
import { acquireLock } from '../kernel/lock.js';
import { loadProject } from '../project/project.js';
import { runCli } from '../testing/cli.js';
import { makeSourceProject, useMachSandbox } from '../testing/engine.js';
import { commitAll, git } from '../testing/git.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { VERIFIED_REF, withGateRun } from './record.js';
import { listProjectWorktrees } from './worktrees.js';

const dir = useTempDir();
useMachSandbox();

/**
 * A main checkout whose HEAD is verified, a worktree `landed` on a commit the
 * verified one contains, and a worktree `sidebar` two commits ahead with an
 * uncommitted file.
 */
async function repository(): Promise<{
  main: string;
  landed: string;
  sidebar: string;
  env: Record<string, string>;
  heads: { main: string; landed: string; sidebar: string };
}> {
  const project = await makeSourceProject(dir());
  const main = project.root;
  const env = { FIREFORGE_HOME: project.host.root };
  const landed = join(dir(), 'project-landed');
  const sidebar = join(dir(), 'project-sidebar');
  await git(main, ['worktree', 'add', '--quiet', landed, '-b', 'landed']);
  await git(main, ['worktree', 'add', '--quiet', sidebar, '-b', 'sidebar']);
  const before = (await git(main, ['rev-parse', 'HEAD'])).trim();
  await writeTree(main, { 'src/browser/base/content/landed.js': '// landed\n' });
  const verified = await commitAll(main, 'the commit that was verified');
  await git(main, ['update-ref', VERIFIED_REF, verified]);
  await writeTree(sidebar, { 'src/browser/base/content/one.js': '// one\n' });
  await commitAll(sidebar, 'sidebar one');
  await writeTree(sidebar, { 'src/browser/base/content/two.js': '// two\n' });
  const ahead = await commitAll(sidebar, 'sidebar two');
  await writeFile(join(sidebar, 'notes.txt'), 'not committed\n');
  return { main, landed, sidebar, env, heads: { main: verified, landed: before, sidebar: ahead } };
}

describe('listProjectWorktrees', () => {
  it('says what has landed, how far the rest is ahead, and what is clean', async () => {
    const { main, landed, sidebar, env, heads } = await repository();
    const listing = await listProjectWorktrees(await loadProject(sidebar, env), env);
    expect(listing.verified).toBe(heads.main);
    expect(
      listing.worktrees.map((row) => ({ ...row, path: row.path.slice(row.path.lastIndexOf('/')) }))
    ).toEqual([
      {
        path: main.slice(main.lastIndexOf('/')),
        branch: expect.stringMatching(/^(main|master)$/) as unknown,
        head: heads.main,
        main: true,
        current: false,
        prunable: false,
        locked: false,
        landed: true,
        ahead: 0,
        clean: true,
        running: [],
      },
      {
        path: landed.slice(landed.lastIndexOf('/')),
        branch: 'landed',
        head: heads.landed,
        main: false,
        current: false,
        prunable: false,
        locked: false,
        landed: true,
        ahead: 0,
        clean: true,
        running: [],
      },
      {
        path: sidebar.slice(sidebar.lastIndexOf('/')),
        branch: 'sidebar',
        head: heads.sidebar,
        main: false,
        current: true,
        prunable: false,
        locked: false,
        landed: false,
        ahead: 2,
        clean: false,
        running: [],
      },
    ]);
  });

  it('lists the commands running from each worktree, read from the locks', async () => {
    const { main, sidebar, env, heads } = await repository();
    const project = await loadProject(main, env);
    const inSidebar = await loadProject(sidebar, env);
    await addWorkspace(project.host, 'w1', { pin: project.config.firefox });
    const lease = await acquireLock(workspaceLockPath(project.host, 'w1'), {
      info: { checkout: sidebar, command: 'gate' },
    });
    const display = await acquireLock(join(project.host.locks, 'display'));
    await mkdir(join(project.host.copies, '1'), { recursive: true });
    const copy = await acquireLock(join(project.host.locks, 'copy-1'), {
      groups: false,
      info: { checkout: main, command: 'test', workspace: 'w1' },
    });
    try {
      const listing = await withGateRun(inSidebar, heads.sidebar, 0, () =>
        listProjectWorktrees(project, env)
      );
      const rows = Object.fromEntries(
        listing.worktrees.map((row) => [row.branch ?? '', row.running])
      );
      expect(rows['sidebar']).toEqual([
        {
          pid: process.pid,
          command: 'gate',
          since: expect.any(String) as unknown,
          workspace: 'w1',
          display: true,
          build: false,
          // The gate recorded no entry yet: it is on none.
          gate: { kind: 'full', commit: heads.sidebar, entries: [] },
        },
      ]);
      expect(rows['landed']).toEqual([]);
      // Tests that run from a copy hold no workspace, and are at work all the same.
      expect(listing.worktrees[0]?.running).toMatchObject([
        { command: 'test', workspace: 'w1 (copy)' },
      ]);
    } finally {
      await copy.release();
      await display.release();
      await lease.release();
    }
    const after = await listProjectWorktrees(project, env);
    expect(after.worktrees.every((row) => row.running.length === 0)).toBe(true);
  });

  it('keeps a worktree whose directory is gone, marked as such', async () => {
    const { main, landed, env } = await repository();
    await rm(landed, { recursive: true, force: true });
    const listing = await listProjectWorktrees(await loadProject(main, env), env);
    const gone = listing.worktrees.find((row) => row.branch === 'landed');
    expect(gone).toMatchObject({ prunable: true, landed: true, running: [] });
    expect(gone).not.toHaveProperty('clean');
  });
});

describe('fireforge worktree list', () => {
  it('prints a row per worktree and the same as JSON', async () => {
    const { main, sidebar, env, heads } = await repository();
    const text = await runCli(['worktree', 'list'], { cwd: sidebar, env });
    expect(text.exitCode).toBe(0);
    const lines = text.stdout.trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^ {2}\S+project {2}\S+ {2}[0-9a-f]{12} {2}landed {2}clean {2}idle$/);
    expect(lines[2]).toMatch(
      /^\* \S+project-sidebar {2}sidebar {2}[0-9a-f]{12} {2}2 ahead {2}dirty {2}idle$/
    );

    const json = await runCli(['worktree', 'list', '--json'], { cwd: main, env });
    const document = JSON.parse(json.stdout) as {
      verified: string;
      worktrees: {
        branch: string;
        landed: boolean;
        ahead: number;
        clean: boolean;
        gate?: unknown;
      }[];
    };
    expect(document.verified).toBe(heads.main);
    expect(
      document.worktrees.map(({ branch, landed, ahead, clean }) => [branch, landed, ahead, clean])
    ).toEqual([
      [expect.any(String), true, 0, true],
      ['landed', true, 0, true],
      ['sidebar', false, 2, false],
    ]);
  });
});
