// SPDX-License-Identifier: EUPL-1.2
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { tempPathFor } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { sleep } from '../kernel/time.js';
import { paintPng } from '../testing/png.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { exportStoredScenes, storedSets, storeScenes } from './store.js';

const dir = useTempDir();

const host = (): { scenes: string } => ({ scenes: join(dir(), 'home', 'scenes') });
const REPOSITORY = '/repositories/browser/.git';
const repositoryDir = (): string => join(host().scenes, hash(REPOSITORY).slice(0, 16));
const commit = (letter: string): string => letter.repeat(40);

/** Writes a lane's scenes and stores them for a commit. */
async function store(
  letter: string,
  scenes: readonly string[],
  lane = 'captures'
): ReturnType<typeof storeScenes> {
  const from = join(dir(), 'out', letter);
  await rm(from, { recursive: true, force: true });
  await writeTree(from, {
    'output.log': 'not a scene\n',
    'nested/deep.png': paintPng(1, 1, () => [0, 0, 0, 255]),
    ...Object.fromEntries(
      scenes.map((name, index) => [`${name}.png`, paintPng(2, 2, () => [index, 0, 0, 255])])
    ),
  });
  const stored = await storeScenes(host(), {
    repository: REPOSITORY,
    commit: commit(letter),
    lane,
    from,
  });
  // The order of sets is the order they were stored in, by the clock.
  await sleep(5);
  return stored;
}

describe('storeScenes', () => {
  it('copies the scenes of a lane, and nothing else, under the repository and the commit', async () => {
    const stored = await store('a', ['home', 'menu']);
    expect(stored).toMatchObject({ commit: commit('a'), lane: 'captures', scenes: 2 });
    expect(stored.dir).toBe(join(repositoryDir(), commit('a'), 'captures'));
    expect((await readdir(stored.dir)).sort()).toEqual(['home.png', 'menu.png', 'set.json']);
    expect(await readFile(join(stored.dir, 'home.png'))).toEqual(
      await readFile(join(dir(), 'out', 'a', 'home.png'))
    );
    expect(await storedSets(host(), REPOSITORY, 'captures')).toEqual([
      {
        commit: commit('a'),
        lane: 'captures',
        dir: stored.dir,
        storedAt: stored.storedAt,
        scenes: 2,
      },
    ]);
    expect(await storedSets(host(), REPOSITORY, 'other')).toEqual([]);
    expect(await storedSets(host(), '/another/.git', 'captures')).toEqual([]);
  });

  it('keeps the six newest sets of a lane and leaves the other lanes alone', async () => {
    await store('a', ['home'], 'popups');
    for (const letter of ['a', 'b', 'c', 'd', 'e', 'f']) await store(letter, ['home']);
    await store('7', ['home']);
    await store('8', ['home']);
    expect((await storedSets(host(), REPOSITORY, 'captures')).map((set) => set.commit)).toEqual([
      commit('8'),
      commit('7'),
      commit('f'),
      commit('e'),
      commit('d'),
      commit('c'),
    ]);
    expect((await storedSets(host(), REPOSITORY, 'popups')).map((set) => set.commit)).toEqual([
      commit('a'),
    ]);
    // The directory of a commit goes with its last lane.
    await store('9', ['home']);
    expect((await readdir(repositoryDir())).sort()).toEqual(
      ['7', '8', '9', 'a', 'd', 'e', 'f'].map((letter) => commit(letter))
    );
  });

  it('replaces the set of a commit that is stored again', async () => {
    await store('a', ['home', 'menu']);
    const again = await store('a', ['home']);
    expect((await readdir(again.dir)).sort()).toEqual(['home.png', 'set.json']);
    expect(await storedSets(host(), REPOSITORY, 'captures')).toMatchObject([{ scenes: 1 }]);
  });

  it('reads a set without its record, or with the record of another commit, as none', async () => {
    const stored = await store('a', ['home']);
    const copied = join(repositoryDir(), commit('b'), 'captures');
    await mkdir(copied, { recursive: true });
    await writeFile(join(copied, 'set.json'), await readFile(join(stored.dir, 'set.json')));
    await mkdir(join(repositoryDir(), commit('c'), 'captures'), { recursive: true });
    await writeFile(join(repositoryDir(), 'stray.txt'), '');
    await rm(join(stored.dir, 'set.json'));
    expect(await storedSets(host(), REPOSITORY, 'captures')).toEqual([]);
  });

  it('fails to read a set whose record is damaged instead of reading it as none', async () => {
    const stored = await store('a', ['home']);
    await writeFile(join(stored.dir, 'set.json'), '{ not json');
    await expect(storedSets(host(), REPOSITORY, 'captures')).rejects.toThrow();
  });

  it('leaves a set whose record it cannot read, and drops the old ones beside it', async () => {
    const newer = await store('0', ['home']);
    await writeFile(join(newer.dir, 'set.json'), '{ "schemaVersion": 2 }');
    for (const letter of ['a', 'b', 'c', 'd', 'e', 'f']) await store(letter, ['home']);
    await store('7', ['home']);
    expect(await readdir(repositoryDir())).not.toContain(commit('a'));
    expect((await readdir(newer.dir)).sort()).toEqual(['home.png', 'set.json']);
  });

  it('removes what a store that died left behind, and nothing of one at work', async () => {
    await store('a', ['home']);
    const commitDir = join(repositoryDir(), commit('a'));
    const live = tempPathFor(join(commitDir, 'x'));
    await mkdir(live);
    await mkdir(live.replace(`-${process.pid}-`, '-99999999-'));
    await store('b', ['home']);
    expect((await readdir(commitDir)).sort()).toEqual([basename(live), 'captures']);
  });

  it('fails without leaving a set when the directory is missing or a scene cannot be read', async () => {
    const missing = storeScenes(host(), {
      repository: REPOSITORY,
      commit: commit('a'),
      lane: 'captures',
      from: join(dir(), 'nowhere'),
    });
    await expect(missing).rejects.toMatchObject({
      code: 'scenes-store-failed',
      message: expect.stringContaining('is not a directory') as string,
    });
    // A store whose root cannot be created: a file is where the directory would go.
    await writeTree(join(dir(), 'out', 'b'), { 'home.png': paintPng(1, 1, () => [0, 0, 0, 255]) });
    await writeTree(join(dir(), 'blocked'), { scenes: 'a file' });
    const blocked = storeScenes(
      { scenes: join(dir(), 'blocked', 'scenes') },
      {
        repository: REPOSITORY,
        commit: commit('b'),
        lane: 'captures',
        from: join(dir(), 'out', 'b'),
      }
    );
    await expect(blocked).rejects.toMatchObject({
      code: 'scenes-store-failed',
      message: expect.stringContaining('The scenes of captures were not stored') as string,
    });
    expect(await storedSets(host(), REPOSITORY, 'captures')).toEqual([]);
  });

  it('stores an empty set for a lane that wrote no scene', async () => {
    const stored = await store('a', []);
    expect(stored.scenes).toBe(0);
    expect(await readdir(stored.dir)).toEqual(['set.json']);
  });

  it('exports named or all scenes from a stored set and refuses missing commits or scenes', async () => {
    await store('a', ['home', 'menu', 'sidebar']);
    const subset = join(dir(), 'exported-sub');
    const one = await exportStoredScenes(host(), {
      repository: REPOSITORY,
      commit: commit('a').slice(0, 8),
      lane: 'captures',
      scenes: ['home', 'menu.png', 'home.png'],
      to: subset,
    });
    expect(one).toEqual({
      commit: commit('a'),
      lane: 'captures',
      to: subset,
      exported: ['home', 'menu'],
    });
    expect((await readdir(subset)).sort()).toEqual(['home.png', 'menu.png']);

    const all = join(dir(), 'exported-all');
    const latest = await exportStoredScenes(host(), {
      repository: REPOSITORY,
      commit: 'latest',
      lane: 'captures',
      scenes: [],
      to: all,
    });
    expect(latest.exported).toEqual(['home', 'menu', 'sidebar']);
    expect((await readdir(all)).sort()).toEqual(['home.png', 'menu.png', 'sidebar.png']);

    await expect(
      exportStoredScenes(host(), {
        repository: REPOSITORY,
        commit: 'latest',
        lane: 'captures',
        scenes: ['nonexistent'],
        to: all,
      })
    ).rejects.toMatchObject({ code: 'scenes-export-missing' });
  });

  it('refuses to export a commit that names no stored set, or several', async () => {
    const attempt = (named: string): Promise<unknown> =>
      exportStoredScenes(host(), {
        repository: REPOSITORY,
        commit: named,
        lane: 'captures',
        scenes: [],
        to: join(dir(), 'exported'),
      });
    await expect(attempt('latest')).rejects.toMatchObject({ code: 'scenes-export-missing' });
    await store('ab', ['home']);
    await store('ac', ['home']);
    for (const named of ['', 'b', 'a']) {
      await expect(attempt(named)).rejects.toMatchObject({ code: 'scenes-export-missing' });
    }
    expect(await attempt('ab')).toMatchObject({ commit: commit('ab') });
  });
});
