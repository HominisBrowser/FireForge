// SPDX-License-Identifier: EUPL-1.2
/**
 * What a listing said about a workspace is checked again under its lease: a
 * name can be removed and created anew, as another kind of workspace,
 * between the moment a command listed the pool and the moment it holds the
 * lock.
 */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { Project } from '../project/project.js';
import { updateState } from '../project/state.js';
import { makeEngineProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { addWorkspace, listWorkspaces, place, readWorkspace, workspaceRecord } from './pool.js';
import { leaseWorkspace } from './poolLease.js';

vi.mock('./pool.js', async (importActual) => {
  const actual = await importActual<typeof import('./pool.js')>();
  return { ...actual, readWorkspace: vi.fn(actual.readWorkspace) };
});

const dir = useTempDir();
useMachSandbox();

async function seeded(): Promise<Project> {
  const project = await makeEngineProject(dir(), { source: true });
  await seedPristine(project.host);
  return project;
}

/**
 * Makes the next reading of a workspace under its lease find `change`
 * applied to its record, as if the name had been given to another workspace
 * since the pool was listed.
 */
function replacedBeforeTheLock(project: Project, change: Record<string, unknown>): void {
  vi.mocked(readWorkspace).mockImplementationOnce(async (host, name) => {
    await updateState(place(project.host, name), workspaceRecord, (record) =>
      record === undefined ? undefined : { ...record, ...change }
    );
    const actual = await vi.importActual<typeof import('./pool.js')>('./pool.js');
    return actual.readWorkspace(host, name);
  });
}

describe('a workspace that changed between the listing and the lease', () => {
  it('is not built in once it is static, and its lease is given back', async () => {
    const project = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: project.config.firefox });
    replacedBeforeTheLock(project, { static: true });
    let ran = false;
    await expect(
      leaseWorkspace(project, { name: 'alpha', needs: 'build', waitMs: 2_000 }, () => {
        ran = true;
        return Promise.resolve();
      })
    ).rejects.toMatchObject({ code: 'workspace-static' });
    expect(ran).toBe(false);
    expect(await listWorkspaces(project.host)).toMatchObject([
      { name: 'alpha', static: true, holders: [] },
    ]);
    // A command that only reads the source may still have it.
    await leaseWorkspace(project, { name: 'alpha', needs: 'source', waitMs: 0 }, (workspace) => {
      expect(workspace.name).toBe('alpha');
      return Promise.resolve();
    });
  });

  it('is not used once it holds another Firefox', async () => {
    const project = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: project.config.firefox });
    replacedBeforeTheLock(project, { pin: 'firefox-esr-1.0esr' });
    let ran = false;
    await expect(
      leaseWorkspace(project, { name: 'alpha', waitMs: 2_000 }, () => {
        ran = true;
        return Promise.resolve();
      })
    ).rejects.toMatchObject({ code: 'workspace-pin-mismatch' });
    expect(ran).toBe(false);
    expect(await listWorkspaces(project.host)).toMatchObject([{ name: 'alpha', holders: [] }]);
  });
});

describe('a workspace a command is done with before its work ends', () => {
  it('goes to another command, but not while it holds a change only its command can undo', async () => {
    const project = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: project.config.firefox });
    const { dir: home } = place(project.host, 'alpha');
    const options = { name: 'alpha', needs: 'source', waitMs: 0 } as const;
    await leaseWorkspace(project, options, async (_workspace, release) => {
      await writeTree(home, { 'control.journal': '{}' });
      expect(await release()).toBe(false);
      await expect(leaseWorkspace(project, options, () => Promise.resolve())).rejects.toMatchObject(
        { code: 'lock-timeout' }
      );
      await rm(join(home, 'control.journal'));
      expect(await release()).toBe(true);
      await leaseWorkspace(project, options, async () => {
        // The first command's lease is over: it ends nobody else's.
        expect(await release()).toBe(true);
        expect(await listWorkspaces(project.host)).toMatchObject([
          { holders: [{ pid: process.pid }] },
        ]);
      });
    });
    expect(await listWorkspaces(project.host)).toMatchObject([{ name: 'alpha', holders: [] }]);
  });
});
