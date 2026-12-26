// SPDX-License-Identifier: EUPL-1.2
/**
 * `git apply` and `git merge-file` as primitives. The policy around them
 * belongs to the caller; this file runs one attempt and reports what git said.
 */
import { join } from 'node:path';

import { makeTempDir, remove, writeFile } from '../kernel/fs.js';
import { git, gitFailure, gitResult, withPrivateIndex } from './run.js';

/** A file git could not patch. */
export interface ApplyConflict {
  path: string;
  /** Git's reason (`patch does not apply`, `already exists in index`). */
  reason: string;
  /** The line a failed hunk was expected at, when git names it. */
  line?: number;
}

/** What one `git apply` did. */
export interface ApplyResult {
  /** The resulting tree, when the patch applied. */
  tree?: string;
  conflicts: ApplyConflict[];
  stderr: string;
}

const FAILURE_REASON =
  /^error: (.+?): (already exists in index|does not exist in index|does not match index|No such file or directory|patch does not apply|wrong type|has type .+)$/;
/** Messages for input that is not a patch git can read: an answer about the patch, not a git failure. */
const UNREADABLE_PATCH =
  /corrupt patch|patch fragment without header|garbage|unrecognized input|No valid patches/;

/**
 * Reads the files git names in `git apply`'s stderr.
 *
 * @param stderr - What git printed
 */
export function parseConflicts(stderr: string): ApplyConflict[] {
  const conflicts: ApplyConflict[] = [];
  for (const line of stderr.split('\n')) {
    const failed = /^error: patch failed: (.+):(\d+)$/.exec(line);
    const reason = FAILURE_REASON.exec(line);
    if (failed)
      conflicts.push({ path: failed[1] ?? '', reason: 'patch failed', line: Number(failed[2]) });
    else if (reason) conflicts.push({ path: reason[1] ?? '', reason: reason[2] ?? '' });
  }
  return conflicts;
}

/**
 * Applies a patch to a tree, in a private index: nothing in the repository's
 * own index or working tree moves. Not applying is a result (no `tree`, with
 * the files git named); only a failure to run git at all throws.
 *
 * @param cwd - The repository
 * @param patch - The patch bytes
 * @param tree - The tree-ish to apply to
 */
export async function apply(
  cwd: string,
  patch: Uint8Array | string,
  tree: string
): Promise<ApplyResult> {
  return withPrivateIndex(cwd, tree, async (index) => {
    const args = ['apply', '--allow-empty', '--whitespace=nowarn', '--cached', '-'];
    const { exitCode, stderr, stdout } = await gitResult(args, { cwd, index, input: patch });
    if (exitCode >= 128 && !UNREADABLE_PATCH.test(stderr)) {
      throw gitFailure(args, { exitCode, stderr, stdout }, cwd);
    }
    const applied = exitCode === 0 ? (await git(['write-tree'], { cwd, index })).trim() : undefined;
    return {
      ...(applied === undefined ? {} : { tree: applied }),
      conflicts: parseConflicts(stderr),
      stderr,
    };
  });
}

/** The three versions {@link mergeFile} merges. */
export interface MergeInput {
  base: Uint8Array;
  ours: Uint8Array;
  theirs: Uint8Array;
}

/**
 * Three-way merges file content (`git merge-file`). Conflicts are marked in
 * the result with the given labels.
 *
 * @param cwd - The repository whose configuration applies
 * @param input - The common ancestor and the two sides
 * @param labels - Names for the conflict markers
 * @returns The merged bytes and how many conflicts they hold
 */
export async function mergeFile(
  cwd: string,
  input: MergeInput,
  labels: { ours: string; base: string; theirs: string }
): Promise<{ content: Buffer; conflicts: number }> {
  const directory = await makeTempDir('fireforge-merge-');
  try {
    const files = {
      ours: join(directory, 'ours'),
      base: join(directory, 'base'),
      theirs: join(directory, 'theirs'),
    };
    for (const side of ['ours', 'base', 'theirs'] as const) {
      await writeFile(files[side], input[side], { durable: false });
    }
    const args = [
      'merge-file',
      '-p',
      '-L',
      labels.ours,
      '-L',
      labels.base,
      '-L',
      labels.theirs,
      files.ours,
      files.base,
      files.theirs,
    ];
    const result = await gitResult(args, { cwd });
    // The exit code is the number of conflicts (at most 127); above that, an error.
    if (result.exitCode > 127) throw gitFailure(args, result, cwd);
    return { content: result.stdout, conflicts: result.exitCode };
  } finally {
    await remove(directory);
  }
}
