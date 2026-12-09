// SPDX-License-Identifier: EUPL-1.2
/**
 * A pool that holds a workspace record this FireForge cannot read, as one
 * written by another FireForge version: nothing but a command that names the
 * workspace fails for it.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { readLockStatus } from '../kernel/lock.js';
import type { Project } from '../project/project.js';
import { makeEngineProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import { useTempDir } from '../testing/temp.js';
import { build } from './build.js';
import {
  addWorkspace,
  listWorkspaces,
  readPool,
  removeWorkspace,
  repairWorkspace,
  workspaceLockPath,
} from './pool.js';
import { leaseWorkspace } from './poolLease.js';
import { buildStaleness, readBuildBaseline } from './staleness.js';

const dir = useTempDir();
useMachSandbox();

async function seeded(): Promise<Project> {
  const project = await makeEngineProject(dir(), { source: true });
  await seedPristine(project.host);
  return project;
}

const pin = (project: Project): Project['config']['firefox'] => project.config.firefox;
const recordPath = (project: Project, name: string): string =>
  join(project.host.workspaces, name, 'workspace.json');

/** Rewrites a workspace's state document as another FireForge version might have. */
async function rewrite(
  project: Project,
  name: string,
  change: (document: Record<string, Record<string, unknown>>) => void
): Promise<void> {
  const path = recordPath(project, name);
  const document = JSON.parse(await readFile(path, 'utf8')) as Record<
    string,
    Record<string, unknown>
  >;
  change(document);
  await writeFile(path, JSON.stringify(document));
}

const newerKey = (project: Project, name: string): Promise<void> =>
  rewrite(project, name, (document) => {
    document['workspace'] = { ...document['workspace'], sandboxed: true };
  });

const leasedName = (project: Project, name?: string): Promise<string> =>
  leaseWorkspace(project, { name, waitMs: 0 }, (workspace) => Promise.resolve(workspace.name));

describe('a workspace whose record this FireForge cannot read', () => {
  it('is listed apart, is never leased, and fails only the command that names it', async () => {
    const project = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await addWorkspace(project.host, 'beta', { pin: pin(project) });
    await newerKey(project, 'alpha');

    const pool = await readPool(project.host);
    expect(pool.workspaces.map((workspace) => workspace.name)).toEqual(['beta']);
    expect(pool.unreadable).toMatchObject([
      { name: 'alpha', dir: join(project.host.workspaces, 'alpha') },
    ]);
    expect(pool.unreadable[0]?.reason).toContain('"workspace.sandboxed" is not a known key');
    expect((await listWorkspaces(project.host)).map((workspace) => workspace.name)).toEqual([
      'beta',
    ]);

    // Never the one a command gets, however often it asks.
    expect(await leasedName(project)).toBe('beta');
    expect(await leasedName(project)).toBe('beta');
    await expect(leasedName(project, 'alpha')).rejects.toMatchObject({
      code: 'workspace-unreadable',
      exitCode: ExitCode.GENERAL_ERROR,
      message: expect.stringContaining('"alpha"') as string,
      hint: expect.stringContaining('same FireForge version') as string,
    });
    // Nor one a clone is made from.
    await expect(
      addWorkspace(project.host, 'gamma', { pin: pin(project), from: 'alpha' })
    ).rejects.toMatchObject({ code: 'workspace-unreadable' });
  });

  it('does not count against the limit of workspaces that can be built', async () => {
    const project = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await newerKey(project, 'alpha');
    await writeFile(join(project.host.root, 'host.json'), JSON.stringify({ maxWorkspaces: 1 }));
    await expect(addWorkspace(project.host, 'beta', { pin: pin(project) })).resolves.toMatchObject({
      name: 'beta',
    });
  });

  it('is not replaced by a new workspace when it is all the pool has', async () => {
    const project = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await newerKey(project, 'alpha');
    await expect(leasedName(project)).rejects.toMatchObject({
      code: 'workspace-unreadable',
      message: expect.stringContaining('"alpha"') as string,
    });
    expect(await exists(join(project.host.workspaces, 'w1'))).toBe(false);
  });

  it('is removed by its name, whatever its record holds', async () => {
    const project = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await addWorkspace(project.host, 'beta', { pin: pin(project) });
    await newerKey(project, 'alpha');
    await writeFile(recordPath(project, 'beta'), '{ not json');
    expect((await readPool(project.host)).unreadable.map((entry) => entry.name)).toEqual([
      'alpha',
      'beta',
    ]);
    await removeWorkspace(project.host, 'alpha');
    await removeWorkspace(project.host, 'beta');
    expect(await readPool(project.host)).toEqual({ workspaces: [], unreadable: [] });
    expect((await readLockStatus(workspaceLockPath(project.host, 'alpha'))).holders).toEqual([]);
    await expect(removeWorkspace(project.host, 'alpha')).rejects.toMatchObject({
      code: 'workspace-not-found',
    });
  });

  it('is repaired into one this FireForge reads, and says what it dropped', async () => {
    const project = await seeded();
    const added = await addWorkspace(project.host, 'alpha', { pin: pin(project), for: 'a round' });
    await leaseWorkspace(project, { name: 'alpha' }, (workspace) => build(workspace));
    await rewrite(project, 'alpha', (document) => {
      document['workspace'] = { ...document['workspace'], sandboxed: true, static: 'maybe' };
      document['build'] = { ...document['build'], compiler: 'newer' };
    });
    expect((await readPool(project.host)).unreadable).toHaveLength(1);

    expect(await repairWorkspace(project.host, 'alpha')).toEqual({
      dropped: ['sandboxed', 'static'],
      buildDropped: true,
    });
    const [repaired] = await listWorkspaces(project.host);
    expect(repaired).toMatchObject({
      name: 'alpha',
      pin: added.pin,
      commit: added.commit,
      for: 'a round',
    });
    expect(repaired).not.toHaveProperty('static');
    // Nothing says the object directory is current any more.
    expect(
      await readBuildBaseline({ paths: { state: recordPath(project, 'alpha'), stateDir: '' } })
    ).toBeUndefined();
    expect(await repairWorkspace(project.host, 'alpha')).toEqual({
      dropped: [],
      buildDropped: false,
    });
  });

  it('cannot be repaired when its record does not say which commit the engine holds', async () => {
    const project = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await rewrite(project, 'alpha', (document) => {
      document['workspace'] = { pin: document['workspace']?.['pin'], revision: 'abc' };
    });
    await expect(repairWorkspace(project.host, 'alpha')).rejects.toMatchObject({
      code: 'workspace-unreadable',
      hint: 'Remove it with "fireforge workspace remove alpha".',
    });
    await writeFile(recordPath(project, 'alpha'), '{ not json');
    await expect(repairWorkspace(project.host, 'alpha')).rejects.toMatchObject({
      code: 'workspace-unreadable',
    });
    await removeWorkspace(project.host, 'alpha');
  });
});

describe('a build record this FireForge cannot read', () => {
  it('reads as no record, so the build is stale, and the next build replaces it', async () => {
    const project = await seeded();
    await addWorkspace(project.host, 'alpha', { pin: pin(project) });
    await leaseWorkspace(project, { name: 'alpha' }, (workspace) => build(workspace));
    await rewrite(project, 'alpha', (document) => {
      document['build'] = { ...document['build'], compiler: 'newer' };
    });
    // The workspace itself stays one a command uses.
    expect((await listWorkspaces(project.host)).map((workspace) => workspace.name)).toEqual([
      'alpha',
    ]);
    await leaseWorkspace(project, { name: 'alpha' }, async (workspace) => {
      expect(await buildStaleness(workspace)).toMatchObject({
        state: 'stale',
        needs: 'full',
        why: expect.stringContaining('another FireForge version probably wrote it') as string,
      });
      await build(workspace);
      expect(await buildStaleness(workspace)).toEqual({ state: 'fresh' });
    });
  });
});
