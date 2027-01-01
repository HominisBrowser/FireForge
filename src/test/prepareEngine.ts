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
  /** Called when the run whose turn it is begins to wait for those harnesses. */
  refusals: Set<() => void>;
  /** Whether it waits for them now. */
  waiting: boolean;
}

/** What {@link prepareEngine} did. */
interface PreparedEngine {
  built: BuildKind | undefined;
  ended: () => void;
  tree: string | undefined;
}

const engineUses = new Map<string, EngineUse>();

/**
 * Prepares the engine for a run, in this process's turn for it, and counts
 * the run among those whose harnesses read the engine.
 *
 * @param workspace - The workspace
 * @param plan - The tests that will run
 * @param options - As `RunOptions` in `run.ts` describes them; `helps` for a run that already holds a
 *   browser in a workspace other than its own. It never waits there for the harnesses of another run,
 *   which may themselves wait for that browser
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
    helps?: boolean;
  }
): Promise<PreparedEngine> {
  // A test copy was made from a prepared engine, and only its own run reads it.
  if (workspace.copy !== undefined) {
    return { built: undefined, ended: () => undefined, tree: workspace.copy.tree };
  }
  const use = engineUses.get(workspace.engineDir) ?? {
    preparing: inTurns(),
    harnesses: new Set(),
    refusals: new Set(),
    waiting: false,
  };
  engineUses.set(workspace.engineDir, use);
  const idle = async (what: string): Promise<void> => {
    if (use.harnesses.size === 0) return;
    if (options.helps === true) throw new Error(`${what} has to wait for the runs at work there`);
    info(
      `Waiting for the other test runs of this workspace to end their harnesses: ${what} changes what they read.`
    );
    use.waiting = true;
    for (const refuse of use.refusals) refuse();
    try {
      await Promise.all(use.harnesses);
    } finally {
      use.waiting = false;
    }
  };
  const prepare = async (): Promise<PreparedEngine> => {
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
  };
  if (options.helps !== true) return use.preparing(prepare);
  return new Promise((resolve, reject) => {
    let refused = false;
    const refuse = (): void => {
      refused = true;
      use.refusals.delete(refuse);
      reject(new Error('another run waits there for the harnesses at work'));
    };
    if (use.waiting) {
      refuse();
      return;
    }
    use.refusals.add(refuse);
    void use
      .preparing(async () => {
        use.refusals.delete(refuse);
        if (!refused) resolve(await prepare());
      })
      .catch(reject);
  });
}
