// SPDX-License-Identifier: EUPL-1.2
/** What must be true of a workspace's engine before a harness reads it: a build that matches, and every planned test installed. */
import { ensureBuiltTree } from '../engine/build.js';
import { ensureTestManifests } from '../engine/installManifests.js';
import type { BuildKind } from '../engine/staleness.js';
import type { Workspace } from '../engine/workspace.js';
import { info } from '../kernel/log.js';
import { type InTurn, inTurns } from '../kernel/turns.js';
import type { TestPlan } from './plan.js';

/**
 * What the runs of this process do in one engine. A gate runs several beside
 * each other in one workspace: they prepare one at a time, and a preparation
 * that changes the object directory (a build, a new test backend) first waits
 * until no harness of another run reads it.
 */
interface EngineUse {
  preparing: InTurn;
  /** One promise per run from the end of its preparation, settled when its last harness has ended. */
  harnesses: Set<Promise<void>>;
}

const engineUses = new Map<string, EngineUse>();

/**
 * Prepares the engine for a run, in this process's turn for it, and counts
 * the run among those whose harnesses read the engine.
 *
 * @param workspace - The workspace
 * @param plan - The tests that will run
 * @param options - As `RunOptions` in `run.ts` describes them
 * @returns The build that ran, what the run calls once its last harness has
 *   ended, and the engine's tree as its build was judged, when it was: an edit
 *   made after that is an engine that moved
 */
export async function prepareEngine(
  workspace: Workspace,
  plan: Pick<TestPlan, 'dispatches'>,
  options: {
    build?: boolean;
    waitMs?: number | undefined;
    buildVerified?: boolean;
    knownEngineTree?: string | undefined;
  }
): Promise<{ built: BuildKind | undefined; ended: () => void; tree: string | undefined }> {
  // A test copy was made from a prepared engine, and only its own run reads it.
  if (workspace.copy !== undefined) {
    return { built: undefined, ended: () => undefined, tree: workspace.copy.tree };
  }
  const use = engineUses.get(workspace.engineDir) ?? { preparing: inTurns(), harnesses: new Set() };
  engineUses.set(workspace.engineDir, use);
  const idle = async (what: string): Promise<void> => {
    if (use.harnesses.size === 0) return;
    info(
      `Waiting for the other test runs of this workspace to end their harnesses: ${what} changes what they read.`
    );
    await Promise.all(use.harnesses);
  };
  return use.preparing(async () => {
    const engine =
      options.buildVerified === true
        ? undefined
        : await ensureBuiltTree(workspace, {
            build: options.build,
            waitMs: options.waitMs,
            tree: options.knownEngineTree,
            idle: () => idle('a build'),
          });
    const paths = plan.dispatches
      .filter((entry) => entry.suite !== 'generic')
      .flatMap((entry) => entry.paths);
    await ensureTestManifests(workspace, paths, () => idle('a new test backend'));
    let ended: () => void = () => undefined;
    const harnesses = new Promise<void>((settle) => {
      ended = settle;
    });
    use.harnesses.add(harnesses);
    return {
      built: engine?.built,
      tree: engine?.tree ?? options.knownEngineTree,
      ended: () => {
        use.harnesses.delete(harnesses);
        ended();
      },
    };
  });
}
