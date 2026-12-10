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
 * A plan split over browsers runs its chunks side by side, each as the whole
 * run is without the split: one harness at a time, with a run marker, ports,
 * a temporary folder, a test list, an upload directory and a log of its own.
 * A run that a caller starts beside another one in the same workspace gets
 * the same; such runs prepare the engine one at a time and spare each
 * other's processes and directories.
 *
 * The run is judged as a whole: every dispatch of every repetition must
 * pass, the engine must not have changed under the harness and every
 * browser must have started (otherwise the result is inconclusive), and a
 * validator, when given, must accept what the harness produced.
 */
import { join, resolve } from 'node:path';

import { ensureBuilt } from '../engine/build.js';
import { holdBrowserSlot, withDisplay } from '../engine/hostLocks.js';
import { testsUnknownToBuild } from '../engine/installManifests.js';
import { runMach } from '../engine/mach.js';
import {
  type BuildKind,
  buildStaleness,
  interruptedBuild,
  readBuildBaseline,
} from '../engine/staleness.js';
import type { Workspace } from '../engine/workspace.js';
import { captureWorktree } from '../git/capture.js';
import { toError } from '../kernel/errors.js';
import { copyFile, ensureDir, makeTempDir, readTextIfExists, remove } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { info, warn } from '../kernel/log.js';
import { run } from '../kernel/process/spawn.js';
import { s } from '../kernel/schema.js';
import { type InTurn, inTurns } from '../kernel/turns.js';
import { defineStateSection, readStateIfReadable, updateState } from '../project/state.js';
import {
  createMarkerTracker,
  type HarnessVerdict,
  isSilentSegfault,
  judgeDispatch,
  parseApplicationTimeout,
  type StartMarkers,
  testsStarted,
} from './classify.js';
import { type DirectLaunch, resolveDirectHarness } from './directHarness.js';
import { saveDispatchDurations } from './durations.js';
import {
  ENGINE_MARKER,
  harnessFallsBack,
  markRunLive,
  openRunPorts,
  RUN_MARKER,
  type RunPorts,
  sweepRun,
} from './host.js';
import { appArguments, type RunApp } from './overlay.js';
import {
  type PlannedChunk,
  type PlannedDispatch,
  refusal,
  shuffled,
  type Suite,
  type TestPlan,
  type Validator,
} from './plan.js';
import { type AssertionFailure, type RawTestLog, readRawTestLog, type TaskTime } from './rawLog.js';
import {
  detectEngineMove,
  type LogSink,
  logSink,
  openRunDirectory,
  prepareHostAndTree,
} from './runDirectory.js';
import { type SideBySide, sideBySide, under } from './sideBySide.js';
import { appPathArguments, repairStaleInstallLink, withRunTempDir } from './xpcshell.js';

/** Retries of a dispatch the harness itself failed. */
const HARNESS_RETRIES = 2;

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
  /** The harness reported the application timed out while this file ran, and the browser's process tree was ended at once. */
  timedOut?: true;
}

/** One mach invocation and its verdict. */
export interface DispatchResult {
  run: number;
  /** Its place among the plan's invocations of one repetition, from 1. */
  index: number;
  /** The chunk of a split run it belongs to, from 1. */
  chunk?: number;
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
   * Known clean engine tree hash for read-only overlay runs inside an active
   * session: avoids redundant full-tree `captureWorktree` scans per control.
   */
  knownEngineTree?: string;
  /** Skip pre-run leftover sweep and overlay pruning between pooled runs in an active session. */
  skipLeftovers?: boolean;
  /** Skip post-run full-tree `captureWorktree` drift scan (verified once at session end instead). */
  skipPostTreeCheck?: boolean;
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
      // Absent for a plan that is not split, whose key is then what it always was.
      chunks: plan.chunks?.map((chunk) => ({
        dispatches: chunk.dispatches.length,
        env: Object.entries(chunk.env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        validate: chunk.validate ?? null,
      })),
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

/** Pairs each planned path with what the raw log, or else the stream, says about it. */
function fileResults(
  paths: readonly string[],
  raw: RawTestLog | undefined,
  streamedStarts: readonly string[],
  where: { run: number; dispatch: number },
  timeout?: Attempt['timeout']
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
  if (timeout !== undefined) {
    // The file the harness names, else the one that was running: started and not ended.
    const running = files.filter((file) => file.planned && file.started && !file.finished);
    const named = running.find(
      (file) => timeout.test !== undefined && same(timeout.test, file.test)
    );
    const target = named ?? running.at(-1);
    if (target !== undefined) {
      target.timedOut = true;
      target.unexpected = true;
      target.status = 'TIMEOUT';
      target.expected ??= 'OK';
      target.message = `application timed out after ${timeout.seconds} seconds with no output`;
    }
  }
  return files;
}

/** What one browser of a run works through: the whole plan, or one chunk of a split one. */
interface Part {
  /** The chunk's place, from 1; undefined for a run that is not split. */
  chunk: number | undefined;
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

/** The environment that makes a directory the temporary folder of a harness and everything it starts. */
const tempEnvironment = (temp: string): Record<string, string> => ({
  TMPDIR: temp,
  TMP: temp,
  TEMP: temp,
});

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
    ...part.env,
    ...(part.uploadDir === undefined ? {} : { MOZ_UPLOAD_DIR: part.uploadDir }),
    ...(dispatch.suite === 'generic' && !plan.headed ? { MOZ_HEADLESS: '1' } : {}),
    ...(context.temp === undefined ? {} : tempEnvironment(context.temp)),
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
  /** The harness's report that the application timed out, when it gave one. */
  timeout?: { seconds: number; test: string | undefined; line: string };
}

/** One attempt of one dispatch: direct Python runner when available (with mach fallback), else mach. */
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
    const markers = createMarkerTracker();
    let timeout: Attempt['timeout'];
    const started =
      dispatch.suite === 'xpcshell' ? undefined : await context.ports?.guardStart(dispatch.suite);
    try {
      const result = await runMach(workspace, args, {
        env,
        ...(launch === undefined ? {} : { direct: launch }),
        hints: false,
        ...(context.tag === '' ? {} : { tag: context.tag }),
        ...(plan.throttle === true ? { background: true } : {}),
        stopWhen: (line) => {
          const reported = parseApplicationTimeout(line);
          if (reported === undefined || timeout !== undefined) return false;
          timeout = { ...reported, line: line.trim() };
          return true;
        },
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
        ...(timeout === undefined || !result.stopped ? {} : { timeout }),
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
    if (
      direct === undefined ||
      first.exitCode === 0 ||
      first.timeout !== undefined ||
      first.markers.started.length > 0
    ) {
      return first;
    }
    const raw = await readRawTestLog(rawLog);
    if (raw !== undefined && (raw.started.length > 0 || raw.results.length > 0)) {
      return first;
    }
    info('Direct harness launch failed before tests started; falling back to mach.');
    await remove(rawLog).catch(() => undefined);
    return invoke(env, undefined);
  };
  const env = harnessEnvironment(context, dispatch);
  if (dispatch.suite !== 'xpcshell') return execute(env);
  return withRunTempDir(env, async (scoped) => {
    const first = await execute(scoped);
    if (first.exitCode === 0 || !(await repairStaleInstallLink(workspace.objDir, first.output))) {
      return first;
    }
    await remove(rawLog);
    return { ...(await execute(scoped)), launches: 2 };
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
        ...(context.part.chunk === undefined ? {} : { chunk: context.part.chunk }),
        suite: dispatch.suite,
        paths: dispatch.paths,
        exitCode: outcome.exitCode,
        attempts: launches,
        verdict,
        silentSegfault: isSilentSegfault(outcome.exitCode, outcome.output),
        files: fileResults(
          dispatch.paths,
          raw,
          outcome.markers.started,
          { run: where.run, dispatch: where.index },
          outcome.timeout
        ),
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
 * test file never makes a build stale, so no build does this. The backend
 * rewrites what a running harness reads, so `idle` is awaited before it is
 * generated.
 */
async function installNewTests(
  workspace: Workspace,
  plan: TestPlan,
  idle: () => Promise<void>
): Promise<void> {
  const paths = plan.dispatches
    .filter((entry) => entry.suite !== 'generic')
    .flatMap((entry) => entry.paths);
  const unknown = await testsUnknownToBuild(workspace.engineDir, workspace.objDir, paths);
  if (unknown.length === 0) return;
  await idle();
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
 * @returns The build that ran, and what the run calls once its last harness has ended
 */
async function prepareEngine(
  workspace: Workspace,
  plan: TestPlan,
  options: RunOptions
): Promise<{ built: BuildKind | undefined; ended: () => void }> {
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
    // The check is made twice only where another run is at work.
    if (use.harnesses.size > 0 && (await buildStaleness(workspace)).state !== 'fresh') {
      await idle('a build');
    }
    const built = (await ensureBuilt(workspace, options))?.kind;
    await installNewTests(workspace, plan, () => idle('a new test backend'));
    let ended: () => void = () => undefined;
    const harnesses = new Promise<void>((settle) => {
      ended = settle;
    });
    use.harnesses.add(harnesses);
    return {
      built,
      ended: () => {
        use.harnesses.delete(harnesses);
        ended();
      },
    };
  });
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

async function runValidator(
  workspace: Workspace,
  validate: Validator | undefined,
  env: Readonly<Record<string, string>>,
  what: string
): Promise<number | undefined> {
  if (validate === undefined) return undefined;
  const [program, ...args] = validate.command;
  if (program === undefined) return undefined;
  info(`Validating ${what}: ${validate.command.join(' ')}`);
  const result = await run(program, args, {
    cwd: validate.cwd,
    env: { ...env, ...validatorEnvironment(workspace) },
    onLine: (line) => {
      info(line);
    },
  });
  return result.exitCode;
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
      results.push(
        await runDispatch(context, dispatch, { run: repetition, index: part.offset + index + 1 })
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
}

/**
 * The browsers of this process take their ports one at a time: two that ask
 * for a shared lock in the same instant meet in its gate, and one that does
 * not wait would be refused for the other.
 */
const openingPorts = inTurns();

/** What one part of a run gave. */
interface PartOutcome {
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
          fallback: harnessFallsBack(runtests),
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
    return { part, dispatches, reaped: context.reaped, marionette: ports?.marionette, log };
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
  return (beside?.part ?? under)(
    () =>
      holdBrowserSlot(project.host, {
        waitMs: shared.hostWaitMs,
        info: { command: 'test', checkout: project.root, workspace: name },
      }),
    () =>
      shared.windowed
        ? withDisplay(project.host, shared.hostWaitMs, () => runPart(shared, part))
        : runPart(shared, part)
  );
}

/**
 * Runs the parts of a run: the chunks of a split plan side by side, each
 * with a browser of its own, unless the run holds the harness ports as they
 * are, which only one browser can bind at a time.
 */
async function runParts(shared: RunShared, parts: readonly Part[]): Promise<PartOutcome[]> {
  if (parts.length > 1 && (await holdsPortsExclusively(shared.workspace, shared.plan))) {
    info(
      `The run holds the harness ports as they are, so its ${parts.length} chunks run one after another.`
    );
    const outcomes: PartOutcome[] = [];
    for (const part of parts) outcomes.push(await runPartOnHost(shared, part));
    return outcomes;
  }
  const beside = parts.length > 1 ? sideBySide() : undefined;
  // Every part runs to its end before a refusal of one is thrown: none is left writing behind the run.
  const settled = await Promise.allSettled(
    parts.map((part) => runPartOnHost(shared, part, beside))
  );
  beside?.ended();
  const outcomes: PartOutcome[] = [];
  for (const entry of settled) {
    if (entry.status === 'rejected') throw entry.reason;
    outcomes.push(entry.value);
  }
  return outcomes;
}

/** Judges each chunk by its own invocations and runs its own validator, when the run is green so far. */
async function judgeChunks(
  workspace: Workspace,
  outcomes: readonly PartOutcome[],
  validate: boolean
): Promise<ChunkResult[]> {
  const chunks: ChunkResult[] = [];
  for (const { part, dispatches, log } of outcomes) {
    if (part.chunk === undefined || log === undefined) continue;
    const dispatched = worstReason(dispatches.map((entry) => dispatchReason(entry.verdict)));
    const validateExit = validate
      ? await runValidator(
          workspace,
          part.validate,
          part.env,
          `the harness output of chunk ${part.chunk}`
        )
      : undefined;
    const reason = dispatched ?? ((validateExit ?? 0) === 0 ? undefined : 'validate');
    chunks.push({
      index: part.chunk,
      pass: reason === undefined,
      ...(reason === undefined ? {} : { reason }),
      tests: part.tests,
      log,
      ...(validateExit === undefined ? {} : { validateExit }),
    });
  }
  return chunks;
}

/**
 * Runs the validators of a run whose harnesses all exited clean: each chunk's
 * own, every one of them so that each chunk has its verdict, and then the
 * plan's, which judges the run as a whole, when no chunk was rejected.
 *
 * @returns The chunks as judged, and the first exit status that is not 0, else 0 when a validator ran
 */
async function validateRun(
  workspace: Workspace,
  plan: TestPlan,
  outcomes: readonly PartOutcome[]
): Promise<{ chunks: ChunkResult[]; validateExit: number | undefined }> {
  const chunks = await judgeChunks(workspace, outcomes, true);
  const exits = chunks.map((chunk) => chunk.validateExit);
  const rejected = exits.find((exit) => exit !== undefined && exit !== 0);
  if (rejected !== undefined) return { chunks, validateExit: rejected };
  const whole = await runValidator(workspace, plan.validate, plan.env ?? {}, 'the harness output');
  return { chunks, validateExit: whole ?? exits.find((exit) => exit !== undefined) };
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
  const { built, ended } = await prepareEngine(workspace, plan, options);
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
      apart: plan.chunks !== undefined || options.beside === true,
      waitMs: options.waitMs ?? 0,
      hostWaitMs: options.waitMs,
      windowed: plan.headed && plan.dispatches.some((entry) => entry.suite !== 'xpcshell'),
      harnessPorts: options.harnessPorts,
      app: options.app,
      failurePatterns: (workspace.project.config.test.harnessFailurePatterns ?? []).map(
        (pattern) => new RegExp(pattern)
      ),
    };
    const { reaped, tree } = await prepareHostAndTree(workspace, options);
    const outcomes = await runParts(shared, parts);
    ended();
    const dispatches = outcomes
      .flatMap((o) => o.dispatches)
      .sort((a, b) => a.run - b.run || a.index - b.index);
    const engineMoved =
      options.skipPostTreeCheck === true ? undefined : await detectEngineMove(workspace, tree);
    let reason = engineMoved === undefined ? runReason(dispatches) : 'inconclusive';
    const startup = outcomes
      .map((o) => harnessStartupOf(o.dispatches, o.marionette))
      .find((entry) => entry !== undefined);
    const validating: InTurn = options.validating ?? ((body) => body());
    const { chunks, validateExit } =
      reason === undefined
        ? await validating(() => validateRun(workspace, plan, outcomes))
        : { chunks: await judgeChunks(workspace, outcomes, false), validateExit: undefined };
    if (validateExit !== undefined && validateExit !== 0) reason = 'validate';
    if (reason === undefined && options.app === undefined) {
      await recordGreen(workspace, plan, tree, dispatches);
      await saveDispatchDurations(
        workspace.project.host,
        workspace.project.checkout.key,
        dispatches
      );
    }
    const marionette = outcomes.map((o) => o.marionette).findLast((p) => p !== undefined);
    return {
      pass: reason === undefined,
      ...(reason === undefined ? {} : { reason }),
      plan,
      dispatches,
      ...(plan.chunks === undefined ? {} : { chunks }),
      log,
      tree,
      ...(built === undefined ? {} : { built }),
      reaped: reaped + outcomes.reduce((sum, outcome) => sum + outcome.reaped, 0),
      ...(engineMoved === undefined ? {} : { engineMoved }),
      ...(startup === undefined ? {} : { harnessStartup: startup }),
      ...(marionette === undefined ? {} : { marionettePort: marionette }),
      ...(validateExit === undefined ? {} : { validateExit }),
    };
  } finally {
    ended();
    live?.();
    await sink?.close();
    if (options.keepLog !== undefined && log !== undefined) {
      await copyFile(log, options.keepLog).catch((error: unknown) => {
        warn(
          `Could not keep the run's output at ${options.keepLog ?? ''}: ${toError(error).message}`
        );
      });
    }
  }
}
