// SPDX-License-Identifier: EUPL-1.2
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { workspaceLockPath } from '../engine/pool.js';
import { ExitCode } from '../kernel/errors.js';
import { acquireLock } from '../kernel/lock.js';
import { runCli } from '../testing/cli.js';
import { makeEngineProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import { useTempDir } from '../testing/temp.js';
import { runningTests } from './hostBackpressure.js';
import { otherRuns, renderOther } from './load.js';

const dir = useTempDir();
useMachSandbox();

describe('otherRuns', () => {
  it('names who holds a pool workspace, the display or a build slot, and leaves this command out', async () => {
    const project = await makeEngineProject(dir(), { source: true });
    await seedPristine(project.host);
    const added = await runCli(['workspace', 'add', 'w2'], {
      cwd: project.root,
      env: { FIREFORGE_HOME: project.host.root },
    });
    expect(added.exitCode).toBe(ExitCode.SUCCESS);
    expect(await otherRuns(project.host)).toEqual([]);

    const lease = await acquireLock(workspaceLockPath(project.host, 'w2'), {
      info: { checkout: '/work/other', command: 'gate' },
    });
    const compile = await acquireLock(join(project.host.locks, 'build'), { mode: 'shared' });
    try {
      // Every lock here is held by this process, which a command never counts as another.
      expect(await otherRuns(project.host)).toEqual([]);
      const others = await otherRuns(project.host, 1);
      expect(others).toEqual([
        {
          pid: process.pid,
          workspace: 'w2',
          command: 'gate',
          checkout: '/work/other',
          build: true,
        },
      ]);
      expect(renderOther(others[0] ?? { pid: 0 })).toBe(
        `gate from /work/other in w2 (PID ${process.pid}, compiling)`
      );
    } finally {
      await compile.release();
      await lease.release();
    }
    expect(await otherRuns(project.host, 1)).toEqual([]);
  });

  it('tells the test runs that hold a workspace from every other command', async () => {
    const project = await makeEngineProject(dir(), { source: true });
    await seedPristine(project.host);
    for (const name of ['w2', 'w3']) {
      await runCli(['workspace', 'add', name], {
        cwd: project.root,
        env: { FIREFORGE_HOME: project.host.root },
      });
    }
    const lease = (name: string, command: string): ReturnType<typeof acquireLock> =>
      acquireLock(workspaceLockPath(project.host, name), {
        info: { checkout: '/work/other', command },
      });
    // One process is one command, so the two follow each other here.
    const gate = await lease('w2', 'gate');
    expect(await runningTests(project.host, 1)).toEqual([]);
    await gate.release();
    const test = await lease('w3', 'test');
    try {
      expect(await runningTests(project.host)).toEqual([]);
      expect(await runningTests(project.host, 1)).toEqual([
        { pid: process.pid, command: 'test', workspace: 'w3', checkout: '/work/other' },
      ]);
    } finally {
      await test.release();
    }
  });

  it('counts a run from a test copy, whose workspace another command may hold', async () => {
    const { host } = await makeEngineProject(dir(), { source: true });
    await mkdir(join(host.copies, '1'), { recursive: true });
    const lock = await acquireLock(join(host.locks, 'copy-1'), {
      groups: false,
      info: { checkout: '/work/other', command: 'test', workspace: 'w3' },
    });
    const run = {
      pid: process.pid,
      command: 'test',
      workspace: 'w3 (copy)',
      checkout: '/work/other',
    };
    try {
      expect(await runningTests(host)).toEqual([]);
      expect(await runningTests(host, 1)).toEqual([run]);
      expect(await otherRuns(host, 1)).toEqual([run]);
    } finally {
      await lock.release();
    }
    expect(await runningTests(host, 1)).toEqual([]);
  });

  it('names every workspace a gate holds for its lanes or its controls', async () => {
    const project = await makeEngineProject(dir(), { source: true });
    await seedPristine(project.host);
    for (const name of ['w2', 'w3']) {
      const added = await runCli(['workspace', 'add', name], {
        cwd: project.root,
        env: { FIREFORGE_HOME: project.host.root },
      });
      expect(added.exitCode).toBe(ExitCode.SUCCESS);
    }
    const leases = await Promise.all(
      ['w2', 'w3'].map((name) =>
        acquireLock(workspaceLockPath(project.host, name), {
          info: { checkout: '/work/other', command: 'gate' },
        })
      )
    );
    try {
      const others = await otherRuns(project.host, 1);
      expect(others).toEqual([
        { pid: process.pid, workspace: 'w2, w3', command: 'gate', checkout: '/work/other' },
      ]);
      expect(renderOther(others[0] ?? { pid: 0 })).toBe(
        `gate from /work/other in w2, w3 (PID ${process.pid})`
      );
    } finally {
      for (const lease of leases) await lease.release();
    }
  });

  it('says nothing on a host it cannot read', async () => {
    const project = await makeEngineProject(dir(), { source: true });
    expect(await otherRuns({ ...project.host, workspaces: join(dir(), 'file\0bad') })).toEqual([]);
    expect(renderOther({ pid: 7, display: true })).toBe('a command (PID 7, holding the display)');
  });
});
