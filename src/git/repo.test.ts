// SPDX-License-Identifier: EUPL-1.2
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { commitAll, git as testGit, initRepo } from '../testing/git.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { updateRef } from './refs.js';
import {
  branchesInOperation,
  cloneRepository,
  countAhead,
  defaultBranch,
  deleteBranch,
  describeOperation,
  fetchCommit,
  getConfig,
  gitDir,
  initRepository,
  isAncestor,
  isRepository,
  listWorktrees,
  objectFormat,
  operationInProgress,
  removeWorktree,
  resolveRevision,
  setConfig,
  stagedAgainst,
  userName,
} from './repo.js';
import { git } from './run.js';

const dir = useTempDir();
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('repositories', () => {
  it('creates bare and sha256 repositories', async () => {
    const bare = join(dir(), 'bare');
    await initRepository(bare, { bare: true });
    expect(await isRepository(bare)).toBe(true);
    expect((await testGit(bare, ['symbolic-ref', '--short', 'HEAD'])).trim()).toBe('main');
    const modern = join(dir(), 'modern');
    await initRepository(modern, { objectFormat: 'sha256' });
    expect(await objectFormat(modern)).toBe('sha256');
    expect(await objectFormat(bare)).toBe('sha1');
  });

  it('recognises a repository root only', async () => {
    const repo = dir();
    await initRepo(repo, { 'sub/a.txt': 'a\n' });
    expect(await isRepository(repo)).toBe(true);
    expect(await isRepository(join(repo, 'sub'))).toBe(false);
    expect(await isRepository(join(repo, 'missing'))).toBe(false);
    expect(await gitDir(repo)).toBe(join(repo, '.git'));
  });

  it('resolves revisions, peels them, and answers undefined for what does not exist', async () => {
    const repo = dir();
    const first = await initRepo(repo, { 'a.txt': 'a\n' });
    expect(await resolveRevision(repo, 'HEAD')).toBe(first);
    expect(await resolveRevision(repo, 'HEAD', 'tree')).toBe(
      (await testGit(repo, ['rev-parse', 'HEAD^{tree}'])).trim()
    );
    expect(await resolveRevision(repo, 'HEAD:a.txt')).toMatch(/^[0-9a-f]{40}$/);
    expect(await resolveRevision(repo, 'HEAD:missing.txt')).toBeUndefined();
    expect(await resolveRevision(repo, 'refs/heads/none')).toBeUndefined();
    const unborn = join(dir(), 'unborn');
    await initRepository(unborn);
    expect(await resolveRevision(unborn, 'HEAD')).toBeUndefined();
  });

  it('reads ancestry', async () => {
    const repo = dir();
    const base = await initRepo(repo, { 'a.txt': 'a\n' });
    await writeTree(repo, { 'a.txt': 'b\n' });
    const next = await commitAll(repo, 'next');
    expect(await isAncestor(repo, base, next)).toBe(true);
    expect(await isAncestor(repo, next, base)).toBe(false);
  });

  it('reads, writes and removes repository configuration', async () => {
    const repo = dir();
    await initRepo(repo);
    expect(await getConfig(repo, 'merge.fireforge.driver')).toBeUndefined();
    await setConfig(repo, 'merge.fireforge.driver', 'fireforge merge %O %A %B');
    expect(await getConfig(repo, 'merge.fireforge.driver')).toBe('fireforge merge %O %A %B');
    await setConfig(repo, 'merge.fireforge.driver', undefined);
    await setConfig(repo, 'merge.fireforge.driver', undefined);
    expect(await getConfig(repo, 'merge.fireforge.driver')).toBeUndefined();
    // The repository file only: a pinned setting is not reported as the repository's.
    expect(await getConfig(repo, 'core.quotePath')).toBeUndefined();
  });

  it("reads user.name from the user's configuration, and a repository's own name over it", async () => {
    const repo = join(dir(), 'main');
    await initRepo(repo, { 'a.txt': 'a\n' });
    await setConfig(repo, 'user.name', undefined);
    const linked = join(dir(), 'linked');
    await testGit(repo, ['worktree', 'add', '-q', '--detach', linked]);
    const config = join(dir(), 'user-gitconfig');
    await writeFile(config, '[user]\n\tname = A Person\n[diff]\n\tnoprefix = true\n');
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(dir(), 'none'));
    expect(await userName(linked)).toBeUndefined();
    vi.stubEnv('GIT_CONFIG_GLOBAL', config);
    expect(await userName(linked)).toBe('A Person');
    // The repository file only, and every other call without the user's file.
    expect(await getConfig(linked, 'user.name')).toBeUndefined();
    expect(await git(['config', '--get', 'diff.noprefix'], { cwd: linked })).toBe('false\n');
    await setConfig(repo, 'user.name', 'The Repository');
    expect(await userName(linked)).toBe('The Repository');
  });

  it('lists worktrees with their branch and head', async () => {
    const repo = join(dir(), 'main');
    const head = await initRepo(repo, { 'a.txt': 'a\n' });
    const linked = join(dir(), 'linked');
    await testGit(repo, ['worktree', 'add', '-q', '--detach', linked]);
    const worktrees = await listWorktrees(repo);
    expect(worktrees).toEqual([
      { path: repo, head, branch: 'refs/heads/main', bare: false, locked: false, prunable: false },
      { path: linked, head, bare: false, locked: false, prunable: false },
    ]);
    expect(await gitDir(linked, { common: true })).toBe(join(repo, '.git'));
    await testGit(linked, ['checkout', '-q', '--orphan', 'unborn']);
    expect((await listWorktrees(repo))[1]).toEqual({
      path: linked,
      branch: 'refs/heads/unborn',
      bare: false,
      locked: false,
      prunable: false,
    });
  });

  it("names the default branch: the remote's head when a local branch has that name, else main, else master", async () => {
    const repo = join(dir(), 'main');
    const head = await initRepo(repo, { 'a.txt': 'a\n' });
    expect(await defaultBranch(repo)).toBe('main');
    await testGit(repo, ['branch', 'master']);
    expect(await defaultBranch(repo)).toBe('main');
    await testGit(repo, ['branch', 'trunk']);
    await testGit(repo, ['update-ref', 'refs/remotes/origin/trunk', head]);
    await testGit(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk']);
    expect(await defaultBranch(repo)).toBe('trunk');
    // The remote names a branch this repository has no local copy of.
    await testGit(repo, ['update-ref', 'refs/remotes/origin/next', head]);
    await testGit(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/next']);
    expect(await defaultBranch(repo)).toBe('main');
    await testGit(repo, ['checkout', '-q', 'trunk']);
    await testGit(repo, ['branch', '-D', 'main']);
    expect(await defaultBranch(repo)).toBe('master');
    await testGit(repo, ['branch', '-D', 'master']);
    expect(await defaultBranch(repo)).toBeUndefined();
  });

  it('removes a clean linked worktree and a merged branch, and refuses a dirty one and an unmerged one', async () => {
    const repo = join(dir(), 'main');
    const base = await initRepo(repo, { 'a.txt': 'a\n' });
    const clean = join(dir(), 'clean');
    const dirty = join(dir(), 'dirty');
    await testGit(repo, ['worktree', 'add', '-q', clean, '-b', 'clean']);
    await testGit(repo, ['worktree', 'add', '-q', dirty, '-b', 'dirty']);
    await writeTree(dirty, { 'b.txt': 'b\n' });
    const ahead = await commitAll(dirty, 'ahead');
    await writeTree(dirty, { 'notes.txt': 'untracked\n' });
    expect(await countAhead(repo, base, ahead)).toBe(1);
    expect(await countAhead(repo, ahead, base)).toBe(0);

    await removeWorktree(repo, clean);
    expect((await listWorktrees(repo)).map((worktree) => worktree.path)).toEqual([repo, dirty]);
    await expect(removeWorktree(repo, dirty)).rejects.toMatchObject({ code: 'git-failed' });
    // An untracked file the named ignore file covers does not make it dirty.
    const ignore = join(dir(), 'ignore');
    await writeTree(dir(), { ignore: 'notes.txt\n' });
    await removeWorktree(repo, dirty, { excludesFile: ignore });
    expect((await listWorktrees(repo)).map((worktree) => worktree.path)).toEqual([repo]);

    await testGit(repo, ['config', 'branch.clean.remote', 'origin']);
    await deleteBranch(repo, 'clean', base);
    expect(await resolveRevision(repo, 'refs/heads/clean')).toBeUndefined();
    await expect(testGit(repo, ['config', '--get', 'branch.clean.remote'])).rejects.toThrow();
    // A branch that is not at the commit that was judged stays, and so does one a worktree holds.
    await expect(deleteBranch(repo, 'dirty', base)).rejects.toMatchObject({ code: 'git-failed' });
    expect(await resolveRevision(repo, 'refs/heads/dirty')).toBe(ahead);
    const held = join(dir(), 'held');
    await testGit(repo, ['worktree', 'add', '-q', held, '-b', 'held']);
    await expect(deleteBranch(repo, 'held', base)).rejects.toThrow(/checked out/);
    expect(await resolveRevision(repo, 'refs/heads/held')).toBe(base);
  });

  it('clones a repository and fetches one commit from another', async () => {
    const source = join(dir(), 'source');
    const head = await initRepo(source, { 'a.txt': 'a\n' });
    const clone = join(dir(), 'clone');
    await cloneRepository(source, clone);
    expect(await resolveRevision(clone, 'HEAD')).toBe(head);
    const target = join(dir(), 'target');
    await initRepository(target, { bare: true });
    await fetchCommit(target, source, head);
    await updateRef(target, 'refs/fireforge/pristine', head);
    expect(await resolveRevision(target, 'refs/fireforge/pristine', 'commit')).toBe(head);
  });

  it('deletes a branch in one transaction that also checks the branch it was judged against', async () => {
    const repo = join(dir(), 'main');
    const first = await initRepo(repo, { 'a.txt': 'a\n' });
    await writeTree(repo, { 'a.txt': 'b\n' });
    const tip = await commitAll(repo, 'next');
    await testGit(repo, ['branch', 'merged', tip]);
    await testGit(repo, ['branch', 'also-merged', tip]);
    // The default branch moved after it was read: nothing is deleted.
    await testGit(repo, ['update-ref', 'refs/heads/main', first]);
    await expect(
      deleteBranch(repo, 'merged', tip, { verify: { branch: 'main', commit: tip } })
    ).rejects.toMatchObject({ code: 'git-failed' });
    expect(await resolveRevision(repo, 'refs/heads/merged')).toBe(tip);
    expect(await resolveRevision(repo, 'refs/heads/main')).toBe(first);
    // Both tips as they were read: the branch goes.
    await deleteBranch(repo, 'also-merged', tip, { verify: { branch: 'main', commit: first } });
    expect(await resolveRevision(repo, 'refs/heads/also-merged')).toBeUndefined();
    expect(await resolveRevision(repo, 'refs/heads/merged')).toBe(tip);
  });

  it('deletes a branch without settings beside one whose name goes on after a dot', async () => {
    const repo = dir();
    const head = await initRepo(repo);
    await testGit(repo, ['branch', 'release/1.0']);
    await testGit(repo, ['config', 'branch.release/1.0.1.remote', 'origin']);
    await deleteBranch(repo, 'release/1.0', head);
    expect(await resolveRevision(repo, 'refs/heads/release/1.0')).toBeUndefined();
    expect(await getConfig(repo, 'branch.release/1.0.1.remote')).toBe('origin');
  });

  it('waits for a lock another git process holds before it deletes a branch', async () => {
    const repo = dir();
    const head = await initRepo(repo);
    await testGit(repo, ['branch', 'merged']);
    const lock = join(repo, '.git', 'refs', 'heads', 'merged.lock');
    await writeFile(lock, '');
    // Git itself gives up after a tenth of a second.
    setTimeout(() => void rm(lock), 300);
    await deleteBranch(repo, 'merged', head);
    expect(await resolveRevision(repo, 'refs/heads/merged')).toBeUndefined();
  });

  it('reads the operation a worktree has under way, and the branch it works on', async () => {
    const repo = join(dir(), 'main');
    await initRepo(repo, { 'a.txt': 'a\n' });
    expect(await operationInProgress(repo)).toBeUndefined();
    await testGit(repo, ['checkout', '-q', '-b', 'side']);
    await writeTree(repo, { 'a.txt': 'side\n' });
    const side = await commitAll(repo, 'side');
    await testGit(repo, ['checkout', '-q', 'main']);
    await writeTree(repo, { 'a.txt': 'main\n' });
    await commitAll(repo, 'main');
    const stopped = (args: string[]): Promise<unknown> => testGit(repo, args).catch(() => '');

    await testGit(repo, ['checkout', '-q', 'side']);
    await stopped(['rebase', 'main']);
    expect(await operationInProgress(repo)).toEqual({ kind: 'rebase', branch: 'side' });
    expect([...(await branchesInOperation(repo))]).toEqual([
      ['side', `in use by a rebase of branch side in the worktree at ${repo}`],
    ]);
    await testGit(repo, ['rebase', '--abort']);

    await testGit(repo, ['checkout', '-q', 'main']);
    await stopped(['merge', 'side']);
    expect(await operationInProgress(repo)).toEqual({ kind: 'merge' });
    await testGit(repo, ['merge', '--abort']);
    await stopped(['cherry-pick', side]);
    expect(await operationInProgress(repo)).toEqual({ kind: 'cherry-pick' });
    await testGit(repo, ['cherry-pick', '--abort']);
    await stopped(['revert', '--no-edit', 'HEAD~1']);
    expect(await operationInProgress(repo)).toEqual({ kind: 'revert' });
    await testGit(repo, ['revert', '--abort']);

    const patch = join(dir(), 'side.patch');
    await writeFile(patch, await testGit(repo, ['format-patch', '-1', side, '--stdout']));
    await stopped(['am', patch]);
    expect(await operationInProgress(repo)).toEqual({ kind: 'am' });
    await testGit(repo, ['am', '--abort']);

    await testGit(repo, ['bisect', 'start']);
    expect(await operationInProgress(repo)).toEqual({ kind: 'bisect', branch: 'main' });
    expect(describeOperation({ kind: 'bisect', branch: 'main' })).toBe('a bisect of branch main');
    await testGit(repo, ['bisect', 'reset']);
    expect(await operationInProgress(repo)).toBeUndefined();
    expect(describeOperation({ kind: 'merge' })).toBe('a merge');
  });

  it('keeps a branch a rebase or a bisect of a worktree works on, though the worktree shows a detached HEAD', async () => {
    const repo = join(dir(), 'main');
    const first = await initRepo(repo, { 'a.txt': 'a\n' });
    const linked = join(dir(), 'linked');
    await testGit(repo, ['worktree', 'add', '-q', linked, '-b', 'topic']);
    await writeTree(linked, { 'a.txt': 'topic\n' });
    const topic = await commitAll(linked, 'topic');
    await testGit(repo, ['merge', '-q', '--ff-only', 'topic']);
    await testGit(repo, ['branch', 'alt', first]);
    await testGit(repo, ['checkout', '-q', 'alt']);
    await writeTree(repo, { 'a.txt': 'alt\n' });
    await commitAll(repo, 'alt');
    await testGit(repo, ['checkout', '-q', 'main']);
    await testGit(linked, ['rebase', 'alt']).catch(() => '');
    expect(
      (await listWorktrees(repo)).find((entry) => entry.path === linked)?.branch
    ).toBeUndefined();
    await expect(deleteBranch(repo, 'topic', topic)).rejects.toMatchObject({
      code: 'branch-in-use',
      message: expect.stringContaining('a rebase of branch topic') as string,
    });
    expect(await resolveRevision(repo, 'refs/heads/topic')).toBe(topic);
    await testGit(linked, ['rebase', '--abort']);
    await testGit(linked, ['checkout', '-q', '--detach']);
    await deleteBranch(repo, 'topic', topic);
    expect(await resolveRevision(repo, 'refs/heads/topic')).toBeUndefined();

    await testGit(repo, ['branch', 'probe', first]);
    const probing = join(dir(), 'probing');
    await testGit(repo, ['worktree', 'add', '-q', probing, 'probe']);
    await testGit(probing, ['bisect', 'start']);
    await testGit(probing, ['checkout', '-q', '--detach']);
    await expect(deleteBranch(repo, 'probe', first)).rejects.toMatchObject({
      code: 'branch-in-use',
      message: expect.stringContaining('a bisect of branch probe') as string,
    });
  });

  it('names the paths staged against a commit, whatever the working tree says', async () => {
    const repo = dir();
    const base = await initRepo(repo, { 'a.txt': 'a\n', 'b.txt': 'b\n' });
    expect(await stagedAgainst(repo, base)).toEqual([]);
    await writeTree(repo, { 'a.txt': 'edited\n', 'c.txt': 'new\n' });
    expect(await stagedAgainst(repo, base)).toEqual([]);
    await testGit(repo, ['add', 'a.txt', 'c.txt']);
    // The working tree is put back; the index still holds the edit.
    await writeTree(repo, { 'a.txt': 'a\n' });
    expect((await stagedAgainst(repo, base)).sort()).toEqual(['a.txt', 'c.txt']);
    await testGit(repo, ['rm', '-q', '--cached', 'b.txt']);
    expect((await stagedAgainst(repo, base)).sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
  });
});
