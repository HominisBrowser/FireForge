// SPDX-License-Identifier: EUPL-1.2
/**
 * Files in a workspace's engine that nobody accounts for: they differ from
 * the pinned Firefox, and neither the checkout's source nor a component
 * deployment put them there, or one that these put there is gone or holds
 * something else. What the tests say about such an engine is not said about
 * any commit. Other files that git ignores do not count.
 */
import type { Workspace } from '../engine/workspace.js';
import { deployedDigests, unaccountedByDeployment } from '../furnace/deploy.js';
import { changedPaths } from '../git/diff.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import {
  type MaterializeTarget,
  readMaterialized,
  unaccountedByLedger,
} from '../source/materialize.js';

/** How many files a message names. */
const NAMED = 20;

/**
 * Which of the engine paths are neither what materialization wrote (its
 * ledger) nor what a component deployment wrote.
 *
 * @param target - The engine and where its records live
 * @param paths - Engine paths that differ from the pinned commit
 */
export async function unaccounted(
  target: MaterializeTarget,
  paths: readonly string[]
): Promise<string[]> {
  return unaccountedByDeployment(target, await unaccountedByLedger(target, paths));
}

/**
 * The files of a workspace's engine that nobody accounts for. Always none in
 * patch mode, where the project's changes are made in the engine itself.
 *
 * Every path the checkout or a component owns is looked at, also one the
 * pinned commit has the same: a file that was removed or set back to
 * Firefox's text is no difference. Where a component covers an owned file,
 * the engine must hold the component's.
 *
 * @param workspace - The workspace, with the checkout's files and components in it
 * @param tree - The engine's tree, captured since
 */
export async function foreignFiles(workspace: Workspace, tree: string): Promise<string[]> {
  if (workspace.project.mode !== 'source') return [];
  const written = await readMaterialized(workspace);
  const deployed = await deployedDigests(workspace).catch(() => new Map<string, string>());
  const rest = new Set([
    ...(await changedPaths(workspace.engineDir, written?.pristineCommit ?? 'HEAD', tree)),
    ...(written?.files.keys() ?? []),
    ...(written?.deleted ?? []),
  ]);
  for (const path of deployed.keys()) rest.delete(path);
  return [
    ...(await unaccountedByLedger(workspace, [...rest])),
    ...(await unaccountedByDeployment(workspace, [...deployed.keys()])),
  ].sort();
}

/**
 * {@link foreignFiles} for a sentence: their number and the first of them.
 *
 * @param workspace - The workspace they are in
 * @param files - The files, at least one
 */
export function describeForeign(workspace: Workspace, files: readonly string[]): string {
  return (
    `${files.length} file(s) in the engine of workspace "${workspace.name}" are not as the checkout and its components left them: ` +
    `${files.slice(0, NAMED).join(', ')}${files.length > NAMED ? ', ...' : ''}`
  );
}

/**
 * Refuses an engine with files nobody accounts for, for a run whose result
 * stands for a commit.
 *
 * @param workspace - The workspace
 * @param tree - The engine's tree
 * @throws `engine-foreign-files` (exit code 14)
 */
export async function refuseForeignFiles(workspace: Workspace, tree: string): Promise<void> {
  const files = await foreignFiles(workspace, tree);
  if (files.length === 0) return;
  throw new FireForgeError(
    'engine-foreign-files',
    `Not judged: ${describeForeign(workspace, files)}.`,
    {
      exitCode: ExitCode.INCONCLUSIVE,
      hint:
        `No commit gives this engine, so no result with it stands for one. Put what the project needs into its source, and undo the rest in ${workspace.engineDir}; ` +
        `"fireforge workspace repair ${workspace.name}" undoes all of it. "fireforge test" runs with such files in place.`,
    }
  );
}
