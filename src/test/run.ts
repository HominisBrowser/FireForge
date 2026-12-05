// SPDX-License-Identifier: EUPL-1.2
/**
 * Running a test plan in a workspace and judging it.
 *
 * Before anything runs: the build must match the engine (or is built, with
 * `build`), a planned test the object directory does not know yet is
 * installed, leftovers of earlier runs of this workspace are terminated, and
 * the run takes the ports its browsers bind, so that no other FireForge run
 * on the host uses the same ones. A headed run holds the host's display lock.
 *
 * Each dispatch is one mach invocation with a raw log of its own. Its
 * verdict comes from {@link judgeDispatch}; a recognized harness failure
 * before any test started is retried a bounded number of times, because it
 * says nothing about the tests. Every line of output goes to the run's log under the workspace
 * state, which keeps the latest runs.
 *
 * The run is judged as a whole: every dispatch of every repetition must
 * pass, the engine must not have changed under the harness and every
 * browser must have started (otherwise the result is inconclusive), and a
 * validator, when given, must accept what the harness produced.
 */
import { join, resolve } from 'node:path';

import {
  type BuildKind,
  ensureBuilt,
  interruptedBuild,
  readBuildBaseline,
  runMach,
  testsUnknownToBuild,
  withDisplay,
  type Workspace,
} from '../engine/index.js';
import { captureWorktree, changedPaths } from '../git/index.js';
import { toError } from '../kernel/errors.js';
import {
  appendText,
  copyFile,
  ensureDir,
  listDir,
  readTextIfExists,
  remove,
  writeFile,
} from '../kernel/fs.js';
import { hash, randomId } from '../kernel/hash.js';
import { info, warn } from '../kernel/log.js';
import { run } from '../kernel/process/index.js';
import { s } from '../kernel/schema.js';
import type { InTurn } from '../kernel/turns.js';
import { defineStateSection, readStateIfReadable, updateState } from '../project/index.js';
import {
  createMarkerTracker,
  type HarnessVerdict,
  isSilentSegfault,
  judgeDispatch,
  type StartMarkers,
  testsStarted,
} from './classify.js';
import {
  ENGINE_MARKER,
  harnessFallsBack,
  openRunPorts,
  reapLeftovers,
  RUN_MARKER,
  type RunPorts,
  sweepRun,
} from './host.js';
import { type PlannedDispatch, refusal, shuffled, type Suite, type TestPlan } from './plan.js';
import { type AssertionFailure, type RawTestLog, readRawTestLog, type TaskTime } from './rawLog.js';
import { appPathArguments, repairStaleInstallLink, withProfileDir } from './xpcshell.js';

/** Retries of a dispatch the harness itself failed. */
const HARNESS_RETRIES = 2;
/** Runs whose logs a workspace keeps. */
const KEPT_RUNS = 10;

/** Why a run is not a pass, most structural first. */
export type FailureReason =
  'inconclusive' | 'crash' | 'server-startup' | 'no-tests' | 'test-failures' | 'validate';

const REASON_ORDER: readonly FailureReason[] = [
  'inconclusive',
  'crash',
  'server-startup',
  'no-tests',
  'test-failures',
  'validate',
];

/**
 * What one dispatch gives a run: a failure reason, or `harness-startup` when
 * its browser could not start, which is no result at all.
 */
export type DispatchReason = FailureReason | 'harness-startup';

/** A browser that could not start for the harness, once its retries were spent. */
export interface HarnessStartup {
  /** The output line that says so. */
  line: string;
  /** The port the line names, else the Marionette port the run held. */
  port?: number;
  /** How many times the dispatch was started. */
  attempts: number;
}

/** One test file in one dispatch. */
export interface FileResult {
  test: string;
  /** The repetition, from 1. */
  run: number;
  /** The dispatch within the repetition, from 1. */
  dispatch: number;
  /** False for a record the harness wrote about something not requested, such as `automation.py`. */
  planned: boolean;
  started: boolean;
  finished: boolean;
  /** The `test_end` status; `SKIP` for a file the harness skipped because a condition of its manifest held. */
  status?: string;
  expected?: string;
  unexpected: boolean;
  durationMs?: number;
  /** When the file ended, in milliseconds since the epoch. */
  endedAt?: number;
  /** The file's tasks in run order, each with how long it ran. */
  tasks?: TaskTime[];
  /** The test tasks the harness skipped, by name. */
  skippedTasks?: string[];
  /** The harness skipped the file under a condition of its manifest, or skipped every test task of it and nothing was unexpected. */
  skipped?: true;
  failures: AssertionFailure[];
  /** What the harness said when the file itself ended unexpectedly. */
  message?: string;
}

/** One mach invocation and its verdict. */
export interface DispatchResult {
  run: number;
  index: number;
  suite: Suite;
  paths: string[];
  exitCode: number;
  /** How many times the harness was launched: more than one after a recognized harness failure or an install repair. */
  attempts: number;
  verdict: HarnessVerdict;
  /** It died on SIGSEGV having printed nothing. */
  silentSegfault: boolean;
  files: FileResult[];
}

/** How a test run ended. */
export interface TestRunResult {
  pass: boolean;
  reason?: FailureReason;
  plan: TestPlan;
  dispatches: DispatchResult[];
  /** The run's complete output. */
  log: string;
  /** The engine state the run tested: a tree of its working tree. */
  tree: string;
  /** The build that ran first, when the run built. */
  built?: BuildKind;
  /** Processes of earlier or of this run that were terminated. */
  reaped: number;
  /** Engine paths that changed while the harness ran. */
  engineMoved?: string[];
  /** Set when a browser could not start for the harness, so the run judges nothing. */
  harnessStartup?: HarnessStartup;
  /** The Marionette port the run's mochitest dispatches used last. */
  marionettePort?: number;
  /** The validator's exit status, when one ran. */
  validateExit?: number;
}

/** What a run may do besides what its plan says. */
export interface RunOptions {
  /** Build first when the build is stale, instead of refusing. */
  build?: boolean;
  /** How long to wait for a build slot, the display, or a foreign port holder, in milliseconds. */
  waitMs?: number;
  /** Also keep the run's output at this path. */
  keepLog?: string;
  /** Holds the turn of the validator, from its start to its end, for a caller whose runs share files. */
  validating?: InTurn;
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
  // A build that did not end successfully leaves output no recorded build speaks for.
  if ((await interruptedBuild(workspace)) !== undefined) return 'interrupted';
  return (await readBuildBaseline(workspace))?.builtAt ?? 'unbuilt';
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
    })
  );
}

/**
 * Whether a run of the plan holds the host's port locks exclusively, so that
 * no other browser run of the host overlaps it: the project fixes the ports,
 * or the harness cannot move away from a busy one.
 *
 * @param workspace - The workspace the run would use
 * @param plan - The tests
 */
export async function holdsPortsExclusively(
  workspace: Workspace,
  plan: TestPlan
): Promise<boolean> {
  if (!plan.dispatches.some((entry) => entry.suite !== 'xpcshell')) return false;
  if (workspace.project.config.test.mochitestPorts !== 'auto') return true;
  const runtests = await readTextIfExists(
    join(workspace.engineDir, 'testing/mochitest/runtests.py')
  );
  return !harnessFallsBack(runtests).servers;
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
    recorded.tree === (tree ?? (await captureWorktree(workspace.engineDir)))
  );
}

/** Records a passed run as the workspace's last green, when every dispatch passed at its first launch and no file was skipped. */
async function recordGreen(
  workspace: Workspace,
  plan: TestPlan,
  tree: string,
  dispatches: readonly DispatchResult[]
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

/** The run's directory under the workspace state, after pruning older runs. */
export async function openRunDirectory(workspace: Workspace): Promise<{ dir: string; id: string }> {
  const root = join(workspace.stateDir, 'test-runs');
  const id = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')}-${randomId().slice(0, 8)}`;
  const previous = (await listDir(root)).filter((entry) => entry.kind === 'directory');
  for (const entry of previous.slice(0, Math.max(0, previous.length - KEPT_RUNS + 1))) {
    await remove(join(root, entry.name)).catch(() => undefined);
  }
  const dir = join(root, id);
  await ensureDir(dir);
  return { dir, id };
}

/**
 * Appends lines to a file in arrival order, one write per burst. The file is
 * a copy for a person to read, so a write that fails does not fail the run:
 * it is reported once, and nothing further is written to a file that would
 * have a hole in it.
 */
export function logSink(path: string): {
  line: (line: string) => void;
  close: () => Promise<void>;
} {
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

/** Pairs each planned path with what the raw log, or else the stream, says about it. */
function fileResults(
  paths: readonly string[],
  raw: RawTestLog | undefined,
  streamedStarts: readonly string[],
  where: { run: number; dispatch: number }
): FileResult[] {
  const same = (id: string, path: string): boolean =>
    id === path || id.endsWith(`/${path}`) || path.endsWith(`/${id}`);
  const results = raw?.results ?? [];
  const files: FileResult[] = paths.map((path) => {
    const result = results.find((entry) => same(entry.test, path));
    const started =
      (raw?.started ?? streamedStarts).some((id) => same(id, path)) || result !== undefined;
    return {
      test: path,
      ...where,
      planned: true,
      started,
      finished: result !== undefined,
      ...(result === undefined
        ? { unexpected: started }
        : {
            status: result.status,
            expected: result.expected,
            unexpected: result.unexpected,
            ...(result.durationMs === undefined ? {} : { durationMs: result.durationMs }),
            ...(result.endedAt === undefined ? {} : { endedAt: result.endedAt }),
            ...(result.tasks === undefined ? {} : { tasks: result.tasks }),
            ...(result.skippedTasks === undefined ? {} : { skippedTasks: result.skippedTasks }),
            ...(result.status === 'SKIP' || (result.tasksAllSkipped && !result.unexpected)
              ? { skipped: true as const }
              : {}),
            ...(result.message === undefined ? {} : { message: result.message }),
          }),
      failures: result?.failures ?? [],
    };
  });
  for (const result of results) {
    if (paths.some((path) => same(result.test, path))) continue;
    files.push({
      test: result.test,
      ...where,
      planned: false,
      started: true,
      finished: true,
      status: result.status,
      expected: result.expected,
      unexpected: result.unexpected,
      failures: result.failures,
      ...(result.message === undefined ? {} : { message: result.message }),
    });
  }
  return files;
}

/** Everything one run's dispatches share. */
interface RunContext {
  workspace: Workspace;
  plan: TestPlan;
  dir: string;
  id: string;
  log: (line: string) => void;
  /** The ports the run holds; undefined for a run without a browser. */
  ports: RunPorts | undefined;
  failurePatterns: RegExp[];
  reaped: number;
}

async function machArguments(
  context: RunContext,
  dispatch: PlannedDispatch,
  rawLog: string
): Promise<string[]> {
  const { plan, workspace } = context;
  const caller = plan.machArgs ?? [];
  const coverage = plan.coverageDir === undefined ? [] : [`--jscov-dir-prefix=${plan.coverageDir}`];
  if (dispatch.suite === 'mochitest') {
    return [
      'mochitest',
      ...(plan.headed ? [] : ['--headless']),
      `--log-raw=${rawLog}`,
      ...(dispatch.restart ? ['--restart-between-tests'] : []),
      ...(plan.shuffle === undefined ? [] : ['--shuffle']),
      ...(context.ports?.marionetteArgs() ?? []),
      ...(plan.profileFiles ?? []).map((file) => `--extra-profile-file=${file}`),
      ...coverage,
      ...caller,
      ...dispatch.paths,
    ];
  }
  if (dispatch.suite === 'xpcshell') {
    const appPath = await appPathArguments(
      workspace.engineDir,
      workspace.objDir,
      dispatch.paths,
      caller
    );
    return [
      'xpcshell-test',
      `--log-raw=${rawLog}`,
      ...appPath,
      ...coverage,
      ...caller,
      ...dispatch.paths,
    ];
  }
  return ['test', `--log-raw=${rawLog}`, ...caller, ...dispatch.paths];
}

function harnessEnvironment(
  context: RunContext,
  dispatch: PlannedDispatch
): Record<string, string> {
  const { plan, workspace } = context;
  return {
    ...plan.env,
    ...(plan.uploadDir === undefined ? {} : { MOZ_UPLOAD_DIR: plan.uploadDir }),
    ...(dispatch.suite === 'generic' && !plan.headed ? { MOZ_HEADLESS: '1' } : {}),
    [RUN_MARKER]: context.id,
    [ENGINE_MARKER]: workspace.engineDir,
  };
}

/** What one attempt of a dispatch gave, and how many harnesses it launched. */
interface Attempt {
  exitCode: number;
  output: string;
  markers: StartMarkers;
  launches: number;
}

/** One attempt of one dispatch: mach run to the end, its helpers swept. */
async function attemptDispatch(
  context: RunContext,
  dispatch: PlannedDispatch,
  rawLog: string
): Promise<Attempt> {
  const { workspace, plan } = context;
  const args = await machArguments(context, dispatch, rawLog);
  context.log(`$ mach ${args.join(' ')}`);
  const execute = async (env: Record<string, string>): Promise<Attempt> => {
    const output: string[] = [];
    const markers = createMarkerTracker();
    // A browser harness checks its ports and binds them a moment later: one start at a time.
    const started =
      dispatch.suite === 'xpcshell' ? undefined : await context.ports?.guardStart(dispatch.suite);
    try {
      const result = await runMach(workspace, args, {
        env,
        hints: false,
        ...(plan.throttle === true ? { background: true } : {}),
        onLine: (line) => {
          output.push(line);
          markers.line(line);
          if (started !== undefined && markers.any()) started();
          context.log(line);
        },
        afterExit: async () => {
          context.reaped += (await sweepRun(workspace, context.id)).reaped;
        },
      });
      context.reaped += result.outlived;
      return {
        exitCode: result.exitCode,
        output: output.join('\n'),
        markers: markers.markers(),
        launches: 1,
      };
    } finally {
      started?.();
    }
  };
  const env = harnessEnvironment(context, dispatch);
  if (dispatch.suite !== 'xpcshell') return execute(env);
  return withProfileDir(env, async (profiled) => {
    const first = await execute(profiled);
    if (first.exitCode === 0 || !(await repairStaleInstallLink(workspace.objDir, first.output))) {
      return first;
    }
    await remove(rawLog);
    return { ...(await execute(profiled)), launches: 2 };
  });
}

async function runDispatch(
  context: RunContext,
  dispatch: PlannedDispatch,
  where: { run: number; index: number }
): Promise<DispatchResult> {
  let launches = 0;
  for (let attempt = 1; ; attempt += 1) {
    const rawLog = join(
      context.dir,
      `run${where.run}-dispatch${where.index}-attempt${attempt}.raw.jsonl`
    );
    const outcome = await attemptDispatch(context, dispatch, rawLog);
    launches += outcome.launches;
    const raw = await readRawTestLog(rawLog);
    const verdict = judgeDispatch(outcome.exitCode, outcome.output, dispatch.paths, {
      raw,
      streamed: outcome.markers,
      failurePatterns: context.failurePatterns,
    });
    // A crash after a test started is a result of the tests: it is not tried again.
    const before =
      verdict.kind === 'crash' &&
      !testsStarted(outcome.output, { raw, started: outcome.markers.started });
    if (!before || attempt > HARNESS_RETRIES) {
      return {
        run: where.run,
        index: where.index,
        suite: dispatch.suite,
        paths: dispatch.paths,
        exitCode: outcome.exitCode,
        attempts: launches,
        verdict,
        silentSegfault: isSilentSegfault(outcome.exitCode, outcome.output),
        files: fileResults(dispatch.paths, raw, outcome.markers.started, {
          run: where.run,
          dispatch: where.index,
        }),
      };
    }
    warn(
      `The harness failed before giving a test result (${verdict.signature?.reason ?? 'unrecognized'}: ` +
        `${verdict.signature?.line ?? ''}); running the dispatch again (attempt ${attempt + 1} of ${HARNESS_RETRIES + 1}).`
    );
    // Whoever took the port may keep it: the next attempt gets another one.
    if (verdict.signature?.verdictReason === 'harness-startup' && dispatch.suite === 'mochitest') {
      await context.ports?.renewMarionette();
    }
  }
}

/**
 * The planned files the harness skipped, because a condition of their
 * manifest held for the run or because every test task of them was skipped,
 * and whether they are every planned file: such a run ran no test.
 *
 * @param dispatches - The run's dispatches
 */
export function skippedFiles(dispatches: readonly DispatchResult[]): {
  skipped: string[];
  all: boolean;
} {
  const planned = dispatches.flatMap((entry) => entry.files).filter((file) => file.planned);
  const skipped = planned.filter((file) => file.skipped).map((file) => file.test);
  return { skipped, all: skipped.length > 0 && skipped.length === planned.length };
}

/**
 * The test files a red run failed in and when the last of them ended, in
 * milliseconds since the epoch. Undefined when the run does not say that for
 * all of its red: a file that never ended or ended without a time, a red
 * dispatch with no red file, a run that is red beside its dispatches.
 *
 * @param result - A run, when there was one
 */
export function lastFailure(
  result: TestRunResult | undefined
): { what: string; endedAt: number } | undefined {
  const red = (result?.dispatches ?? []).filter((entry) => entry.verdict.kind !== 'pass');
  const files = red.flatMap((entry) => entry.files.filter((file) => file.unexpected));
  const ends = files.map((file) => file.endedAt ?? Number.NaN);
  const [first] = files;
  if (first === undefined || ends.some(Number.isNaN)) return undefined;
  if (red.some((entry) => !entry.files.some((file) => file.unexpected))) return undefined;
  const more = files.length > 1 ? ` and ${files.length - 1} more` : '';
  return { what: `${first.test}${more}`, endedAt: Math.max(...ends) };
}

/** What a dispatch verdict gives a run. */
export function dispatchReason(verdict: HarnessVerdict): DispatchReason | undefined {
  if (verdict.kind === 'pass') return undefined;
  if (verdict.kind === 'crash') return verdict.signature?.verdictReason ?? 'crash';
  return verdict.kind;
}

/**
 * The reason of a run from those of its dispatches. A browser that could
 * not start judges nothing, so it makes the run inconclusive; beside a
 * dispatch that did fail, the failure is the run's reason.
 */
function worstReason(reasons: readonly (DispatchReason | undefined)[]): FailureReason | undefined {
  return (
    REASON_ORDER.find((reason) => reasons.includes(reason)) ??
    (reasons.includes('harness-startup') ? 'inconclusive' : undefined)
  );
}

/** The reason of a run whose engine stayed put: the worst of its dispatches, and `no-tests` when the harness skipped every planned file. */
function runReason(dispatches: readonly DispatchResult[]): FailureReason | undefined {
  return (
    worstReason(dispatches.map((entry) => dispatchReason(entry.verdict))) ??
    (skippedFiles(dispatches).all ? 'no-tests' : undefined)
  );
}

/** The first dispatch whose browser could not start, as the run reports it. */
function harnessStartupOf(
  dispatches: readonly DispatchResult[],
  marionette: number | undefined
): HarnessStartup | undefined {
  const failed = dispatches.find(
    (entry) => entry.verdict.signature?.verdictReason === 'harness-startup'
  );
  const line = failed?.verdict.signature?.line;
  if (failed === undefined || line === undefined) return undefined;
  const named = /\bport (\d{2,5})\b/.exec(line)?.[1];
  const port = named === undefined ? marionette : Number(named);
  return { line, attempts: failed.attempts, ...(port === undefined ? {} : { port }) };
}

/**
 * Why an inconclusive run judged nothing, as the start of a sentence a
 * caller finishes: "the engine changed while the tests ran".
 *
 * @param result - An inconclusive run
 */
export function describeInconclusive(result: TestRunResult): string {
  return result.engineMoved === undefined && result.harnessStartup !== undefined
    ? `the browser could not start for the harness (${result.harnessStartup.line}) when the tests ran`
    : 'the engine changed while the tests ran';
}

/**
 * Installs planned tests the object directory does not know yet. The test
 * backend lists every test file it installs under `_tests`; a file a commit
 * added is in none of its lists until the backend is generated again, and a
 * harness handed it finds a manifest naming a file that is not there. A
 * test file never makes a build stale, so no build does this.
 */
async function installNewTests(workspace: Workspace, plan: TestPlan): Promise<void> {
  const paths = plan.dispatches
    .filter((entry) => entry.suite !== 'generic')
    .flatMap((entry) => entry.paths);
  const unknown = await testsUnknownToBuild(workspace.engineDir, workspace.objDir, paths);
  if (unknown.length === 0) return;
  info(
    `The build does not know ${unknown.length} planned test file(s) yet (${unknown.slice(0, 3).join(', ')}${unknown.length > 3 ? ', ...' : ''}); generating the test backend so the harness installs them.`
  );
  const result = await runMach(workspace, ['build-backend', '--backend', 'TestManifest']);
  if (result.exitCode !== 0) {
    throw refusal(
      'test-install-failed',
      `mach build-backend --backend TestManifest exited ${result.exitCode}, so the new test file(s) cannot be installed: ${unknown.join(', ')}`,
      'Run "fireforge build" and then the tests again.'
    );
  }
}

/**
 * What a validator is told about where it runs: the project directory and
 * the engine of the workspace the judged run used.
 *
 * @param workspace - The workspace
 */
export function validatorEnvironment(workspace: Workspace): Record<string, string> {
  return {
    FIREFORGE_PROJECT_ROOT: workspace.project.root,
    FIREFORGE_ENGINE: workspace.engineDir,
  };
}

async function runValidator(workspace: Workspace, plan: TestPlan): Promise<number | undefined> {
  if (plan.validate === undefined) return undefined;
  const [program, ...args] = plan.validate.command;
  if (program === undefined) return undefined;
  info(`Validating the harness output: ${plan.validate.command.join(' ')}`);
  const result = await run(program, args, {
    cwd: plan.validate.cwd,
    env: { ...plan.env, ...validatorEnvironment(workspace) },
    onLine: (line) => {
      info(line);
    },
  });
  return result.exitCode;
}

async function dispatchAll(context: RunContext): Promise<DispatchResult[]> {
  const { plan } = context;
  const order =
    plan.shuffle === undefined
      ? plan.dispatches
      : [
          ...shuffled(
            plan.dispatches.filter((entry) => entry.suite === 'mochitest'),
            plan.shuffle
          ),
          ...plan.dispatches.filter((entry) => entry.suite !== 'mochitest'),
        ];
  const results: DispatchResult[] = [];
  for (let repetition = 1; repetition <= plan.repeat; repetition += 1) {
    for (const [index, dispatch] of order.entries()) {
      const label =
        dispatch.paths.length === 1
          ? (dispatch.paths[0] ?? '')
          : `${dispatch.paths.length} ${dispatch.suite} files`;
      info(
        `Dispatch ${index + 1}/${order.length}${plan.repeat > 1 ? ` of run ${repetition}/${plan.repeat}` : ''}: ${label}`
      );
      results.push(await runDispatch(context, dispatch, { run: repetition, index: index + 1 }));
    }
  }
  return results;
}

/** Makes the upload directory the harness environment names: the harness writes into it before any test could make it. */
async function makeUploadDir(workspace: Workspace, plan: TestPlan): Promise<void> {
  const upload = plan.uploadDir ?? plan.env?.['MOZ_UPLOAD_DIR'] ?? process.env['MOZ_UPLOAD_DIR'];
  if (upload !== undefined && upload !== '') await ensureDir(resolve(workspace.engineDir, upload));
}

/**
 * Runs a plan in a workspace and judges the result. Call it while holding
 * the workspace.
 *
 * @param workspace - The workspace
 * @param plan - From `planTests`
 * @param options - See {@link RunOptions}
 * @returns The result; a red run is a result, not an exception
 * @throws `build-stale` when the build does not match and `build` is off,
 *   `test-install-failed` when a new test file could not be installed,
 *   `port-busy` when a foreign process holds a harness port past the wait,
 *   `build-failed` and `lock-timeout` from the build, the display lock, a
 *   port another FireForge run holds and the host's turn to start a harness
 */
export async function runTests(
  workspace: Workspace,
  plan: TestPlan,
  options: RunOptions = {}
): Promise<TestRunResult> {
  const built = (await ensureBuilt(workspace, options))?.kind;
  await installNewTests(workspace, plan);
  await makeUploadDir(workspace, plan);
  const { dir, id } = await openRunDirectory(workspace);
  const log = join(dir, 'output.log');
  const sink = logSink(log);
  const config = workspace.project.config.test;
  const host = { engineDir: workspace.engineDir, objDir: workspace.objDir };
  const waitMs = options.waitMs ?? 0;
  let ports: RunPorts | undefined;
  try {
    const context: RunContext = {
      workspace,
      plan,
      dir,
      id,
      log: sink.line,
      ports: undefined,
      failurePatterns: (config.harnessFailurePatterns ?? []).map((pattern) => new RegExp(pattern)),
      reaped: await reapLeftovers(host),
    };
    const browser = plan.dispatches.some((entry) => entry.suite !== 'xpcshell');
    if (browser) {
      const runtests = await readTextIfExists(
        join(workspace.engineDir, 'testing/mochitest/runtests.py')
      );
      ports = await openRunPorts(host, {
        locks: workspace.project.host.locks,
        ports: config.mochitestPorts,
        fallback: harnessFallsBack(runtests),
        waitMs,
        mochitest: plan.dispatches.some((entry) => entry.suite === 'mochitest'),
        generic: plan.dispatches.some((entry) => entry.suite === 'generic'),
        holder: { checkout: workspace.project.root, command: 'test', workspace: workspace.name },
      });
      context.ports = ports;
    }
    const tree = await captureWorktree(workspace.engineDir);
    const body = (): Promise<DispatchResult[]> => dispatchAll(context);
    const dispatches =
      plan.headed && browser
        ? await withDisplay(workspace.project.host, options.waitMs, body)
        : await body();
    const after = await captureWorktree(workspace.engineDir);
    const engineMoved =
      after === tree ? undefined : await changedPaths(workspace.engineDir, tree, after);
    let reason = engineMoved === undefined ? runReason(dispatches) : 'inconclusive';
    const harnessStartup = harnessStartupOf(dispatches, ports?.marionette);
    const validating: InTurn = options.validating ?? ((body) => body());
    const validateExit =
      reason === undefined ? await validating(() => runValidator(workspace, plan)) : undefined;
    if (validateExit !== undefined && validateExit !== 0) reason = 'validate';
    if (reason === undefined) await recordGreen(workspace, plan, tree, dispatches);
    return {
      pass: reason === undefined,
      ...(reason === undefined ? {} : { reason }),
      plan,
      dispatches,
      log,
      tree,
      ...(built === undefined ? {} : { built }),
      reaped: context.reaped,
      ...(engineMoved === undefined ? {} : { engineMoved }),
      ...(harnessStartup === undefined ? {} : { harnessStartup }),
      ...(ports?.marionette === undefined ? {} : { marionettePort: ports.marionette }),
      ...(validateExit === undefined ? {} : { validateExit }),
    };
  } finally {
    await ports?.release();
    await sink.close();
    if (options.keepLog !== undefined) {
      await copyFile(log, options.keepLog).catch((error: unknown) => {
        warn(
          `Could not keep the run's output at ${options.keepLog ?? ''}: ${toError(error).message}`
        );
      });
    }
  }
}
