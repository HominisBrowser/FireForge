// SPDX-License-Identifier: EUPL-1.2
import { access, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { git as testGit, initRepo } from '../testing/git.js';
import { readTree, useTempDir, writeTree } from '../testing/temp.js';
import { resolveRevision } from './repo.js';
import {
  checkAttributes,
  cleanPaths,
  listFiles,
  reset,
  restorePaths,
  status,
  userExcludesFile,
} from './status.js';

const dir = useTempDir();

async function changedRepo(): Promise<string> {
  const repo = dir();
  await initRepo(repo, {
    '.gitignore': '*.log\nobj/\n',
    'tracked.txt': 'one\n',
    'gone.txt': 'bye\n',
    'dir/keep.txt': 'keep\n',
  });
  await writeTree(repo, {
    'tracked.txt': 'two\n',
    'staged.txt': 'staged\n',
    'new dir/a b.txt': 'a\n',
    'new dir/für.txt': 'f\n',
    'debug.log': 'log\n',
    'obj/out.o': 'o\n',
  });
  await rm(join(repo, 'gone.txt'));
  await testGit(repo, ['add', 'staged.txt']);
  return repo;
}

describe('status', () => {
  it('lists tracked changes and every untracked file, with exact paths', async () => {
    const repo = await changedRepo();
    const entries = await status(repo);
    expect(entries.map((entry) => `${entry.index}${entry.worktree} ${entry.path}`).sort()).toEqual([
      ' D gone.txt',
      ' M tracked.txt',
      '?? new dir/a b.txt',
      '?? new dir/für.txt',
      'A  staged.txt',
    ]);
    expect((await status(repo, { untracked: false })).map((entry) => entry.path).sort()).toEqual([
      'gone.txt',
      'staged.txt',
      'tracked.txt',
    ]);
    expect((await status(repo, { paths: ['new dir'] })).map((entry) => entry.path).sort()).toEqual([
      'new dir/a b.txt',
      'new dir/für.txt',
    ]);
  });

  it('lists tracked, untracked and ignored files, scoped to paths', async () => {
    const repo = await changedRepo();
    expect(await listFiles(repo)).toEqual([
      '.gitignore',
      'dir/keep.txt',
      'gone.txt',
      'staged.txt',
      'tracked.txt',
    ]);
    expect(await listFiles(repo, { which: 'untracked' })).toEqual([
      'new dir/a b.txt',
      'new dir/für.txt',
    ]);
    expect(await listFiles(repo, { which: 'ignored' })).toEqual(['debug.log', 'obj/out.o']);
    expect(await listFiles(repo, { paths: ['dir'] })).toEqual(['dir/keep.txt']);
    // Pathspecs are literal: a glob character matches only itself.
    expect(await listFiles(repo, { paths: ['*.txt'] })).toEqual([]);
  });

  it('answers what attributes a path has', async () => {
    const repo = await changedRepo();
    await writeTree(repo, { '.gitattributes': '*.txt text eol=lf\n' });
    const attributes = await checkAttributes(repo, ['tracked.txt', 'debug.log'], ['text', 'eol']);
    expect(attributes.get('tracked.txt')).toEqual({ text: 'set', eol: 'lf' });
    expect(attributes.get('debug.log')).toEqual({ text: 'unspecified', eol: 'unspecified' });
  });
});

describe('putting paths back', () => {
  it('restores tracked paths and drops additions the source lacks, leaving untracked files', async () => {
    const repo = await changedRepo();
    await restorePaths(repo, ['tracked.txt', 'gone.txt', 'staged.txt', 'new dir', 'nowhere.txt']);
    expect(await readFile(join(repo, 'tracked.txt'), 'utf8')).toBe('one\n');
    expect(await readFile(join(repo, 'gone.txt'), 'utf8')).toBe('bye\n');
    await expect(access(join(repo, 'staged.txt'))).rejects.toThrow();
    expect((await status(repo)).map((entry) => entry.path).sort()).toEqual([
      'new dir/a b.txt',
      'new dir/für.txt',
    ]);
  });

  it('restores from another commit', async () => {
    const repo = dir();
    const first = await initRepo(repo, { 'a.txt': 'first\n' });
    await writeTree(repo, { 'a.txt': 'second\n' });
    await testGit(repo, ['commit', '-qam', 'second']);
    await restorePaths(repo, ['a.txt'], { source: first });
    expect(await readFile(join(repo, 'a.txt'), 'utf8')).toBe('first\n');
  });

  it('cleans untracked files under paths, ignored ones only when asked', async () => {
    const repo = await changedRepo();
    await cleanPaths(repo, { paths: ['new dir'] });
    expect(await listFiles(repo, { which: 'untracked' })).toEqual([]);
    expect(await listFiles(repo, { which: 'ignored' })).toEqual(['debug.log', 'obj/out.o']);
    await cleanPaths(repo, { ignored: true });
    expect(await listFiles(repo, { which: 'ignored' })).toEqual([]);
  });

  it('resets hard or only the index', async () => {
    const repo = await changedRepo();
    await reset(repo, 'HEAD', 'mixed');
    expect(await listFiles(repo)).not.toContain('staged.txt');
    expect(await readFile(join(repo, 'tracked.txt'), 'utf8')).toBe('two\n');
    await reset(repo);
    expect(await readFile(join(repo, 'tracked.txt'), 'utf8')).toBe('one\n');
    const tree = await readTree(repo);
    expect(tree['gone.txt']).toBe('bye\n');
    expect(await resolveRevision(repo, 'HEAD')).toBeDefined();
  });
});

describe('the ignore file a person keeps for every repository', () => {
  it('is the one their global configuration names, else the default place, and nothing when there is none', async () => {
    const repo = join(dir(), 'repo');
    await initRepo(repo, { 'tracked.txt': 'one\n' });
    const home = join(dir(), 'home');
    const named = join(dir(), 'named-ignore');
    await writeTree(dir(), { 'named-ignore': '*.mine\n' });
    await writeTree(home, {
      // Git reads a backslash in a configuration value as an escape, so the path is written with slashes.
      gitconfig: `[core]\n\texcludesFile = ${named.replaceAll('\\', '/')}\n`,
      'xdg/git/ignore': '*.default\n',
    });

    const none = { HOME: home, XDG_CONFIG_HOME: join(home, 'empty') };
    expect(await userExcludesFile(repo, none)).toBeUndefined();
    const byDefault = { HOME: home, XDG_CONFIG_HOME: join(home, 'xdg') };
    expect(await userExcludesFile(repo, byDefault)).toBe(join(home, 'xdg', 'git', 'ignore'));
    const configured = { ...none, GIT_CONFIG_GLOBAL: join(home, 'gitconfig') };
    expect(await userExcludesFile(repo, configured)).toBe(named);
  });

  it('is read by status only when it is passed', async () => {
    const repo = join(dir(), 'repo');
    await initRepo(repo, { 'tracked.txt': 'one\n' });
    const ignore = join(dir(), 'ignore');
    await writeFile(ignore, '*.mine\n');
    await writeTree(repo, { 'notes.mine': 'x\n', 'other.txt': 'y\n' });
    expect((await status(repo)).map((entry) => entry.path)).toEqual(['notes.mine', 'other.txt']);
    expect((await status(repo, { excludesFile: ignore })).map((entry) => entry.path)).toEqual([
      'other.txt',
    ]);
  });
});
