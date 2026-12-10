// SPDX-License-Identifier: EUPL-1.2
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureDir, exists } from '../kernel/fs.js';
import type { Project } from '../project/project.js';
import { useTempDir } from '../testing/temp.js';
import { detachGate } from './gateStatus.js';

const state = vi.hoisted(() => ({
  nextPid: 424242,
  alivePids: new Set<number>(),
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
});

describe('detachGate log rotation', () => {
  it('rotates an idle detached.log to detached.prev.log and records the new pid', async () => {
    const project = makeProject();
    const gateDir = join(project.paths.stateDir, 'gate');
    await ensureDir(gateDir);
    await writeFile(join(gateDir, 'detached.log'), 'old-run\n');
    await writeFile(join(gateDir, 'detached.pid'), '999999\n');

    const detached = await detachGate(project, ['node', 'gate.js'], project.root);
    expect(detached).toEqual({
      pid: 424242,
      output: join(gateDir, 'detached.log'),
      state: 'ended',
    });
    expect(await readFile(join(gateDir, 'detached.prev.log'), 'utf8')).toBe('old-run\n');
    expect(await readFile(join(gateDir, 'detached.log'), 'utf8')).toBe('new-run\n');
    expect(await readFile(join(gateDir, 'detached.pid'), 'utf8')).toBe('424242\n');
  });

  it('does not rotate detached.log when the previous detached pid is still alive', async () => {
    const project = makeProject();
    const gateDir = join(project.paths.stateDir, 'gate');
    await ensureDir(gateDir);
    await writeFile(join(gateDir, 'detached.log'), 'still-running\n');
    await writeFile(join(gateDir, 'detached.pid'), '111111\n');
    state.alivePids.add(111111);

    await detachGate(project, ['node', 'gate.js'], project.root);
    expect(await exists(join(gateDir, 'detached.prev.log'))).toBe(false);
    expect(await readFile(join(gateDir, 'detached.log'), 'utf8')).toBe('still-running\nnew-run\n');
  });
});
