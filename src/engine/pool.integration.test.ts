// SPDX-License-Identifier: EUPL-1.2
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { lstat, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { CAPTURE_DIRECTORY } from '../git/capture.js';
import { diskReader } from '../kernel/disk.js';
import { ExitCode } from '../kernel/errors.js';
import { supportsClone } from '../kernel/fs.js';
import { acquireLock, readLockStatus } from '../kernel/lock.js';
import { configureLog } from '../kernel/log.js';
import { listProcesses } from '../kernel/process/identity.js';
import { s } from '../kernel/schema.js';
import { sleep } from '../kernel/time.js';
import type { Project } from '../project/project.js';
import { defineStateSection, readState, updateState } from '../project/state.js';
import { TEST_PIN_KEY } from '../testing/config.js';
import { makeEngineProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import { readMachLog, SYNTHETIC_FIREFOX_PATHS as PATHS } from '../testing/firefox.js';
import { git } from '../testing/git.js';
import { leaveMutation } from '../testing/source.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { build } from './build.js';
import { pinKey } from './pin.js';
import {
  addWorkspace,
  listWorkspaces,
  recoverInterrupted,
  removeWorkspace,
  removeWorkspacesFor,
  repairWorkspace,
  workspaceLockPath,
} from './pool.js';
import { leaseWorkspace } from './poolLease.js';
import { joinPoolQueue, readPoolWaiters, withQueueTurn, type WorkspaceNeed } from './poolQueue.js';
import { buildStaleness, readBuildBaseline } from './staleness.js';

vi.mock('../kernel/process/identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../kernel/process/identity.js')>();
  return { ...actual, listProcesses: vi.fn(actual.listProcesses) };
});

const dir = useTempDir();
const logged = useMachSandbox();

/** A source-mode checkout on a host whose pristine repository exists. */
async function checkout(name = 'project'): Promise<Project> {
  return makeEngineProject(dir(), { source: true }, name);
}

async function seeded(): Promise<{ project: Project; commit: string }> {
  const project = await checkout();
  return { project, commit: await seedPristine(project.host) };
}

const pin = (project: Project): Project['config']['firefox'] => project.config.firefox;

/** Leases a workspace; resolves once the command has it, which keeps it until `release` is called. */
function holdLease(
  project: Project,
  options: Parameters<typeof leaseWorkspace>[1] = {}
): Promise<{ release: () => void; ended: Promise<void> }> {
  return new Promise((entered, failed) => {
    const ended = leaseWorkspace(
      project,
      options,
      () =>
        new Promise<void>((release) => {
          entered({ release, ended });
        })
    );
    ended.catch(failed);
  });
}

/** Waits until so many commands stand in line for a workspace. */
const inLine = (project: Project, count: number): Promise<void> =>
  waitUntil(
    async () => (await readPoolWaiters(project.host)).length === count,
    `${count} command(s) to wait in line`
  );
const leasedName = (project: Project, name?: string, needs?: WorkspaceNeed): Promise<string> =>
  leaseWorkspace(project, { name, needs, waitMs: 0 }, (workspace) =>
    Promise.resolve(workspace.name)
  );

/** Writes the host's `host.json`. */
const hostConfig = (project: Project, config: Record<string, unknown>): Promise<void> =>
  writeFile(join(project.host.root, 'host.json'), JSON.stringify(config));

/** Builds the named workspace, so it holds an object directory. */
const built = (project: Project, name?: string): Promise<unknown> =>
  leaseWorkspace(project, { name }, (workspace) => build(workspace));

/** Leaves the browser script of a pool workspace as a negative control does that was killed. */
const leaveMutated = (workspaceDir: string): Promise<void> =>
  leaveMutation(
    { stateDir: workspaceDir, engineDir: join(workspaceDir, 'engine') },
    PATHS.browserScript,
    '// mutated\n'
  );

describe('addWorkspace', () => {
  it('checks the pristine commit out as a real git repository', async () => {
    const { project, commit } = await seeded();
    const added = await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    expect(added).toMatchObject({
      name: 'alpha',
      dir: join(project.host.workspaces, 'alpha'),
      pin: TEST_PIN_KEY,
      commit,
      built: false,
      holders: [],
    });
    expect((await git(added.engineDir, ['rev-parse', 'HEAD'])).trim()).toBe(commit);
    expect((await git(added.engineDir, ['status', '--porcelain'])).trim()).toBe('');
    expect(await readFile(join(added.engineDir, '.git/info/exclude'), 'utf8')).toContain(
      '/obj-fireforge/\n/mozconfig\n'
    );
    expect((await listWorkspaces(project.host)).map((workspace) => workspace.name)).toEqual([
      'alpha',
    ]);
  });

  it('waits for another creation no longer than it is told to', async () => {
    const { project } = await seeded();
    const other = await acquireLock(join(project.host.locks, 'pool'));
    try {
      await expect(
        addWorkspace(project.host, 'alpha', { pin: pin(project), waitMs: 0 })
      ).rejects.toMatchObject({ code: 'lock-timeout', exitCode: ExitCode.LOCK_TIMEOUT });
    } finally {
      await other.release();
    }
    expect(await listWorkspaces(project.host)).toEqual([]);
  });

  it('refuses a bad name, a taken name, and a pin this host never downloaded', async () => {
    const { project } = await seeded();
    await expect(addWorkspace(project.host, '../up', { pin: pin(project) })).rejects.toMatchObject({
      code: 'invalid-argument',
      exitCode: ExitCode.INVALID_ARGUMENT,
    });
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await expect(addWorkspace(project.host, 'alpha', { pin: pin(project) })).rejects.toMatchObject({
      code: 'workspace-exists',
    });
    const other = { ...pin(project), version: '141.0esr' };
    await expect(addWorkspace(project.host, 'beta', { pin: other })).rejects.toMatchObject({
      code: 'pristine-missing',
      exitCode: ExitCode.DOWNLOAD_ERROR,
      hint: expect.stringContaining('fireforge download') as string,
    });
    // A release candidate is another archive than the release, filed apart from it.
    const candidate = { ...pin(project), candidate: 'build2' };
    expect(pinKey(candidate)).toBe(`${TEST_PIN_KEY}-build2`);
    await expect(addWorkspace(project.host, 'rc', { pin: candidate })).rejects.toMatchObject({
      code: 'pristine-missing',
    });
    // A failed creation leaves nothing half-made behind.
    expect((await listWorkspaces(project.host)).map((workspace) => workspace.name)).toEqual([
      'alpha',
    ]);
  });
});

describe('leaseWorkspace', () => {
  it('creates the first workspace of a pin, and hands the command a workspace it can build in', async () => {
    const { project } = await seeded();
    const seen = await leaseWorkspace(project, {}, async (workspace) => {
      expect(workspace).toMatchObject({
        name: 'w1',
        kind: 'pool',
        engineDir: join(project.host.workspaces, 'w1', 'engine'),
        objDir: join(project.host.workspaces, 'w1', 'engine', 'obj-fireforge'),
        stateDir: join(project.host.workspaces, 'w1'),
        project,
      });
      const [listed] = await listWorkspaces(project.host);
      expect(listed?.holders.map((holder) => holder.pid)).toEqual([process.pid]);
      await build(workspace);
      return workspace;
    });
    expect(logged()).toContain('creating "w1". It checks out all of Firefox');
    expect(await readBuildBaseline(seen)).toMatchObject({ kind: 'full' });
    expect(await listWorkspaces(project.host)).toMatchObject([
      { name: 'w1', built: true, holders: [], lessee: { root: project.root } },
    ]);
    expect(await leasedName(project)).toBe('w1');
  });

  it('prefers the workspace this checkout used last, then the least recently used', async () => {
    const { project: first } = await seeded();
    const [second, third] = [await checkout('second'), await checkout('third')];
    await addWorkspace(first.host, 'alpha', { pin: pin(first) });
    await addWorkspace(first.host, 'beta', { pin: pin(first) });
    expect(await leasedName(first)).toBe('alpha');
    await sleep(5);
    expect(await leasedName(second)).toBe('beta');
    await sleep(5);
    // Each checkout returns to its own, whichever was used more recently.
    expect(await leasedName(first)).toBe('alpha');
    expect(await leasedName(second)).toBe('beta');
    await sleep(5);
    expect(await leasedName(first)).toBe('alpha');
    // A newcomer takes the one idle longest, and from then on it is its own.
    expect(await leasedName(third)).toBe('beta');
    expect(await leasedName(third)).toBe('beta');
    expect(await leasedName(second)).toBe('alpha');
  });

  it('takes a free workspace when its preferred one is leased, and waits when all are', async () => {
    const { project: first } = await seeded();
    const second = await checkout('second');
    await addWorkspace(first.host, 'alpha', { pin: pin(first) });
    await addWorkspace(first.host, 'beta', { pin: pin(first) });
    await leasedName(second, 'alpha');
    await leaseWorkspace(first, { name: 'alpha', command: 'build' }, async () => {
      expect(await leasedName(second)).toBe('beta');
      await leaseWorkspace(first, { name: 'beta' }, async () => {
        await expect(leasedName(second)).rejects.toMatchObject({
          code: 'lock-timeout',
          exitCode: ExitCode.LOCK_TIMEOUT,
          message: expect.stringMatching(
            new RegExp(
              `"alpha" by PID ${process.pid} \\(checkout=.*command=build\\); "beta" by PID`
            )
          ) as string,
        });
      });
    });
  });

  it('waits for a workspace to come free', async () => {
    const { project } = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    const first = await holdLease(project);
    let ran = false;
    const second = leaseWorkspace(project, { waitMs: 60_000 }, () => {
      ran = true;
      return Promise.resolve();
    });
    await inLine(project, 1);
    expect(ran).toBe(false);
    first.release();
    await Promise.all([first.ended, second]);
    expect(ran).toBe(true);
  });

  it('runs the prepare step under the lease, before the work, and releases when it fails', async () => {
    const { project } = await seeded();
    const order: string[] = [];
    await leaseWorkspace(
      project,
      {
        prepare: async (workspace) => {
          await writeTree(workspace.engineDir, { 'browser/owned.js': '// materialized\n' });
          order.push('prepare');
        },
      },
      async (workspace) => {
        order.push(await readFile(join(workspace.engineDir, 'browser/owned.js'), 'utf8'));
      }
    );
    expect(order).toEqual(['prepare', '// materialized\n']);
    await expect(
      leaseWorkspace(project, { prepare: () => Promise.reject(new Error('conflict')) }, () =>
        Promise.resolve('unreached')
      )
    ).rejects.toThrow('conflict');
    expect(await leasedName(project)).toBe('w1');
  });

  it('releases the workspace when its check under the lease throws', async () => {
    const { project } = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    // Asked while the pool is listed, and again once the workspace is locked.
    let calls = 0;
    const except = Object.assign(['none'], {
      includes: (): boolean => {
        calls += 1;
        if (calls > 1) throw new Error('judged');
        return false;
      },
    });
    await expect(
      leaseWorkspace(project, { except, waitMs: 0 }, () => Promise.resolve())
    ).rejects.toThrow('judged');
    expect(await listWorkspaces(project.host)).toMatchObject([
      { name: 'alpha', holders: [], unidentified: 0 },
    ]);
  });

  it('refuses a named workspace that is absent or on another Firefox', async () => {
    const { project } = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await expect(leasedName(project, 'nope')).rejects.toMatchObject({
      code: 'workspace-not-found',
      hint: 'The pool has: alpha.',
    });
    const moved = await makeEngineProject(
      dir(),
      { source: true, config: { firefox: { version: '141.0esr', product: 'firefox-esr' } } },
      'moved'
    );
    await expect(leasedName(moved, 'alpha')).rejects.toMatchObject({
      code: 'workspace-pin-mismatch',
    });
    // Without a name, a project on another pin never gets this pin's workspace.
    await expect(leasedName(moved)).rejects.toMatchObject({ code: 'pristine-missing' });
  });
});

describe('removeWorkspace and repairWorkspace', () => {
  it('removes what a removal or creation that was killed left behind, and not one at work', async () => {
    const { project } = await seeded();
    const ended = spawnSync(process.execPath, ['-e', '']).pid;
    const left = (pid: number): string => `.gone.fireforge-tmp-${pid}-${randomUUID()}`;
    const pool = project.host.workspaces;
    const live = left(process.ppid);
    const leave = (): Promise<void> =>
      writeTree(pool, { [`${left(ended)}/engine/mach`]: '', [`${live}/engine/mach`]: '' });
    await leave();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    expect((await readdir(pool)).sort()).toEqual([live, 'alpha']);
    await leave();
    await removeWorkspace(project.host, 'alpha');
    expect(await readdir(pool)).toEqual([live]);
  });

  it('refuse while the workspace is leased, naming the holder', async () => {
    const { project } = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await leaseWorkspace(project, { command: 'test' }, async () => {
      for (const act of [removeWorkspace, repairWorkspace]) {
        await expect(act(project.host, 'alpha')).rejects.toMatchObject({
          code: 'workspace-busy',
          message: expect.stringContaining(`leased by PID ${process.pid}`) as string,
        });
        // Another spelling of the same directory would name another lease.
        await expect(act(project.host, './alpha')).rejects.toMatchObject({
          code: 'invalid-argument',
        });
      }
      expect(await listWorkspaces(project.host)).toMatchObject([
        { name: 'alpha', holders: [{ pid: process.pid }] },
      ]);
    });
    await removeWorkspace(project.host, 'alpha');
    expect(await listWorkspaces(project.host)).toEqual([]);
    await expect(removeWorkspace(project.host, 'alpha')).rejects.toMatchObject({
      code: 'workspace-not-found',
    });
  });

  it('leave nothing behind for a name no workspace has', async () => {
    const { project } = await seeded();
    for (const act of [
      (): Promise<unknown> => removeWorkspace(project.host, 'typo'),
      (): Promise<unknown> => repairWorkspace(project.host, 'typo'),
      (): Promise<unknown> =>
        addWorkspace(project.host, 'copy', { pin: pin(project), from: 'typo' }),
    ]) {
      await expect(act()).rejects.toMatchObject({ code: 'workspace-not-found' });
    }
    await expect(lstat(workspaceLockPath(project.host, 'typo'))).rejects.toThrow('ENOENT');
  });

  it('remove takes a workspace whose record is gone, as a cut-short removal leaves it', async () => {
    const { project } = await seeded();
    const added = await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await rm(join(added.dir, 'workspace.json'));
    await removeWorkspace(project.host, 'alpha');
    expect(await readdir(project.host.workspaces)).toEqual([]);
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
  });

  it('remove keeps the lease lock for whichever workspace takes the name next', async () => {
    const { project } = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    expect(await leasedName(project, 'alpha')).toBe('alpha');
    await removeWorkspace(project.host, 'alpha');
    // The lock a holder of the next "alpha" stands on is not taken away under it.
    const lock = workspaceLockPath(project.host, 'alpha');
    expect((await lstat(lock)).isDirectory()).toBe(true);
    expect(await readLockStatus(lock)).toMatchObject({ holders: [], unidentified: 0 });
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    expect(await listWorkspaces(project.host)).toMatchObject([{ name: 'alpha', holders: [] }]);
    await leaseWorkspace(project, { name: 'alpha', command: 'test' }, async () => {
      await expect(leasedName(project, 'alpha')).rejects.toMatchObject({ code: 'lock-timeout' });
      expect(await listWorkspaces(project.host)).toMatchObject([
        { name: 'alpha', holders: [{ pid: process.pid }] },
      ]);
    });
    expect(await leasedName(project, 'alpha')).toBe('alpha');
  });

  it('repair resets the engine to pristine, keeps the build, and forgets what was materialized', async () => {
    const { project } = await seeded();
    const ledger = defineStateSection('materialized', s.array(s.string()), 'none');
    const workspace = await leaseWorkspace(project, {}, async (leased) => {
      await writeTree(leased.engineDir, {
        [PATHS.browserScript]: '// owned edit\n',
        'browser/owned.js': '// owned file\n',
      });
      await updateState(leased, ledger, () => [PATHS.browserScript, 'browser/owned.js']);
      await build(leased);
      return leased;
    });
    await writeFile(join(workspace.engineDir, '.git/index.lock'), '');

    await repairWorkspace(project.host, 'w1');
    expect(await readFile(join(workspace.engineDir, PATHS.browserScript), 'utf8')).toBe(
      'export const browserTitle = "baseline";\n'
    );
    await expect(lstat(join(workspace.engineDir, 'browser/owned.js'))).rejects.toThrow();
    expect((await git(workspace.engineDir, ['status', '--porcelain'])).trim()).toBe('');
    expect((await lstat(join(workspace.objDir, 'dist'))).isDirectory()).toBe(true);
    expect(await readState(workspace, ledger)).toBeUndefined();
    expect(await readBuildBaseline(workspace)).toMatchObject({ kind: 'full' });
    // The build is of the owned source, which the engine no longer holds until it is prepared again.
    expect(await buildStaleness(workspace)).toMatchObject({ needs: 'ui' });
    await writeTree(workspace.engineDir, {
      [PATHS.browserScript]: '// owned edit\n',
      'browser/owned.js': '// owned file\n',
    });
    expect(await buildStaleness(workspace)).toMatchObject({ state: 'fresh' });
  });
});

describe('a workspace cloned from a built one', () => {
  it('takes the engine and what is recorded about its content, and none of its builds', async (test) => {
    const { project } = await seeded();
    const ledger = defineStateSection('ledger', s.object({ files: s.array(s.string()) }), 'none');
    await leaseWorkspace(project, { name: undefined }, async (workspace) => {
      await writeTree(workspace.engineDir, { [PATHS.browserScript]: '// owned edit\n' });
      await updateState(workspace, ledger, () => ({ files: [PATHS.browserScript] }));
      await build(workspace);
      await writeTree(workspace.releaseObjDir, { 'dist/browser.dmg': 'a release\n' });
    });
    try {
      await addWorkspace(project.host, 'copy', { pin: pin(project), from: 'w1' });
    } catch (error: unknown) {
      // The temporary directory's filesystem cannot clone copy-on-write.
      if ((error as { code?: string }).code === 'clone-unsupported') test.skip();
      throw error;
    }
    expect(await listWorkspaces(project.host)).toMatchObject([
      { name: 'copy', built: false, clonedFrom: 'w1', pin: TEST_PIN_KEY },
      { name: 'w1', built: true },
    ]);
    // What captures keep belongs to the files of the original.
    const captures = (name: string): string =>
      join(project.host.workspaces, name, 'engine/.git', CAPTURE_DIRECTORY);
    expect((await lstat(captures('w1'))).isDirectory()).toBe(true);
    await expect(lstat(captures('copy'))).rejects.toThrow();
    await leaseWorkspace(project, { name: 'copy' }, async (workspace) => {
      expect(await readFile(join(workspace.engineDir, PATHS.browserScript), 'utf8')).toBe(
        '// owned edit\n'
      );
      expect(await readState(workspace, ledger)).toEqual({ files: [PATHS.browserScript] });
      expect(await git(workspace.engineDir, ['status', '--porcelain'])).toContain(
        ` M ${PATHS.browserScript}\n`
      );
      // A build belongs to the path it was configured at, so none came along.
      await expect(lstat(workspace.objDir)).rejects.toThrow();
      await expect(lstat(join(workspace.stateDir, 'release'))).rejects.toThrow();
      expect(await readBuildBaseline(workspace)).toBeUndefined();
      expect(await buildStaleness(workspace)).toMatchObject({
        needs: 'full',
        why: 'no build of this workspace is recorded',
      });
      await build(workspace);
      // The stand-in's log came along with the clone; this call is the clone's own.
      const calls = (await readMachLog(workspace.engineDir)).map((call) => call.args[0]);
      expect(calls.at(-1)).toBe('build');
      expect(calls).not.toContain('configure');
      expect(await buildStaleness(workspace)).toMatchObject({ state: 'fresh' });
    });
    // The source of the clone keeps its builds and still builds in place.
    await leaseWorkspace(project, { name: 'w1' }, async (workspace) => {
      expect((await lstat(join(workspace.releaseObjDir, 'dist/browser.dmg'))).isFile()).toBe(true);
      expect(await buildStaleness(workspace)).toMatchObject({ state: 'fresh' });
      await build(workspace);
      expect((await lstat(join(workspace.releaseObjDir, 'dist/browser.dmg'))).isFile()).toBe(true);
    });
  });

  it('is refused while the source holds an unfinished change, and never takes a journal along', async (test) => {
    const { project } = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    const alpha = join(project.host.workspaces, 'alpha');
    const original = await readFile(join(alpha, 'engine', PATHS.browserScript), 'utf8');
    await leaveMutated(alpha);
    await expect(
      addWorkspace(project.host, 'copy', { pin: pin(project), from: 'alpha' })
    ).rejects.toMatchObject({
      code: 'workspace-interrupted',
      message: expect.stringContaining('journals/negative-control') as string,
    });
    expect((await listWorkspaces(project.host)).map((workspace) => workspace.name)).toEqual([
      'alpha',
    ]);

    // Undone under the source's lease, the workspace can be cloned; what is left of journals stays behind.
    await leaseWorkspace(project, { name: 'alpha' }, () => recoverInterrupted(alpha));
    expect(await readFile(join(alpha, 'engine', PATHS.browserScript), 'utf8')).toBe(original);
    await writeTree(alpha, {
      'journals/negative-control.d/0': 'a before-image\n',
      'source-materialize.journal.d/0': 'another\n',
    });
    try {
      await addWorkspace(project.host, 'copy', { pin: pin(project), from: 'alpha' });
    } catch (error: unknown) {
      if ((error as { code?: string }).code === 'clone-unsupported') test.skip();
      throw error;
    }
    const copied = await readdir(join(project.host.workspaces, 'copy'));
    expect(copied).toContain('engine');
    expect(copied.filter((name) => name === 'journals' || name.includes('.journal'))).toEqual([]);
  });

  it('is refused while the source is leased or on another pin', async () => {
    const { project } = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await leaseWorkspace(project, { name: 'alpha' }, async () => {
      await expect(
        addWorkspace(project.host, 'copy', { pin: pin(project), from: 'alpha' })
      ).rejects.toMatchObject({ code: 'workspace-busy' });
    });
    await expect(
      addWorkspace(project.host, 'copy', {
        pin: { ...pin(project), version: '141.0esr' },
        from: 'alpha',
      })
    ).rejects.toMatchObject({ code: 'workspace-pin-mismatch' });
    expect((await listWorkspaces(project.host)).map((workspace) => workspace.name)).toEqual([
      'alpha',
    ]);
  });
});

describe('leasing by what a command needs', () => {
  it('gives a build a built workspace before an unbuilt one, and never a static one', async () => {
    const { project } = await seeded();
    await hostConfig(project, { staticWorkspaces: 0 });
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await addWorkspace(project.host, 'beta', { pin: pin(project) });
    await addWorkspace(project.host, 'still', { pin: pin(project), static: true });
    await built(project, 'beta');
    // The checkout used "alpha" last, and a build still returns to the built one.
    expect(await leasedName(project, 'alpha')).toBe('alpha');
    expect(await leasedName(project, undefined, 'build')).toBe('beta');
    await leaseWorkspace(project, { name: 'beta' }, async () => {
      expect(await leasedName(project, undefined, 'build')).toBe('alpha');
      await leaseWorkspace(project, { name: 'alpha' }, async () => {
        await expect(leasedName(project, undefined, 'build')).rejects.toMatchObject({
          code: 'lock-timeout',
          message: expect.not.stringContaining('"still"') as string,
        });
      });
    });
    await expect(leasedName(project, 'still', 'build')).rejects.toMatchObject({
      code: 'workspace-static',
      exitCode: ExitCode.GENERAL_ERROR,
    });
  });

  it('gives a command that reads the source a static workspace, then an unbuilt one, then a built one', async () => {
    const { project } = await seeded();
    await hostConfig(project, { staticWorkspaces: 0 });
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await addWorkspace(project.host, 'beta', { pin: pin(project) });
    await addWorkspace(project.host, 'still', { pin: pin(project), static: true });
    await built(project, 'alpha');
    expect(await listWorkspaces(project.host)).toMatchObject([
      { name: 'alpha', built: true },
      { name: 'beta', built: false },
      { name: 'still', built: false, static: true },
    ]);
    expect(await leasedName(project, undefined, 'source')).toBe('still');
    await leaseWorkspace(project, { name: 'still', needs: 'source' }, async () => {
      expect(await leasedName(project, undefined, 'source')).toBe('beta');
      await leaseWorkspace(project, { name: 'beta' }, async () => {
        expect(await leasedName(project, undefined, 'source')).toBe('alpha');
      });
    });
    // A pool that holds nothing but static workspaces still gets a workspace a build can use.
    await removeWorkspace(project.host, 'alpha');
    await removeWorkspace(project.host, 'beta');
    expect(await leasedName(project, undefined, 'build')).toBe('w1');
  });

  it('clones a built workspace into a static one for a command that reads the source, up to the host limit', async (test) => {
    const { project } = await seeded();
    if (!(await supportsClone(dir()))) test.skip();
    await hostConfig(project, { staticWorkspaces: 1 });
    await built(project);
    await writeTree(join(project.host.workspaces, 'w1', 'engine'), {
      'browser/owned.js': '// materialized\n',
    });
    await leaseWorkspace(project, { needs: 'source' }, async (workspace) => {
      expect(workspace.name).toBe('s1');
      expect(await readFile(join(workspace.engineDir, 'browser/owned.js'), 'utf8')).toBe(
        '// materialized\n'
      );
      await expect(lstat(workspace.objDir)).rejects.toThrow();
      // The built workspace stayed free for a build, and a second reader takes it: one static is the limit.
      expect(await leasedName(project, undefined, 'build')).toBe('w1');
      expect(await leasedName(project, undefined, 'source')).toBe('w1');
    });
    expect(logged()).toContain('static workspace "s1"');
    expect(await listWorkspaces(project.host)).toMatchObject([
      { name: 's1', static: true, built: false, clonedFrom: 'w1' },
      { name: 'w1', built: true },
    ]);
    expect(await leasedName(project, undefined, 'source')).toBe('s1');
  });

  it('leaves the line before it makes the static clone', async (test) => {
    const { project } = await seeded();
    if (!(await supportsClone(dir()))) test.skip();
    await built(project);
    const held = await holdLease(project);
    let behind: string[] | undefined;
    const previous = configureLog({
      write: (text) => {
        if (!text.includes('Cloning workspace')) return;
        behind = readdirSync(join(project.host.locks, `pool-queue-${TEST_PIN_KEY}`));
      },
    });
    try {
      const reader = leaseWorkspace(project, { needs: 'source' }, (workspace) =>
        Promise.resolve(workspace.name)
      );
      await inLine(project, 1);
      held.release();
      expect(await reader).toBe('s1');
    } finally {
      configureLog(previous);
    }
    expect(behind).toEqual([]);
  });

  it('undoes what a killed command left in the built workspace before it clones it', async (test) => {
    const { project } = await seeded();
    if (!(await supportsClone(dir()))) test.skip();
    await built(project);
    const w1 = join(project.host.workspaces, 'w1');
    const original = await readFile(join(w1, 'engine', PATHS.browserScript), 'utf8');
    await leaveMutated(w1);
    await leaseWorkspace(project, { needs: 'source' }, async (workspace) => {
      expect(workspace.name).toBe('s1');
      // The clone holds neither the mutation nor the journal that would undo it in w1.
      expect(await readFile(join(workspace.engineDir, PATHS.browserScript), 'utf8')).toBe(original);
      expect(await readdir(workspace.stateDir)).not.toContain('journals');
    });
    expect(await readFile(join(w1, 'engine', PATHS.browserScript), 'utf8')).toBe(original);
    await expect(lstat(join(w1, 'journals', 'negative-control'))).rejects.toThrow();
  });

  it('clones no workspace whose unfinished change cannot be undone, and works in it instead', async (test) => {
    const { project } = await seeded();
    if (!(await supportsClone(dir()))) test.skip();
    await built(project);
    const w1 = join(project.host.workspaces, 'w1');
    await leaveMutated(w1);
    // Edited since: neither what the change found nor what it wrote.
    await writeFile(join(w1, 'engine', PATHS.browserScript), '// edited by hand\n');
    expect(await leasedName(project, undefined, 'source')).toBe('w1');
    expect((await listWorkspaces(project.host)).map((workspace) => workspace.name)).toEqual(['w1']);
    expect((await lstat(join(w1, 'journals', 'negative-control'))).isFile()).toBe(true);
  });

  it('makes no static workspace when the host turns that off, a workspace was named, or space is short', async (test) => {
    const { project } = await seeded();
    if (!(await supportsClone(dir()))) test.skip();
    await built(project);
    await hostConfig(project, { staticWorkspaces: 0 });
    expect(await leasedName(project, undefined, 'source')).toBe('w1');
    await hostConfig(project, { staticWorkspaces: 2 });
    diskReader.free = () => Promise.resolve(9 * 1024 ** 3);
    expect(await leasedName(project, undefined, 'source')).toBe('w1');
    diskReader.free = () => Promise.resolve(1024 ** 4);
    expect(await leasedName(project, 'w1', 'source')).toBe('w1');
    expect((await listWorkspaces(project.host)).map((workspace) => workspace.name)).toEqual(['w1']);
  });
});

describe('waiting for a workspace', () => {
  it('grants it in arrival order, and shows who waits', async () => {
    const { project } = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    const order: string[] = [];
    const holder = await holdLease(project, { command: 'gate' });
    const waiter = (name: string, command: string): Promise<void> =>
      leaseWorkspace(project, { waitMs: 60_000, command }, () => {
        order.push(name);
        return Promise.resolve();
      });
    const first = waiter('first', 'test');
    await inLine(project, 1);
    const second = waiter('second', 'check');
    await inLine(project, 2);
    const third = waiter('third', 'typecheck');
    await inLine(project, 3);
    expect(await readPoolWaiters(project.host)).toMatchObject([
      { pid: process.pid, pin: TEST_PIN_KEY, checkout: project.root, command: 'test' },
      { command: 'check', needs: 'build' },
      { command: 'typecheck' },
    ]);
    // A latecomer that does not wait is refused while others are in line, with its place.
    await expect(leasedName(project)).rejects.toMatchObject({
      code: 'lock-timeout',
      message: expect.stringContaining('4th of 4 waiting') as string,
    });
    holder.release();
    await Promise.all([holder.ended, first, second, third]);
    expect(order).toEqual(['first', 'second', 'third']);
    expect(await readPoolWaiters(project.host)).toEqual([]);
  });

  it('does not let a newcomer decide on a line an earlier command is joining in the same moment', async () => {
    const { project } = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    let took = false;
    let newcomer: Promise<void> = Promise.resolve();
    // An earlier command holds the turn: it found nothing it may take and lines up before it lets go.
    const earlier = await withQueueTurn(project.host, TEST_PIN_KEY, 15_000, async () => {
      newcomer = leaseWorkspace(project, { waitMs: 60_000, command: 'test' }, () => {
        took = true;
        return Promise.resolve();
      });
      await sleep(300);
      // The workspace is free, and the newcomer has not taken it past the turn.
      expect(took).toBe(false);
      return joinPoolQueue(project.host, TEST_PIN_KEY, {
        startedAt: Date.now() - 60_000,
        checkout: '/work/earlier',
        needs: 'build',
        command: 'gate',
      });
    });
    await inLine(project, 2);
    await expect(leasedName(project)).rejects.toMatchObject({
      code: 'lock-timeout',
      message: expect.stringMatching(
        /"alpha" free for a command that asked earlier, 3rd of 3 waiting/
      ) as string,
    });
    expect(took).toBe(false);
    await earlier?.leave();
    await newcomer;
    expect(took).toBe(true);
  });

  it('waits no longer for the turn at the line than the command may wait', async () => {
    const { project } = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await withQueueTurn(project.host, TEST_PIN_KEY, 15_000, async () => {
      const startedAt = Date.now();
      expect(await leasedName(project)).toBe('alpha');
      // A command that waited for the turn would wait 15 seconds for it.
      expect(Date.now() - startedAt).toBeLessThan(12_000);
    });
  });

  it('lets a later command take a workspace an earlier waiter cannot use', async () => {
    const { project } = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await addWorkspace(project.host, 'beta', { pin: pin(project) });
    const alpha = await holdLease(project, { name: 'alpha' });
    const beta = await holdLease(project, { name: 'beta' });
    const order: string[] = [];
    const named = leaseWorkspace(project, { name: 'alpha', waitMs: 20_000 }, () => {
      order.push('named alpha');
      return Promise.resolve();
    });
    await inLine(project, 1);
    const any = leaseWorkspace(project, { waitMs: 20_000 }, (workspace) => {
      order.push(`any ${workspace.name}`);
      return Promise.resolve();
    });
    // Both wait in line before beta comes free, the later one behind the earlier.
    await inLine(project, 2);
    expect(order).toEqual([]);
    beta.release();
    await any;
    expect(order).toEqual(['any beta']);
    alpha.release();
    await Promise.all([alpha.ended, beta.ended, named]);
    expect(order).toEqual(['any beta', 'named alpha']);
  });
});

describe('the limits of the host', () => {
  it('refuse a further workspace that can be built, and never a static one', async () => {
    const { project } = await seeded();
    await hostConfig(project, { maxWorkspaces: 1 });
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await expect(addWorkspace(project.host, 'beta', { pin: pin(project) })).rejects.toMatchObject({
      code: 'workspace-limit',
      message: expect.stringContaining('alpha') as string,
      hint: expect.stringContaining('maxWorkspaces') as string,
    });
    await addWorkspace(project.host, 'still', { pin: pin(project), static: true });
    expect((await listWorkspaces(project.host)).map((workspace) => workspace.name)).toEqual([
      'alpha',
      'still',
    ]);
  });

  it('refuse a workspace that is to be built when a build would leave too little free space', async () => {
    const { project } = await seeded();
    // No workspace of the pin holds a build to measure, so a build is taken to need 20 GB.
    diskReader.free = () => Promise.resolve(29 * 1024 ** 3);
    await expect(
      addWorkspace(project.host, 'alpha', { pin: pin(project), build: true })
    ).rejects.toMatchObject({
      code: 'disk-low',
      message: expect.stringContaining('about 20.0 GB and 29.0 GB are free') as string,
      hint: expect.stringContaining('minFreeGb') as string,
    });
    expect(await listWorkspaces(project.host)).toEqual([]);
    // Without a build to come, the space a build takes is not asked for.
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await removeWorkspace(project.host, 'alpha');
    diskReader.free = () => Promise.resolve(31 * 1024 ** 3);
    await addWorkspace(project.host, 'alpha', { pin: pin(project), build: true });
    // A built workspace is the measure from then on: the stand-in's build is tiny.
    await built(project, 'alpha');
    diskReader.free = () => Promise.resolve(11 * 1024 ** 3);
    await addWorkspace(project.host, 'beta', { pin: pin(project), build: true });
  });
});

describe('what a workspace was added for, and what it was built from', () => {
  it('removes the free workspaces of a label and names the ones still in use', async () => {
    const { project } = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project), for: 'round-7' });
    await addWorkspace(project.host, 'beta', { pin: pin(project), for: 'round-7' });
    await addWorkspace(project.host, 'gamma', { pin: pin(project) });
    expect(await listWorkspaces(project.host)).toMatchObject([
      { name: 'alpha', for: 'round-7' },
      { name: 'beta', for: 'round-7' },
      { name: 'gamma' },
    ]);
    await leaseWorkspace(project, { name: 'beta' }, async () => {
      expect(await removeWorkspacesFor(project.host, 'round-7')).toEqual({
        removed: ['alpha'],
        busy: ['beta'],
      });
    });
    expect(await removeWorkspacesFor(project.host, 'round-7')).toEqual({
      removed: ['beta'],
      busy: [],
    });
    expect(await removeWorkspacesFor(project.host, 'round-7')).toEqual({ removed: [], busy: [] });
    expect((await listWorkspaces(project.host)).map((workspace) => workspace.name)).toEqual([
      'gamma',
    ]);
  });

  it('keeps a workspace that was added again for another label since the listing', async () => {
    const { project } = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project), for: 'round-7' });
    const beta = await addWorkspace(project.host, 'beta', { pin: pin(project), for: 'round-7' });
    // While alpha is removed, beta is replaced by one added for another round.
    vi.mocked(listProcesses).mockImplementationOnce(async () => {
      const state = join(beta.dir, 'workspace.json');
      const document = JSON.parse(await readFile(state, 'utf8')) as {
        workspace: Record<string, unknown>;
      };
      await writeFile(
        state,
        JSON.stringify({ workspace: { ...document.workspace, for: 'round-8' } })
      );
      return [];
    });
    expect(await removeWorkspacesFor(project.host, 'round-7')).toEqual({
      removed: ['alpha'],
      busy: [],
    });
    expect(await listWorkspaces(project.host)).toMatchObject([{ name: 'beta', for: 'round-8' }]);
  });

  it('lists the checkout, tree, kind and time of the last build of a built workspace', async () => {
    const { project } = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    expect((await listWorkspaces(project.host))[0]?.build).toBeUndefined();
    const baseline = await leaseWorkspace(project, { name: 'alpha' }, async (workspace) => {
      await build(workspace);
      return readBuildBaseline(workspace);
    });
    expect((await listWorkspaces(project.host))[0]?.build).toEqual({
      kind: 'full',
      builtAt: baseline?.builtAt,
      tree: baseline?.tree,
      checkout: project.root,
    });
  });
});
