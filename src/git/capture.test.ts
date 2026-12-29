// SPDX-License-Identifier: EUPL-1.2
import { chmod, mkdir, readdir, readFile, rename, rm, symlink, truncate } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { commitAll, git as testGit, gitBytes as testGitBytes, initRepo } from '../testing/git.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { captureFresh, captureWorktree } from './capture.js';
import { listTree } from './objects.js';
import { initRepository } from './repo.js';
import { status } from './status.js';

const dir = useTempDir();

/** The mode git records for a file made executable: Windows files carry no executable bit to read. */
const EXECUTABLE_MODE = process.platform === 'win32' ? '100644' : '100755';

/** What the scanner keeps beside a capture index. */
const SCAN_FILES = ['scan.json', 'scan.snapshot'];

/** The files of a capture directory but for the scanner's: a capture index, and what a capture left behind. */
async function kept(repo: string, directory = join(repo, '.git', 'fireforge')): Promise<string[]> {
  const names = await readdir(directory).catch(() => []);
  return names.filter((name) => !SCAN_FILES.includes(name)).sort();
}

/** The default capture, which must be the tree {@link captureFresh} writes. */
async function same(repo: string): Promise<string> {
  const tree = await captureWorktree(repo);
  expect(tree).toBe(await captureFresh(repo));
  return tree;
}

async function paths(repo: string, tree: string): Promise<string[]> {
  return (await listTree(repo, tree)).map((entry) => `${entry.mode} ${entry.path}`);
}

async function remove(repo: string, ...files: string[]): Promise<void> {
  for (const file of files) await rm(join(repo, file), { recursive: true, force: true });
}

describe('the default capture, kept index', () => {
  it('agrees with a fresh capture through every kind of change, in sequence', async () => {
    const repo = dir();
    await initRepo(repo, {
      '.gitignore': '*.log\nbuild/\n',
      'a.txt': 'a\n',
      'gone.txt': 'g\n',
      'dir/x.txt': 'x\n',
      'run.sh': '#!/bin/sh\n',
      'old name.txt': 'rename me\n',
    });
    const base = await same(repo);
    expect(await kept(repo)).toHaveLength(1);

    // An empty change.
    expect(await same(repo)).toBe(base);
    // A tracked change, an untracked file, an ignored file, an ignored directory.
    await writeTree(repo, {
      'a.txt': 'A\n',
      'new.txt': 'n\n',
      'debug.log': 'l\n',
      'build/out.o': 'o\n',
      'ünï cödé/file with spaces.txt': 's\n',
    });
    const changed = await same(repo);
    expect(await paths(repo, changed)).toEqual(
      expect.arrayContaining(['100644 a.txt', '100644 new.txt'])
    );
    expect(await paths(repo, changed)).not.toContain('100644 debug.log');
    expect(await paths(repo, changed)).not.toContain('100644 build/out.o');
    // A deletion, an executable bit, a symlink, a new directory, a rename.
    await remove(repo, 'gone.txt');
    await chmod(join(repo, 'run.sh'), 0o755);
    await symlink('a.txt', join(repo, 'link'));
    await mkdir(join(repo, 'deep/er/still'), { recursive: true });
    await writeTree(repo, { 'deep/er/still/f.txt': 'f\n' });
    await rename(join(repo, 'old name.txt'), join(repo, 'dir/new name.txt'));
    const stepped = await same(repo);
    const listing = await paths(repo, stepped);
    expect(listing).toEqual(
      expect.arrayContaining([
        `${EXECUTABLE_MODE} run.sh`,
        '120000 link',
        '100644 deep/er/still/f.txt',
        '100644 dir/new name.txt',
      ])
    );
    expect(listing).not.toContain('100644 gone.txt');
    expect(listing).not.toContain('100644 old name.txt');

    // Changed and changed back: a file an earlier capture recorded as changed, at its base content again.
    await writeTree(repo, { 'a.txt': 'a\n' });
    await chmod(join(repo, 'run.sh'), 0o644);
    await writeTree(repo, { 'gone.txt': 'g\n' });
    await remove(repo, 'new.txt', 'link', 'deep', 'dir/new name.txt', 'ünï cödé');
    await writeTree(repo, { 'old name.txt': 'rename me\n' });
    expect(await same(repo)).toBe(base);
    expect(await kept(repo)).toHaveLength(1);
  });

  it('leaves the repository index, HEAD, refs and working tree as they were', async () => {
    const repo = dir();
    await initRepo(repo, { 'a.txt': 'a\n', 'dir/b.txt': 'b\n' });
    await writeTree(repo, { 'a.txt': 'A\n', 'u.txt': 'u\n' });
    await testGit(repo, ['add', 'dir']);
    const index = await readFile(join(repo, '.git', 'index'));
    const head = (await testGit(repo, ['rev-parse', 'HEAD'])).trim();
    const refs = await testGit(repo, ['for-each-ref']);
    const before = await status(repo);
    for (let round = 0; round < 3; round += 1) await same(repo);
    expect((await readFile(join(repo, '.git', 'index'))).equals(index)).toBe(true);
    expect((await testGit(repo, ['rev-parse', 'HEAD'])).trim()).toBe(head);
    expect(await testGit(repo, ['for-each-ref'])).toBe(refs);
    expect(await status(repo)).toEqual(before);
    expect(await readFile(join(repo, 'a.txt'), 'utf8')).toBe('A\n');
  });

  it('agrees on an unborn HEAD, and when the first commit is made', async () => {
    const repo = dir();
    await initRepository(repo);
    expect((await paths(repo, await same(repo))).length).toBe(0);
    await writeTree(repo, { 'a.txt': 'a\n', 'b/c.txt': 'c\n' });
    expect(await paths(repo, await same(repo))).toEqual(['100644 a.txt', '100644 b/c.txt']);
    await remove(repo, 'a.txt');
    await same(repo);
    await commitAll(repo, 'first');
    await writeTree(repo, { 'a.txt': 'again\n' });
    expect(await paths(repo, await same(repo))).toEqual(['100644 a.txt', '100644 b/c.txt']);
    expect(await kept(repo)).toHaveLength(1);
  });

  it('builds the index again when HEAD moves to another commit', async () => {
    const repo = dir();
    await initRepo(repo, { 'a.txt': 'a\n', 'b.txt': 'b\n' });
    const first = (await testGit(repo, ['rev-parse', 'HEAD'])).trim();
    await writeTree(repo, { 'a.txt': 'A\n', 'u.txt': 'u\n' });
    await same(repo);
    const [oldIndex] = await kept(repo);
    await commitAll(repo, 'second');
    await writeTree(repo, { 'c.txt': 'c\n' });
    await same(repo);
    const [newIndex] = await kept(repo);
    expect(await kept(repo)).toHaveLength(1);
    expect(newIndex).not.toBe(oldIndex);
    // Back to the first commit with the working tree as it is: the files of the second are changes now.
    await testGit(repo, ['update-ref', 'HEAD', first]);
    await same(repo);
    await testGit(repo, ['symbolic-ref', 'HEAD', 'refs/heads/other']);
    await same(repo);
  });

  it('takes each of several edits of one file made right after a capture, at the same size', async () => {
    const repo = dir();
    await initRepo(repo, { 'a.txt': 'aaaa\n' });
    await same(repo);
    await writeTree(repo, { 'a.txt': 'bbbb\n' });
    await same(repo);
    await writeTree(repo, { 'a.txt': 'cccc\n' });
    expect(await same(repo)).not.toBe(
      await testGit(repo, ['rev-parse', 'HEAD^{tree}']).then((id) => id.trim())
    );
  });

  it('agrees about files the working tree and the repository index disagree on', async () => {
    const repo = dir();
    await initRepo(repo, { '.gitignore': '*.log\n', 'a.txt': 'a\n', 'drop.txt': 'd\n' });
    await same(repo);
    // Staged, ignored, and not in the base.
    await writeTree(repo, { 'staged.log': 's\n', 'plain.txt': 'p\n' });
    await testGit(repo, ['add', '-f', 'staged.log']);
    const staged = await same(repo);
    expect(await paths(repo, staged)).toContain('100644 staged.log');
    // Staged deletion of a base file that is still in the working tree.
    await testGit(repo, ['rm', '--cached', '-q', 'drop.txt']);
    await same(repo);
    // Unstaged again.
    await testGit(repo, ['rm', '--cached', '-q', 'staged.log']);
    expect(await paths(repo, await same(repo))).not.toContain('100644 staged.log');
    // A file an earlier capture recorded, which ignore rules match since.
    await writeTree(repo, { 'note.md': 'n\n' });
    expect(await paths(repo, await same(repo))).toContain('100644 note.md');
    await writeTree(repo, { '.gitignore': '*.log\n*.md\n' });
    expect(await paths(repo, await same(repo))).not.toContain('100644 note.md');
    // A staged change that is not a change of the working tree.
    await writeTree(repo, { 'a.txt': 'staged\n' });
    await testGit(repo, ['add', 'a.txt']);
    await writeTree(repo, { 'a.txt': 'a\n' });
    await same(repo);
  });

  it('takes a tracked file that ignore rules match when it is deleted and made again', async () => {
    const repo = dir();
    await initRepo(repo, { '.gitignore': '*.log\n', 'a.txt': 'a\n' });
    await writeTree(repo, { 'kept.log': 'k\n' });
    await testGit(repo, ['add', '-f', 'kept.log']);
    await commitAll(repo, 'force-added');
    await remove(repo, 'kept.log');
    expect(await paths(repo, await same(repo))).not.toContain('100644 kept.log');
    await writeTree(repo, { 'kept.log': 'again\n' });
    expect(await paths(repo, await same(repo))).toContain('100644 kept.log');
  });

  it('keeps a nested repository out of the capture, as a fresh capture does', async () => {
    const repo = dir();
    await initRepo(repo, { 'a.txt': 'a\n' });
    const nested = join(repo, 'vendor/lib');
    await mkdir(nested, { recursive: true });
    await writeTree(nested, { 'f.txt': 'f\n' });
    await testGit(nested, ['init', '-q']);
    await commitAll(nested, 'nested');
    await writeTree(repo, { 'b.txt': 'b\n' });
    const tree = await same(repo);
    expect((await paths(repo, tree)).join('\n')).not.toContain('vendor');
    expect(await same(repo)).toBe(tree);
    // A nested repository without a commit.
    const unborn = join(repo, 'unborn');
    await mkdir(unborn);
    await testGit(unborn, ['init', '-q']);
    await writeTree(unborn, { 'g.txt': 'g\n' });
    await writeTree(repo, { 'c.txt': 'c\n' });
    expect((await paths(repo, await same(repo))).join('\n')).not.toContain('unborn');
  });

  it('agrees on a large file and on a large number of files', async () => {
    const repo = dir();
    await initRepo(repo, { 'a.txt': 'a\n' });
    await same(repo);
    await writeTree(repo, {
      'big.bin': Buffer.alloc(9 * 1024 * 1024, 7),
      ...Object.fromEntries(
        Array.from({ length: 300 }, (_, i) => [`many/${i % 7}/f${i}.txt`, `${i}\n`])
      ),
    });
    await same(repo);
    await truncate(join(repo, 'big.bin'), 1024);
    await same(repo);
  });

  it('agrees when a directory becomes a symlink, and a symlink a directory', async () => {
    const repo = dir();
    await initRepo(repo, { 'real/x.txt': 'x\n', 'keep.txt': 'k\n' });
    await writeTree(repo, { 'd/y.txt': 'y\n' });
    await same(repo);
    await remove(repo, 'd');
    await symlink('real', join(repo, 'd'));
    await same(repo);
    await remove(repo, 'd');
    await writeTree(repo, { 'd/z.txt': 'z\n' });
    await same(repo);
  });

  it('agrees when a file becomes a directory, and a directory a file', async () => {
    const repo = dir();
    await initRepo(repo, { a: 'file\n', 'dir/x.txt': 'x\n', 'keep.txt': 'k\n' });
    await same(repo);
    await remove(repo, 'a');
    await writeTree(repo, { 'a/inner.txt': 'i\n' });
    await same(repo);
    await remove(repo, 'dir');
    await writeTree(repo, { dir: 'now a file\n' });
    expect(await paths(repo, await same(repo))).toEqual([
      '100644 a/inner.txt',
      '100644 dir',
      '100644 keep.txt',
    ]);
  });

  it('works in a linked worktree, whose git directory is not .git', async () => {
    const parent = dir();
    const main = join(parent, 'main');
    await initRepo(main, { 'a.txt': 'a\n' });
    const linked = join(parent, 'linked');
    await testGit(main, ['worktree', 'add', '-q', '--detach', linked]);
    await writeTree(linked, { 'a.txt': 'A\n', 'u.txt': 'u\n' });
    await same(linked);
    await writeTree(linked, { 'a.txt': 'a\n' });
    expect(await paths(linked, await same(linked))).toEqual(['100644 a.txt', '100644 u.txt']);
    const gitDirectory = (await testGit(linked, ['rev-parse', '--absolute-git-dir'])).trim();
    expect(await kept(linked, join(gitDirectory, 'fireforge'))).toHaveLength(1);
    expect(await readdir(join(main, '.git')).then((names) => names.includes('fireforge'))).toBe(
      false
    );
  });
});

describe('the kept index under failure and concurrency', () => {
  async function keptFile(repo: string): Promise<string> {
    const [name] = await kept(repo);
    return join(repo, '.git', 'fireforge', name ?? '');
  }

  it('returns a correct tree for captures at the same time and leaves a usable index', async () => {
    const repo = dir();
    await initRepo(repo, { 'a.txt': 'a\n', 'dir/b.txt': 'b\n' });
    await writeTree(repo, { 'u.txt': 'u\n' });
    const expected = await captureFresh(repo);
    const first = await Promise.all(Array.from({ length: 5 }, () => captureWorktree(repo)));
    expect(new Set(first)).toEqual(new Set([expected]));
    expect(await kept(repo)).toHaveLength(1);
    await writeTree(repo, { 'v.txt': 'v\n' });
    const next = await captureFresh(repo);
    const second = await Promise.all(Array.from({ length: 5 }, () => captureWorktree(repo)));
    expect(new Set(second)).toEqual(new Set([next]));
    expect(await kept(repo)).toHaveLength(1);
    await testGit(repo, ['fsck', '--no-dangling']);
    await testGit(repo, ['ls-files', '--stage']);
    expect(await same(repo)).toBe(next);
  });

  it('builds a truncated or garbage kept index again', async () => {
    const repo = dir();
    await initRepo(repo, { 'a.txt': 'a\n', 'dir/b.txt': 'b\n' });
    await writeTree(repo, { 'u.txt': 'u\n' });
    await same(repo);
    const file = await keptFile(repo);
    const content = await readFile(file);
    await truncate(file, Math.floor(content.length / 2));
    await writeTree(repo, { 'v.txt': 'v\n' });
    await same(repo);
    await truncate(file, 0);
    await same(repo);
    await rm(file);
    await writeTree(dirname(file), {
      [file.slice(dirname(file).length + 1)]: Buffer.from('not an index at all'),
    });
    await same(repo);
    expect((await readFile(file)).subarray(0, 4).toString()).toBe('DIRC');
  });

  it('builds the index again when it holds another base than its name says', async () => {
    const repo = dir();
    await initRepo(repo, { 'a.txt': 'a\n' });
    const first = (await testGit(repo, ['rev-parse', 'HEAD^{tree}'])).trim();
    await writeTree(repo, { 'u.txt': 'u\n' });
    await same(repo);
    const file = await keptFile(repo);
    await writeTree(repo, { 'a.txt': 'second\n', 'b.txt': 'b\n' });
    await commitAll(repo, 'second');
    const secondFile = join(
      dirname(file),
      `capture-index.${(await testGit(repo, ['rev-parse', 'HEAD^{tree}'])).trim()}`
    );
    // The index of the first base under the name of the second.
    await rename(file, secondFile);
    expect(first).not.toBe((await testGit(repo, ['rev-parse', 'HEAD^{tree}'])).trim());
    await writeTree(repo, { 'w.txt': 'w\n' });
    const tree = await captureWorktree(repo);
    expect(tree).toBe(await captureFresh(repo));
    expect(await paths(repo, tree)).toEqual(
      expect.arrayContaining(['100644 a.txt', '100644 b.txt', '100644 u.txt', '100644 w.txt'])
    );
    expect(await readFile(join(repo, 'a.txt'), 'utf8')).toBe('second\n');
  });

  it('does not take the repository index as a seed when it holds anything but the base', async () => {
    const repo = dir();
    await initRepo(repo, { 'a.txt': 'a\n', 'b.txt': 'b\n' });
    // A staged change, and a flagged entry, in the repository's own index.
    await writeTree(repo, { 'a.txt': 'staged\n' });
    await testGit(repo, ['add', 'a.txt']);
    await writeTree(repo, { 'a.txt': 'a\n' });
    await same(repo);
    await rm(join(repo, '.git', 'fireforge'), { recursive: true });
    await testGit(repo, ['reset', '-q']);
    await testGit(repo, ['update-index', '--skip-worktree', 'b.txt']);
    await writeTree(repo, { 'b.txt': 'changed\n' });
    expect(await paths(repo, await captureWorktree(repo))).toContain('100644 b.txt');
    expect(
      await testGitBytes(repo, ['cat-file', 'blob', `${await captureWorktree(repo)}:b.txt`])
    ).toEqual(Buffer.from('changed\n'));
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'leaves the kept index as it was when a capture fails',
    async () => {
      const repo = dir();
      await initRepo(repo, { 'a.txt': 'a\n' });
      await writeTree(repo, { 'u.txt': 'u\n' });
      await same(repo);
      const file = await keptFile(repo);
      const before = await readFile(file);
      await writeTree(repo, { 'v.txt': 'v\n' });
      // A file git cannot read.
      await writeTree(repo, { 'locked.txt': 'x\n' });
      await chmod(join(repo, 'locked.txt'), 0o000);
      try {
        await expect(captureWorktree(repo)).rejects.toMatchObject({ code: 'git-failed' });
        expect((await readFile(file)).equals(before)).toBe(true);
        expect(await kept(repo)).toHaveLength(1);
      } finally {
        await chmod(join(repo, 'locked.txt'), 0o644);
      }
    }
  );
});

/** A small deterministic generator, so a failing sequence can be run again. */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

describe('the kept index over random sequences of changes', () => {
  const FILES = [
    'a.txt',
    'b.txt',
    'd/c.txt',
    'd/e/f.txt',
    'g h.txt',
    'x.log',
    'build/o.bin',
    'n.md',
  ];
  const RULES = ['', '*.log\n', 'build/\n', '*.md\n', '*.log\nbuild/\n*.md\n', '/d/e/\n'];

  for (const seed of [1, 2, 3, 4]) {
    it(`agrees with a fresh capture at every step (seed ${seed})`, async () => {
      const random = generator(seed);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
      const repo = dir();
      await initRepo(repo, { 'a.txt': 'a\n', 'd/c.txt': 'c\n', 'x.log': 'l\n', 'seed.txt': 's\n' });
      for (let step = 0; step < 18; step += 1) {
        const file = pick(FILES);
        switch (Math.floor(random() * 12)) {
          case 0:
          case 1:
          case 2:
            await writeTree(repo, { [file]: `${step} ${seed}\n` });
            break;
          case 3:
            await writeTree(repo, { [file]: 'a\n' });
            break;
          case 4:
            await remove(repo, file);
            break;
          case 5:
            await writeTree(repo, { '.gitignore': pick(RULES) });
            break;
          case 6:
            await testGit(repo, ['add', '-f', '--ignore-errors', '--', file]).catch(
              () => undefined
            );
            break;
          case 7:
            await testGit(repo, ['rm', '--cached', '-q', '--ignore-unmatch', '--', file]);
            break;
          case 8:
            await chmod(join(repo, file), 0o755).catch(() => undefined);
            break;
          case 9:
            await commitAll(repo, `step ${step}`).catch(() => undefined);
            break;
          case 10:
            await remove(repo, dirname(file) === '.' ? file : dirname(file));
            break;
          default:
            await remove(repo, file);
            await symlink('seed.txt', join(repo, file)).catch(() => undefined);
        }
        await same(repo);
        expect(await kept(repo)).toHaveLength(1);
      }
    });
  }
});
