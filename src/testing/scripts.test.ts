// SPDX-License-Identifier: EUPL-1.2
/** The scripts of this repository whose pass lets a commit or a release through. */
import { chmod } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { commitAll, git, initRepo } from './git.js';
import { type ProcessResult, REPO_ROOT, startScript } from './script.js';
import { useTempDir, writeTree } from './temp.js';

const dir = useTempDir();

const script = (name: string, env: Record<string, string> = {}): Promise<ProcessResult> =>
  startScript(join(REPO_ROOT, 'scripts', name), [], { cwd: join(dir(), 'repo'), env }).result;

describe('the whitespace check', () => {
  const check = (base = ''): Promise<ProcessResult> =>
    script('check-worktree-whitespace.mjs', { WHITESPACE_CHECK_BASE: base });

  it.each([
    ['trailing whitespace', 'a \n'],
    ['a conflict marker', '<<<<<<< ours\n'],
    ['a blank line at the end', 'a\n\n'],
  ])('refuses %s in a new file, an edit, a commit and a merge', async (_, content) => {
    const repo = join(dir(), 'repo');
    await initRepo(repo, { 'a.txt': 'a\n' });
    await commitAll(repo, 'second');
    expect(await check()).toMatchObject({ exitCode: 0 });
    await git(repo, ['switch', '-c', 'side']);
    await writeTree(repo, { 'b.txt': content });
    expect(await check()).toMatchObject({ exitCode: 1 });
    await git(repo, ['add', 'b.txt']);
    expect(await check()).toMatchObject({ exitCode: 1 });
    await commitAll(repo, 'bad');
    expect(await check()).toMatchObject({ exitCode: 1 });
    await git(repo, ['switch', 'main']);
    await git(repo, ['merge', '--no-ff', 'side']);
    expect(await check()).toMatchObject({ exitCode: 1 });
  });

  it('judges everything since the base, and the tip commit when the clone lacks the base', async () => {
    const repo = join(dir(), 'repo');
    const base = await initRepo(repo, { 'a.txt': 'a\n' });
    await writeTree(repo, { 'b.txt': 'b \n' });
    await commitAll(repo, 'bad');
    await writeTree(repo, { 'c.txt': 'c\n' });
    await commitAll(repo, 'good');
    expect(await check(base)).toMatchObject({ exitCode: 1 });
    expect(await check('0'.repeat(40))).toMatchObject({ exitCode: 0 });
  });
});

// The stand-in for npm is a shell script, which Windows does not run.
describe.skipIf(process.platform === 'win32')('the gate before a publish', () => {
  it('is skipped for a clean checkout of the commit CI passed on, and for nothing else', async () => {
    const repo = join(dir(), 'repo');
    const first = await initRepo(repo, { 'a.txt': 'a\n' });
    await writeTree(repo, { 'a.txt': 'b\n' });
    const head = await commitAll(repo, 'second');
    await writeTree(dir(), { 'bin/npm': '#!/bin/sh\n[ "$*" = "run release:check" ] && exit 3\n' });
    await chmod(join(dir(), 'bin/npm'), 0o755);
    const gate = async (verified: string): Promise<number> => {
      const PATH = `${join(dir(), 'bin')}${delimiter}${process.env['PATH'] ?? ''}`;
      const env = { PATH, FIREFORGE_RELEASE_VERIFIED: verified };
      return (await script('prepublish-gate.mjs', env)).exitCode;
    };
    expect([await gate(head), await gate(first), await gate('')]).toEqual([0, 3, 3]);
    await writeTree(repo, { 'new.txt': 'new\n' });
    expect(await gate(head)).toBe(3);
  });
});
