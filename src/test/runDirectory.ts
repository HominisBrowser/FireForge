// SPDX-License-Identifier: EUPL-1.2
/** Where a test run keeps its output: its directory under the workspace state, and the log written there. */
import { join } from 'node:path';

import { usageError } from '../cli/command.js';
import { readHostConfig } from '../engine/hostLocks.js';
import { interruptedBuild, readBuildBaseline } from '../engine/staleness.js';
import type { Workspace } from '../engine/workspace.js';
import { captureWorktree } from '../git/capture.js';
import { toError } from '../kernel/errors.js';
import {
  appendText,
  copyFile,
  ensureDir,
  pathInfo,
  readTextIfExists,
  writeFile,
} from '../kernel/fs.js';
import { hash, randomId } from '../kernel/hash.js';
import { warn } from '../kernel/log.js';
import { isProcessAlive } from '../kernel/process/identity.js';
import { loginSession } from '../kernel/process/loginSession.js';
import { HOUR_MS, pruneDirectories } from '../kernel/retention.js';
import { s } from '../kernel/schema.js';
import type { HostPaths } from '../project/project.js';
import { defineStateSection, readStateIfReadable, updateState } from '../project/state.js';
import { isRunLive, reapLeftovers } from './host.js';
import { pruneOverlays } from './overlay.js';
import { plannedBrowsers, type TestPlan } from './plan.js';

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

/** Copies the output of a run to where its caller keeps it; a copy that fails is a warning. */
export async function keepLog(log: string, destination: string | undefined): Promise<void> {
  if (destination === undefined) return;
  await copyFile(log, destination).catch((error: unknown) => {
    warn(`Could not keep the run's output at ${destination}: ${toError(error).message}`);
  });
}

/** The process a run directory is named after. */
const RUN_OWNER = /^\d{8}T\d{6}-(\d+)-/;

/** Whether the run a directory belongs to is still at work, in this process or in another. */
function isAtWork(name: string): boolean {
  const pid = Number(RUN_OWNER.exec(name)?.[1] ?? process.pid);
  return pid === process.pid ? isRunLive(name) : isProcessAlive(pid);
}

/**
 * A directory of its own below `root` for the output of a run that starts,
 * after pruning older ones. Runs of several processes may share `root`, so a
 * directory's name says whose it is and none goes while its run is at work.
 */
export async function openRunBelow(
  root: string,
  host: HostPaths
): Promise<{ dir: string; id: string }> {
  const id = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')}-${process.pid}-${randomId().slice(0, 8)}`;
  const { keepTestRuns, keepRunsHours } = await readHostConfig(host);
  // The run about to start counts as one of the kept.
  await pruneDirectories(
    root,
    keepTestRuns - 1,
    keepRunsHours * HOUR_MS,
    (name) => !isAtWork(name)
  );
  const dir = join(root, id);
  await ensureDir(dir);
  return { dir, id };
}

/** The run's directory under the workspace state, which runs from test copies share with their checkout. */
export const openRunDirectory = (workspace: Workspace): Promise<{ dir: string; id: string }> =>
  openRunBelow(join(workspace.stateDir, 'test-runs'), workspace.project.host);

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

const UNSTARTED_LIST = 'unstarted.txt';

/** Writes `unstarted.txt` when any planned test files never started, returning its path. */
export async function writeUnstartedList(
  dir: string,
  unstarted: readonly string[]
): Promise<string | undefined> {
  const unique = [...new Set(unstarted)];
  if (unique.length === 0) return undefined;
  const file = join(dir, UNSTARTED_LIST);
  return writeFile(file, `${unique.join('\n')}\n`).then(
    () => file,
    (error: unknown) => {
      warn(`Could not list the tests that never started in ${file}: ${toError(error).message}`);
      return undefined;
    }
  );
}

/**
 * Reads the test files {@link writeUnstartedList} left.
 *
 * @param path - The list, or the run directory that holds it
 * @throws `invalid-argument` when there is no list or it names no file
 */
export async function readUnstartedList(path: string): Promise<string[]> {
  const file = (await pathInfo(path))?.kind === 'directory' ? join(path, UNSTARTED_LIST) : path;
  const text = await readTextIfExists(file);
  if (text === undefined) {
    throw usageError(
      `No unstarted test list found at ${file}.`,
      'Pass the unstarted.txt path or run directory printed by a previous incomplete run.'
    );
  }
  const paths = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  if (paths.length === 0) throw usageError(`${file} lists no unstarted test files.`);
  return paths;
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
 * harness environment and the validator. A test can ask whether it has an
 * upload directory, and coverage changes what it runs, so that there is one
 * counts; where it lies is left out.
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
      uploads: plan.uploadDir !== undefined,
      coverage: plan.coverageDir !== undefined,
      // Absent when every chunk has a browser at once, which the chunks below say.
      browsers:
        plan.chunks === undefined || plannedBrowsers(plan) === plan.chunks.length
          ? undefined
          : plannedBrowsers(plan),
      // Absent for a plan that is not split.
      chunks: plan.chunks?.map((chunk) => ({
        dispatches: chunk.dispatches.length,
        env: Object.entries(chunk.env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        validate: chunk.validate ?? null,
        uploads: chunk.uploadDir !== undefined,
      })),
    })
  );
}

/** The most green runs a workspace keeps. */
const KEPT_GREENS = 200;

/**
 * The green runs of the engine tree and the build a workspace tested last,
 * oldest first: commands that share a workspace each find their own again.
 */
const greensSection = defineStateSection(
  'test',
  s.object({
    greens: s
      .object({
        tree: s.string({ min: 1 }),
        build: s.string({ min: 1 }),
        runs: s.array(
          s.object({
            tests: s.array(s.string()),
            /** {@link planKey} of the run. */
            plan: s.string(),
            /** The kind of login session it ran in. */
            session: s.string({ min: 1 }),
          })
        ),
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
 * exactly this way, in a login session of this kind, on the engine tree and
 * build it has now. A plan with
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
  const recorded = (await readStateIfReadable(workspace, greensSection))?.greens;
  if (recorded === undefined) return false;
  const key = planKey(plan);
  const session = await loginSession();
  const known = recorded.runs.some(
    ({ tests, plan: made, session: ranIn }) =>
      made === key &&
      ranIn === session &&
      tests.length === plan.tests.length &&
      plan.tests.every((test, index) => tests[index] === test.path)
  );
  return (
    known &&
    recorded.build === (await buildIdentity(workspace)) &&
    recorded.tree === (tree ?? (await engineTree(workspace)))
  );
}

/** What a run found, as far as the greens of its workspace go. */
export interface RunOutcome {
  plan: TestPlan;
  /** The engine tree it ran on. */
  tree: string;
  dispatches: readonly { attempts: number; files: readonly { skipped?: true }[] }[];
  /** Why it is not a pass. */
  reason: string | undefined;
}

/**
 * Keeps in the greens of the workspaces a run took place in what it found: a
 * pass is added, and a red ends the greens of its tests. A run that judged
 * nothing changes none. Neither does one with profile files, whose result may
 * be theirs, nor one in a test copy, whose workspace may be another command's
 * by now.
 */
export async function keepGreens(
  workspaces: Iterable<Workspace>,
  outcome: RunOutcome
): Promise<void> {
  const { reason, plan } = outcome;
  if (reason === 'inconclusive' || reason === 'server-startup') return;
  if ((plan.profileFiles ?? []).length > 0) return;
  const keep = reason === undefined ? recordGreen : forgetGreens;
  for (const workspace of workspaces) {
    if (workspace.copy === undefined) await keep(workspace, outcome);
  }
}

/**
 * Records a passed run as a green of the workspace, when every dispatch
 * passed at its first launch and no file was skipped. The greens of another
 * engine tree or build go: they speak for nothing the workspace holds.
 */
async function recordGreen(
  workspace: Workspace,
  { plan, tree, dispatches }: RunOutcome
): Promise<void> {
  if (dispatches.some((entry) => entry.attempts > 1 || entry.files.some((file) => file.skipped))) {
    return;
  }
  const tests = plan.tests.map((test) => test.path);
  const key = planKey(plan);
  const session = await loginSession();
  if (session === undefined) return;
  const build = await buildIdentity(workspace);
  await updateState(
    workspace,
    greensSection,
    (state) => {
      const kept = state?.greens;
      const same = kept?.tree === tree && kept.build === build ? kept.runs : [];
      const others = same.filter((entry) => entry.plan !== key || entry.session !== session);
      const runs = [...others, { tests, plan: key, session }].slice(-KEPT_GREENS);
      return { greens: { tree, build, runs } };
    },
    { replaceUnreadable: true }
  );
}

/**
 * Forgets the greens that hold a test of a run that was red on the same
 * engine tree: a test that passes and fails there is no baseline. A red in
 * another kind of login session says nothing of them.
 */
async function forgetGreens(workspace: Workspace, { plan, tree }: RunOutcome): Promise<void> {
  const red = new Set(plan.tests.map((test) => test.path));
  const session = await loginSession();
  const touches = (green: { tests: string[]; session: string }): boolean =>
    (session === undefined || green.session === session) &&
    green.tests.some((test) => red.has(test));
  const kept = (await readStateIfReadable(workspace, greensSection))?.greens;
  if (kept?.tree !== tree || !kept.runs.some(touches)) return;
  await updateState(
    workspace,
    greensSection,
    (state) =>
      state?.greens?.tree === tree
        ? {
            greens: { ...state.greens, runs: state.greens.runs.filter((run) => !touches(run)) },
          }
        : state,
    { replaceUnreadable: true }
  );
}
