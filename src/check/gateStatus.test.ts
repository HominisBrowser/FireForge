// SPDX-License-Identifier: EUPL-1.2
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { FireForgeError } from '../kernel/errors.js';
import { ensureDir, exists } from '../kernel/fs.js';
import type { Project } from '../project/project.js';
import { initRepo } from '../testing/git.js';
import { useTempDir } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { detachGate, gateStatus, stopGate } from './gateStatus.js';

const state = vi.hoisted(() => ({
  nextPid: 424242,
  alivePids: new Set<number>(),
  identities: new Map<number, string>(),
  running: [] as { pid: number; start?: string; kind: 'full' | 'feedback'; commit?: string }[],
  signalled: [] as { pid: number; start: string }[],
  survivors: [] as number[],
  killed: [] as number[],
  snapshotFailed: false,
  unreadable: undefined as Error | undefined,
}));

vi.mock('../kernel/process/detach.js', () => ({
  startDetached: async (
    _program: string,
    _args: readonly string[],
    options: { output: string }
  ) => {
    await writeFile(options.output, 'new-run\n', { flag: 'a' });
    return state.nextPid;
  },
}));

vi.mock('../kernel/process/identity.js', async (original) => ({
  ...(await original<typeof import('../kernel/process/identity.js')>()),
  isProcessAlive: (pid: number) => state.alivePids.has(pid),
  processIdentity: (pid: number) => {
    if (!state.alivePids.has(pid)) return Promise.resolve(undefined);
    return Promise.resolve({ pid, start: state.identities.get(pid) ?? `start-${pid}` });
  },
  processHasExited: (identity: { pid: number; start?: string }) => {
    if (!state.alivePids.has(identity.pid)) return Promise.resolve(true);
    if (identity.start === undefined) return Promise.resolve(false);
    const liveStart = state.identities.get(identity.pid) ?? `start-${identity.pid}`;
    return Promise.resolve(liveStart !== identity.start);
  },
  terminateByIdentity: (targets: readonly { pid: number; start: string }[]) => {
    if (state.snapshotFailed) {
      return Promise.resolve({ signalled: [], killed: [], survivors: [...targets] });
    }
    for (const target of targets) state.signalled.push(target);
    return Promise.resolve({
      signalled: [...targets],
      killed: targets.filter((target) => state.killed.includes(target.pid)),
      survivors: targets.filter((target) => state.survivors.includes(target.pid)),
    });
  },
}));

vi.mock('./record.js', async (original) => ({
  ...(await original<typeof import('./record.js')>()),
  readRunningGates: () =>
    Promise.resolve(
      state.running.map((entry) => ({
        pid: entry.pid,
        kind: entry.kind,
        ...(entry.commit === undefined ? {} : { commit: entry.commit }),
        since: '2026-12-14T00:00:00.000Z',
        entries: [],
      }))
    ),
  readRunningGateIdentities: (_project: Project, onUnreadable: (error: Error) => void) => {
    if (state.unreadable !== undefined) onUnreadable(state.unreadable);
    return Promise.resolve(
      state.running.map((entry) => ({
        ...entry,
        since: '2026-12-14T00:00:00.000Z',
        entries: [],
      }))
    );
  },
}));

const dir = useTempDir();

const makeProject = (): Project =>
  ({
    root: dir(),
    paths: { stateDir: join(dir(), '.fireforge') },
    checkout: {},
  }) as unknown as Project;

beforeEach(() => {
  state.nextPid = 424242;
  state.alivePids.clear();
  state.identities.clear();
  state.running = [];
  state.signalled = [];
  state.survivors = [];
  state.killed = [];
  state.snapshotFailed = false;
  state.unreadable = undefined;
});

describe('detachGate log rotation', () => {
  it('rotates an idle detached.log to detached.prev.log and removes detached.pid once ended', async () => {
    const project = makeProject();
    const gateDir = join(project.paths.stateDir, 'gate');
    await ensureDir(gateDir);
    await writeFile(join(gateDir, 'detached.log'), 'old-run\n');
    await writeFile(join(gateDir, 'detached.pid'), '999999 start-999999\n');

    const detached = await detachGate(project, ['node', 'gate.js'], project.root, 'full');
    expect(detached).toEqual({
      pid: 424242,
      output: join(gateDir, 'detached.log'),
      state: 'ended',
    });
    expect(await readFile(join(gateDir, 'detached.prev.log'), 'utf8')).toBe('old-run\n');
    expect(await readFile(join(gateDir, 'detached.log'), 'utf8')).toBe('new-run\n');
    expect(await exists(join(gateDir, 'detached.pid'))).toBe(false);
  });

  it('removes detached.pid once the detached gate holds its run slot', async () => {
    const project = makeProject();
    const gateDir = join(project.paths.stateDir, 'gate');
    await ensureDir(gateDir);
    state.alivePids.add(424242);
    state.running = [{ pid: 424242, start: 'start-424242', kind: 'full', commit: 'a'.repeat(40) }];

    const detached = await detachGate(project, ['node', 'gate.js'], project.root, 'full');
    expect(detached.state).toBe('running');
    expect(await exists(join(gateDir, 'detached.pid'))).toBe(false);
  });

  it('does not rotate detached.log when the previous detached pid is still alive', async () => {
    const project = makeProject();
    const gateDir = join(project.paths.stateDir, 'gate');
    await ensureDir(gateDir);
    await writeFile(join(gateDir, 'detached.log'), 'still-running\n');
    await writeFile(join(gateDir, 'detached.pid'), '111111 start-111111\n');
    state.alivePids.add(111111);

    await detachGate(project, ['node', 'gate.js'], project.root, 'full');
    expect(await exists(join(gateDir, 'detached.prev.log'))).toBe(false);
    expect(await readFile(join(gateDir, 'detached.log'), 'utf8')).toBe('still-running\nnew-run\n');
  });

  it('starts nothing, and a wait does not end, when the gates that are starting cannot be read', async () => {
    const project = {
      ...makeProject(),
      checkout: { worktree: dir() },
    } as unknown as Project;
    await initRepo(dir());
    const gateDir = join(project.paths.stateDir, 'gate');
    await ensureDir(join(gateDir, 'detached.pid'));
    await writeFile(join(gateDir, 'detached.log'), 'still-running\n');

    await expect(detachGate(project, ['node', 'gate.js'], project.root, 'full')).rejects.toThrow();
    expect(await readFile(join(gateDir, 'detached.log'), 'utf8')).toBe('still-running\n');
    await expect(gateStatus(project, { wait: true })).rejects.toThrow('EISDIR');
  });
});

describe('stopGate', () => {
  it('returns empty when no gate is running and refuses an unknown --pid', async () => {
    const project = makeProject();
    expect(await stopGate(project)).toEqual({ stopped: [] });
    await expect(stopGate(project, { pid: 99999 })).rejects.toMatchObject({
      code: 'gate-not-running',
    });
    expect(state.signalled).toEqual([]);
  });

  it('stops only running gates of this checkout using their recorded lock birth identities', async () => {
    const project = makeProject();
    state.running = [
      { pid: 1001, start: 'boot:1001', kind: 'full', commit: 'a'.repeat(40) },
      { pid: 1002, start: 'boot:1002', kind: 'feedback' },
    ];
    state.alivePids.add(1001);
    state.alivePids.add(1002);

    const feedbackOnly = await stopGate(project, { feedbackOnly: true });
    expect(feedbackOnly).toEqual({
      stopped: [{ pid: 1002, kind: 'feedback' }],
    });
    expect(state.signalled).toEqual([{ pid: 1002, start: 'boot:1002' }]);

    // --feedback with a full-gate PID explains why it was not stopped.
    await expect(stopGate(project, { feedbackOnly: true, pid: 1001 })).rejects.toMatchObject({
      code: 'gate-not-running',
    });
    await expect(stopGate(project, { feedbackOnly: true, pid: 1001 })).rejects.toThrow(
      'not a feedback run'
    );

    state.signalled = [];
    const all = await stopGate(project);
    expect(all.stopped.map((entry) => entry.pid)).toEqual([1001, 1002]);
    expect(state.signalled).toEqual([
      { pid: 1001, start: 'boot:1001' },
      { pid: 1002, start: 'boot:1002' },
    ]);
  });

  it('stops a gate beside a damaged lock record, and names the record when it finds none to stop', async () => {
    const project = makeProject();
    state.unreadable = new FireForgeError('gate-lock-unreadable', 'a record is unreadable');
    await expect(stopGate(project)).rejects.toBe(state.unreadable);
    await expect(stopGate(project, { pid: 4100 })).rejects.toBe(state.unreadable);
    state.alivePids.add(4100);
    state.running = [{ pid: 4100, kind: 'full', start: 'start-4100' }];
    expect((await stopGate(project)).stopped).toMatchObject([{ pid: 4100 }]);
  });

  it('stops a starting detached.pid only when its exact recorded birth identity is still alive', async () => {
    const project = makeProject();
    const gateDir = join(project.paths.stateDir, 'gate');
    await ensureDir(gateDir);
    state.alivePids.add(2002);

    // Legacy detached.pid with no birth identity is never signalled.
    await writeFile(join(gateDir, 'detached.pid'), '2002\n');
    expect(await stopGate(project)).toEqual({ stopped: [] });
    expect(state.signalled).toEqual([]);

    // Recycled PID whose birth identity differs from detached.pid is never signalled and cleaned up.
    state.identities.set(2002, 'Mon Dec 14 21:00:00 2026');
    await writeFile(join(gateDir, 'detached.pid'), '2002 Mon Dec 14 19:00:00 2026\n');
    expect(await stopGate(project)).toEqual({ stopped: [] });
    expect(state.signalled).toEqual([]);
    expect(await exists(join(gateDir, 'detached.pid'))).toBe(false);

    // Exact matching birth identity IS stopped and detached.pid is removed.
    await writeFile(join(gateDir, 'detached.pid'), '2002 Mon Dec 14 21:00:00 2026\n');
    expect(await stopGate(project)).toEqual({
      stopped: [{ pid: 2002, kind: 'starting' }],
    });
    expect(state.signalled).toEqual([{ pid: 2002, start: 'Mon Dec 14 21:00:00 2026' }]);
    expect(await exists(join(gateDir, 'detached.pid'))).toBe(false);
  });

  it('finds every detached gate that is still starting, and with --feedback the feedback runs among them', async () => {
    const project = makeProject();
    const file = join(project.paths.stateDir, 'gate', 'detached.pid');
    const starts: Promise<unknown>[] = [];
    for (const [pid, kind] of [
      [3001, 'full'],
      [3002, 'feedback'],
    ] as const) {
      state.nextPid = pid;
      state.alivePids.add(pid);
      starts.push(detachGate(project, ['node', 'gate.js'], project.root, kind));
      await waitUntil(
        async () => (await exists(file)) && (await readFile(file, 'utf8')).includes(`${pid}`),
        `the record to name PID ${pid}`
      );
    }
    await expect(stopGate(project, { feedbackOnly: true, pid: 3001 })).rejects.toThrow(
      'not a feedback run'
    );
    expect(await stopGate(project, { feedbackOnly: true })).toEqual({
      stopped: [{ pid: 3002, kind: 'starting' }],
    });
    expect(await stopGate(project)).toEqual({ stopped: [{ pid: 3001, kind: 'starting' }] });
    expect(state.signalled.map(({ pid }) => pid)).toEqual([3002, 3001]);
    expect(await exists(file)).toBe(false);
    state.alivePids.clear();
    await Promise.all(starts);
  });

  it('names a gate it had to kill, and only that one', async () => {
    state.running = [
      { pid: 1001, start: 'boot:1001', kind: 'full', commit: 'a'.repeat(40) },
      { pid: 1002, start: 'boot:1002', kind: 'feedback' },
    ];
    state.killed = [1001];
    expect(await stopGate(makeProject())).toEqual({
      stopped: [
        { pid: 1001, kind: 'full', commit: 'a'.repeat(40), killed: true },
        { pid: 1002, kind: 'feedback' },
      ],
    });
  });

  it('says what is left to do about a gate that outlived its termination', async () => {
    state.running = [{ pid: 1001, start: 'boot:1001', kind: 'full' }];
    state.survivors = [1001];
    await expect(stopGate(makeProject())).rejects.toMatchObject({
      code: 'gate-stop-failed',
      message: expect.stringContaining('PID 1001') as unknown,
      hint: expect.stringContaining('by hand') as unknown,
    });
  });

  it('refuses to signal when lock birth identity is missing or process table snapshot fails', async () => {
    const project = makeProject();
    state.running = [{ pid: 3001, kind: 'feedback' }];
    await expect(stopGate(project)).rejects.toMatchObject({ code: 'gate-stop-failed' });
    await expect(stopGate(project)).rejects.toThrow('birth identity');
    expect(state.signalled).toEqual([]);

    state.running = [{ pid: 3002, start: 'boot:3002', kind: 'feedback' }];
    state.snapshotFailed = true;
    await expect(stopGate(project)).rejects.toMatchObject({
      code: 'gate-stop-failed',
      message: expect.stringContaining('nothing was signalled') as unknown,
      hint: expect.stringContaining('fireforge gate status') as unknown,
    });
  });
});
