// SPDX-License-Identifier: EUPL-1.2
/**
 * Whether the files of a checkout are those of its commit.
 *
 * FireForge runs git without the user's global configuration. A file that
 * only the user's own ignore file excludes (an editor's settings, say) would
 * then count as untracked here while `git status` calls the tree clean, so
 * cleanliness is judged with that one file read as well.
 */
import { join } from 'node:path';

import { exists } from '../kernel/fs.js';
import { captureWorktree } from './capture.js';
import { changedPaths } from './diff.js';
import { emptyTree } from './objects.js';
import { resolveRevision } from './repo.js';
import { gitResult } from './run.js';
import { flaggedEntries, status, userExcludesFile } from './status.js';

/**
 * The files that differ from HEAD and whose edits git was told not to report.
 * A file that a sparse checkout leaves out is not edited: git marks it with
 * `skip-worktree`. Any other file that is missing is deleted.
 */
async function unreportedEdits(repository: string): Promise<string[]> {
  const there: string[] = [];
  const gone: string[] = [];
  const skipped: string[] = [];
  for (const entry of await flaggedEntries(repository)) {
    const absent = entry.skipped ? skipped : gone;
    ((await exists(join(repository, entry.path))) ? there : absent).push(entry.path);
  }
  let edited: string[] = [];
  if (there.length > 0) {
    const base =
      (await resolveRevision(repository, 'HEAD', 'tree')) ?? (await emptyTree(repository));
    edited = await changedPaths(
      repository,
      base,
      await captureWorktree(repository, { base, paths: there })
    );
  }
  if (skipped.length === 0) return [...edited, ...gone];
  const asked = ['config', '--type=bool', '--get', 'core.sparseCheckout'];
  const sparse = (await gitResult(asked, { cwd: repository })).stdout.toString('utf8').trim();
  return [...edited, ...gone, ...(sparse === 'true' ? [] : skipped)];
}

/**
 * The paths in which the working tree differs from HEAD, untracked files that
 * neither the repository nor the user's own ignore file excludes included. One
 * that `git status` does not show says why.
 *
 * @param repository - The top directory of the working tree
 * @param env - Where the user's ignore file is looked up (default this process)
 */
export async function dirtyPaths(
  repository: string,
  env?: Readonly<Record<string, string | undefined>>
): Promise<string[]> {
  const excludesFile = await userExcludesFile(repository, env);
  const shown = (await status(repository, { excludesFile })).map((entry) => entry.path);
  const unreported = (await unreportedEdits(repository)).filter((path) => !shown.includes(path));
  return [
    ...shown,
    ...unreported.map((path) => `${path} (git hides it: skip-worktree or assume-unchanged)`),
  ];
}
