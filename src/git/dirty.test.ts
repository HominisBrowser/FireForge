// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { git as testGit } from '../testing/git.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { dirtyPaths } from './dirty.js';
import { initRepository } from './repo.js';

const dir = useTempDir();

describe('dirtyPaths', () => {
  it('judges a flagged file before the first commit', async () => {
    const repo = dir();
    await initRepository(repo);
    await writeTree(repo, { 'a.txt': 'a\n' });
    await testGit(repo, ['add', 'a.txt']);
    await testGit(repo, ['update-index', '--assume-unchanged', 'a.txt']);
    expect(await dirtyPaths(repo)).toEqual(['a.txt']);
  });
});
