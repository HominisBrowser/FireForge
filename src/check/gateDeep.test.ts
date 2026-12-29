// SPDX-License-Identifier: EUPL-1.2
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { updateRef } from '../git/refs.js';
import { resolveRevision } from '../git/repo.js';
import type { Project } from '../project/project.js';
import { commitAll, git, gitBytes, initRepo } from '../testing/git.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import {
  deepRedsSince,
  deepStatus,
  mergeDeepReds,
  recordDeepFailure,
  recordDeepPass,
  redDeepRun,
} from './gateDeep.js';
import type { Head } from './gateHead.js';
import { DEEP_REF } from './record.js';

const STATE_REF = 'refs/fireforge/deep-state';

const hook = vi.hoisted(() => ({
  blobsFail: false,
  readFails: false,
}));

vi.mock('../git/objects.js', async (original) => {
  const real = await original<typeof import('../git/objects.js')>();
  return {
    ...real,
    writeBlobs: (...args: Parameters<typeof real.writeBlobs>) =>
      hook.blobsFail ? Promise.reject(new Error('no space')) : real.writeBlobs(...args),
    readBlobs: (...args: Parameters<typeof real.readBlobs>) =>
      hook.readFails ? Promise.reject(new Error('git was killed')) : real.readBlobs(...args),
  };
});

const dir = useTempDir();

beforeEach(() => {
  hook.blobsFail = false;
  hook.readFails = false;
});

const project = (repo: string): Project =>
  ({
    config: { gate: { deep: { commits: 0 } } },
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
  it.each([
    ['is not JSON', () => 'not json'],
    ['is of another version', () => JSON.stringify({ version: 2 })],
    ['has the wrong shape', () => JSON.stringify({ version: 1, passed: { at: 5 } })],
    [
      'holds a pass time that is not a date',
      () => JSON.stringify({ version: 1, passed: { commit: 'a'.repeat(40), at: 'never' } }),
    ],
  ])('is an error, and is left as it is, when the record %s', async (_why, content) => {
    const { repo, head } = await setup();
    const blob = await stateRef(repo, content());
    await expect(deepStatus(project(repo), head)).rejects.toMatchObject({
      code: 'gate-deep-state-unreadable',
    });
    expect(await resolveRevision(repo, STATE_REF)).toBe(blob);
  });

  it('is an error when the blob behind the ref is missing', async () => {
    const { repo, head } = await setup();
    const blob = await stateRef(repo, JSON.stringify({ version: 1 }));
    await rm(join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    await expect(deepStatus(project(repo), head)).rejects.toMatchObject({
      code: 'gate-deep-state-unreadable',
    });
  });

  it('is read with keys it does not know', async () => {
    const { repo, head } = await setup();
    await updateRef(repo, DEEP_REF, head.commit);
    const passed = { commit: head.commit, at: '2026-01-02T03:04:05.000Z' };
    await stateRef(repo, JSON.stringify({ version: 1, passed, owed: { since: 'x' } }));
    expect(await deepStatus(project(repo), head)).toMatchObject({ passedAt: passed.at });
  });

  it('is replaced by a deep pass, which is how an unreadable one is repaired', async () => {
    const { repo, head } = await setup();
    await stateRef(repo, 'not json');
    expect(await recordDeepPass(head, undefined)).toBe(true);
    const status = await deepStatus(project(repo), head);
    expect(status).toMatchObject({ commit: head.commit, owed: false });
  });

  it('is left as it is by a deep run that was red', async () => {
    const { repo, head } = await setup();
    const blob = await stateRef(repo, JSON.stringify({ version: 2 }));
    await recordDeepFailure(head, ['lane:perf']);
    expect(await resolveRevision(repo, STATE_REF)).toBe(blob);
  });

  it('is left as it is, with the deep ref, by a deep pass whose git call failed', async () => {
    const { repo, head } = await setup();
    await recordDeepFailure(head, ['lane:perf']);
    const blob = await resolveRevision(repo, STATE_REF);
    hook.readFails = true;
    await expect(recordDeepPass(head, undefined)).rejects.toThrow('git was killed');
    expect(await resolveRevision(repo, STATE_REF)).toBe(blob);
    expect(await resolveRevision(repo, DEEP_REF)).toBeUndefined();
  });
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
  });

  it('moves neither ref when the blob of the record cannot be written', async () => {
    const { repo, head } = await setup();
    hook.blobsFail = true;
    await expect(recordDeepPass(head, undefined)).rejects.toThrow('no space');
    expect(await resolveRevision(repo, DEEP_REF)).toBeUndefined();
  });
});

describe('a red deep run', () => {
  it('is why a deep run is owed at its commit and after it, until one passes there', async () => {
    const { repo, head } = await setup();
    expect(await recordDeepPass(head, undefined)).toBe(true);
    expect(await redDeepRun(head)).toBeUndefined();
    await recordDeepFailure(head, ['control:one', 'lane:perf']);
    // The deep ref stands at the very commit, and the run after its pass was red.
    expect(await deepStatus(project(repo), head)).toMatchObject({
      commit: head.commit,
      ahead: 0,
      owed: true,
      reasons: [
        { reason: 'failed', detail: expect.stringContaining('control:one, lane:perf') as string },
      ],
    });
    expect(await recordDeepPass(head, head.commit)).toBe(true);
    expect(await redDeepRun(head)).toBeUndefined();
    expect(await deepStatus(project(repo), head)).toMatchObject({ owed: false, reasons: [] });
  });

  it('says nothing about a commit that does not hold its commit, and is not settled by a pass there', async () => {
    const { repo, head } = await setup();
    await git(repo, ['checkout', '-q', '-b', 'other']);
    await writeTree(repo, { 'a.txt': 'other\n' });
    const other = { ...head, commit: await commitAll(repo, 'another line of work') };
    await recordDeepFailure(other, ['lane:perf']);
    expect(await redDeepRun(head)).toBeUndefined();
    expect(await recordDeepPass(head, undefined)).toBe(true);
    expect(await redDeepRun(other)).toContain('was red: lane:perf');
    // Nor does a red deep run of one line of work hide that of another.
    await recordDeepFailure(head, ['gtest:pool']);
    expect(await redDeepRun(other)).toContain('was red: gtest:pool');
    await git(repo, ['checkout', '-q', head.commit]);
    await writeTree(repo, { 'a.txt': 'third\n' });
    const third = { ...head, commit: await commitAll(repo, 'a third line of work') };
    await recordDeepFailure(third, ['run:start']);
    expect(await redDeepRun(head)).toContain('was red: gtest:pool');
    expect(await recordDeepPass(third, head.commit)).toBe(true);
    expect(await redDeepRun(third)).toBeUndefined();
    expect(await redDeepRun(other)).toContain('was red: lane:perf');
  });

  it('names to a deep run what it was red on, by the latest that counts for the commit', async () => {
    const { repo, head } = await setup();
    const red = (commit: string, minute: number, ...entries: string[]): object => ({
      commit,
      at: `2026-01-01T00:0${minute}:00.000Z`,
      entries,
    });
    await git(repo, ['checkout', '-q', '-b', 'other']);
    await writeTree(repo, { 'a.txt': 'other\n' });
    const other = await commitAll(repo, 'another line of work');
    await git(repo, ['checkout', '-q', '-']);
    await writeTree(repo, { 'a.txt': 'later\n' });
    const later = { ...head, commit: await commitAll(repo, 'later') };
    const failed = [
      {
        ...red(head.commit, 1, 'gtest:pool', 'control:one', 'stress:tabs'),
        unrecorded: ['stress:tabs'],
      },
      red(later.commit, 2, 'gtest:pool', 'lane:perf'),
      red(other, 3, 'gtest:pool', 'run:start'),
      red('a'.repeat(40), 4, 'gtest:pool'),
    ];
    await stateRef(repo, JSON.stringify({ version: 1, failed }));
    const found = [...(await deepRedsSince(later, [], ''))].map(([id, { here }]) => [id, here]);
    // The lane is the red store's, which knows every pass of it. It has no red of the stress run.
    expect(found).toEqual([
      ['gtest:pool', '2026-01-01T00:02:00.000Z'],
      ['control:one', '2026-01-01T00:01:00.000Z'],
      ['stress:tabs', '2026-01-01T00:01:00.000Z'],
    ]);
  });

  it('is not forgotten for a later one of the commit that did not come to run the entry', async () => {
    const { repo, head } = await setup();
    const reds = async (): Promise<string[]> => [...(await deepRedsSince(head, [], '')).keys()];
    await recordDeepFailure(head, ['control:one', 'gtest:pool']);
    await recordDeepFailure(head, ['build']);
    expect(await reds()).toEqual(['build', 'control:one', 'gtest:pool']);
    // One of another machine, taken over twice.
    const failed = [
      { commit: head.commit, at: '2026-01-01T00:00:00.000Z', entries: ['run:start'] },
    ];
    expect(await mergeDeepReds(repo, { version: 1, failed })).toBe(true);
    expect(await mergeDeepReds(repo, { version: 1, failed })).toBe(true);
    expect(await reds()).toEqual(['build', 'control:one', 'gtest:pool', 'run:start']);
    // One that names them all again takes the place of the earlier ones.
    await recordDeepFailure(head, ['build', 'control:one', 'gtest:pool', 'run:start']);
    const record = JSON.parse(await git(repo, ['cat-file', '-p', STATE_REF])) as object;
    expect(record).toMatchObject({ failed: [{ commit: head.commit }] });
  });

  it('stays recorded while other lines of work add many newer ones', async () => {
    const { repo, head } = await setup();
    await recordDeepFailure(head, ['lane:perf']);
    const failed = Array.from({ length: 100 }, (_, index) => ({
      commit: String(index).padStart(40, '0'),
      at: new Date(Date.now() + 60_000).toISOString(),
      entries: ['lane:other'],
    }));
    expect(await mergeDeepReds(repo, { version: 1, failed })).toBe(true);
    expect(await redDeepRun(head)).toContain('was red: lane:perf');
  });

  it('stays recorded when a pass made before it moves the ref after it', async () => {
    const { repo, head } = await setup();
    const passedAt = new Date(Date.now() - 60_000).toISOString();
    await recordDeepFailure(head, ['control:one']);
    // The recorded pass of another worktree, which waited for an acceptance.
    expect(await recordDeepPass(head, undefined, passedAt)).toBe(true);
    expect(await resolveRevision(repo, DEEP_REF)).toBe(head.commit);
    expect(await redDeepRun(head)).toContain('was red: control:one');
  });
});

describe('the age of the last deep pass', () => {
  it('makes a deep run owed for a later commit, and not for the commit that passed', async () => {
    const { repo, head } = await setup();
    const aged = {
      ...project(repo),
      config: { gate: { deep: { days: 3 } } },
    } as unknown as Project;
    const at = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
    expect(await recordDeepPass(head, undefined, at)).toBe(true);
    expect(await deepStatus(aged, head)).toMatchObject({ owed: false });
    await writeTree(repo, { 'a.txt': 'b\n' });
    const later = { ...head, commit: await commitAll(repo, 'later') };
    expect((await deepStatus(aged, later)).reasons.map(({ reason }) => reason)).toEqual(['days']);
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
