// SPDX-License-Identifier: EUPL-1.2
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { updateRef } from '../git/refs.js';
import { resolveRevision } from '../git/repo.js';
import type { Project } from '../project/project.js';
import { commitAll, git, gitBytes, initRepo } from '../testing/git.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { deepStatus, recordDeepPass } from './gateDeep.js';
import type { Head } from './gateHead.js';
import { DEEP_REF } from './record.js';

const STATE_REF = 'refs/fireforge/deep-state';

const hook = vi.hoisted(() => ({
  beforeTransaction: undefined as (() => Promise<void>) | undefined,
  blobsFail: false,
}));

// A seam between a status's write of the blob and the transaction that points the ref at it.
vi.mock('../git/objects.js', async (original) => {
  const real = await original<typeof import('../git/objects.js')>();
  return {
    ...real,
    writeBlobs: (...args: Parameters<typeof real.writeBlobs>) =>
      hook.blobsFail ? Promise.reject(new Error('no space')) : real.writeBlobs(...args),
  };
});

vi.mock('../git/refs.js', async (original) => {
  const real = await original<typeof import('../git/refs.js')>();
  return {
    ...real,
    updateRefs: async (...args: Parameters<typeof real.updateRefs>) => {
      const run = hook.beforeTransaction;
      hook.beforeTransaction = undefined;
      await run?.();
      return real.updateRefs(...args);
    },
  };
});

const dir = useTempDir();

beforeEach(() => {
  hook.beforeTransaction = undefined;
  hook.blobsFail = false;
});

const project = (repo: string): Project =>
  ({
    config: { gate: { deep: { grace: 7 } } },
    paths: { config: join(repo, 'fireforge.json') },
  }) as unknown as Project;

async function setup(): Promise<{ repo: string; head: Head }> {
  const repo = dir();
  const commit = await initRepo(repo, { 'a.txt': 'a\n' });
  return {
    repo,
    head: {
      repository: repo,
      commit,
      tree: (await git(repo, ['rev-parse', `${commit}^{tree}`])).trim(),
    },
  };
}

/** Points the state ref at a new blob holding `content`. */
async function stateRef(repo: string, content: string): Promise<string> {
  const blob = (await gitBytes(repo, ['hash-object', '-w', '--stdin'], content))
    .toString('utf8')
    .trim();
  await updateRef(repo, STATE_REF, blob);
  return blob;
}

describe('the record of the deep run', () => {
  it('starts one where none exists, and keeps the time a run was first found owed', async () => {
    const { repo, head } = await setup();
    const first = await deepStatus(project(repo), head, { record: true });
    expect(first).toMatchObject({ owed: true, forced: false });
    const blob = await resolveRevision(repo, STATE_REF);
    expect(blob).toBeDefined();
    const again = await deepStatus(project(repo), head, { record: true });
    expect(again.owedSince).toBe(first.owedSince);
  });

  it.each([
    ['is not JSON', () => 'not json'],
    ['is of another version', () => JSON.stringify({ version: 2 })],
    ['has the wrong shape', () => JSON.stringify({ version: 1, owed: { since: 5 } })],
    [
      'holds a time that is not a date',
      () => JSON.stringify({ version: 1, owed: { since: 'yesterday', deep: null } }),
    ],
    [
      'holds a pass time that is not a date',
      () => JSON.stringify({ version: 1, passed: { commit: 'a'.repeat(40), at: 'never' } }),
    ],
  ])('is an error, and is left as it is, when the record %s', async (_why, content) => {
    const { repo, head } = await setup();
    const blob = await stateRef(repo, content());
    await expect(deepStatus(project(repo), head, { record: true })).rejects.toMatchObject({
      code: 'gate-deep-state-unreadable',
    });
    expect(await resolveRevision(repo, STATE_REF)).toBe(blob);
  });

  it('is an error when the blob behind the ref is missing', async () => {
    const { repo, head } = await setup();
    const blob = await stateRef(repo, JSON.stringify({ version: 1 }));
    await rm(join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    await expect(deepStatus(project(repo), head, { record: true })).rejects.toMatchObject({
      code: 'gate-deep-state-unreadable',
    });
  });

  it('is replaced by a deep pass, which is how an unreadable one is repaired', async () => {
    const { repo, head } = await setup();
    await stateRef(repo, 'not json');
    expect(await recordDeepPass(head, undefined)).toBe(true);
    const status = await deepStatus(project(repo), head, { record: true });
    expect(status).toMatchObject({ commit: head.commit, owed: false });
  });

  it('is not written for a deep commit the deep ref has left since the time was computed', async () => {
    const { repo, head } = await setup();
    // Another pass moves the deep ref between this status computing the time and writing it.
    hook.beforeTransaction = async () => {
      await updateRef(repo, DEEP_REF, head.commit, { expect: null });
    };
    const status = await deepStatus(project(repo), head, { record: true });
    expect(status.owed).toBe(true);
    expect(await resolveRevision(repo, STATE_REF)).toBeUndefined();
  });

  it('is an error, with a grace, when the time a run was first found owed cannot be kept', async () => {
    const { repo, head } = await setup();
    await mkdir(join(repo, '.git', 'refs', 'fireforge'), { recursive: true });
    await writeFile(join(repo, '.git', 'refs', 'fireforge', 'deep-state.lock'), '');
    await expect(deepStatus(project(repo), head, { record: true })).rejects.toMatchObject({
      code: 'git-failed',
    });
  }, 20_000);
});

describe('recordDeepPass', () => {
  it('moves the deep ref and the record together, and a stale pass changes neither', async () => {
    const { repo, head } = await setup();
    expect(await recordDeepPass(head, undefined)).toBe(true);
    expect(await resolveRevision(repo, DEEP_REF)).toBe(head.commit);
    const record = await resolveRevision(repo, STATE_REF);
    expect(record).toBeDefined();
    await writeTree(repo, { 'a.txt': 'b\n' });
    const later = await commitAll(repo, 'later');
    // A pass that started when no pass had been recorded lost the race.
    expect(await recordDeepPass({ ...head, commit: later }, undefined)).toBe(false);
    expect(await resolveRevision(repo, DEEP_REF)).toBe(head.commit);
    expect(await resolveRevision(repo, STATE_REF)).toBe(record);
    expect(await recordDeepPass({ ...head, commit: later }, head.commit)).toBe(true);
    expect(await resolveRevision(repo, DEEP_REF)).toBe(later);
    expect(await resolveRevision(repo, STATE_REF)).not.toBe(record);
  });

  it('moves neither ref when the record cannot be written', async () => {
    const { repo, head } = await setup();
    await mkdir(join(repo, '.git', 'refs', 'fireforge'), { recursive: true });
    await writeFile(join(repo, '.git', 'refs', 'fireforge', 'deep-state.lock'), '');
    await expect(recordDeepPass(head, undefined)).rejects.toMatchObject({ code: 'git-failed' });
    expect(await resolveRevision(repo, DEEP_REF)).toBeUndefined();
  }, 20_000);

  it('moves neither ref when the blob of the record cannot be written', async () => {
    const { repo, head } = await setup();
    hook.blobsFail = true;
    await expect(recordDeepPass(head, undefined)).rejects.toThrow('no space');
    expect(await resolveRevision(repo, DEEP_REF)).toBeUndefined();
  });
});

describe('a deep run owed for a deep entry', () => {
  const lanes = {
    lanes: [{ id: 'perf', deep: true, files: ['browser/perf/browser_perf_*.js'] }],
    stress: [{ id: 'budget', deep: true, paths: ['budgets/**'] }],
  };
  const entryProject = (repo: string, mode: 'source' | 'patch'): Project =>
    ({
      mode,
      root: repo,
      config: { source: { root: 'engine' }, gate: { deep: {}, ...lanes } },
      paths: {
        config: join(repo, 'fireforge.json'),
        furnace: join(repo, 'furnace.json'),
        components: join(repo, 'components'),
      },
    }) as unknown as Project;

  /** A deep pass at the first commit, then a commit that writes `files`. */
  async function changed(files: Record<string, string>): Promise<{ repo: string; head: Head }> {
    const repo = dir();
    const first = await initRepo(repo, { 'engine/browser/perf/head.js': 'a\n' });
    await updateRef(repo, DEEP_REF, first);
    await writeTree(repo, files);
    const commit = await commitAll(repo, 'change');
    return {
      repo,
      head: {
        repository: repo,
        commit,
        tree: (await git(repo, ['rev-parse', `${commit}^{tree}`])).trim(),
      },
    };
  }

  it.each([
    [
      'a test file a deep lane selects',
      'source',
      { 'engine/browser/perf/browser_perf_tiles.js': 'x\n' },
      'browser/perf/browser_perf_tiles.js, which lane:perf is about',
    ],
    ['a path a deep stress run names', 'patch', { 'budgets/tiles.json': '{}\n' }, 'stress:budget'],
  ] as const)('is owed when %s changed', async (_what, mode, files, detail) => {
    const { repo, head } = await changed(files);
    const status = await deepStatus(entryProject(repo, mode), head);
    expect(status.reasons).toEqual([
      { reason: 'entry', detail: expect.stringContaining(detail) as string },
    ]);
  });

  it.each([
    ['a file beside the selected tests', 'source', { 'engine/browser/perf/head.js': 'b\n' }],
    [
      'a test file of a patch-mode project',
      'patch',
      { 'engine/browser/perf/browser_perf_a.js': 'x\n' },
    ],
  ] as const)('is not owed when only %s changed', async (_what, mode, files) => {
    const { repo, head } = await changed(files);
    const status = await deepStatus(entryProject(repo, mode), head);
    expect(status.owed).toBe(false);
  });
});
