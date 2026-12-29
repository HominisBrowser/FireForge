// SPDX-License-Identifier: EUPL-1.2
/**
 * Reds of a lane that do not come again. A browser test can go red once for a
 * reason that lies in the host or in its own timing, and to repeat a whole
 * lane is a long way to find that out. So the lane of a full gate that is red
 * in a few named test files and in nothing else runs each of them by itself,
 * {@link RUNS_ALONE} times, each time in a new browser and judged by the
 * lane's validator: only passes excuse the red. One more red makes it stand,
 * and so does a run that skipped the file.
 *
 * What the files' own reds do not account for is never excused: a crash, a
 * browser that did not end in order, an error the harness reports of its own,
 * a validator that rejected. A file that judges what the files before it left
 * behind says so in its manifest ({@link JUDGES_FOLDER}). By itself it would
 * pass whatever they leave, so it is run with its whole folder.
 *
 * Every excuse is recorded for all worktrees of the repository, and a file
 * excused {@link EXCUSES_PER_FILE} times in {@link EXCUSE_DAYS} days is not
 * excused again: by then it is the file that needs work.
 */
import { basename, join, posix } from 'node:path';

import type { Workspace } from '../engine/workspace.js';
import { createRefStore } from '../git/refStore.js';
import { toError } from '../kernel/errors.js';
import { ensureDir, readTextIfExists } from '../kernel/fs.js';
import { info } from '../kernel/log.js';
import { type Infer, s } from '../kernel/schema.js';
import { isInterrupt } from '../kernel/signals.js';
import { testTags } from '../mozbuild/testManifest.js';
import type { Project } from '../project/project.js';
import { findCrashMarkerLine } from '../test/classify.js';
import { Manifests, type TestPlan } from '../test/plan.js';
import { parseRecord } from '../test/rawLog.js';
import {
  type DispatchResult,
  type FileResult,
  type RunOptions,
  runTests,
  type TestRunResult,
} from '../test/run.js';
import { loadReader, type PeakLoad } from './hostLoad.js';

/** How often a red file is run by itself. */
const RUNS_ALONE = 3;
/** The most red files of one lane, and of all lanes of one gate, that are run again. */
const FILES_PER_LANE = 5;
const FILES_PER_GATE = 8;
/** How often a file is excused in how many days. */
const EXCUSES_PER_FILE = 3;
const EXCUSE_DAYS = 14;

/** The manifest tag of a test file that judges what the files of its folder before it left behind. */
const JUDGES_FOLDER = 'judges-folder';

/** Why the red files of a lane whose line names nothing but red tests do not run again. */
const NOT_FILES_ALONE =
  'no file runs again, since its log shows more than the reds of test files that finished';

/** What a raw log holds when nothing but tests ran: any other record is the harness's own finding. */
const ORDINARY_ACTIONS: ReadonlySet<unknown> = new Set(
  (
    'suite_start suite_end group_start group_end test_groups add_subsuite test_start test_status ' +
    'test_end process_start process_output process_exit shutdown log'
  ).split(' ')
);

const excuseSchema = s.object({
  /** When the file had passed the last of its runs (ISO). */
  at: s.string(),
  commit: s.string({ min: 1 }),
  lane: s.string({ min: 1 }),
  /** The first check of the file that failed in the lane. */
  check: s.string(),
  /** The highest load average of the host while the lane ran, and its CPUs. */
  load: s.number().optional(),
  cpus: s.number().optional(),
  /** How long each of its runs by itself took, all of them passes, in milliseconds. */
  passes: s.array(s.number({ min: 0 })),
  /** The output of the lane's red run. */
  log: s.string(),
});

const FLAKES_REF = 'refs/fireforge/flakes';

const excuses = createRefStore<Infer<typeof excuseSchema>>({
  ref: FLAKES_REF,
  field: 'flakes',
  version: 1,
  itemSchema: excuseSchema,
  maxPerKey: 20,
  maxKeys: 500,
  identity: ({ at, commit, lane }) => JSON.stringify([at, commit, lane]),
});

/** How many red files the lanes of one gate may still run again. */
export interface RerunBudget {
  left: number;
}

/**
 * The budget of a gate that takes over entries of an earlier run of its
 * commit: what was excused there counts.
 */
export function rerunBudget(reused: Iterable<{ flaky?: string[] | undefined }> = []): RerunBudget {
  const spent = [...reused].reduce((sum, entry) => sum + (entry.flaky?.length ?? 0), 0);
  return { left: Math.max(0, FILES_PER_GATE - spent) };
}

/** A lane of a full gate that ended red. */
export interface RedLane {
  project: Project;
  /** `lane:<id>`. */
  id: string;
  workspace: Workspace;
  plan: TestPlan;
  /** Its run, with what its validator said. */
  result: TestRunResult;
  /** The lane's output directory, which holds the output of the run as `output.log`. */
  artifacts: string;
  commit: string;
  peak: PeakLoad | undefined;
  budget: RerunBudget;
  /** Plans what runs again the way the lane runs it, writing into `output`, where the lane's validator judges it. */
  planFiles: (rerun: Rerun, output: string) => Promise<TestPlan>;
  /** Holds what the lane holds while its tests run. */
  hold: <T>(body: () => Promise<T>) => Promise<T>;
  options: RunOptions;
}

/** What is run again for one file: the file, or its folder. */
interface Rerun {
  test: string;
  paths: string[];
  /** The first check it failed; absent for a file that was green, but apart from the files it judges. */
  check?: string | undefined;
}

/** Why the red of a lane stands, and what its validator found in a run it rejected. */
interface Stands {
  why: string;
  findings?: string[] | undefined;
}

/** The files that were red, without those that only judge what these left. */
const redOnes = (reruns: readonly Rerun[]): string[] =>
  reruns.filter(({ check }) => check !== undefined).map(({ test }) => test);

/** Says that more files are red than may still run again; undefined when they are not. */
function tooMany(reruns: readonly Rerun[], budget: RerunBudget): string | undefined {
  const red = redOnes(reruns).length;
  const most = Math.min(FILES_PER_LANE, budget.left);
  return red > most ? `${red} red files, of which at most ${most} may run again` : undefined;
}

/** Whether a raw log tells of one suite of tests alone: every browser came and went with status 0, and nothing but a test went wrong. */
function endedInOrder(text: string): boolean {
  let suites = 0;
  let open = 0;
  for (const line of text.split('\n').filter((entry) => entry.trim() !== '')) {
    const record = parseRecord(line.trim());
    if (record === undefined || !ORDINARY_ACTIONS.has(record['action'])) return false;
    if (record['action'] === 'suite_start') suites += 1;
    if (record['action'] === 'process_start') open += 1;
    if (record['action'] === 'process_exit') {
      if (record['exitcode'] !== 0) return false;
      open -= 1;
    }
    // An error a unit test threw is written at this level by the script that runs it.
    const error = record['level'] === 'ERROR' || record['level'] === 'CRITICAL';
    if (error && record['source'] !== 'xpcshell/head.js') return false;
  }
  // The harness's count is of its last suite only.
  return suites === 1 && open === 0;
}

/**
 * How many unexpected results the harness counts for a red file: its failed
 * checks, and its own end when that is unexpected. A thrown error of a unit
 * test is a red the raw log reader adds; the harness counts the end alone.
 */
const countedReds = (file: FileResult): number =>
  file.failures.filter(({ status }) => status !== 'ERROR').length +
  (file.status === file.expected ? 0 : 1);

/** The red files of an invocation that is red in nothing else, or undefined. */
async function namedReds(dispatch: DispatchResult): Promise<FileResult[] | undefined> {
  const { verdict } = dispatch;
  if (verdict.kind !== 'test-failures' || verdict.incomplete !== undefined) return undefined;
  const red = dispatch.files.filter((file) => file.unexpected);
  if (red.length === 0 || red.some((file) => !file.planned || !file.finished)) return undefined;
  if (verdict.unexpected !== red.reduce((sum, file) => sum + countedReds(file), 0)) {
    return undefined;
  }
  const raw = await readTextIfExists(dispatch.rawLog);
  return raw !== undefined && endedInOrder(raw) ? red : undefined;
}

/** The first check a red file failed, or how the file itself ended. */
function firstCheck({ failures: [first], status = '', message }: FileResult): string {
  const [what, said] = first === undefined ? [status, message] : [first.assertion, first.message];
  return `${what}${said === undefined ? '' : `: ${said}`}`.slice(0, 500);
}

/** The files a second browser started although the browser before it had begun their folder. */
function filesOfCutFolders(dispatches: readonly DispatchResult[]): string[] {
  return dispatches.flatMap((dispatch, index) => {
    if (dispatch.rest === undefined) return [];
    const begun = new Set(
      (dispatches[index - 1]?.files ?? []).map((file) => posix.dirname(file.test))
    );
    return dispatch.paths.filter((path) => begun.has(posix.dirname(path)));
  });
}

/** What would have to pass for the lane's red to be excused, or undefined for a red no rerun excuses. */
async function whatToRerun({ workspace, plan, result }: RedLane): Promise<Rerun[] | undefined> {
  if (result.reason !== 'test-failures' || (result.validateExit ?? 0) !== 0) return undefined;
  const checks = new Map<string, string>();
  for (const dispatch of result.dispatches.filter(({ verdict }) => verdict.kind !== 'pass')) {
    const red = await namedReds(dispatch);
    if (red === undefined) return undefined;
    for (const file of red) checks.set(file.test, checks.get(file.test) ?? firstCheck(file));
  }
  for (const log of result.chunks?.map((chunk) => chunk.log) ?? [result.log]) {
    const text = await readTextIfExists(log);
    if (text === undefined || findCrashMarkerLine(text) !== undefined) return undefined;
  }
  const browserTests = plan.tests
    .filter(({ suite }) => suite === 'mochitest')
    .map(({ path }) => path);
  const manifests = new Manifests(workspace.engineDir);
  const reruns: Rerun[] = [];
  for (const test of new Set([...checks.keys(), ...filesOfCutFolders(result.dispatches)])) {
    const check = checks.get(test);
    let judges = false;
    if (browserTests.includes(test)) {
      const listing = await manifests.listing(test);
      // Without its manifest, nothing says whether the file judges others.
      if (listing.length === 0) return undefined;
      judges = listing.some(({ path, text }) => testTags(path, text, test).includes(JUDGES_FOLDER));
    }
    if (judges) {
      const folder = browserTests.filter((path) => posix.dirname(path) === posix.dirname(test));
      reruns.push({ test, paths: folder, check });
    } else if (check !== undefined) {
      reruns.push({ test, paths: [test], check });
    }
  }
  return reruns;
}

/** Says which red file has more than `most` recent excuses on record; undefined when none has. */
async function wornOut(
  repository: string,
  reruns: readonly Rerun[],
  most: number
): Promise<string | undefined> {
  const { entries, unreadable, foreign, malformed } = await excuses.read(repository);
  if (foreign) throw new Error('another version of FireForge wrote it');
  if (malformed) {
    throw new Error(
      `${FLAKES_REF} holds no record of excused files; "git update-ref -d ${FLAKES_REF}" removes it`
    );
  }
  const since = new Date(Date.now() - EXCUSE_DAYS * 86_400_000).toISOString();
  const worn = reruns.find(({ test, check }) => {
    if (check === undefined) return false;
    const recent = (entries[test] ?? []).filter((excuse) => excuse.at >= since).length;
    return recent + (unreadable.get(test)?.length ?? 0) > most;
  });
  return worn === undefined
    ? undefined
    : `${worn.test} was excused ${EXCUSES_PER_FILE} times in ${EXCUSE_DAYS} days`;
}

/** Runs one file by itself until it has passed often enough: how long the passes took, or why its red stands. */
async function passesAlone(
  { id, workspace, artifacts, planFiles, options, result }: RedLane,
  rerun: Rerun,
  place: number
): Promise<number[] | Stands> {
  const { test, paths, check } = rerun;
  const was = (what: string): Stands => ({ why: `${test} was ${what} when it ran again` });
  const passes: number[] = [];
  for (let run = 1; run <= RUNS_ALONE; run += 1) {
    const alone = paths.length === 1 ? 'by itself' : `with its folder of ${paths.length} files`;
    const why = check === undefined ? 'ran apart from the files before it' : 'was red';
    info(`Gate: ${id}: running ${test}, which ${why}, ${alone} (${run} of ${RUNS_ALONE}).`);
    const output = join(artifacts, 'reruns', `${place}-${basename(test)}`, String(run));
    await ensureDir(output);
    const started = Date.now();
    const again = await runTests(workspace, await planFiles(rerun, output), {
      ...options,
      toTheLastFile: false,
      knownEngineTree: result.tree,
      // Its passes excuse a red; a test that was red on this engine is no baseline of a control.
      unrecorded: true,
      keepLog: join(output, 'output.log'),
    });
    // A run passes with a skipped file in it, and one that skips the file says nothing of its red.
    const file = again.dispatches.flatMap(({ files }) => files).find((ran) => ran.test === test);
    if (file?.skipped) return was('skipped');
    if (again.reason === 'validate') {
      return { ...was('rejected by the validator'), findings: again.validateFindings };
    }
    if (!again.pass || file?.finished !== true) return was('red');
    passes.push(Date.now() - started);
  }
  return passes;
}

/** Runs the files, and records the excuse when every one passed; says why the red stands otherwise. */
async function rerunAll(lane: RedLane, reruns: readonly Rerun[]): Promise<Stands | undefined> {
  const { project, id, artifacts, commit, peak, budget } = lane;
  const repository = project.checkout.worktree ?? project.root;
  const worn = await wornOut(repository, reruns, EXCUSES_PER_FILE - 1);
  if (worn !== undefined) return { why: worn };
  // Other lanes may have run files again while this one waited for its hold of the host.
  const many = tooMany(reruns, budget);
  if (many !== undefined) return { why: many };
  budget.left -= redOnes(reruns).length;
  const passes = new Map<string, number[]>();
  for (const [index, rerun] of reruns.entries()) {
    const passed = await passesAlone(lane, rerun, index + 1);
    if (!Array.isArray(passed)) return passed;
    passes.set(rerun.test, passed);
  }
  const { load = 0, cpus } = loadReader.sample() ?? {};
  const excused = {
    at: new Date().toISOString(),
    commit,
    lane: id,
    ...(cpus === undefined ? {} : { load: Math.max(load, peak?.load ?? 0), cpus }),
    log: join(artifacts, 'output.log'),
  };
  const added: Record<string, Infer<typeof excuseSchema>[]> = {};
  for (const { test, check } of reruns) {
    if (check !== undefined) added[test] = [{ ...excused, check, passes: passes.get(test) ?? [] }];
  }
  if (!(await excuses.merge(repository, added))) {
    return { why: 'the record of excused files could not be written' };
  }
  // Another lane, of this gate or of one in another worktree, may have taken the last excuse meanwhile.
  const spent = await wornOut(repository, reruns, EXCUSES_PER_FILE);
  return spent === undefined ? undefined : { why: spent };
}

/**
 * Runs the red files of a lane by themselves and says whether their red is
 * excused. Nothing is run when the lane is red in anything but a few named
 * files, or when one of them has used up its excuses.
 *
 * @returns The files when their red is excused, what the lane's line says of them, and what its
 *   validator found when it rejected one of their runs
 */
export async function excuseReds(
  lane: RedLane
): Promise<{ flaky?: string[]; note: string; findings?: string[] | undefined }> {
  const { budget, peak, result } = lane;
  const reruns = await whatToRerun(lane);
  if (reruns === undefined) {
    // Any other reason, or a red validator, is in the lane's line already.
    const testsAlone = result.reason === 'test-failures' && (result.validateExit ?? 0) === 0;
    return { note: testsAlone ? `; ${NOT_FILES_ALONE}` : '' };
  }
  const many = tooMany(reruns, budget);
  if (many !== undefined) return { note: `; ${many}` };
  let stands: Stands | undefined;
  try {
    stands = await lane.hold(() => rerunAll(lane, reruns));
  } catch (error: unknown) {
    if (isInterrupt(error)) throw error;
    stands = { why: `its red files could not be run again: ${toError(error).message}` };
  }
  if (stands !== undefined) {
    return { note: `; the red stands: ${stands.why}`, findings: stands.findings };
  }
  const flaky = redOnes(reruns);
  const busy = peak === undefined ? '' : ` at load ${peak.load.toFixed(1)}`;
  return {
    flaky,
    note: `, flaky: ${flaky.join(', ')} (red once${busy}, then green ${RUNS_ALONE} times by itself)`,
  };
}
