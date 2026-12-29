// SPDX-License-Identifier: EUPL-1.2
/** Refs: moving them safely, listing them, and the recovery snapshots kept under them. */
import { randomId } from '../kernel/hash.js';
import { captureWorktree } from './capture.js';
import { commitTree } from './objects.js';
import { REF_TRANSACTION, refTransaction, resolveRevision } from './repo.js';
import { git, gitFailure } from './run.js';

/** What git says of a ref that does not hold what the transaction expects of it. */
const EXPECTATION_FAILED =
  /cannot lock ref '[^']*': (?:is at \S+ but expected|reference already exists|reference is missing but expected|unable to resolve reference '[^']*'$)/m;

/**
 * Points a ref at an object, or deletes it. With `expect`, the change is a
 * compare-and-swap: it happens only if the ref still holds `expect` (`null`:
 * only if the ref does not exist yet), so two writers cannot both win. A
 * writer that finds the ref's lock file held by another git process waits for
 * it and tries again, so the loser of a race reads the winner's value and not
 * the one from before it.
 *
 * @param cwd - The repository
 * @param ref - The full ref name (`refs/fireforge/verified`)
 * @param value - The object id, or null to delete the ref
 * @returns False when `expect` did not hold and nothing changed
 */
export async function updateRef(
  cwd: string,
  ref: string,
  value: string | null,
  options: { expect?: string | null } = {}
): Promise<boolean> {
  return updateRefs(cwd, [{ ref, value, ...options }]);
}

/** One ref moved by {@link updateRefs}. */
export interface RefMove {
  /** The full ref name. */
  ref: string;
  /** The object id the ref is set to, or null to delete it. */
  value: string | null;
  /** The value the ref must hold for the move to happen (`null`: it must not exist). */
  expect?: string | null;
}

/**
 * Moves several refs in one transaction ({@link refTransaction}): either every
 * ref moves or none does, and a ref that holds something other than what its
 * move expects stops all of them.
 *
 * @param cwd - The repository
 * @param moves - The refs to move, each with the value it must hold
 * @returns False when an expectation did not hold and nothing changed
 */
export async function updateRefs(cwd: string, moves: readonly RefMove[]): Promise<boolean> {
  const result = await refTransaction(
    cwd,
    moves.map(({ ref, value, expect }) => {
      // Git reads an empty old value as "does not exist", whatever the length of the repository's ids.
      const old = expect === undefined ? '' : ` ${expect ?? '""'}`;
      return value === null ? `delete ${ref}${old}` : `update ${ref} ${value}${old}`;
    })
  );
  if (result.exitCode === 0) return true;
  if (EXPECTATION_FAILED.test(result.stderr)) return false;
  throw gitFailure(REF_TRANSACTION, result, cwd);
}

/**
 * The refs under a prefix with the objects they point at, sorted by name.
 *
 * @param cwd - The repository
 * @param prefix - A ref prefix (`refs/fireforge/recovery/`)
 */
export async function listRefs(
  cwd: string,
  prefix: string
): Promise<Array<{ ref: string; oid: string }>> {
  const output = await git(['for-each-ref', '--format=%(objectname) %(refname)', '--', prefix], {
    cwd,
  });
  return output
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      const space = line.indexOf(' ');
      return { oid: line.slice(0, space), ref: line.slice(space + 1) };
    })
    .sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

/** Where recovery snapshots live. */
export const RECOVERY_REF_PREFIX = 'refs/fireforge/recovery/';

/** How many recovery snapshots a repository keeps, newest first. */
const RECOVERY_SNAPSHOTS = 20;

/**
 * Saves the working tree's current state (tracked changes and untracked
 * files, not ignored ones) as a commit on HEAD under
 * `refs/fireforge/recovery/<time>-<label>`, before an operation that would
 * destroy it. Built in a private index, so the repository's index, HEAD and
 * branches do not move. Only the twenty newest snapshots are kept.
 *
 * @param cwd - The repository
 * @param operation - What is about to happen, recorded in the ref name and commit message (`reset`)
 * @returns The snapshot, or undefined when the working tree equals HEAD and there is nothing to lose
 */
export async function saveRecoverySnapshot(
  cwd: string,
  operation: string
): Promise<{ ref: string; commit: string } | undefined> {
  const head = await resolveRevision(cwd, 'HEAD', 'commit');
  const headTree = head === undefined ? undefined : await resolveRevision(cwd, head, 'tree');
  const tree = await captureWorktree(cwd, { base: headTree ?? null });
  if (tree === headTree) return undefined;
  const commit = await commitTree(cwd, tree, {
    message: `fireforge recovery snapshot before ${operation}`,
    parents: head === undefined ? [] : [head],
  });
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').toLowerCase();
  const label = operation.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  const ref = `${RECOVERY_REF_PREFIX}${stamp}-${label}-${randomId().slice(0, 8)}`;
  await updateRef(cwd, ref, commit, { expect: null });
  const snapshots = await listRefs(cwd, RECOVERY_REF_PREFIX);
  for (const stale of snapshots.slice(0, Math.max(0, snapshots.length - RECOVERY_SNAPSHOTS))) {
    await updateRef(cwd, stale.ref, null);
  }
  return { ref, commit };
}
