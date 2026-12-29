// SPDX-License-Identifier: EUPL-1.2
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { git as testGit, gitBytes as testGitBytes, initRepo } from '../testing/git.js';
import { readTree, useTempDir, writeTree } from '../testing/temp.js';
import {
  checkAttributes,
  cleanWorktree,
  flaggedEntries,
  listFiles,
  reset,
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
    expect((await status(repo, { paths: ['new dir'] })).map((entry) => entry.path).sort()).toEqual([
      'new dir/a b.txt',
      'new dir/für.txt',
    ]);
  });

  it('lists tracked and ignored files, scoped to paths', async () => {
    const repo = await changedRepo();
    expect(await listFiles(repo)).toEqual([
      '.gitignore',
      'dir/keep.txt',
      'gone.txt',
      'staged.txt',
      'tracked.txt',
    ]);
    expect(await listFiles(repo, { which: 'ignored' })).toEqual(['debug.log', 'obj/out.o']);
    expect(await listFiles(repo, { paths: ['dir'] })).toEqual(['dir/keep.txt']);
    // Pathspecs are literal: a glob character matches only itself.
    expect(await listFiles(repo, { paths: ['*.txt'] })).toEqual([]);
  });

  it('names the files whose edits it does not see, in the index it is given', async () => {
    const repo = await changedRepo();
    expect(await flaggedEntries(repo)).toEqual([]);
    await writeTree(repo, { 'für uns.txt': 'one\n' });
    await testGit(repo, ['add', 'für uns.txt']);
    const plain = join(repo, '.git', 'plain-index');
    await copyFile(join(repo, '.git', 'index'), plain);
    await testGit(repo, ['update-index', '--assume-unchanged', 'für uns.txt']);
    await testGit(repo, ['update-index', '--skip-worktree', 'tracked.txt']);
    expect((await status(repo)).map((entry) => entry.path)).not.toContain('tracked.txt');
    expect(await flaggedEntries(repo)).toEqual([
      { path: 'für uns.txt', skipped: false },
      { path: 'tracked.txt', skipped: true },
    ]);
    expect(await flaggedEntries(repo, plain)).toEqual([]);
  });

  it('refuses a flagged file whose name is not UTF-8', async () => {
    const repo = await changedRepo();
    const blob = (await testGit(repo, ['rev-parse', 'HEAD:tracked.txt'])).trim();
    const name = Buffer.from('caf\xe9.txt\0', 'latin1');
    const entry = Buffer.concat([Buffer.from(`100644 ${blob}\t`), name]);
    await testGitBytes(repo, ['update-index', '-z', '--index-info'], entry);
    await testGitBytes(repo, ['update-index', '--skip-worktree', '-z', '--stdin'], name);
    await expect(flaggedEntries(repo)).rejects.toMatchObject({ code: 'git-path-encoding' });
  });

  it('answers what attributes a path has', async () => {
    const repo = await changedRepo();
    await writeTree(repo, { '.gitattributes': '*.txt text eol=lf\n' });
    const attributes = await checkAttributes(repo, ['tracked.txt', 'debug.log'], ['text', 'eol']);
    expect(attributes.get('tracked.txt')).toEqual({ text: 'set', eol: 'lf' });
    expect(attributes.get('debug.log')).toEqual({ text: 'unspecified', eol: 'unspecified' });
  });
});

describe('putting a working tree back', () => {
  it('deletes untracked files and keeps ignored ones', async () => {
    const repo = await changedRepo();
    await cleanWorktree(repo);
    expect((await status(repo)).filter((entry) => entry.index === '?')).toEqual([]);
    expect(await listFiles(repo, { which: 'ignored' })).toEqual(['debug.log', 'obj/out.o']);
  });

  it('resets the index and the tracked files', async () => {
    const repo = await changedRepo();
    await reset(repo);
    expect(await listFiles(repo)).not.toContain('staged.txt');
    expect(await readFile(join(repo, 'tracked.txt'), 'utf8')).toBe('one\n');
    const tree = await readTree(repo);
    expect(tree['gone.txt']).toBe('bye\n');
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
      nothing: '[core]\n\texcludesFile =\n',
      'xdg/git/ignore': '*.default\n',
      '.config/git/ignore': '*.default\n',
    });

    const none = { HOME: home, XDG_CONFIG_HOME: join(home, 'empty') };
    expect(await userExcludesFile(repo, none)).toBeUndefined();
    const byDefault = { HOME: home, XDG_CONFIG_HOME: join(home, 'xdg') };
    expect(await userExcludesFile(repo, byDefault)).toBe(join(home, 'xdg', 'git', 'ignore'));
    const configured = { ...none, GIT_CONFIG_GLOBAL: join(home, 'gitconfig') };
    expect(await userExcludesFile(repo, configured)).toBe(named);
    const emptyXdg = { HOME: home, XDG_CONFIG_HOME: '' };
    expect(await userExcludesFile(repo, emptyXdg)).toBe(join(home, '.config', 'git', 'ignore'));
    const switchedOff = { ...byDefault, GIT_CONFIG_GLOBAL: join(home, 'nothing') };
    expect(await userExcludesFile(repo, switchedOff)).toBeUndefined();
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
