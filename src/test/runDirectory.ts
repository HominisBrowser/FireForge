// SPDX-License-Identifier: EUPL-1.2
/** Where a test run keeps its output: its directory under the workspace state, and the log written there. */
import { join } from 'node:path';

import { readHostConfig } from '../engine/hostLocks.js';
import { interruptedBuild, readBuildBaseline } from '../engine/staleness.js';
import type { Workspace } from '../engine/workspace.js';
import { captureWorktree } from '../git/capture.js';
import { changedPaths } from '../git/diff.js';
import { toError } from '../kernel/errors.js';
import { appendText, ensureDir, listDir, pathInfo, remove, writeFile } from '../kernel/fs.js';
import { hash, randomId } from '../kernel/hash.js';
import { warn } from '../kernel/log.js';
import { isProcessAlive } from '../kernel/process/identity.js';
import { HOUR_MS, removable } from '../kernel/retention.js';
import { s } from '../kernel/schema.js';
import { defineStateSection, readStateIfReadable, updateState } from '../project/state.js';
import { isRunLive, reapLeftovers } from './host.js';
import { pruneOverlays } from './overlay.js';
import type { TestPlan } from './plan.js';

/** The engine tree a run in the workspace tests: what the engine holds, or what a test copy was made from. */
export async function engineTree(workspace: Workspace): Promise<string> {
  return workspace.copy?.tree ?? (await captureWorktree(workspace.engineDir));
}

/** Reaps leftovers/overlays (unless skipped) and returns the clean starting engine tree hash. */
export async function prepareHostAndTree(
  workspace: Workspace,
  options: { skipLeftovers?: boolean; knownEngineTree?: string | undefined }
): Promise<{ reaped: number; tree: string }> {
  let reaped = 0;
  if (options.skipLeftovers !== true) {
    reaped = await reapLeftovers({ engineDir: workspace.engineDir, objDir: workspace.objDir });
    await pruneOverlays(workspace);
  }
  return { reaped, tree: options.knownEngineTree ?? (await engineTree(workspace)) };
}

/** Detects whether the engine tree moved during a test run. */
export async function detectEngineMove(
  workspace: Workspace,
  tree: string
): Promise<string[] | undefined> {
  const after = await engineTree(workspace);
  return after === tree ? undefined : changedPaths(workspace.engineDir, tree, after);
}

/** The process a run directory is named after. */
const RUN_OWNER = /^\d{8}T\d{6}-(\d+)-/;

/** Whether the run a directory belongs to is still at work, in this process or in another. */
function isAtWork(name: string): boolean {
  const pid = Number(RUN_OWNER.exec(name)?.[1] ?? process.pid);
  return pid === process.pid ? isRunLive(name) : isProcessAlive(pid);
}

/**
 * The run's directory under the workspace state, after pruning older runs.
 * Runs from test copies share the one of their checkout, so its name says
 * whose it is and none goes while its run is at work.
 */
export async function openRunDirectory(workspace: Workspace): Promise<{ dir: string; id: string }> {
  const root = join(workspace.stateDir, 'test-runs');
  const id = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')}-${process.pid}-${randomId().slice(0, 8)}`;
  const { keepTestRuns, keepRunsHours } = await readHostConfig(workspace.project.host);
  const previous = await Promise.all(
    (await listDir(root))
      .filter((entry) => entry.kind === 'directory' && !isAtWork(entry.name))
      .map(async (entry) => ({
        name: entry.name,
        mtimeMs: (await pathInfo(join(root, entry.name)))?.mtimeMs,
      }))
  );
  // The run about to start counts as one of the kept.
  for (const old of removable(previous, keepTestRuns - 1, keepRunsHours * HOUR_MS, Date.now())) {
    await remove(join(root, old.name)).catch(() => undefined);
  }
  const dir = join(root, id);
  await ensureDir(dir);
  return { dir, id };
}

/** A run's log being written: lines in, and a close that waits for the last write. */
export interface LogSink {
  line: (line: string) => void;
  close: () => Promise<void>;
}

/**
 * Appends lines to a file in arrival order, one write per burst. The file is
 * a copy for a person to read, so a write that fails does not fail the run:
 * it is reported once, and nothing further is written to a file that would
 * have a hole in it.
 */
export function logSink(path: string): LogSink {
  let buffer = '';
  let failed = false;
  let writing: Promise<void> = Promise.resolve();
  const write = (text: string, first: boolean): void => {
    writing = writing
      .then(() => {
        if (failed) return undefined;
        return first ? writeFile(path, text, { durable: false }) : appendText(path, text);
      })
      .catch((error: unknown) => {
        failed = true;
        warn(`The run's output is incomplete in ${path}: ${toError(error).message}`);
      });
  };
  write('', true);
  const flush = (): void => {
    const text = buffer;
    buffer = '';
    if (text !== '') write(text, false);
  };
  return {
    line(line) {
      if (buffer === '') queueMicrotask(flush);
      buffer += `${line}\n`;
    },
    async close() {
      flush();
      await writing;
    },
  };
}

/** Writes `unstarted.txt` when any planned test files never started, returning its path. */
export async function writeUnstartedList(
  dir: string,
  unstarted: readonly string[]
): Promise<string | undefined> {
  const unique = [...new Set(unstarted)];
  if (unique.length === 0) return undefined;
  const file = join(dir, 'unstarted.txt');
  return writeFile(file, `${unique.join('\n')}\n`).then(
    () => file,
    () => undefined
  );
}

/** Strips `undefined` keys from a shallow object so optional fields stay absent. */
export function compactFields<T extends Record<string, unknown>>(
  obj: T
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: { [K in keyof T]?: Exclude<T[K], undefined> } = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key as keyof T] = value as Exclude<T[keyof T], undefined>;
  }
  return out;
}

/**
 * Everything of a plan that decides how its tests run: the invocations, the
 * window, the repetitions and their order, the further mach arguments, the
 * harness environment and the validator. Where the artifacts go is left out.
 * Two plans with the same key prove the same thing.
 */
export function planKey(plan: TestPlan): string {
  return hash(
    JSON.stringify({
      dispatches: plan.dispatches,
      headed: plan.headed,
      repeat: plan.repeat,
      shuffle: plan.shuffle ?? null,
      machArgs: plan.machArgs ?? [],
      throttle: plan.throttle === true,
      profileFiles: plan.profileFiles ?? [],
      env: Object.entries(plan.env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      validate: plan.validate ?? null,
      // Absent for a plan that is not split.
      chunks: plan.chunks?.map((chunk) => ({
        dispatches: chunk.dispatches.length,
        env: Object.entries(chunk.env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        validate: chunk.validate ?? null,
      })),
    })
  );
}

/** The workspace's last green run: what it tested and how, on which engine tree and build. */
const lastGreenSection = defineStateSection(
  'test',
  s.object({
    lastGreen: s
      .object({
        tree: s.string({ min: 1 }),
        build: s.string({ min: 1 }),
        tests: s.array(s.string()),
        /** {@link planKey} of the run. */
        plan: s.string().optional(),
      })
      .optional(),
  }),
  'fireforge test'
);

/** The build a run tests: the time the workspace's last build was recorded. */
export async function buildIdentity(workspace: Workspace): Promise<string> {
  if (workspace.copy !== undefined) return workspace.copy.build;
  // A build that did not end successfully leaves output no recorded build speaks for.
  if ((await interruptedBuild(workspace)) !== undefined) return 'interrupted';
  return (await readBuildBaseline(workspace))?.builtAt ?? 'unbuilt';
}

/**
 * Whether the workspace recorded a green run of exactly these tests, run
 * exactly this way, on the engine tree and build it has now. A plan with
 * profile files never has one: their contents can change in place.
 *
 * @param workspace - The workspace
 * @param plan - The tests
 * @param tree - The engine's tree, when the caller captured it just before and
 *   nothing that can change the engine has run since; captured here otherwise
 */
export async function isRecordedGreen(
  workspace: Workspace,
  plan: TestPlan,
  tree?: string
): Promise<boolean> {
  if ((plan.profileFiles ?? []).length > 0) return false;
  // A record this FireForge cannot read is no record: the tests run.
  const recorded = (await readStateIfReadable(workspace, lastGreenSection))?.lastGreen;
  if (
    recorded === undefined ||
    recorded.plan !== planKey(plan) ||
    recorded.tests.length !== plan.tests.length ||
    plan.tests.some((test, index) => recorded.tests[index] !== test.path)
  ) {
    return false;
  }
  return (
    recorded.build === (await buildIdentity(workspace)) &&
    recorded.tree === (tree ?? (await engineTree(workspace)))
  );
}

/** Records a passed run as the workspace's last green, when every dispatch passed at its first launch and no file was skipped. */
export async function recordGreen(
  workspace: Workspace,
  plan: TestPlan,
  tree: string,
  dispatches: readonly { attempts: number; files: readonly { skipped?: true }[] }[]
): Promise<void> {
  if (dispatches.some((entry) => entry.attempts > 1 || entry.files.some((file) => file.skipped))) {
    return;
  }
  const tests = plan.tests.map((test) => test.path);
  const build = await buildIdentity(workspace);
  await updateState(
    workspace,
    lastGreenSection,
    () => ({ lastGreen: { tree, build, tests, plan: planKey(plan) } }),
    { replaceUnreadable: true }
  );
}
