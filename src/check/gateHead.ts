// SPDX-License-Identifier: EUPL-1.2
/**
 * The commit a gate judges: the checked-out commit, and whether the working
 * tree equals it.
 *
 * FireForge runs git without the user's global configuration. A file that
 * only the user's own ignore file excludes (an editor's settings, say) would
 * then count as untracked here while `git status` calls the tree clean, so
 * cleanliness is judged with that one file read as well.
 */
import type { Workspace } from '../engine/workspace.js';
import { resolveRevision } from '../git/repo.js';
import { status, userExcludesFile } from '../git/status.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import type { Project } from '../project/project.js';
import { materializedFromCommit } from '../source/consumed.js';

/** The checked-out commit. */
export interface Head {
  /** The top directory of the repository's working tree. */
  repository: string;
  commit: string;
  tree: string;
}

/**
 * The project's checked-out commit.
 *
 * @param project - The project
 * @throws `gate-no-commit` (exit code 4)
 */
export async function headCommit(project: Project): Promise<Head> {
  const repository = project.checkout.worktree;
  const commit =
    repository === undefined ? undefined : await resolveRevision(repository, 'HEAD', 'commit');
  if (repository === undefined || commit === undefined) {
    throw new FireForgeError('gate-no-commit', 'The gate judges a commit, and there is none.', {
      exitCode: ExitCode.GIT_ERROR,
      hint: 'Commit the project to a git repository first.',
    });
  }
  const tree = await resolveRevision(repository, commit, 'tree');
  return { repository, commit, tree: tree ?? '' };
}

/**
 * The paths in which the working tree differs from HEAD, untracked files that
 * neither the repository nor the user's own ignore file excludes included.
 *
 * @param repository - The top directory of the working tree
 */
export async function dirtyPaths(repository: string): Promise<string[]> {
  const excludesFile = await userExcludesFile(repository);
  return (await status(repository, { excludesFile })).map((entry) => entry.path);
}

/**
 * The project's checked-out commit, refused unless the working tree equals it.
 *
 * @param project - The project
 * @throws `gate-no-commit` (exit code 4), `gate-dirty-tree` (exit code 1)
 */
export async function cleanHead(project: Project): Promise<Head> {
  const head = await headCommit(project);
  const dirty = await dirtyPaths(head.repository);
  if (dirty.length > 0) {
    const shown = dirty.slice(0, 20).join('\n  ');
    throw new FireForgeError(
      'gate-dirty-tree',
      `The gate judges a commit, and the working tree differs from it in ${dirty.length} path(s):\n  ${shown}` +
        (dirty.length > 20 ? `\n  and ${dirty.length - 20} more` : ''),
      { hint: 'Commit the changes, or remove or ignore the files, then run the gate again.' }
    );
  }
  return head;
}

/**
 * Refuses the result of a gate whose checkout moved while it ran, which makes
 * the result say nothing.
 *
 * @param project - The project
 * @param commit - The commit the gate started on
 * @throws `gate-tree-moved` (exit code 14)
 */
export async function requireUnmoved(project: Project, commit: string): Promise<void> {
  const now = await cleanHead(project).catch(() => undefined);
  if (now?.commit !== commit) {
    throw new FireForgeError(
      'gate-tree-moved',
      'The working tree or HEAD changed while the gate ran, so its result says nothing about the commit.',
      {
        exitCode: ExitCode.INCONCLUSIVE,
        hint: 'Run the gate again and leave the checkout alone.',
      }
    );
  }
}

/**
 * Refuses a workspace whose owned files are not the commit's. A source-mode
 * workspace is brought to the checkout's working tree; if the checkout was
 * switched to another commit and back while that happened, the checkout
 * looks unmoved and the engine holds the other commit's files. What the
 * materialization wrote is compared with the commit's own objects. A
 * patch-mode engine is not prepared from the checkout's files, and nothing
 * is compared.
 *
 * @param workspace - A workspace that was just prepared
 * @param commit - The commit the gate judges
 * @throws `gate-tree-moved` (exit code 14)
 */
export async function requireConsumed(workspace: Workspace, commit: string): Promise<void> {
  const { project } = workspace;
  if (project.mode !== 'source') return;
  const why = await materializedFromCommit(project, workspace, commit);
  if (why === undefined) return;
  throw new FireForgeError(
    'gate-tree-moved',
    `The workspace "${workspace.name}" was prepared while the checkout was not at the commit the gate judges: ${why}.`,
    {
      exitCode: ExitCode.INCONCLUSIVE,
      hint: 'Run the gate again and leave the checkout alone.',
    }
  );
}
