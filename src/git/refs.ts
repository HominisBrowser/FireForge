// SPDX-License-Identifier: EUPL-1.2
/** Refs: moving them safely, listing them, and the recovery snapshots kept under them. */
import { randomId } from '../kernel/hash.js';
import { sleep } from '../kernel/time.js';
import { captureWorktree } from './capture.js';
import { commitTree } from './objects.js';
import { resolveRevision } from './repo.js';
import { git, gitFailure, gitResult } from './run.js';

/** Times a ref update is tried while another git process holds the ref's lock file. */
const LOCKED_ATTEMPTS = 20;

/** Whether git failed because another process held the lock file of the ref, or of the refs it packs. */
const refWasLocked = (stderr: string): boolean =>
  /Unable to create '[^']*\.lock': File exists/i.test(stderr);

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
 * @param options - `expect`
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

/** A ref that must hold a value for {@link updateRefs} to go through, and is not moved. */
export interface RefCheck {
  ref: string;
  /** The value it must hold (`null`: it must not exist). */
  expect: string | null;
}

/**
 * Moves several refs in one transaction, `git update-ref --stdin` with
 * `start`, the moves and checks, `prepare` and `commit`: either every ref
 * moves or none does, and a ref that holds something other than what a move
 * or a check expects stops the whole transaction. A writer that finds a
 * ref's lock file held by another git process waits for it and tries again.
 *
 * @param cwd - The repository
 * @param moves - The refs to move, each with the value it must hold
 * @param checks - Refs that must hold a value for the moves to happen
 * @returns False when an expectation did not hold and nothing changed
 */
export async function updateRefs(
  cwd: string,
  moves: readonly RefMove[],
  checks: readonly RefCheck[] = []
): Promise<boolean> {
  const sample = [
    ...moves.flatMap((move) => [move.value, move.expect]),
    ...checks.map((check) => check.expect),
  ].find((id): id is string => typeof id === 'string');
  const zero = '0'.repeat(sample?.length ?? 40);
  const lines = [
    'start',
    ...moves.map(({ ref, value, expect }) => {
      const old = expect === undefined ? '' : ` ${expect ?? zero}`;
      return value === null ? `delete ${ref}${old}` : `update ${ref} ${value}${old}`;
    }),
    ...checks.map(({ ref, expect }) => `verify ${ref} ${expect ?? zero}`),
    'prepare',
    'commit',
    '',
  ];
  const args = ['update-ref', '--stdin'];
  const expected: Array<[string, string | null]> = [
    ...moves.flatMap((move): Array<[string, string | null]> =>
      move.expect === undefined ? [] : [[move.ref, move.expect]]
    ),
    ...checks.map((check): [string, string | null] => [check.ref, check.expect]),
  ];
  for (let attempt = 1; ; attempt += 1) {
    const result = await gitResult(args, { cwd, input: lines.join('\n') });
    if (result.exitCode === 0) return true;
    if (refWasLocked(result.stderr) && attempt < LOCKED_ATTEMPTS) {
      await sleep(10 * attempt);
      continue;
    }
    for (const [ref, expect] of expected) {
      if ((await resolveRevision(cwd, ref)) !== (expect ?? undefined)) return false;
    }
    throw gitFailure(args, result, cwd);
  }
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

/** What {@link saveRecoverySnapshot} saves and keeps. */
export interface RecoveryOptions {
  /** What is about to happen, recorded in the ref name and commit message (`reset`). */
  label: string;
  /** Only these paths; default the whole working tree. */
  paths?: readonly string[];
  /** How many snapshots to keep, newest first. Default 20. */
  keep?: number;
}

/**
 * Saves the working tree's current state (tracked changes and untracked
 * files, not ignored ones) as a commit on HEAD under
 * `refs/fireforge/recovery/<time>-<label>`, before an operation that would
 * destroy it. Built in a private index, so the repository's index, HEAD and
 * branches do not move. Older snapshots beyond `keep` are deleted.
 *
 * @param cwd - The repository
 * @param options - See {@link RecoveryOptions}
 * @returns The snapshot, or undefined when the paths equal HEAD and there is nothing to lose
 */
export async function saveRecoverySnapshot(
  cwd: string,
  options: RecoveryOptions
): Promise<{ ref: string; commit: string } | undefined> {
  const head = await resolveRevision(cwd, 'HEAD', 'commit');
  const headTree = head === undefined ? undefined : await resolveRevision(cwd, head, 'tree');
  const tree = await captureWorktree(cwd, {
    base: headTree ?? null,
    ...(options.paths !== undefined && { paths: options.paths }),
  });
  if (tree === headTree) return undefined;
  const commit = await commitTree(cwd, tree, {
    message: `fireforge recovery snapshot before ${options.label}`,
    parents: head === undefined ? [] : [head],
  });
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').toLowerCase();
  const label = options.label.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  const ref = `${RECOVERY_REF_PREFIX}${stamp}-${label}-${randomId().slice(0, 8)}`;
  await updateRef(cwd, ref, commit, { expect: null });
  const snapshots = await listRefs(cwd, RECOVERY_REF_PREFIX);
  for (const stale of snapshots.slice(0, Math.max(0, snapshots.length - (options.keep ?? 20)))) {
    await updateRef(cwd, stale.ref, null);
  }
  return { ref, commit };
}
