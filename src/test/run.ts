// SPDX-License-Identifier: EUPL-1.2
/**
 * Runs a test plan in a workspace and judges it. docs/testing.md says when a run is a pass.
 *
 * Before anything runs, the build must match the engine, what an earlier run of the workspace left
 * behind is ended, and the run takes the ports its browsers bind. Each dispatch is one launch of a
 * harness with a raw log of its own, judged by {@link judgeDispatch}. A harness that failed before
 * any test started is started again a few times, because that says nothing about the tests.
 *
 * The chunks of a split run, and runs a caller starts `beside` each other in one workspace, each
 * get a marker, ports, a temporary folder and a test list of their own. Without these, two
 * harnesses would read and remove each other's files.
 */
import { join, resolve } from 'node:path';

import { holdBrowserSlot, withDisplay } from '../engine/hostLocks.js';
import { runMach } from '../engine/mach.js';
import type { BuildKind } from '../engine/staleness.js';
import type { Workspace } from '../engine/workspace.js';
import { ensureDir, makeTempDir, readTextIfExists, remove } from '../kernel/fs.js';
import { info, warn } from '../kernel/log.js';
import { interruptedError, isShuttingDown } from '../kernel/signals.js';
import { type InTurn, inTurns } from '../kernel/turns.js';
import {
  createHelperWorkspaces,
  detectAllEngineMoves,
  type HelperWorkspaces,
  withUnitBrowser,
} from './chunkWorkspaces.js';
import {
  type HarnessVerdict,
  isSilentSegfault,
  judgeDispatch,
  parseApplicationTimeout,
  showsHarnessUp,
  testsStarted,
} from './classify.js';
import { type DirectLaunch, refuseInCopy, resolveDirectHarness } from './directHarness.js';
import { saveDispatchDurations } from './durations.js';
import {
  ENGINE_MARKER,
  harnessFallsBack,
  markRunLive,
  openRunPorts,
  RUN_MARKER,
  type RunPorts,
  runValidator,
  sweepRun,
} from './host.js';
import { appArguments, type RunApp } from './overlay.js';
import {
  plannedBrowsers,
  type PlannedChunk,
  type PlannedDispatch,
  shuffled,
  type Suite,
  type TestPlan,
  type Validator,
} from './plan.js';
import { prepareEngine } from './prepareEngine.js';
import {
  type AssertionFailure,
  type RawTestLog,
  type RawTestResult,
  readRawTestLog,
  sameTest,
  type TaskTime,
} from './rawLog.js';
import {
  compactFields,
  keepGreens,
  keepLog,
  type LogSink,
  logSink,
  openRunDirectory,
  prepareHostAndTree,
  type RunOutcome,
  writeUnstartedList,
} from './runDirectory.js';
import { type SideBySide, sideBySide, under } from './sideBySide.js';
import { redsShown, type StopAtReds, stoppedVerdict } from './stopAtReds.js';
import { withTestCopy } from './testCopy.js';
import { ownLine, type UnitBrowsers } from './unitLine.js';
import { runToTheLastFile } from './unstarted.js';
import {
  appPathArguments,
  repairStaleInstallLink,
  tempEnvironment,
  withRunTempDir,
} from './xpcshell.js';

/** Retries of a dispatch the harness itself failed. */
const HARNESS_RETRIES = 2;

/** Why a run is not a pass. */
export type FailureReason =
  'inconclusive' | 'crash' | 'server-startup' | 'no-tests' | 'test-failures' | 'validate';

/** Which reason of several dispatches is the run's: a red of the tests hides behind nothing that only kept others from running. */
const REASON_ORDER: readonly FailureReason[] = [
  'crash',
  'test-failures',
  'no-tests',
  'server-startup',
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
  /** The harness reported the application timed out while this file ran, and the browser's process tree was ended at once. */
  timedOut?: true;
  /** The file had shown the reds the caller waited for (`stopAtReds`), and nothing after them is judged: the browser was ended there, or had just died. */
  stoppedAtReds?: true;
}

/** One mach invocation and its verdict. */
export interface DispatchResult {
  run: number;
  /** Its place among the plan's invocations of one repetition, from 1. */
  index: number;
  /** The chunk of a split run it belongs to, from 1. */
  chunk?: number;
  /** It ran the files the invocation of the same place before it never started. */
  rest?: true;
  suite: Suite;
  paths: string[];
  exitCode: number;
  /** How many times the harness was launched: more than one after a recognized harness failure, an install repair or a direct launch that ended before any test. */
  attempts: number;
  verdict: HarnessVerdict;
  /** The raw log of its last launch. */
  rawLog: string;
  /** It died on SIGSEGV having printed nothing. */
  silentSegfault: boolean;
  files: FileResult[];
}

/** How one chunk of a split run ended. */
export interface ChunkResult {
  /** Its place among the chunks, from 1. */
  index: number;
  /** Whether every invocation of the chunk passed and its validator, when it has one, accepted. */
  pass: boolean;
  /** Why the chunk is not a pass, from its own invocations and its own validator. */
  reason?: FailureReason;
  /** How many test files the chunk holds. */
  tests: number;
  /** The output of this chunk's browser alone. */
  log: string;
  /** The exit status of the chunk's validator, when it ran. */
  validateExit?: number;
  /** What that validator found, when it rejected. */
  validateFindings?: string[];
}

/** How a test run ended. */
export interface TestRunResult {
  pass: boolean;
  reason?: FailureReason;
  plan: TestPlan;
  /** Every invocation, by repetition and then by place in the plan. */
  dispatches: DispatchResult[];
  /** How each chunk of a split run ended, in chunk order; absent for a run that is not split. */
  chunks?: ChunkResult[];
  /** The run's complete output; of a split run, every line with its chunk before it. */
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
  /** The validator's exit status, when one ran; of several, the first that is not 0. */
  validateExit?: number;
  /** What the validators that rejected found, each chunk's and the run's. */
  validateFindings?: string[];
  /** Path to `unstarted.txt` when any planned test files never started. */
  unstartedFile?: string;
  /** It ran from a copy of the build that is gone since. */
  copy?: true;
  /** Executing workspace for each chunk that ran on a helper workspace (in-memory only). */
  helperChunks?: ReadonlyMap<number, Workspace>;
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
  /**
   * Another run of this command may be at work in the workspace at the same
   * time: the run's harnesses get a temporary folder and a test list of their
   * own, as the chunks of a split run always do.
   */
  beside?: boolean;
  /** The ports the harness binds when it is given none; the harness's own by default. */
  harnessPorts?: { marionette: number; servers: readonly number[] };
  /**
   * The application the harnesses start in place of the one the build left:
   * a clone of it that holds a mutation. Such a run says nothing about the
   * engine's own tree, so a pass of it is not recorded as the workspace's
   * green.
   */
  app?: RunApp;
  /**
   * The engine's tree, when the caller captured it and nothing that can write
   * into the engine has run since. The run starts from it without looking
   * again; the look after the run is compared with it.
   */
  knownEngineTree?: string | undefined;
  /** The engine holds a mutation or files that belong to no commit, so the result says nothing of the workspace's greens. */
  unrecorded?: boolean;
  /** Skip pre-run leftover sweep and overlay pruning between pooled runs in an active session. */
  skipLeftovers?: boolean;
  /** Skip `ensureBuiltTree` when the caller already verified the build matches `knownEngineTree`. */
  buildVerified?: boolean;
  /**
   * Ends the harness of a browser test as soon as the reds its file has shown
   * satisfy this, for a caller that needs those reds and nothing after them.
   * Only an invocation of one browser test file is ended that way; every other
   * one runs to its end. The harnesses get a temporary folder of their own,
   * since one that is ended leaves its profile there.
   */
  stopAtReds?: StopAtReds;
  /** Runs the files a browser that ended early never started once in a new one, as part of the run. */
  toTheLastFile?: boolean;
  /**
   * Gives the workspace back for good, for a caller that needs it for this run
   * alone. With it, a run worth it is made from a test copy, and this is called
   * once the copy is made, with the engine tree that is tested: the last moment
   * to look at the engine. When it answers false the run stays in the workspace.
   */
  release?: ((tree: string) => Promise<boolean>) | undefined;
  /**
   * Where each part of the run waits for its browser, for a caller whose runs
   * share the browsers of one or more workspaces. Alone, a run has a line of
   * its own with as many browsers as its plan asks for.
   */
  browsers?: UnitBrowsers | undefined;
  /** Hears that a browser of the run has its slot of the host. */
  onBrowser?: (() => void) | undefined;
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
  return !harnessFallsBack(runtests);
}

/** What a file run once per manifest that lists it came to: its first red, else a run that was not skipped. */
const worstOf = (results: readonly RawTestResult[]): RawTestResult | undefined =>
  results.find((entry) => entry.unexpected) ??
  results.find((entry) => entry.status !== 'SKIP') ??
  results[0];

/** Pairs each planned path with what the raw log says about it. */
function fileResults(
  paths: readonly string[],
  raw: RawTestLog | undefined,
  where: { run: number; dispatch: number },
  { timeout, stoppedAtReds }: Pick<Attempt, 'timeout' | 'stoppedAtReds'> = {}
): FileResult[] {
  const results = raw?.results ?? [];
  const files: FileResult[] = paths.map((path) => {
    const result = worstOf(results.filter((entry) => sameTest(entry.test, path)));
    const started = result !== undefined || (raw?.started ?? []).some((id) => sameTest(id, path));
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
    if (paths.some((path) => sameTest(result.test, path))) continue;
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
  if (stoppedAtReds === true) {
    for (const file of files) {
      const open = raw?.unfinished.find((id) => sameTest(id, file.test));
      if (open === undefined) continue;
      file.failures = [...(raw?.openFailures.get(open) ?? [])];
      file.stoppedAtReds = true;
    }
  }
  if (timeout !== undefined) {
    // The file that was running: without an end, or with the one the harness writes for it when it gives up.
    const target = files.findLast(
      (file) =>
        file.planned &&
        file.started &&
        (!file.finished || file.message?.startsWith('application timed out after ') === true)
    );
    if (target !== undefined) {
      target.finished = false;
      target.timedOut = true;
      target.unexpected = true;
      target.status = 'TIMEOUT';
      target.expected ??= 'OK';
      target.message = `application timed out after ${timeout} seconds with no output`;
    }
  }
  return files;
}

/** What one browser of a run works through: the whole plan, or one chunk of a split one. */
interface Part {
  /** The chunk's place, from 1; undefined for a run that is not split. */
  chunk: number | undefined;
  /** How long it is expected to take: the longest goes first. */
  weight: number;
  dispatches: readonly PlannedDispatch[];
  /** How many of the plan's invocations of one repetition stand before its first. */
  offset: number;
  /** How many test files it holds. */
  tests: number;
  env: Readonly<Record<string, string>>;
  uploadDir: string | undefined;
  /** The validator of this chunk alone. */
  validate: Validator | undefined;
}

/**
 * Where a chunk's harness writes its artifacts: where the chunk says, or a
 * directory of its own under the one the run was given. The harnesses of two
 * chunks rewrite files of the same names there.
 */
function chunkUploadDir(plan: TestPlan, chunk: PlannedChunk): string | undefined {
  if (chunk.uploadDir !== undefined) return chunk.uploadDir;
  if (chunk.env?.['MOZ_UPLOAD_DIR'] !== undefined) return undefined;
  const given = plan.uploadDir ?? plan.env?.['MOZ_UPLOAD_DIR'] ?? process.env['MOZ_UPLOAD_DIR'];
  return given === undefined || given === '' ? undefined : join(given, `chunk-${chunk.index}`);
}

/** The parts of a plan: its chunks, or the plan as one part. */
function partsOf(plan: TestPlan): Part[] {
  if (plan.chunks === undefined) {
    return [
      {
        chunk: undefined,
        weight: 0,
        dispatches: plan.dispatches,
        offset: 0,
        tests: plan.tests.length,
        env: plan.env ?? {},
        uploadDir: plan.uploadDir,
        validate: undefined,
      },
    ];
  }
  let offset = 0;
  return plan.chunks.map((chunk) => {
    const part: Part = {
      chunk: chunk.index,
      weight: chunk.weight,
      dispatches: chunk.dispatches,
      offset,
      tests: chunk.tests.length,
      env: chunk.env ?? plan.env ?? {},
      uploadDir: chunkUploadDir(plan, chunk),
      validate: chunk.validate,
    };
    offset += chunk.dispatches.length;
    return part;
  });
}

/** Everything the dispatches of one part of a run share. */
interface RunContext {
  workspace: Workspace;
  plan: TestPlan;
  part: Part;
  dir: string;
  /** The marker of this part's harness processes: the run's, or the run's with the chunk. */
  id: string;
  log: (line: string) => void;
  /** Put before what the operator sees of this part; empty for a run that is not split. */
  tag: string;
  /** The ports the part holds; undefined for one without a browser. */
  ports: RunPorts | undefined;
  /**
   * The temporary folder of this part's harnesses, when the workspace is
   * shared with another browser: the profiles a harness makes lie in it.
   */
  temp: string | undefined;
  /** The application the harnesses start in place of the built one. */
  app: RunApp | undefined;
  stopAtReds: RunOptions['stopAtReds'];
  toTheLastFile: boolean;
  failurePatterns: RegExp[];
  reaped: number;
}

/**
 * The name of the test list a mochitest harness of this part writes into the
 * object directory and its browser reads back. The harness's default is one
 * name for every run of the engine, so two harnesses at once would read each
 * other's list.
 */
const testListName = (context: RunContext): string => `fireforge-tests-${context.id}.json`;

/** Where the harness keeps that list. */
const testListPath = (context: RunContext): string =>
  join(context.workspace.objDir, '_tests', 'testing', 'mochitest', testListName(context));

async function machArguments(
  context: RunContext,
  dispatch: PlannedDispatch,
  rawLog: string
): Promise<string[]> {
  const { plan, workspace } = context;
  const caller = plan.machArgs ?? [];
  const coverage = plan.coverageDir === undefined ? [] : [`--jscov-dir-prefix=${plan.coverageDir}`];
  const { app } = context;
  if (dispatch.suite === 'mochitest') {
    return [
      'mochitest',
      ...(plan.headed ? [] : ['--headless']),
      `--log-raw=${rawLog}`,
      ...(app === undefined ? [] : appArguments(app, 'mochitest', [])),
      ...(dispatch.restart ? ['--restart-between-tests'] : []),
      ...(plan.shuffle === undefined ? [] : ['--shuffle']),
      ...(context.ports?.marionetteArgs() ?? []),
      ...(context.temp === undefined ? [] : [`--testrun-manifest-file=${testListName(context)}`]),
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
      ...(app === undefined ? appPath : appArguments(app, 'xpcshell', appPath)),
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
  const { plan, part, workspace } = context;
  return {
    ...(dispatch.suite !== 'mochitest' && !plan.headed ? { MOZ_HEADLESS: '1' } : {}),
    ...part.env,
    ...(part.uploadDir === undefined ? {} : { MOZ_UPLOAD_DIR: part.uploadDir }),
    ...(context.temp === undefined ? {} : tempEnvironment(context.temp)),
    [RUN_MARKER]: context.id,
    [ENGINE_MARKER]: workspace.engineDir,
  };
}

/** What one attempt of a dispatch gave, and how many harnesses it launched. */
interface Attempt {
  exitCode: number;
  output: string;
  /** It started or skipped a test. */
  up: boolean;
  launches: number;
  /** After how many silent seconds the harness gave the application up, when it did. */
  timeout?: number;
  /** The file had shown the reds `stopAtReds` waits for, and the harness was ended there or ended itself without ending the file. */
  stoppedAtReds?: true;
}

/**
 * One attempt of one dispatch: direct Python runner when available (with mach
 * fallback), else mach. A test copy has no mach, so there it is the runner
 * alone.
 */
async function attemptDispatch(
  context: RunContext,
  dispatch: PlannedDispatch,
  rawLog: string
): Promise<Attempt> {
  const { workspace, plan } = context;
  const args = await machArguments(context, dispatch, rawLog);
  const direct = await resolveDirectHarness(workspace, plan, dispatch, {
    rawLog,
    app: context.app,
    marionetteArgs: context.ports?.marionetteArgs() ?? [],
    serverPorts: context.ports?.serverPorts,
    testListFile: context.temp === undefined ? undefined : testListName(context),
    xpcshellAppArgs:
      dispatch.suite === 'xpcshell' ? args.filter((a) => a.startsWith('--app-path=')) : undefined,
  });
  const invoke = async (
    env: Record<string, string>,
    launch: DirectLaunch | undefined
  ): Promise<Attempt> => {
    context.log(
      launch === undefined
        ? `$ mach ${args.join(' ')}`
        : `$ ${launch.python} ${launch.args.join(' ')}`
    );
    const output: string[] = [];
    let up = false;
    const shown = redsShown(context.stopAtReds, dispatch, rawLog);
    let timeout: Attempt['timeout'];
    let swept = 0;
    const privatePorts =
      launch !== undefined &&
      dispatch.suite === 'mochitest' &&
      context.ports?.serverPorts !== undefined;
    const started =
      dispatch.suite === 'xpcshell' || privatePorts
        ? undefined
        : await context.ports?.guardStart(dispatch.suite);
    try {
      const result = await runMach(workspace, args, {
        env,
        ...(launch === undefined ? {} : { direct: launch }),
        hints: false,
        // A killed harness leaves its servers running. The next command in the workspace ends them (`reapLeftovers`).
        helpersKeepLocks: false,
        ...(context.tag === '' ? {} : { tag: context.tag }),
        ...(plan.throttle === true ? { background: true } : {}),
        stopWhen: (line) => {
          timeout ??= parseApplicationTimeout(line);
          return timeout !== undefined;
        },
        ...(shown === undefined ? {} : { stopOnce: shown }),
        onLine: (line) => {
          output.push(line);
          up ||= showsHarnessUp(line);
          if (up) started?.();
          context.log(line);
        },
        appDir: context.app?.dir,
        afterExit: async () => {
          const { engineDir, objDir } = workspace;
          const appDir = context.app?.dir;
          swept = await sweepRun({ engineDir, objDir, appDir }, context.id);
        },
      });
      // A harness that was ended here had no chance to end its helpers.
      if (!result.stopped) context.reaped += result.outlived + swept;
      // What an interrupt ended has no result, and nothing is run in its place.
      if (isShuttingDown()) throw interruptedError('The test run was interrupted.');
      // A browser that died of the mutation before the next look had shown its reds all the same.
      const atReds = timeout === undefined && (result.stopped || (await shown?.()) === true);
      return {
        exitCode: result.exitCode,
        output: output.join('\n'),
        up,
        launches: 1,
        ...(timeout === undefined || !result.stopped ? {} : { timeout }),
        ...(atReds ? { stoppedAtReds: true as const } : {}),
      };
    } finally {
      started?.();
      if (context.temp !== undefined && dispatch.suite === 'mochitest') {
        await remove(testListPath(context)).catch(() => undefined);
      }
    }
  };
  const execute = async (env: Record<string, string>): Promise<Attempt> => {
    const first = await invoke(env, direct);
    const canFallBack = direct !== undefined && workspace.copy === undefined;
    if (!canFallBack || first.timeout !== undefined || first.up) return first;
    const raw = await readRawTestLog(rawLog);
    if ((raw?.started.length ?? 0) + (raw?.results.length ?? 0) > 0) return first;
    warn(
      `${context.tag}The direct launch of the harness ended before any test started (exit ${first.exitCode}); running the dispatch through mach.`
    );
    await remove(rawLog).catch(() => undefined);
    return { ...(await invoke(env, undefined)), launches: 2 };
  };
  const env = harnessEnvironment(context, dispatch);
  if (dispatch.suite !== 'xpcshell') return execute(env);
  return withRunTempDir(env, async (scoped) => {
    const first = await execute(scoped);
    if (first.exitCode === 0 || !(await repairStaleInstallLink(workspace.objDir, first.output))) {
      return first;
    }
    await remove(rawLog);
    const second = await execute(scoped);
    return { ...second, launches: first.launches + second.launches };
  });
}

/**
 * Runs one dispatch to a verdict on its tests.
 *
 * @throws `test-copy-broken` when the harness did not come to a test in a test copy
 */
async function runDispatch(
  context: RunContext,
  dispatch: PlannedDispatch,
  where: { run: number; index: number; rest?: true }
): Promise<DispatchResult> {
  let launches = 0;
  for (let attempt = 1; ; attempt += 1) {
    const rawLog = join(
      context.dir,
      `run${where.run}-dispatch${where.index}${where.rest === true ? '-rest' : ''}-attempt${attempt}.raw.jsonl`
    );
    const outcome = await attemptDispatch(context, dispatch, rawLog);
    launches += outcome.launches;
    const raw = await readRawTestLog(rawLog);
    const verdict =
      outcome.stoppedAtReds === true
        ? stoppedVerdict(raw)
        : judgeDispatch(outcome.exitCode, outcome.output, dispatch.paths, {
            raw,
            failurePatterns: context.failurePatterns,
          });
    if (verdict.kind === 'no-tests' && !outcome.up) {
      const why = `the harness ended before any test started (exit ${outcome.exitCode})`;
      const log = join(context.dir, 'output.log');
      refuseInCopy(context.workspace, `${why}; its output is in ${log}`);
    }
    // A crash after a test started is a result of the tests: it is not tried again.
    const before = verdict.kind === 'crash' && !testsStarted(outcome.output, raw);
    if (!before || attempt > HARNESS_RETRIES) {
      return {
        run: where.run,
        index: where.index,
        ...(context.part.chunk === undefined ? {} : { chunk: context.part.chunk }),
        ...(where.rest === undefined ? {} : { rest: where.rest }),
        suite: dispatch.suite,
        paths: dispatch.paths,
        exitCode: outcome.exitCode,
        attempts: launches,
        verdict,
        rawLog,
        silentSegfault: isSilentSegfault(outcome.exitCode, outcome.output),
        files: fileResults(dispatch.paths, raw, { run: where.run, dispatch: where.index }, outcome),
      };
    }
    warn(
      `${context.tag}The harness failed before giving a test result (${verdict.signature?.reason ?? 'unrecognized'}: ` +
        `${verdict.signature?.line ?? ''}); running the dispatch again (attempt ${attempt + 1} of ${HARNESS_RETRIES + 1}).`
    );
    // Whoever took the port may keep it: the next attempt gets another one.
    if (verdict.signature?.verdictReason === 'harness-startup' && dispatch.suite === 'mochitest') {
      await context.ports?.renewMarionette();
    }
    if (verdict.signature?.verdictReason === 'server-startup' && dispatch.suite === 'mochitest') {
      await context.ports?.renewServerPorts();
    }
  }
}

/**
 * The requested files that ran no test, because a condition of their
 * manifest held for the run or because every test task of them was skipped,
 * and whether they are every requested file: such a run ran no test.
 *
 * @param run - The run's plan and dispatches
 */
export function skippedFiles({ plan, dispatches }: Pick<TestRunResult, 'plan' | 'dispatches'>): {
  skipped: string[];
  all: boolean;
} {
  const planned = dispatches.flatMap((entry) => entry.files).filter((file) => file.planned);
  const skipped = planned.filter((file) => file.skipped).map((file) => file.test);
  return {
    skipped: [...(plan.leftOut ?? []), ...skipped],
    all: skipped.length > 0 && skipped.length === planned.length,
  };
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
 * The reason of a run from those of its dispatches. A browser or a test
 * server that could not start judges nothing, so it makes the run
 * inconclusive; beside a dispatch that did fail, the failure is the run's
 * reason.
 */
function worstReason(reasons: readonly (DispatchReason | undefined)[]): FailureReason | undefined {
  return (
    REASON_ORDER.find((reason) => reasons.includes(reason)) ??
    (reasons.includes('harness-startup') ? 'inconclusive' : undefined)
  );
}

/** The reason of a run whose engine stayed put: the worst of its dispatches, and `no-tests` when every file was skipped. */
function runReason(run: Pick<TestRunResult, 'plan' | 'dispatches'>): FailureReason | undefined {
  return (
    worstReason(run.dispatches.map((entry) => dispatchReason(entry.verdict))) ??
    (skippedFiles(run).all ? 'no-tests' : undefined)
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
  if (result.engineMoved !== undefined) return 'the engine changed while the tests ran';
  const server = result.dispatches
    .map((entry) => entry.verdict.signature)
    .find((signature) => signature?.verdictReason === 'server-startup');
  if (server !== undefined) return `a mochitest server failed (${server.line}) when the tests ran`;
  return result.harnessStartup !== undefined
    ? `the browser could not start for the harness (${result.harnessStartup.line}) when the tests ran`
    : 'the engine changed while the tests ran';
}

async function dispatchAll(context: RunContext): Promise<DispatchResult[]> {
  const { plan, part } = context;
  const order =
    plan.shuffle === undefined
      ? part.dispatches
      : [
          ...shuffled(
            part.dispatches.filter((entry) => entry.suite === 'mochitest'),
            plan.shuffle
          ),
          ...part.dispatches.filter((entry) => entry.suite !== 'mochitest'),
        ];
  const results: DispatchResult[] = [];
  for (let repetition = 1; repetition <= plan.repeat; repetition += 1) {
    for (const [index, dispatch] of order.entries()) {
      const label =
        dispatch.paths.length === 1
          ? (dispatch.paths[0] ?? '')
          : `${dispatch.paths.length} ${dispatch.suite} files`;
      info(
        `${context.tag}Dispatch ${index + 1}/${order.length}${plan.repeat > 1 ? ` of run ${repetition}/${plan.repeat}` : ''}: ${label}`
      );
      const where = { run: repetition, index: part.offset + index + 1 };
      results.push(
        ...(context.toTheLastFile
          ? await runToTheLastFile(dispatch, (planned, rest) =>
              runDispatch(context, planned, rest ? { ...where, rest } : where)
            )
          : [await runDispatch(context, dispatch, where)])
      );
    }
  }
  return results;
}

/** Makes the upload directory the harness environment names: the harness writes into it before any test could make it. */
async function makeUploadDir(workspace: Workspace, part: Part): Promise<void> {
  const upload = part.uploadDir ?? part.env['MOZ_UPLOAD_DIR'] ?? process.env['MOZ_UPLOAD_DIR'];
  if (upload !== undefined && upload !== '') await ensureDir(resolve(workspace.engineDir, upload));
}

/** What the parts of one run share. */
interface RunShared {
  workspace: Workspace;
  plan: TestPlan;
  dir: string;
  id: string;
  /** Writes a line of the run's log. */
  line: (line: string) => void;
  /** Whether each part's harnesses get a temporary folder and a test list of their own. */
  apart: boolean;
  waitMs: number;
  /** How long a browser waits for the host: a browser slot, the display. Undefined waits as a command does. */
  hostWaitMs: number | undefined;
  /** Whether the run shows a browser window, which takes the display. */
  windowed: boolean;
  failurePatterns: RegExp[];
  harnessPorts: RunOptions['harnessPorts'];
  app: RunApp | undefined;
  stopAtReds: RunOptions['stopAtReds'];
  toTheLastFile: boolean;
  onBrowser: RunOptions['onBrowser'];
}

/**
 * The browsers of this process take their ports one at a time: two that ask
 * for a shared lock in the same instant meet in its gate, and one that does
 * not wait would be refused for the other.
 */
const openingPorts = inTurns();

/** What one part of a run gave. */
interface PartOutcome {
  workspace: Workspace;
  part: Part;
  dispatches: DispatchResult[];
  reaped: number;
  /** The Marionette port its mochitest dispatches used last. */
  marionette: number | undefined;
  /** The chunk's own log. */
  log: string | undefined;
}

/**
 * Runs one part of a run to its end with one browser at a time: under a run
 * marker, ports and, where the workspace is shared, a temporary folder, a
 * test list and a log that no other part has.
 */
async function runPart(shared: RunShared, part: Part): Promise<PartOutcome> {
  const { workspace, plan, dir } = shared;
  const chunked = part.chunk !== undefined;
  const id = chunked ? `${shared.id}-c${part.chunk}` : shared.id;
  const tag = chunked ? `[chunk ${part.chunk}] ` : '';
  const log = chunked ? join(dir, `chunk-${part.chunk}.log`) : undefined;
  const own = log === undefined ? undefined : logSink(log);
  const live = chunked ? markRunLive(id) : undefined;
  const host = { engineDir: workspace.engineDir, objDir: workspace.objDir };
  let ports: RunPorts | undefined;
  let temp: string | undefined;
  try {
    await makeUploadDir(workspace, part);
    if (shared.apart) temp = await makeTempDir('fireforge-browser-');
    const context: RunContext = {
      workspace,
      plan,
      part,
      dir,
      id,
      log:
        own === undefined
          ? shared.line
          : (line) => {
              own.line(line);
              shared.line(`${tag}${line}`);
            },
      tag,
      ports: undefined,
      temp,
      app: shared.app,
      stopAtReds: shared.stopAtReds,
      toTheLastFile: shared.toTheLastFile,
      failurePatterns: shared.failurePatterns,
      reaped: 0,
    };
    if (part.dispatches.some((entry) => entry.suite !== 'xpcshell')) {
      const runtests = await readTextIfExists(
        join(workspace.engineDir, 'testing/mochitest/runtests.py')
      );
      ports = await openingPorts(() =>
        openRunPorts(host, {
          locks: workspace.project.host.locks,
          ports: workspace.project.config.test.mochitestPorts,
          harnessMoves: harnessFallsBack(runtests),
          waitMs: shared.waitMs,
          mochitest: part.dispatches.some((entry) => entry.suite === 'mochitest'),
          generic: part.dispatches.some((entry) => entry.suite === 'generic'),
          holder: { checkout: workspace.project.root, command: 'test', workspace: workspace.name },
          ...(shared.harnessPorts === undefined ? {} : { harnessPorts: shared.harnessPorts }),
        })
      );
      context.ports = ports;
    }
    const dispatches = await dispatchAll(context);
    return {
      workspace,
      part,
      dispatches,
      reaped: context.reaped,
      marionette: ports?.marionette,
      log,
    };
  } finally {
    await ports?.release();
    live?.();
    if (temp !== undefined) await remove(temp).catch(() => undefined);
    await own?.close();
  }
}

/**
 * Runs one part holding what its browser takes of the host: one of the
 * browser slots, where the host counts them, and then the display for a
 * window. The slot comes first, as it does for a quiet run that holds them
 * all, so that no browser waits for a slot while it holds the display or a
 * port another is waiting for.
 */
function runPartOnHost(shared: RunShared, part: Part, beside?: SideBySide): Promise<PartOutcome> {
  const { project, name } = shared.workspace;
  const work = (): Promise<PartOutcome> => runPart(shared, part);
  return (beside?.part ?? under)(
    () =>
      holdBrowserSlot(project.host, {
        waitMs: shared.hostWaitMs,
        info: { command: 'test', checkout: project.root, workspace: name },
      }),
    () => {
      shared.onBrowser?.();
      return shared.windowed ? withDisplay(project.host, shared.hostWaitMs, work) : work();
    }
  );
}

/**
 * Runs the parts of a run, each once a browser is free for it. The chunks of a
 * split plan stand in the line together, unless the run holds the harness
 * ports as they are, which only one browser can bind at a time. A chunk may
 * get a browser of another workspace; a run that is not split stays in its own.
 */
async function runParts(
  shared: RunShared,
  parts: readonly Part[],
  browsers: UnitBrowsers,
  helpers: HelperWorkspaces
): Promise<PartOutcome[]> {
  const split = parts.length > 1;
  const inBrowser = (part: Part, home: boolean, beside?: SideBySide): Promise<PartOutcome> =>
    withUnitBrowser({ weight: part.weight, home }, shared.workspace, browsers, helpers, (ws) =>
      runPartOnHost(ws === shared.workspace ? shared : { ...shared, workspace: ws }, part, beside)
    );
  if (split && (await holdsPortsExclusively(shared.workspace, shared.plan))) {
    info(
      `The run holds the harness ports as they are, so its ${parts.length} chunks run one after another.`
    );
    const outcomes: PartOutcome[] = [];
    const inOrder = parts.toSorted((a, b) => b.weight - a.weight);
    for (const part of inOrder) outcomes.push(await inBrowser(part, true));
    return outcomes;
  }
  const beside = split ? sideBySide() : undefined;
  // Every part runs to its end before a refusal of one is thrown: none is left writing behind the run.
  const settled = await Promise.allSettled(parts.map((part) => inBrowser(part, !split, beside)));
  beside?.ended();
  const outcomes: PartOutcome[] = [];
  for (const entry of settled) {
    if (entry.status === 'rejected') throw entry.reason;
    outcomes.push(entry.value);
  }
  return outcomes;
}

/** Whether the harness skipped every file of some invocations, so that no browser wrote what a validator could judge. */
export const ranNothing = (dispatches: readonly DispatchResult[]): boolean =>
  dispatches.length > 0 &&
  dispatches.every(({ files }) => files.every((file) => !file.planned || file.status === 'SKIP'));

/**
 * Judges each chunk by its own invocations and runs its own validator on the workspace that
 * executed it, unless the harness skipped every file of the chunk.
 */
async function judgeChunks(
  outcomes: readonly PartOutcome[],
  validate: boolean
): Promise<ChunkResult[]> {
  const chunks: ChunkResult[] = [];
  for (const { workspace, part, dispatches, log } of outcomes) {
    if (part.chunk === undefined || log === undefined) continue;
    const dispatched = worstReason(dispatches.map((entry) => dispatchReason(entry.verdict)));
    const validated =
      validate && !ranNothing(dispatches)
        ? await runValidator(
            workspace,
            part.validate,
            part.env,
            `the harness output of chunk ${part.chunk}`
          )
        : undefined;
    const reason = dispatched ?? ((validated?.exit ?? 0) === 0 ? undefined : 'validate');
    chunks.push({
      index: part.chunk,
      pass: reason === undefined,
      ...(reason === undefined ? {} : { reason }),
      tests: part.tests,
      log,
      ...(validated === undefined ? {} : { validateExit: validated.exit }),
      ...(validated === undefined || validated.findings.length === 0
        ? {}
        : { validateFindings: validated.findings }),
    });
  }
  return chunks;
}

/**
 * Runs the validators of a run whose harnesses all exited clean: each chunk's
 * own, every one of them so that each chunk has its verdict, and then the
 * plan's, which judges the run as a whole, when no chunk was rejected.
 *
 * @returns The chunks as judged, the first exit status that is not 0, else 0 when a validator ran, and what those that rejected found
 */
async function validateRun(
  workspace: Workspace,
  plan: TestPlan,
  outcomes: readonly PartOutcome[]
): Promise<{ chunks: ChunkResult[] } & Pick<TestRunResult, 'validateExit' | 'validateFindings'>> {
  const chunks = await judgeChunks(outcomes, true);
  const exits = chunks.map((chunk) => chunk.validateExit);
  const rejected = exits.find((exit) => exit !== undefined && exit !== 0);
  if (rejected !== undefined) {
    const validateFindings = chunks.flatMap((chunk) => chunk.validateFindings ?? []);
    return {
      chunks,
      validateExit: rejected,
      ...(validateFindings.length === 0 ? {} : { validateFindings }),
    };
  }
  const whole = await runValidator(workspace, plan.validate, plan.env ?? {}, 'the harness output');
  const validateExit = whole?.exit ?? exits.find((exit) => exit !== undefined);
  return {
    chunks,
    ...(validateExit === undefined ? {} : { validateExit }),
    ...(whole === undefined || whole.findings.length === 0
      ? {}
      : { validateFindings: whole.findings }),
  };
}

/**
 * Keeps what later runs take from a result: how long the files of a pass took
 * and, when all of it ran in this workspace's own engine as a commit holds
 * it, the green. A red ends the greens of its tests in every workspace that
 * ran a part of it.
 */
async function keepResult(
  workspace: Workspace,
  result: RunOutcome & Pick<TestRunResult, 'dispatches'> & { ranIn: ReadonlySet<Workspace> },
  options: RunOptions
): Promise<void> {
  const red = result.reason !== undefined;
  // What came into the engine while the run built was looked at by nobody.
  const seen = (options.knownEngineTree ?? result.tree) === result.tree;
  const alone = result.ranIn.size === 1 && result.ranIn.has(workspace);
  const speaks = options.unrecorded !== true && (red || (alone && seen));
  if (speaks) await keepGreens(new Set([workspace, ...result.ranIn]), result);
  if (!red) await saveDispatchDurations(workspace.project, result.dispatches);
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
 *   `build-failed` and `lock-timeout` from the build, a browser slot of the
 *   host, the display lock, a port another FireForge run holds and the host's
 *   turn to start a harness
 */
export async function runTests(
  workspace: Workspace,
  plan: TestPlan,
  options: RunOptions = {}
): Promise<TestRunResult> {
  const prepared = await prepareEngine(workspace, plan, options);
  const { built, ended, tree } = prepared;
  try {
    const { release, ...rest } = options;
    const copied =
      release === undefined || tree === undefined
        ? undefined
        : await withTestCopy(workspace, plan, { tree, release }, (copy) =>
            runTests(copy, plan, rest)
          );
    if (copied === undefined) return await runHere(workspace, plan, rest, prepared);
    return { ...copied, ...compactFields({ built }), copy: true };
  } finally {
    ended();
  }
}

/** Runs a plan in the engine as `prepareEngine` left it, and judges the result. */
async function runHere(
  workspace: Workspace,
  plan: TestPlan,
  options: RunOptions,
  { built, ended, tree: judged }: Awaited<ReturnType<typeof prepareEngine>>
): Promise<TestRunResult> {
  let live: (() => void) | undefined;
  let sink: LogSink | undefined;
  let log: string | undefined;
  try {
    const { dir, id } = await openRunDirectory(workspace);
    live = markRunLive(id);
    log = join(dir, 'output.log');
    sink = logSink(log);
    const parts = partsOf(plan);
    const shared: RunShared = {
      workspace,
      plan,
      dir,
      id,
      line: sink.line,
      apart:
        plan.chunks !== undefined || options.beside === true || options.stopAtReds !== undefined,
      stopAtReds: options.stopAtReds,
      toTheLastFile: options.toTheLastFile === true,
      waitMs: options.waitMs ?? 0,
      hostWaitMs: options.waitMs,
      windowed: plan.headed && plan.dispatches.some((entry) => entry.suite !== 'xpcshell'),
      harnessPorts: options.harnessPorts,
      onBrowser: options.onBrowser,
      app: options.app,
      failurePatterns: (workspace.project.config.test.harnessFailurePatterns ?? []).map(
        (pattern) => new RegExp(pattern)
      ),
    };
    const { reaped, tree } = await prepareHostAndTree(workspace, {
      ...options,
      knownEngineTree: judged,
    });
    const helperTracker = createHelperWorkspaces(
      tree,
      (helperWs, { buildVerified }) =>
        prepareEngine(helperWs, plan, {
          ...options,
          knownEngineTree: undefined,
          build: false,
          buildVerified,
          helps: true,
        }),
      options
    );
    const browsers = options.browsers ?? ownLine(workspace, plannedBrowsers(plan) ?? 1);
    const outcomes = await runParts(shared, parts, browsers, helperTracker);
    ended();
    const helpers = helperTracker.used();
    const helperChunks = new Map<number, Workspace>();
    for (const outcome of outcomes) {
      if (outcome.workspace !== workspace && outcome.part.chunk !== undefined) {
        helperChunks.set(outcome.part.chunk, outcome.workspace);
      }
    }
    const dispatches = outcomes
      .flatMap((o) => o.dispatches)
      .sort((a, b) => a.run - b.run || a.index - b.index);
    const engineMoved = await detectAllEngineMoves(workspace, tree, helpers);
    let reason = engineMoved === undefined ? runReason({ plan, dispatches }) : 'inconclusive';
    const startup = outcomes
      .map((o) => harnessStartupOf(o.dispatches, o.marionette))
      .find((entry) => entry !== undefined);
    const validating: InTurn = options.validating ?? ((body) => body());
    const { chunks, validateExit, validateFindings } =
      reason === undefined
        ? await validating(() => validateRun(workspace, plan, outcomes))
        : { chunks: await judgeChunks(outcomes, false) };
    if (validateExit !== undefined && validateExit !== 0) reason = 'validate';
    // The run of a mutation laid over a clone tests something else than the engine it stands on.
    if (options.app === undefined) {
      const ranIn = new Set(outcomes.map((outcome) => outcome.workspace));
      await keepResult(workspace, { plan, tree, dispatches, ranIn, reason }, options);
    }
    const marionette = outcomes.map((o) => o.marionette).findLast((p) => p !== undefined);
    const unstartedFile = await writeUnstartedList(
      dir,
      dispatches.flatMap((entry) => entry.verdict.incomplete?.unstarted ?? [])
    );
    const helperReaped = helpers.reduce((sum, helper) => sum + helper.reaped, 0);
    return {
      pass: reason === undefined,
      plan,
      dispatches,
      log,
      tree,
      reaped: reaped + helperReaped + outcomes.reduce((sum, outcome) => sum + outcome.reaped, 0),
      ...compactFields({
        reason,
        chunks: plan.chunks === undefined ? undefined : chunks,
        built,
        engineMoved,
        harnessStartup: startup,
        marionettePort: marionette,
        validateExit,
        validateFindings,
        unstartedFile,
        helperChunks: helperChunks.size === 0 ? undefined : helperChunks,
      }),
    };
  } finally {
    live?.();
    await sink?.close();
    if (log !== undefined) await keepLog(log, options.keepLog);
  }
}
