// SPDX-License-Identifier: EUPL-1.2
/**
 * `worktree clear` through the CLI over a real repository with linked
 * worktrees: what it removes, everything it leaves and why, the records it
 * reads for the idle window, the dry run, and the clearing a verified gate
 * runs.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFile,
  chmod,
  mkdir,
  readdir,
  readFile,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { basename, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { workspaceLockPath } from '../engine/pool.js';
import { leaseWorkspace } from '../engine/poolLease.js';
import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { acquireLock } from '../kernel/lock.js';
import { escapeRegExp } from '../kernel/text.js';
import { hostPaths, loadProject } from '../project/project.js';
import { cliJson as json, type CliResult, runCli } from '../testing/cli.js';
import {
  makeEngineProject,
  makeSourceProject,
  seedPristine,
  useMachSandbox,
} from '../testing/engine.js';
import { commitAll, git } from '../testing/git.js';
import { harnessScript, TEST_ENGINE_FILES, TEST_PATHS } from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { clearWorktrees } from './worktreeClear.js';

const dir = useTempDir();
useMachSandbox();

interface Repository {
  main: string;
  env: Record<string, string>;
  /** Adds a worktree `project-<name>` on a new branch `<name>` at the main checkout's HEAD. */
  add(name: string, ...args: string[]): Promise<string>;
  cli(cwd: string, ...args: string[]): Promise<CliResult>;
}

async function repository(config: Record<string, unknown> = {}): Promise<Repository> {
  const project = await makeSourceProject(dir(), { config });
  const main = project.root;
  const env = { FIREFORGE_HOME: project.host.root };
  return {
    main,
    env,
    add: async (name, ...args) => {
      const path = join(dir(), `project-${name}`);
      await git(main, ['worktree', 'add', '--quiet', path, '-b', name, ...args]);
      return path;
    },
    cli: (cwd, ...args) => runCli(args, { cwd, env }),
  };
}

/** Commits a file of its own in a checkout. */
async function work(checkout: string, name: string): Promise<string> {
  await writeTree(checkout, { [`src/browser/base/content/${name}.js`]: `// ${name}\n` });
  return commitAll(checkout, `${name} work`);
}

const branches = async (main: string): Promise<string[]> =>
  (await git(main, ['branch', '--format=%(refname:short)'])).trim().split('\n').sort();

const worktreePaths = async (main: string): Promise<string[]> =>
  (await git(main, ['worktree', 'list', '--porcelain']))
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));

/** Sets every file git keeps for a linked worktree, and its `.fireforge/`, to two days ago. */
async function backdate(main: string, worktree: string): Promise<void> {
  const then = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const old = async (path: string): Promise<void> => {
    const info = await stat(path).catch(() => undefined);
    if (info === undefined) return;
    if (info.isDirectory()) {
      for (const entry of await readdir(path)) await old(join(path, entry));
    }
    await utimes(path, then, then);
  };
  await old(join(main, '.git', 'worktrees', basename(worktree)));
  await old(join(worktree, '.fireforge'));
}

describe('fireforge worktree clear', () => {
  it('removes a landed, clean, idle worktree with its branch, and lists everything else with what keeps it', async () => {
    const repo = await repository();
    const { main } = repo;
    const done = await repo.add('done');
    const dirty = await repo.add('dirty');
    const ahead = await repo.add('ahead');
    const busy = await repo.add('busy');
    const detached = join(dir(), 'project-detached');
    await git(main, ['worktree', 'add', '--quiet', '--detach', detached]);
    const locked = await repo.add('locked');
    await git(main, ['worktree', 'lock', locked]);

    const landed = await work(done, 'done');
    await git(main, ['merge', '--quiet', '--ff-only', 'done']);
    await writeFile(join(dirty, 'notes.txt'), 'not committed\n');
    await work(ahead, 'ahead-one');
    await work(ahead, 'ahead-two');
    await git(main, ['branch', 'merged-loose', 'HEAD~1']);
    await git(main, ['branch', 'unmerged-loose', 'ahead~1']);
    const base = (await git(main, ['rev-parse', 'HEAD~1'])).trim();

    const project = await loadProject(main, repo.env);
    await runCli(['workspace', 'add', 'w1'], { cwd: main, env: repo.env });
    const lease = await acquireLock(workspaceLockPath(project.host, 'w1'), {
      info: { checkout: busy, command: 'test' },
    });
    let cleared: CliResult;
    try {
      cleared = await repo.cli(main, 'worktree', 'clear', '--idle-for', '0s', '--json');
    } finally {
      await lease.release();
    }
    expect(cleared.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(cleared)).toEqual({
      schemaVersion: 1,
      dryRun: false,
      defaultBranch: 'main',
      idleForMs: 0,
      worktrees: {
        removed: [{ path: done, branch: 'done', head: landed }],
        left: [
          {
            path: main,
            branch: 'main',
            reasons: ['main'],
            detail: 'the main checkout',
          },
          { path: ahead, branch: 'ahead', reasons: ['ahead'], detail: '2 ahead of main' },
          {
            path: busy,
            branch: 'busy',
            reasons: ['running'],
            detail: `running test PID ${process.pid}`,
          },
          { path: detached, branch: null, reasons: ['detached'], detail: 'detached' },
          { path: dirty, branch: 'dirty', reasons: ['dirty'], detail: 'dirty' },
          {
            path: locked,
            branch: 'locked',
            reasons: ['locked'],
            detail: 'locked ("git worktree unlock" frees it)',
          },
        ],
      },
      branches: {
        removed: [
          { name: 'done', head: landed },
          { name: 'merged-loose', head: base },
        ],
        left: [
          { name: 'ahead', reason: 'checked-out', detail: `checked out in ${ahead}` },
          { name: 'busy', reason: 'checked-out', detail: `checked out in ${busy}` },
          { name: 'dirty', reason: 'checked-out', detail: `checked out in ${dirty}` },
          { name: 'locked', reason: 'checked-out', detail: `checked out in ${locked}` },
          { name: 'main', reason: 'default', detail: 'the default branch' },
          { name: 'unmerged-loose', reason: 'ahead', detail: '1 ahead of main' },
        ],
      },
    });
    expect(await exists(done)).toBe(false);
    for (const kept of [dirty, ahead, busy, detached, locked])
      expect(await exists(kept)).toBe(true);
    expect(await branches(main)).toEqual([
      'ahead',
      'busy',
      'dirty',
      'locked',
      'main',
      'unmerged-loose',
    ]);
  });

  it('keeps a worktree with an edit that git was told not to report', async () => {
    const repo = await repository();
    const { main } = repo;
    const landed = await repo.add('landed');
    await work(landed, 'landed');
    await git(main, ['merge', '--quiet', '--ff-only', 'landed']);
    const file = 'src/browser/base/content/landed.js';
    await git(landed, ['update-index', '--skip-worktree', file]);
    await writeFile(join(landed, file), '// not committed\n');
    expect(await git(landed, ['status', '--porcelain'])).toBe('');
    const cleared = json(await repo.cli(main, 'worktree', 'clear', '--idle-for', '0s', '--json'));
    expect(cleared).toMatchObject({
      worktrees: { removed: [], left: [{ path: main }, { path: landed, reasons: ['dirty'] }] },
    });
    expect(await readFile(join(landed, file), 'utf8')).toBe('// not committed\n');
  });

  it('changes nothing in a dry run, and says what it would remove and leave', async () => {
    const repo = await repository();
    const { main } = repo;
    const done = await repo.add('done');
    const ahead = await repo.add('ahead');
    await work(ahead, 'ahead');
    await git(main, ['branch', 'merged-loose']);
    const before = { worktrees: await worktreePaths(main), branches: await branches(main) };

    const dry = await repo.cli(main, 'worktree', 'clear', '--dry-run', '--idle-for', '0s');
    expect(dry.exitCode).toBe(ExitCode.SUCCESS);
    expect(dry.stdout.trimEnd().split('\n')).toEqual([
      expect.stringMatching(
        new RegExp(`^Would remove worktree ${escapeRegExp(done)} \\(done, [0-9a-f]{12}\\)\\.$`)
      ) as string,
      expect.stringMatching(/^Would delete branch done \([0-9a-f]{12}\)\.$/) as string,
      expect.stringMatching(/^Would delete branch merged-loose \([0-9a-f]{12}\)\.$/) as string,
      `Left worktree ${main} (main): the main checkout.`,
      `Left worktree ${ahead} (ahead): 1 ahead of main.`,
      `Left branch ahead: checked out in ${ahead}.`,
      'Left branch main: the default branch.',
      'This was a dry run: 1 worktree(s) and 2 branch(es) would be removed, and nothing was changed.',
    ]);
    expect(
      json(await repo.cli(main, 'worktree', 'clear', '--dry-run', '--idle-for', '0s', '--json'))
    ).toMatchObject({
      dryRun: true,
      worktrees: { removed: [{ path: done, branch: 'done' }] },
      branches: { removed: [{ name: 'done' }, { name: 'merged-loose' }] },
    });
    expect({ worktrees: await worktreePaths(main), branches: await branches(main) }).toEqual(
      before
    );
    expect(await exists(done)).toBe(true);

    const real = await repo.cli(main, 'worktree', 'clear', '--idle-for', '0s');
    expect(real.stdout).toContain(`Removed worktree ${done} (done, `);
    expect(real.stdout).toContain('Deleted branch merged-loose (');
    expect(real.stdout.trimEnd().split('\n').at(-1)).toBe(
      'Removed 1 worktree(s) and 2 branch(es); left 2 worktree(s) and 2 branch(es).'
    );
    expect(await branches(main)).toEqual(['ahead', 'main']);
  });

  it('leaves a worktree that was used within the idle window, by each record it reads', async () => {
    const repo = await repository();
    const { main } = repo;
    const done = await repo.add('done');
    const clear = async (...args: string[]): Promise<Record<string, unknown>> =>
      json(await repo.cli(main, 'worktree', 'clear', '--dry-run', '--json', ...args));
    const kept = { path: done, branch: 'done', reasons: ['recent'] };
    const leftDone = (document: Record<string, unknown>): unknown =>
      (document['worktrees'] as { left: { path: string }[] }).left.find(
        (entry) => entry.path === done
      );

    // Git made it a moment ago: the files it keeps for the worktree are new.
    const fresh = await clear();
    expect(fresh).toMatchObject({ idleForMs: 24 * 60 * 60 * 1000, worktrees: { removed: [] } });
    expect(leftDone(fresh)).toMatchObject({
      ...kept,
      detail: expect.stringMatching(/^used \d+s ago$/) as string,
    });

    await backdate(main, done);
    expect(await clear()).toMatchObject({ worktrees: { removed: [{ path: done }] } });
    expect(leftDone(await clear('--idle-for', '3d'))).toMatchObject({
      ...kept,
      detail: 'used 2d ago',
    });

    // A FireForge command left state in the checkout.
    await mkdir(join(done, '.fireforge', 'gate'), { recursive: true });
    await writeFile(join(done, '.fireforge', 'gate', 'controls.json'), '{}');
    expect(leftDone(await clear())).toMatchObject(kept);
    await backdate(main, done);
    expect(await clear()).toMatchObject({ worktrees: { removed: [{ path: done }] } });

    // The pool records the checkout as the last to lease a workspace.
    const inDone = await loadProject(done, repo.env);
    await leaseWorkspace(inDone, { needs: 'source', waitMs: 0 }, () => Promise.resolve());
    await backdate(main, done);
    expect(leftDone(await clear())).toMatchObject(kept);
    expect(await exists(done)).toBe(true);
  });

  // The processes that run from a worktree are read from the process table, which FireForge
  // lists with `ps` on macOS and Linux and cannot list on Windows.
  it.skipIf(process.platform === 'win32')(
    'leaves a worktree a process runs from, and one that holds an engine git does not see',
    async () => {
      const repo = await repository();
      const { main } = repo;
      const used = await repo.add('used');
      const engine = await repo.add('with-engine');
      await appendFile(join(main, '.git', 'info', 'exclude'), 'engine/\n');
      await mkdir(join(engine, 'engine', '.git'), { recursive: true });
      // The process names the worktree itself, as a watcher given its directory does.
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', used]);
      try {
        await once(child, 'spawn');
        const cleared = json(
          await repo.cli(main, 'worktree', 'clear', '--idle-for', '0s', '--json')
        );
        expect(cleared).toMatchObject({
          worktrees: {
            removed: [],
            left: [
              { path: main },
              {
                path: used,
                reasons: ['running'],
                detail: `a process runs from it: PID ${child.pid ?? 0}`,
              },
              {
                path: engine,
                reasons: ['engine'],
                detail: 'holds an engine/ checkout, whose edits git does not see here',
              },
            ],
          },
        });
      } finally {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
      expect(await exists(used)).toBe(true);
      expect(await exists(engine)).toBe(true);
    },
    120_000
  );

  it('never removes the checkout it runs in or the one holding the default branch', async () => {
    const repo = await repository();
    const { main } = repo;
    const done = await repo.add('done');
    // The main checkout moves to another branch, and a linked worktree holds the default one.
    await git(main, ['checkout', '--quiet', '-b', 'integration']);
    const holder = join(dir(), 'project-main');
    await git(main, ['worktree', 'add', '--quiet', holder, 'main']);
    const cleared = json(await repo.cli(done, 'worktree', 'clear', '--idle-for', '0s', '--json'));
    expect(cleared).toMatchObject({
      worktrees: {
        removed: [],
        left: [
          { path: main, reasons: ['main'] },
          { path: done, reasons: ['current'], detail: 'the checkout the command runs in' },
          { path: holder, reasons: ['default-branch'], detail: 'holds the default branch main' },
        ],
      },
      branches: { removed: [] },
    });
    for (const kept of [main, done, holder]) expect(await exists(kept)).toBe(true);
  });

  it('judges a branch merged against the default branch, whatever its upstream says', async () => {
    const repo = await repository();
    const { main } = repo;
    const initial = (await git(main, ['rev-parse', 'HEAD'])).trim();
    await work(main, 'main');
    const tip = (await git(main, ['rev-parse', 'HEAD'])).trim();
    // Merged into the default branch, and ahead of the upstream it tracks: `git branch -d` would keep it.
    await git(main, ['branch', 'a-tracking']);
    await git(main, ['config', 'remote.origin.url', join(dir(), 'nowhere')]);
    await git(main, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
    await git(main, ['update-ref', 'refs/remotes/origin/a-tracking', initial]);
    await git(main, ['config', 'branch.a-tracking.remote', 'origin']);
    await git(main, ['config', 'branch.a-tracking.merge', 'refs/heads/a-tracking']);
    await git(main, ['branch', 'b-merged']);

    const cleared = await repo.cli(main, 'worktree', 'clear', '--json');
    expect(cleared.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(cleared)).toMatchObject({
      branches: {
        removed: [
          { name: 'a-tracking', head: tip },
          { name: 'b-merged', head: tip },
        ],
        left: [{ name: 'main', reason: 'default' }],
      },
    });
    expect(await branches(main)).toEqual(['main']);
    // Its configuration section goes with it; a remote branch is never touched.
    expect(
      await git(main, ['config', '--get-regexp', '^branch\\.a-tracking\\.']).catch(() => '')
    ).toBe('');
    expect((await git(main, ['rev-parse', 'refs/remotes/origin/a-tracking'])).trim()).toBe(initial);
  });

  it('reports what git refuses for one branch and still deletes the next', async () => {
    const repo = await repository();
    const { main } = repo;
    await git(main, ['branch', 'a-locked']);
    await git(main, ['branch', 'b-merged']);
    // A ref git holds a lock on cannot be deleted.
    await writeFile(join(main, '.git', 'refs', 'heads', 'a-locked.lock'), '');
    const cleared = await repo.cli(main, 'worktree', 'clear', '--json');
    expect(cleared.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(cleared)).toMatchObject({
      branches: {
        removed: [{ name: 'b-merged' }],
        left: [
          { name: 'a-locked', reason: 'failed', detail: expect.stringContaining('lock') as string },
          { name: 'main', reason: 'default' },
        ],
      },
    });
    expect(await branches(main)).toEqual(['a-locked', 'main']);
  });

  it('judges a worktree again right before removing it, and keeps one that changed meanwhile', async () => {
    const repo = await repository();
    const { main } = repo;
    const committed = await repo.add('committed');
    const switched = await repo.add('switched');
    const started = await repo.add('started');
    const stays = await repo.add('stays');
    const project = await loadProject(main, repo.env);
    await runCli(['workspace', 'add', 'w1'], { cwd: main, env: repo.env });
    let lease: Awaited<ReturnType<typeof acquireLock>> | undefined;
    try {
      const clearing = await clearWorktrees(project, {
        idleForMs: 0,
        env: repo.env,
        beforeRemoval: async (path) => {
          // After the worktree was judged landed, clean and idle: work lands in it,
          if (path === committed) await work(committed, 'late');
          // it is switched to another branch at the same commit,
          if (path === switched) await git(switched, ['checkout', '--quiet', '-b', 'other']);
          // and a command starts in it.
          if (path === started) {
            lease = await acquireLock(workspaceLockPath(project.host, 'w1'), {
              info: { checkout: started, command: 'gate' },
            });
          }
        },
      });
      expect(clearing.worktrees.removed.map((entry) => entry.path)).toEqual([stays]);
      expect(
        clearing.worktrees.left
          .filter((entry) => entry.path !== main)
          .map((entry) => [entry.path, entry.reasons])
      ).toEqual([
        [committed, ['ahead']],
        [started, ['running']],
        [switched, ['changed']],
      ]);
    } finally {
      await lease?.release();
    }
    for (const kept of [committed, switched, started]) expect(await exists(kept)).toBe(true);
    expect(await exists(stays)).toBe(false);
    expect(await branches(main)).toEqual(['committed', 'main', 'other', 'started', 'switched']);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps a worktree whose records, or the locks of commands, cannot be read',
    async () => {
      const repo = await repository();
      const { main } = repo;
      const closed = await repo.add('closed');
      const open = await repo.add('open');
      const project = await loadProject(main, repo.env);
      const records = join(closed, '.fireforge/gate');
      await mkdir(records, { recursive: true });
      for (const worktree of [closed, open]) await backdate(main, worktree);
      await mkdir(project.host.copies, { recursive: true });
      const left = async (
        beforeRemoval?: (worktree: string) => Promise<void>
      ): Promise<Record<string, string[]>> =>
        Object.fromEntries(
          (await clearWorktrees(project, { env: repo.env, beforeRemoval })).worktrees.left.map(
            (entry) => [basename(entry.path), entry.reasons]
          )
        );
      await chmod(records, 0);
      try {
        // A test copy could be the one of a command that runs from the worktree.
        expect(await left(() => chmod(project.host.copies, 0))).toEqual({
          [basename(main)]: ['main'],
          'project-closed': ['no-record'],
          'project-open': ['failed'],
        });
      } finally {
        await chmod(records, 0o755);
        await chmod(project.host.copies, 0o755);
      }
      for (const kept of [closed, open]) expect(await exists(kept)).toBe(true);
      await backdate(main, closed);
      expect(await left()).toEqual({ [basename(main)]: ['main'] });
    }
  );

  it('keeps a worktree that holds another, in the first listing and in the one before removal', async () => {
    const repo = await repository();
    const { main } = repo;
    await appendFile(join(main, '.git', 'info', 'exclude'), 'nest/\n');
    const outer = await repo.add('outer');
    const inner = join(outer, 'nest', 'inner');
    await git(main, ['worktree', 'add', '--quiet', inner, '-b', 'inner']);
    await writeFile(join(inner, 'notes.txt'), 'not committed\n');
    await git(main, ['worktree', 'lock', inner]);
    const later = await repo.add('later');
    const late = join(later, 'nest', 'late');
    const clearing = await clearWorktrees(await loadProject(main, repo.env), {
      idleForMs: 0,
      env: repo.env,
      beforeRemoval: async (path) => {
        if (path === later) await git(main, ['worktree', 'add', '--quiet', late, '-b', 'late']);
      },
    });
    expect(clearing.worktrees.removed).toEqual([]);
    const left = (path: string): unknown =>
      clearing.worktrees.left.find((entry) => entry.path === path);
    expect(left(outer)).toMatchObject({
      reasons: ['nested'],
      detail: `holds the worktree ${inner}`,
    });
    expect(left(later)).toMatchObject({
      reasons: ['nested'],
      detail: `holds the worktree ${late}`,
    });
    expect(await exists(join(inner, 'notes.txt'))).toBe(true);
    expect(await exists(late)).toBe(true);
  });

  it('judges a branch against the default branch as it is when the branch is deleted', async () => {
    const repo = await repository();
    const { main } = repo;
    const initial = (await git(main, ['rev-parse', 'HEAD'])).trim();
    await work(main, 'main');
    await git(main, ['branch', 'loose']);
    const done = await repo.add('done');
    const project = await loadProject(main, repo.env);
    const cleared = await clearWorktrees(project, {
      idleForMs: 0,
      env: repo.env,
      // The default branch is reset while the worktrees are inspected.
      beforeRemoval: async () => {
        await git(main, ['update-ref', 'refs/heads/main', initial]);
      },
    });
    // The worktree and the branch were merged when they were first judged; they are not now.
    expect(cleared.worktrees.removed).toEqual([]);
    expect(cleared.worktrees.left.find((entry) => entry.path === done)).toMatchObject({
      reasons: ['ahead'],
    });
    expect(cleared.branches.removed).toEqual([]);
    expect(cleared.branches.left).toContainEqual({
      name: 'loose',
      reason: 'ahead',
      detail: '1 ahead of main',
    });
    expect(await branches(main)).toEqual(['done', 'loose', 'main']);
  });

  it('keeps a worktree with a rebase, a bisect or a merge under way, and the branch they work on', async () => {
    const repo = await repository();
    const { main } = repo;
    const first = (await git(main, ['rev-parse', 'HEAD'])).trim();
    const stopped = async (cwd: string, args: string[]): Promise<void> => {
      await git(cwd, args).catch(() => '');
    };

    // A rebase stopped on a conflict: the worktree shows a detached HEAD and the branch, merged, is not checked out.
    const rebasing = await repo.add('rebasing');
    await work(rebasing, 'clash');
    await git(main, ['merge', '--quiet', '--ff-only', 'rebasing']);
    const other = await repo.add('other', first);
    await writeTree(other, { 'src/browser/base/content/clash.js': '// other\n' });
    await commitAll(other, 'clash differently');
    await stopped(rebasing, ['rebase', 'other']);

    // A bisect started on a branch and moved off it; and one still on its branch, with nothing else to keep it.
    const probing = await repo.add('probing');
    await git(probing, ['bisect', 'start']);
    await git(probing, ['checkout', '--quiet', '--detach']);
    const surveying = await repo.add('surveying');
    await git(surveying, ['bisect', 'start']);

    // A merge that changes nothing: the working tree stays clean, MERGE_HEAD says it is not done.
    const merging = await repo.add('merging');
    const nothing = (
      await git(main, ['commit-tree', `${first}^{tree}`, '-p', first, '-m', 'nothing'])
    ).trim();
    await git(merging, ['merge', '--no-ff', '--no-commit', nothing]);
    expect((await git(merging, ['status', '--porcelain'])).trim()).toBe('');

    const project = await loadProject(main, repo.env);
    const dry = await clearWorktrees(project, { idleForMs: 0, env: repo.env, dryRun: true });
    const real = await clearWorktrees(project, { idleForMs: 0, env: repo.env });
    for (const clearing of [dry, real]) {
      const left = (path: string): { reasons: string[]; detail: string } | undefined =>
        clearing.worktrees.left.find((entry) => entry.path === path);
      expect(left(rebasing)?.reasons).toContain('operation');
      expect(left(rebasing)?.detail).toContain('a rebase of branch rebasing is under way');
      expect(left(probing)?.reasons).toContain('operation');
      expect(left(surveying)?.reasons).toEqual(['operation']);
      expect(left(surveying)?.detail).toBe('a bisect of branch surveying is under way');
      expect(left(merging)?.reasons).toEqual(['operation']);
      expect(left(merging)?.detail).toBe('a merge is under way');
      expect(clearing.branches.left).toContainEqual({
        name: 'rebasing',
        reason: 'in-use',
        detail: `in use by a rebase of branch rebasing in the worktree at ${rebasing}`,
      });
      expect(clearing.branches.left).toContainEqual({
        name: 'probing',
        reason: 'in-use',
        detail: `in use by a bisect of branch probing in the worktree at ${probing}`,
      });
      expect(clearing.branches.removed.map((entry) => entry.name)).not.toContain('rebasing');
      expect(clearing.branches.removed.map((entry) => entry.name)).not.toContain('probing');
    }
    for (const kept of [rebasing, probing, surveying, merging]) {
      expect(await exists(kept)).toBe(true);
    }
    expect(await branches(main)).toEqual(expect.arrayContaining(['rebasing', 'probing']));
  });

  it('refuses a project outside git and a repository without a default branch', async () => {
    const loose = await makeEngineProject(dir(), {}, 'loose');
    const outside = await runCli(['worktree', 'clear', '--json'], {
      cwd: loose.root,
      env: { FIREFORGE_HOME: loose.host.root },
    });
    expect(outside.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(json(outside)).toMatchObject({ code: 'worktree-no-repository' });

    const repo = await repository();
    await git(repo.main, ['branch', '--quiet', '-m', 'main', 'trunk']);
    const unnamed = await repo.cli(repo.main, 'worktree', 'clear', '--json');
    expect(unnamed.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(json(unnamed)).toMatchObject({
      code: 'worktree-no-default-branch',
      hint: expect.stringContaining('fireforge worktree clear') as string,
    });
    const bad = await repo.cli(repo.main, 'worktree', 'clear', '--idle-for', 'soon');
    expect(bad.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(bad.stderr).toContain('--idle-for must be a number with a unit');
  });
});

describe('fireforge gate with worktree.clear set to after-gate', () => {
  const { browserA: A } = TEST_PATHS;
  /** A repository whose pin holds a passing test file, with a landed worktree `done` unused for two days. */
  async function gated(
    clear: string | undefined,
    gate: Record<string, unknown> = {}
  ): Promise<Repository & { done: string }> {
    await seedPristine(hostPaths({ FIREFORGE_HOME: join(dir(), 'home') }), {
      ...TEST_ENGINE_FILES,
      '.mach-state/script-mochitest.json': JSON.stringify({
        byArg: { [A]: harnessScript([A], {}) },
      }),
    });
    const repo = await repository({
      test: { mochitestPorts: 'auto' },
      gate: { lanes: [{ id: 'a', files: [A] }], ...gate },
      ...(clear === undefined ? {} : { worktree: { clear } }),
    });
    const done = await repo.add('done');
    await backdate(repo.main, done);
    return { ...repo, done };
  }

  it('clears as its last step once the gate ends verified, and says what it removed', async () => {
    const repo = await gated('after-gate');
    const passed = await repo.cli(repo.main, 'gate');
    expect(passed.exitCode).toBe(ExitCode.SUCCESS);
    const lines = passed.stdout.trimEnd().split('\n');
    expect(lines.at(-1)).toMatch(/^FIREFORGE-VERDICT: PASS result=verified /);
    expect(lines.slice(-3, -1)).toEqual([
      expect.stringMatching(
        new RegExp(`^Removed worktree ${escapeRegExp(repo.done)} \\(done, `)
      ) as string,
      expect.stringMatching(/^Deleted branch done \(/) as string,
    ]);
    expect(await exists(repo.done)).toBe(false);
    expect(await branches(repo.main)).toEqual(['main']);

    // The JSON document carries the clearing, also when nothing was left to remove.
    const again = json(await repo.cli(repo.main, 'gate', '--json'));
    expect(again).toMatchObject({
      outcome: 'verified',
      cleared: { dryRun: false, defaultBranch: 'main', worktrees: { removed: [] } },
    });
  });

  it('clears after "gate accept --verify" verified the commit, as after any gate', async () => {
    const acceptance = [{ id: 'visual', reason: 'Look at lane a', evidence: ['lane:a'] }];
    const repo = await gated('after-gate', { acceptance });
    const pending = await repo.cli(repo.main, 'gate', '--json');
    expect(json(pending)).toMatchObject({ outcome: 'pending', cleared: null });
    expect(await exists(repo.done)).toBe(true);
    const accepted = await repo.cli(
      repo.main,
      ...['gate', 'accept', 'visual', '--note', 'ok', '--verify']
    );
    expect(accepted.exitCode).toBe(ExitCode.SUCCESS);
    expect(accepted.stdout).toContain(`Removed worktree ${repo.done} (done, `);
    expect(await exists(repo.done)).toBe(false);
    expect(await branches(repo.main)).toEqual(['main']);
  });

  it('clears nothing with the default, and a clearing that cannot run leaves the verdict alone', async () => {
    const manual = await gated(undefined);
    const passed = await manual.cli(manual.main, 'gate', '--json');
    expect(json(passed)).toMatchObject({ outcome: 'verified', cleared: null });
    expect(await exists(manual.done)).toBe(true);

    // Without a default branch the clearing refuses; the gate is verified all the same.
    await writeFile(
      join(manual.main, 'fireforge.json'),
      JSON.stringify({
        ...(JSON.parse(await readFile(join(manual.main, 'fireforge.json'), 'utf8')) as object),
        worktree: { clear: 'after-gate' },
      })
    );
    await commitAll(manual.main, 'clear after the gate');
    await git(manual.main, ['branch', '--quiet', '-m', 'main', 'trunk']);
    const verified = await manual.cli(manual.main, 'gate');
    expect(verified.exitCode).toBe(ExitCode.SUCCESS);
    expect(verified.stdout.trimEnd().split('\n').at(-1)).toMatch(
      /^FIREFORGE-VERDICT: PASS result=verified /
    );
    expect(verified.stderr).toContain('The worktrees and branches were not cleared:');
    expect(await exists(manual.done)).toBe(true);
  });
});
