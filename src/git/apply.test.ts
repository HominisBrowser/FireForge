// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { initRepo } from '../testing/git.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { apply, mergeFile, parseConflicts } from './apply.js';
import { captureWorktree } from './capture.js';
import { diffTrees } from './diff.js';
import { listTree } from './objects.js';
import { resolveRevision } from './repo.js';
import { reset, status } from './status.js';

const dir = useTempDir();
const ORIGINAL = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n') + '\n';

/** A repository at ORIGINAL plus the patch that changes line 6, and the tree it leads to. */
async function patched(): Promise<{ repo: string; patch: Buffer }> {
  const repo = dir();
  await initRepo(repo, { 'f.txt': ORIGINAL, 'other.txt': 'o\n' });
  await writeTree(repo, { 'f.txt': ORIGINAL.replace('line 6\n', 'line six\n') });
  const patch = await diffTrees(repo, 'HEAD', await captureWorktree(repo));
  await reset(repo);
  return { repo, patch };
}

describe('apply', () => {
  it('applies to a tree in a private index and returns the result, touching nothing', async () => {
    const { repo, patch } = await patched();
    const result = await apply(repo, patch, 'HEAD');
    const entries = await listTree(repo, result.tree ?? '');
    expect(entries.map((entry) => entry.path)).toEqual(['f.txt', 'other.txt']);
    expect(entries[0]?.oid).not.toBe(await resolveRevision(repo, 'HEAD:f.txt'));
    expect(await status(repo)).toEqual([]);
  });

  it('names the failed file and line when the context drifted', async () => {
    const { repo, patch } = await patched();
    await writeTree(repo, { 'f.txt': ORIGINAL.replace('line 4\n', 'line FOUR\n') });
    const drifted = await apply(repo, patch, await captureWorktree(repo));
    expect(drifted.tree).toBeUndefined();
    expect(drifted.conflicts).toEqual([
      { path: 'f.txt', reason: 'patch failed', line: 3 },
      { path: 'f.txt', reason: 'patch does not apply' },
    ]);
  });

  it('reports a patch git cannot read as not applied', async () => {
    const { repo } = await patched();
    const result = await apply(
      repo,
      'diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,5 +1,5 @@\n-x\n',
      'HEAD'
    );
    expect(result.tree).toBeUndefined();
    expect(result.stderr).toMatch(/corrupt patch/);
    expect((await apply(repo, '', 'HEAD')).tree).toBe(await resolveRevision(repo, 'HEAD', 'tree'));
  });

  it('reads the conflicts git prints', () => {
    expect(
      parseConflicts(
        [
          'error: patch failed: browser/a.js:12',
          'error: browser/a.js: patch does not apply',
          'error: browser/new.js: already exists in index',
          'error: gone.js: does not exist in index',
          'Rejected hunk #1.',
        ].join('\n')
      )
    ).toEqual([
      { path: 'browser/a.js', reason: 'patch failed', line: 12 },
      { path: 'browser/a.js', reason: 'patch does not apply' },
      { path: 'browser/new.js', reason: 'already exists in index' },
      { path: 'gone.js', reason: 'does not exist in index' },
    ]);
  });
});

describe('mergeFile', () => {
  it('merges independent changes and marks conflicting ones', async () => {
    const repo = dir();
    await initRepo(repo);
    const base = Buffer.from('a\nb\nc\nd\ne\n');
    const labels = { ours: 'source', base: 'old pin', theirs: 'new pin' };
    const clean = await mergeFile(
      repo,
      {
        base,
        ours: Buffer.from('A\nb\nc\nd\ne\n'),
        theirs: Buffer.from('a\nb\nc\nd\nE\n'),
      },
      labels
    );
    expect(clean).toEqual({ content: Buffer.from('A\nb\nc\nd\nE\n'), conflicts: 0 });
    const conflicted = await mergeFile(
      repo,
      { base, ours: Buffer.from('a\nX\nc\nd\ne\n'), theirs: Buffer.from('a\nY\nc\nd\ne\n') },
      labels
    );
    expect(conflicted.conflicts).toBe(1);
    expect(conflicted.content.toString()).toBe(
      'a\n<<<<<<< source\nX\n=======\nY\n>>>>>>> new pin\nc\nd\ne\n'
    );
  });
});
