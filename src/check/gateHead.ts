// SPDX-License-Identifier: EUPL-1.2
/**
 * The commit a gate judges: the checked-out commit, and whether the working
 * tree equals it.
 */
import type { Workspace } from '../engine/workspace.js';
import { deploymentStatus } from '../furnace/deploy.js';
import { dirtyPaths } from '../git/dirty.js';
import { resolveRevision } from '../git/repo.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { furnaceWorkspace } from '../mode/workspace.js';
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

/** Paths of a changed working tree a message names before it counts the rest. */
const NAMED_PATHS = 5;

/** The error for a checkout that is not at the commit a gate judges. */
const treeMoved = (message: string): FireForgeError =>
  new FireForgeError('gate-tree-moved', message, {
    exitCode: ExitCode.INCONCLUSIVE,
    hint: 'Run the gate again and leave the checkout alone.',
  });

/**
 * Whether an error says that a checkout moved, and not that git could not be asked.
 *
 * @param error - What {@link requireUnmoved} or {@link requireConsumed} threw
 */
export const isTreeMoved = (error: unknown): boolean =>
  error instanceof FireForgeError && error.code === 'gate-tree-moved';

/**
 * Refuses the result of a gate whose checkout moved while it ran, which makes
 * the result say nothing.
 *
 * @param project - The project
 * @param commit - The commit the gate started on
 * @throws `gate-tree-moved` (exit code 14) naming where HEAD is now or what
 *   changed; what git throws when it cannot say
 */
export async function requireUnmoved(project: Project, commit: string): Promise<void> {
  const now = await headCommit(project);
  const dirty = now.commit === commit ? await dirtyPaths(now.repository) : [];
  if (now.commit === commit && dirty.length === 0) return;
  const rest = dirty.length - NAMED_PATHS;
  const what =
    now.commit === commit
      ? `${dirty.slice(0, NAMED_PATHS).join(', ')}${rest > 0 ? ` and ${rest} more` : ''} differ${dirty.length === 1 ? 's' : ''} from ${commit.slice(0, 12)}`
      : `HEAD is at ${now.commit.slice(0, 12)}, not ${commit.slice(0, 12)}`;
  throw treeMoved(
    `The working tree or HEAD changed during the run, so its result says nothing about the commit: ${what}.`
  );
}

/**
 * Refuses a workspace whose owned files are not the commit's. A source-mode
 * workspace is brought to the checkout's working tree; if the checkout was
 * switched to another commit and back while that happened, the checkout
 * looks unmoved and the engine holds the other commit's files. What the
 * materialization wrote is compared with the commit's own objects, and the
 * components it deployed with the checkout's, which is back at the commit. A
 * patch-mode engine is not prepared from the checkout's files, and nothing
 * is compared.
 *
 * @param workspace - A workspace that was just prepared
 * @param commit - The commit the gate judges, which the checkout is at
 * @throws `gate-tree-moved` (exit code 14)
 */
export async function requireConsumed(workspace: Workspace, commit: string): Promise<void> {
  const { project } = workspace;
  if (project.mode !== 'source') return;
  const why =
    (await materializedFromCommit(project, workspace, commit)) ??
    (await componentsBehind(project, workspace));
  if (why === undefined) return;
  throw treeMoved(
    `The workspace "${workspace.name}" was prepared while the checkout was not at ${commit.slice(0, 12)}: ${why}.`
  );
}

/** What the components a workspace holds differ from the checkout's in, or undefined when they are the same. */
async function componentsBehind(
  project: Project,
  workspace: Workspace
): Promise<string | undefined> {
  const { current, components } = await deploymentStatus(project, furnaceWorkspace(workspace));
  if (current) return undefined;
  const behind = components.filter((component) => component.status !== 'current');
  const rest = behind.length - NAMED_PATHS;
  const named = behind.slice(0, NAMED_PATHS).map((component) => component.name);
  return behind.length === 0
    ? 'its components are not the deployed ones of the checkout'
    : `its component(s) ${named.join(', ')}${rest > 0 ? ` and ${rest} more` : ''} are not the checkout's`;
}
