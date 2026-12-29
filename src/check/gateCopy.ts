// SPDX-License-Identifier: EUPL-1.2
/**
 * The lanes of a gate that run from a test copy of its build (`test/testCopy.ts`), so that the gate
 * gives its workspace back before they have ended. One copy, made right after the build, serves all
 * of them. Everything else stays in the workspace: native tests, headed lanes, a lane whose
 * validator may judge the engine or the build, smoke starts.
 *
 * Both places work side by side, but for the quiet entries, which measure a host at rest: those of
 * the workspace wait for the other lanes of the copy, and those of the copy for everything in the
 * workspace.
 */
import { toError } from '../kernel/errors.js';
import { info, logWhole, verbose } from '../kernel/log.js';
import { isInterrupt } from '../kernel/signals.js';
import { formatDuration } from '../kernel/time.js';
import { readTestDurations } from '../test/durations.js';
import type { TestPlan } from '../test/plan.js';
import { prepareEngine } from '../test/prepareEngine.js';
import { COPY_WORTH_MS, expectedMs, makeTestCopy, type TestCopy } from '../test/testCopy.js';
import type { Declared, RunContext } from './gateEntries.js';
import { type QueueRun, runQueue } from './gateQueue.js';
import type { GateEntry } from './record.js';

/** What the run a queue is part of says of itself, and what it may do with its workspace. */
type CopyingRun = Pick<RunContext, 'source' | 'afterCheck'> & {
  /** Gives the workspace back for good, as `withWorkspace` hands it out. */
  release: () => Promise<boolean>;
  /** Where an entry writes its output. */
  outputOf: (entry: Declared) => string;
};

/** Makes the copy, holding the tests of every plan; undefined when none can be made, for a reason said here. */
async function makeLaneCopy(
  { workspace, waitMs, reference }: QueueRun,
  plans: readonly TestPlan[]
): Promise<TestCopy | undefined> {
  try {
    const all = { dispatches: plans.flatMap((plan) => plan.dispatches) };
    const engine = { build: false, waitMs, knownEngineTree: reference };
    (await prepareEngine(workspace, all, engine)).ended();
  } catch (error: unknown) {
    if (isInterrupt(error)) throw error;
    info(
      `Gate: no test copy could be made (${toError(error).message}); the lanes run in workspace "${workspace.name}" itself.`
    );
    return undefined;
  }
  return makeTestCopy(workspace, plans, { tree: reference, command: 'gate' });
}

/**
 * Plans the lanes, and makes a copy for those that can run from one. A
 * feedback run gets one only when these should take long enough to be worth it.
 *
 * @returns Every entry in the order given, a planned lane to be run as planned in either place;
 *   the plans of the lanes that can run from a copy, by ID; and the copy, when one was made
 */
async function copyForLanes(
  lanes: readonly Declared[],
  queue: QueueRun,
  { source, outputOf }: CopyingRun
): Promise<{ planned: Declared[]; movable: Map<string, TestPlan>; copy: TestCopy | undefined }> {
  const { project, workspace, browserSlots, durations } = queue;
  const planned: Declared[] = [];
  const movable = new Map<string, TestPlan>();
  let expected = 0;
  const files = await readTestDurations(project);
  for (const entry of lanes) {
    // A lane that cannot be planned says so itself when it runs.
    const made = await entry
      .fromCopy?.(workspace, outputOf(entry), browserSlots)
      .catch(() => undefined);
    if (made === undefined) {
      planned.push(entry);
      continue;
    }
    const { plan, run, refusal } = made;
    // How many browsers it takes was planned with it: nothing is planned in the copy.
    const browsers = (): Promise<number> => Promise.resolve(plan.chunks?.length ?? 1);
    planned.push({ ...entry, run, ...(entry.browsers === undefined ? {} : { browsers }) });
    if (refusal === undefined) {
      movable.set(entry.id, plan);
      expected += durations?.get(entry.id) ?? expectedMs(plan, files, { browserSlots });
    } else {
      verbose(`Gate: ${entry.id} runs in workspace "${workspace.name}" itself: ${refusal}.`);
    }
  }
  let copy: TestCopy | undefined;
  if (source === 'feedback' && expected < COPY_WORTH_MS) {
    verbose(`Gate: the lanes should take ${formatDuration(expected)}, too short for a test copy.`);
  } else if (movable.size > 0) {
    copy = await makeLaneCopy(queue, [...movable.values()]);
  }
  if (copy !== undefined) {
    info(`Gate: from a copy of the build run ${[...movable.keys()].join(', ')}.`);
  }
  return { planned, movable, copy };
}

/**
 * Runs the lanes that can from a copy of the build, and the others and the
 * smoke starts beside them in the workspace. The workspace is given back once
 * the check has ended and nothing of the run needs it, and the copy is removed
 * at the end. Without a copy the lanes run in the workspace.
 *
 * @param owed - The lanes, stress runs and native tests, and the smoke starts that follow them as `last`
 * @param queue - How entries run; its workspace is the gate's own
 * @param run - See {@link CopyingRun}
 * @returns The entries that ran, by ID: without a copy none of `last`
 * @throws The interrupt that ended an entry; `engine-moved` when the engine changed while it was copied
 */
export async function runWithCopy(
  owed: { lanes: readonly Declared[]; last: readonly Declared[] },
  queue: QueueRun,
  run: CopyingRun
): Promise<Map<string, GateEntry>> {
  const { project, workspace } = queue;
  if ((project.config.gate?.laneWorkers ?? 1) > 1) return runQueue(owed.lanes, queue);
  const { planned, movable, copy } = await copyForLanes(owed.lanes, queue, run);
  if (copy === undefined) return runQueue(planned, queue);
  const lanes = planned.filter(({ id }) => movable.has(id));
  let go!: () => void;
  /**
   * Fulfilled once the first lane that stays has a browser, unless a native test comes before it.
   * Browsers get the slots of the host in the order they ask: behind those of the copy, that lane
   * would keep the workspace held.
   */
  const served = new Promise<void>((resolve) => {
    go = resolve;
  });
  const staying = planned
    .filter(({ id }) => !movable.has(id))
    .map((entry) => ({
      ...entry,
      run: (context: RunContext, artifacts: string) => {
        if (entry.fromCopy === undefined) go();
        return entry.run({ ...context, onBrowser: go }, artifacts).finally(go);
      },
    }));
  let calm!: () => void;
  /** Fulfilled once only quiet lanes of the copy are left. */
  const copyCalm = new Promise<void>((resolve) => {
    calm = resolve;
  });
  const inWorkspace = (async () => {
    const beforeQuiet = async (): Promise<void> => {
      go();
      await Promise.race([copyCalm, inCopy]);
    };
    const ended = await runQueue(staying, { ...queue, beforeQuiet }).finally(go);
    for (const entry of owed.last) {
      await run.afterCheck?.(entry.id);
      ended.set(entry.id, await logWhole(() => queue.run(entry, workspace)));
    }
    // The check reads the engine.
    await run.afterCheck?.(`workspace "${workspace.name}"`);
    if (await run.release()) info(`Gate: workspace "${workspace.name}" is free again.`);
    return ended;
  })();
  const beforeQuiet = async (): Promise<void> => {
    calm();
    await inWorkspace;
  };
  const alone = staying.length + owed.last.length === 0;
  const inCopy = served.then(() =>
    runQueue(lanes, {
      ...queue,
      workspace: copy.workspace,
      ...(alone ? {} : { beforeQuiet }),
    })
  );
  // Both end before the failure of either is thrown: nothing runs from the copy once it is gone.
  const places = await Promise.allSettled([inCopy, inWorkspace]);
  await copy.remove();
  const all = new Map<string, GateEntry>();
  for (const place of places) {
    if (place.status === 'rejected') throw place.reason;
    for (const [id, entry] of place.value) all.set(id, entry);
  }
  return all;
}
