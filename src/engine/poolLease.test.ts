// SPDX-License-Identifier: EUPL-1.2
/**
 * What a listing said about a workspace is checked again under its lease: a
 * name can be removed and created anew, as another kind of workspace,
 * between the moment a command listed the pool and the moment it holds the
 * lock.
 */
import { describe, expect, it, vi } from 'vitest';

import type { Project } from '../project/project.js';
import { updateState } from '../project/state.js';
import { makeEngineProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import { useTempDir } from '../testing/temp.js';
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
