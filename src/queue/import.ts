// SPDX-License-Identifier: EUPL-1.2
/**
 * Applies a patch queue to a patch-mode project's `engine/` checkout so a
 * consumer of an exported patch repository can build and run Firefox.
 */
import { recoverInterrupted } from '../engine/pool.js';
import { saveRecoverySnapshot } from '../git/refs.js';
import { ExitCode } from '../kernel/errors.js';
import { transaction } from '../kernel/journal.js';
import type { PatchProject } from '../project/project.js';
import { DOES_NOT_APPLY_HINT, replay, sparseTree, statesIn, type TreeState } from './apply.js';
import {
  engineHead,
  engineJournal,
  engineStates,
  readApplied,
  recordApplied,
  sameState,
  writeStates,
} from './baseline.js';
import { pathsOf, queueError, readQueue } from './queue.js';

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
 * resulting files in one journaled transaction. The caller holds the engine
 * lock exclusively; what an interrupted command left in the engine is undone
 * first.
 */
export async function importQueue(
  project: PatchProject,
  options: ImportOptions = {}
): Promise<ImportResult> {
  // Before anything is read: a half-made change may not validate, or reads as an edit.
  await recoverInterrupted(project.paths.stateDir);
  const queue = await readQueue(project.paths.patches);
  const base = await engineHead(project);
  const engine = project.paths.engine;
  const applied = await readApplied(project, base);
  const queuePaths = pathsOf(queue.patches);
  const queueSet = new Set(queuePaths);
  const allPaths = [...new Set([...queuePaths, ...applied.keys()])].sort();

  const start = await sparseTree(engine, base, allPaths);
  const replayed = await replay(engine, start, queue.patches);
  const { failure } = replayed;
  if (failure !== undefined) {
    throw queueError(
      'patch-failed',
      `${failure.patch} does not apply cleanly to engine/: ${failure.message}`,
      DOES_NOT_APPLY_HINT,
      ExitCode.PATCH_ERROR
    );
  }

  const head = await statesIn(engine, start, allPaths);
  const target = await statesIn(engine, replayed.tree, allPaths);
  const current = await engineStates(engine, start, allPaths);
  const accounted = (path: string): boolean => {
    const state = current.get(path);
    return (
      sameState(state, head.get(path)) ||
      sameState(state, target.get(path)) ||
      (applied.has(path) && sameState(state, applied.get(path)))
    );
  };
  const unaccounted = new Set(allPaths.filter((path) => !accounted(path)));
  const clobbered = queuePaths.filter((path) => unaccounted.has(path));
  if (clobbered.length > 0) {
    if (options.force !== true) {
      throw queueError(
        'engine-unexported-edits',
        `engine/ has local edits in ${clobbered.length} queue file(s), such as ${clobbered[0] ?? ''}.`,
        'Pass --force to overwrite them (a recovery snapshot keeps them).',
        ExitCode.PATCH_ERROR
      );
    }
    await saveRecoverySnapshot(engine, 'import');
  }

  const next = new Map<string, TreeState | null>();
  for (const path of allPaths) {
    if (!queueSet.has(path) && unaccounted.has(path)) continue;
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
