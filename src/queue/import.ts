// SPDX-License-Identifier: EUPL-1.2
/**
 * Applies a patch queue to a patch-mode project's `engine/` checkout so a
 * consumer of an exported patch repository can build and run Firefox.
 */
import { saveRecoverySnapshot } from '../git/refs.js';
import { ExitCode } from '../kernel/errors.js';
import { transaction } from '../kernel/journal.js';
import type { PatchProject } from '../project/project.js';
import { replay, sparseTree, statesIn, type TreeState } from './apply.js';
import {
  engineHead,
  engineJournal,
  engineStates,
  readApplied,
  recordApplied,
  recoverInterrupted,
  sameState,
  unaccountedPaths,
  writeStates,
} from './baseline.js';
import { loadQueue, pathsOf, queueError } from './queue.js';

/** Options for {@link importQueue}. */
export interface ImportOptions {
  /** Overwrite edits in the queue's files that no patch accounts for, keeping a recovery snapshot. */
  force?: boolean;
}

/** One patch applied during {@link importQueue}. */
export interface ImportedPatch {
  readonly patch: string;
  readonly status: 'applied-clean';
  readonly replaced?: readonly string[];
}

/** What {@link importQueue} did. */
export interface ImportResult {
  readonly patches: readonly ImportedPatch[];
  /** Engine-relative paths whose working-tree content changed. */
  readonly written: readonly string[];
}

/**
 * Replays the project's patch queue onto `engine/` HEAD and writes the
 * resulting files in one journaled transaction.
 */
export async function importQueue(
  project: PatchProject,
  options: ImportOptions = {}
): Promise<ImportResult> {
  await recoverInterrupted(project);
  const queue = await loadQueue(project);
  const base = await engineHead(project);
  const engine = project.paths.engine;
  const applied = await readApplied(project, base);
  const queuePaths = pathsOf(queue.patches);
  const queueSet = new Set(queuePaths);
  const allPaths = [...new Set([...queuePaths, ...applied.keys()])].sort();

  const start = await sparseTree(engine, base, allPaths);
  const replayed = await replay(engine, start, queue.patches);
  const [failure] = replayed.failures;
  if (failure !== undefined) {
    throw queueError(
      'patch-failed',
      `${failure.patch} does not apply cleanly to engine/: ${failure.message}`,
      'Ensure engine/ matches the pinned Firefox version in fireforge.json, or re-export the patch queue from source mode.',
      ExitCode.PATCH_ERROR
    );
  }

  const head = await statesIn(engine, start, allPaths);
  const target = await statesIn(engine, replayed.tree, allPaths);
  const current = await engineStates(engine, start, allPaths);
  const unaccounted = unaccountedPaths(current, (path) => [
    head.get(path) ?? null,
    target.get(path) ?? null,
    ...(applied.has(path) ? [applied.get(path) ?? null] : []),
  ]);
  const clobbered = unaccounted.filter(
    (path) => queueSet.has(path) && !sameState(current.get(path), target.get(path))
  );
  if (clobbered.length > 0) {
    if (options.force !== true) {
      throw queueError(
        'engine-unexported-edits',
        `engine/ has local edits in ${clobbered.length} queue file(s), such as ${clobbered[0] ?? ''}.`,
        'Pass --force to overwrite them (a recovery snapshot keeps them).',
        ExitCode.PATCH_ERROR
      );
    }
    await saveRecoverySnapshot(engine, { label: 'import' });
  }

  const unaccountedSet = new Set(unaccounted);
  const next = new Map<string, TreeState | null>();
  for (const path of allPaths) {
    if (!queueSet.has(path) && unaccountedSet.has(path)) continue;
    next.set(path, target.get(path) ?? null);
  }

  let written: string[] = [];
  await transaction(engineJournal(project), 'the patch queue import', async (tx) => {
    written = await writeStates(tx, engine, next, current);
    await recordApplied(tx, project, { base, states: next, head });
  });

  return {
    patches: replayed.steps.map((step) => ({
      patch: step.patch,
      status: 'applied-clean',
      ...(step.replaced.length === 0 ? {} : { replaced: step.replaced }),
    })),
    written,
  };
}
