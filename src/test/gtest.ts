// SPDX-License-Identifier: EUPL-1.2
/**
 * Native tests: running the engine's googletest cases (`mach gtest`) in a
 * workspace and judging them test by test.
 *
 * A gtest run needs two builds. The first is the workspace's own, which must
 * match the engine as for any test. The second is the gtest variant of the
 * engine's library, which holds the test code and is linked only on demand;
 * it is built as a compile of its own under a host build slot, so the tests
 * hold none.
 *
 * The tests then run in one process, which writes one record per test to a
 * structured log of its own. The verdict comes from those records
 * ({@link judgeGtest}): a process that dies takes every later test with it,
 * and the run names the test it died in.
 */
import { join } from 'node:path';

import { usageError } from '../cli/command.js';
import type { VerdictFields } from '../cli/output.js';
import { buildGtestVariant, ensureBuiltTree } from '../engine/build.js';
import { holdBrowserSlot } from '../engine/hostLocks.js';
import { runMach } from '../engine/mach.js';
import type { BuildKind } from '../engine/staleness.js';
import type { Workspace } from '../engine/workspace.js';
import { captureWorktree } from '../git/capture.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { readTextIfExists } from '../kernel/fs.js';
import type { JsonObject } from '../kernel/json.js';
import { info } from '../kernel/log.js';
import { isShuttingDown } from '../kernel/signals.js';
import { detectAllEngineMoves } from './chunkWorkspaces.js';
import {
  type ControlOutcome,
  describeLabels,
  judgeLabels,
  lacksRoom,
  mutationTargets,
  rebuild,
  underMutation,
} from './control.js';
import { type MutationRoot, refuseLabels } from './controlDiff.js';
import {
  fullerGtestLog,
  type GtestCase,
  type GtestVerdict,
  judgeGtest,
  parseGtestOutput,
} from './gtestLog.js';
import { ENGINE_MARKER, reapLeftovers, RUN_MARKER, sweepRun } from './host.js';
import { type AssertionFailure, clip } from './rawLog.js';
import { type FailureReason, type RunOptions } from './run.js';
import { keepLog, logSink, openRunDirectory } from './runDirectory.js';
import {
  controlFailure,
  controlReason,
  furtherReds,
  runFailure,
  type TestReport,
} from './verdict.js';

/** How long one gtest process may run before it is ended, unless the caller says otherwise. */
export const DEFAULT_GTEST_TIMEOUT_MS = 20 * 60_000;
/** Most failed checks one test lists in the results document and the lines a person reads. */
const MAX_FAILURES_PER_TEST = 10;

/** What a googletest filter may hold: test names, wildcards, `:` between patterns and `-` before the excluded ones. */
const FILTER = /^[A-Za-z0-9_.*?/:-]+$/;
/** Environment names mach or this run sets for the gtest process. */
const OWNED_ENV = new Set([
  'GTEST_FILTER',
  'GTEST_TOTAL_SHARDS',
  'GTEST_SHARD_INDEX',
  'MOZ_GTEST_LOG_PATH',
]);

/** What a caller asks of a gtest run. */
export interface GtestRequest {
  /**
   * googletest filters, each `Suite.Name` patterns with `*` and `?`, joined
   * by `:`. One filter may exclude tests with a `-` part; several are joined
   * and may not.
   */
  filters: readonly string[];
  /** Run the tests this many times, each in a process of its own; every repetition must pass. */
  repeat?: number;
  /** `--timeout=<seconds>`, the deadline of one gtest process. Nothing else is accepted. */
  machArgs?: readonly string[];
  /** Environment of the gtest process. */
  env?: Readonly<Record<string, string>>;
}

/** A validated gtest run. */
export interface GtestPlan {
  /** The one filter handed to googletest. */
  filter: string;
  repeat: number;
  timeoutMs: number;
  env: Readonly<Record<string, string>>;
}

/**
 * Validates a request into a plan.
 *
 * @throws `invalid-argument` for a filter googletest would not read as given,
 *   a mach argument other than `--timeout=<seconds>`, or an environment name
 *   the run sets itself
 */
export function planGtest(request: GtestRequest): GtestPlan {
  if (request.filters.length === 0) throw usageError('A gtest run needs at least one filter');
  for (const filter of request.filters) {
    if (!FILTER.test(filter)) {
      throw usageError(
        `"${filter}" is not a gtest filter`,
        'A filter is test names such as Suite.Name with * and ?, joined by ":", optionally followed by "-" and the names to leave out.'
      );
    }
  }
  if (request.filters.length > 1 && request.filters.some((filter) => filter.includes('-'))) {
    throw usageError(
      'A gtest filter that excludes tests with "-" cannot be combined with another',
      'Give one filter: the patterns to run joined by ":", then "-" and the patterns to leave out.'
    );
  }
  const joined = request.filters.join(':');
  let timeoutMs = DEFAULT_GTEST_TIMEOUT_MS;
  for (const arg of request.machArgs ?? []) {
    const seconds = /^--timeout=(\d+)$/.exec(arg)?.[1];
    if (seconds === undefined || Number(seconds) < 1) {
      throw usageError(
        `--mach-arg ${arg} is not accepted for gtest`,
        'A gtest run takes --timeout=<seconds>, the deadline of one gtest process.'
      );
    }
    timeoutMs = Number(seconds) * 1000;
  }
  const env = { ...request.env };
  for (const name of Object.keys(env)) {
    if (OWNED_ENV.has(name)) throw usageError(`${name} is set by the gtest run itself`);
  }
  return {
    // mach would read a filter that starts with "-" as an option.
    filter: joined.startsWith('-') ? `*${joined}` : joined,
    repeat: request.repeat ?? 1,
    timeoutMs,
    env,
  };
}

/** One gtest process and its verdict. */
export interface GtestRunResult {
  /** The repetition, from 1. */
  run: number;
  exitCode: number;
  /** The deadline passed and the process was ended for it. */
  timedOut: boolean;
  /** Where the records were read: the process's structured log, or its output. */
  source: 'log' | 'output';
  verdict: GtestVerdict;
  /** The tests in the order they started. */
  cases: GtestCase[];
}

/** How a gtest run ended. */
export interface GtestResult {
  pass: boolean;
  reason?: FailureReason;
  plan: GtestPlan;
  runs: GtestRunResult[];
  /** The run's complete output. */
  log: string;
  /** The engine state the run tested: a tree of its working tree. */
  tree: string;
  /** The build that ran first, when the run built. */
  built?: BuildKind;
  /** Processes of earlier or of this run that were terminated. */
  reaped: number;
  /** Engine paths that changed while the tests ran. */
  engineMoved?: string[];
}

const REASON_ORDER = ['crash', 'test-failures', 'no-tests'] as const;

/** What a run of native tests may do besides what its request says. */
export interface GtestOptions extends Pick<
  RunOptions,
  'build' | 'waitMs' | 'keepLog' | 'knownEngineTree'
> {
  /** The caller built the gtest variant of this build already, so make is not asked again. */
  variantBuilt?: boolean;
}

/**
 * Runs the engine's gtest cases a filter selects, in a workspace, and judges
 * them. Call it while holding the workspace.
 *
 * @param workspace - The workspace
 * @param request - See {@link GtestRequest}
 * @param options - As for a test run, where `waitMs` is for the host build slot
 * @returns The result; a red run is a result, not an exception
 * @throws `invalid-argument` from {@link planGtest}, `build-stale` when the
 *   build does not match and `build` is off, `build-failed` when the build or
 *   the gtest variant does not build, `lock-timeout` from the build slot or
 *   a browser slot of the host
 */
export async function runGtest(
  workspace: Workspace,
  request: GtestRequest,
  options: GtestOptions = {}
): Promise<GtestResult> {
  const plan = planGtest(request);
  // Taken before the variant is built: an edit made since then is an engine that moved.
  const { built, tree } = await ensureBuiltTree(workspace, {
    build: options.build,
    waitMs: options.waitMs,
    tree: options.knownEngineTree,
  });
  if (options.variantBuilt !== true) {
    await buildGtestVariant(workspace, { waitMs: options.waitMs });
  }
  // The gtest process is a browser at work to the host, as a harness's is.
  const slot = await holdBrowserSlot(workspace.project.host, {
    waitMs: options.waitMs,
    info: { command: 'test', checkout: workspace.project.root, workspace: workspace.name },
  });
  const { dir, id } = await openRunDirectory(workspace).catch(async (error: unknown) => {
    await slot.release();
    throw error;
  });
  const log = join(dir, 'output.log');
  const sink = logSink(log);
  const host = { engineDir: workspace.engineDir, objDir: workspace.objDir };
  try {
    let reaped = await reapLeftovers(host);
    const runs: GtestRunResult[] = [];
    for (let run = 1; run <= plan.repeat; run += 1) {
      const rawLog = join(dir, `run${run}.gtest.jsonl`);
      const args = ['gtest', '--combine-suites', '--jobs=1', plan.filter];
      info(`gtest ${plan.filter}${plan.repeat > 1 ? ` (run ${run}/${plan.repeat})` : ''}`);
      sink.line(`$ mach ${args.join(' ')}`);
      const output: string[] = [];
      const result = await runMach(workspace, args, {
        env: {
          ...plan.env,
          MOZ_GTEST_LOG_PATH: rawLog,
          [RUN_MARKER]: id,
          [ENGINE_MARKER]: workspace.engineDir,
        },
        hints: false,
        timeoutMs: plan.timeoutMs,
        onLine: (line) => {
          output.push(line);
          sink.line(line);
        },
        afterExit: async () => {
          reaped += await sweepRun(host, id);
        },
      });
      reaped += result.outlived;
      const written = await readTextIfExists(rawLog);
      const { log: records, source } = fullerGtestLog(
        written === undefined ? undefined : parseGtestOutput(written),
        parseGtestOutput(output.join('\n'))
      );
      runs.push({
        run,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        source,
        verdict: judgeGtest(records, result),
        cases: records.cases,
      });
    }
    const engineMoved = await detectAllEngineMoves(workspace, tree, []);
    const reasons = runs.map((entry) => entry.verdict.reason);
    const reason: FailureReason | undefined =
      engineMoved === undefined
        ? REASON_ORDER.find((candidate) => reasons.includes(candidate))
        : 'inconclusive';
    return {
      pass: reason === undefined,
      ...(reason === undefined ? {} : { reason }),
      plan,
      runs,
      log,
      tree,
      ...(built === undefined ? {} : { built }),
      reaped,
      ...(engineMoved === undefined ? {} : { engineMoved }),
    };
  } finally {
    await slot.release();
    await sink.close();
    await keepLog(log, options.keepLog);
  }
}

const count = (cases: readonly GtestCase[], status: GtestCase['status']): number =>
  cases.filter((entry) => entry.finished && entry.status === status).length;

/** What a crash was, for a person. */
function crashLine(run: GtestRunResult, plan: GtestPlan): string {
  const { note, unfinished } = run.verdict;
  const last = run.cases.at(-1)?.test;
  switch (note) {
    case 'timeout':
      return (
        `The gtest process was ended after ${plan.timeoutMs / 1000}s` +
        `${unfinished === undefined ? '' : ` while ${unfinished} ran`}; --mach-arg --timeout=<seconds> allows longer.`
      );
    case 'died-in-test':
      return `The gtest process died while ${unfinished ?? 'a test'} ran (exit ${run.exitCode}); no later test ran.`;
    case 'never-started':
      return (
        `The gtest process exited ${run.exitCode} before googletest started a test. ` +
        'The output above says why: the gtest variant did not build, or the browser failed to start it.'
      );
    case 'never-ended':
      return (
        `The gtest process exited ${run.exitCode} after ${last ?? 'its last test'} without ending the test program; ` +
        'tests after it may not have run.'
      );
    default:
      return `Every test ended and none failed, but the gtest process exited ${run.exitCode}.`;
  }
}

function runLines(run: GtestRunResult, result: GtestResult): string[] {
  const { reason } = run.verdict;
  const failed = run.cases.filter((entry) => entry.unexpected);
  const where = result.plan.repeat > 1 ? `run ${run.run}, ` : '';
  const lines = [
    `${reason === undefined ? 'PASS' : `FAIL ${reason}`} tests=${run.cases.length} unexpected=${failed.length}  ${where}gtest ${result.plan.filter}`,
  ];
  for (const entry of failed) {
    if (entry.failures.length === 0) lines.push(`  ${entry.test}: FAIL`);
    for (const failure of entry.failures.slice(0, MAX_FAILURES_PER_TEST)) {
      lines.push(
        `  ${entry.test}: FAIL ${clip(failure.message)}${failure.stack === undefined ? '' : ` (${failure.stack})`}`
      );
    }
    const omitted = entry.failures.length - MAX_FAILURES_PER_TEST;
    if (omitted > 0) {
      lines.push(
        `  ${entry.test}: ${omitted} more failure(s) not shown; the complete output has them`
      );
    }
  }
  if (reason === 'crash') lines.push(crashLine(run, result.plan));
  if (reason === 'no-tests') {
    lines.push(
      `No test ran: the filter ${result.plan.filter} selects none, or only disabled ones (exit ${run.exitCode}).`
    );
  }
  return lines;
}

function resultsDocument(result: GtestResult): JsonObject {
  const cases = result.runs.flatMap((run) => run.cases.map((entry) => ({ run: run.run, entry })));
  return {
    verdict: result.pass ? 'pass' : 'fail',
    pass: result.pass,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    suite: 'gtest',
    filter: result.plan.filter,
    log: result.log,
    tree: result.tree,
    runs: result.runs.map((run) => ({
      run: run.run,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      source: run.source,
      ...(run.verdict.reason === undefined ? {} : { reason: run.verdict.reason }),
      ...(run.verdict.note === undefined ? {} : { note: run.verdict.note }),
      ...(run.verdict.unfinished === undefined ? {} : { unfinished: run.verdict.unfinished }),
    })),
    tests: cases.map(({ run, entry }) => ({
      test: entry.test,
      run,
      finished: entry.finished,
      ...(entry.status === undefined ? {} : { status: entry.status }),
      unexpected: entry.unexpected,
      ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
      failures: entry.failures.slice(0, MAX_FAILURES_PER_TEST).map((failure) => ({
        message: clip(failure.message),
        ...(failure.stack === undefined ? {} : { stack: failure.stack }),
      })),
      ...(entry.failures.length > MAX_FAILURES_PER_TEST
        ? { failuresOmitted: entry.failures.length - MAX_FAILURES_PER_TEST }
        : {}),
    })),
    summary: {
      tests: cases.length,
      passed: cases.filter(({ entry }) => entry.finished && entry.status === 'PASS').length,
      failed: cases.filter(({ entry }) => entry.unexpected).length,
      skipped: cases.filter(({ entry }) => entry.finished && entry.status === 'SKIP').length,
      unfinished: cases.filter(({ entry }) => !entry.finished).length,
      reaped: result.reaped,
    },
    ...(result.built === undefined ? {} : { built: result.built }),
    ...(result.engineMoved === undefined ? {} : { engineMoved: result.engineMoved }),
  };
}

/**
 * The report of a finished gtest run: the lines a person reads, the results
 * document with one record per test, the verdict fields, and what the
 * command ends with when the run did not pass (exit 5 for a red, 14 for an
 * engine that changed under the tests).
 *
 * @param result - The run
 * @param extra - Further verdict fields, such as `results=`
 */
export function gtestReport(result: GtestResult, extra: VerdictFields = {}): TestReport {
  const deciding =
    result.runs.find((run) => run.verdict.reason === result.reason) ?? result.runs[0];
  const cases = deciding?.cases ?? [];
  const skipped = count(cases, 'SKIP');
  const fields: VerdictFields = {
    reason: result.reason,
    note: deciding?.verdict.note,
    tests: cases.length,
    unexpected: cases.filter((entry) => entry.unexpected).length,
    skipped: skipped > 0 ? skipped : undefined,
    unfinished: deciding?.verdict.unfinished,
    runs:
      result.plan.repeat > 1
        ? `${result.runs.filter((run) => run.verdict.reason === undefined).length}/${result.plan.repeat}`
        : undefined,
    'orphans-reaped': result.reaped > 0 ? result.reaped : undefined,
    log: result.log,
    ...extra,
  };
  const lines = result.runs.flatMap((run) => runLines(run, result));
  if (result.engineMoved !== undefined) {
    lines.push(
      `The engine changed while the tests ran, so the result was discarded: ${result.engineMoved.slice(0, 10).join(', ')}`
    );
  }
  const failure = runFailure(result);
  return {
    lines,
    document: resultsDocument(result),
    pass: result.pass,
    fields,
    ...(failure === undefined ? {} : { failure }),
  };
}

/** What a gtest negative control asks. */
export interface GtestControlRequest {
  /** Absolute path of the diff holding the mutation. */
  diff: string;
  /** Test names (`Suite.Test`) or failure messages the mutation must redden. */
  expect: readonly string[];
  /** Test names or failure messages the mutation is known to redden as well: left out of the unexpected ones. */
  allow?: readonly string[];
  /** Checkout directories mapped into the engine. */
  roots?: readonly MutationRoot[];
  /** When true, the gtest cases must stay green with the diff applied. */
  expectGreen?: boolean;
}

/** How a gtest negative control ended. */
export interface GtestControlResult {
  outcome: ControlOutcome;
  why?: string;
  baseline?: GtestResult;
  mutated?: GtestResult;
  targets: string[];
  restoreBuild?: 'done' | 'failed';
  engine?: string;
  diff?: string;
  red?: string[];
  unexpected?: string[];
  /** The cases had to stay green under the diff: `caught` says that they did. */
  green?: true;
}

/** How a process that somebody ended from outside exits, as itself or as mach passes it on: SIGKILL and SIGTERM. */
const ENDED_FROM_OUTSIDE = new Set([-9, 9, 137, 247, -15, 15, 143, 241]);

/**
 * The test a process died in by itself, which is a red of that test alone. One
 * that exits 0 did not die: its log is incomplete.
 */
const diedIn = ({ verdict, exitCode }: GtestRunResult): string | undefined =>
  verdict.note === 'died-in-test' && exitCode !== 0 && !ENDED_FROM_OUTSIDE.has(exitCode)
    ? verdict.unfinished
    : undefined;

/** The status of a test the process died in. */
const DIED = 'CRASH';

/** Adapts failed gtest cases to assertion-failure entries so label matching matches mochitest/xpcshell controls. */
function gtestAssertionFailures(result: GtestResult, repetition?: number): AssertionFailure[] {
  const failures: AssertionFailure[] = [];
  for (const run of result.runs) {
    if (repetition !== undefined && run.run !== repetition) continue;
    const died = diedIn(run);
    if (died !== undefined) failures.push({ assertion: died, status: DIED, expected: 'PASS' });
    for (const entry of run.cases) {
      if (!entry.unexpected) continue;
      if (entry.failures.length === 0) {
        failures.push({ assertion: entry.test, status: 'FAIL', expected: 'PASS' });
      } else {
        for (const failure of entry.failures) {
          failures.push({
            assertion: entry.test,
            status: 'FAIL',
            expected: 'PASS',
            message: failure.message,
          });
        }
      }
    }
  }
  return failures;
}

/**
 * Judges a mutated gtest run against the expected labels: every one of them
 * red. A process that died in a test is a red of that test, since native code
 * without its guard often crashes instead of failing a check. A label must
 * name the test it died in: anywhere else the crash hides what later tests
 * would have said.
 */
function judgeGtestMutated(
  control: GtestControlRequest,
  mutated: GtestResult,
  base: Omit<GtestControlResult, 'outcome' | 'why'>
): GtestControlResult {
  if (control.expectGreen === true) {
    if (mutated.pass) return { ...base, outcome: 'caught' };
    if (mutated.reason === 'inconclusive') {
      return {
        ...base,
        outcome: 'inconclusive',
        why: 'the engine changed while the mutated gtest ran',
      };
    }
    return {
      ...base,
      outcome: 'wrong-red',
      why: `expected the gtest cases to stay green with the diff applied (reason=${mutated.reason ?? 'unknown'})`,
    };
  }
  if (mutated.pass) {
    return { ...base, outcome: 'missed', why: 'the gtest cases stayed green with the mutation' };
  }
  if (mutated.reason === 'inconclusive') {
    return {
      ...base,
      outcome: 'inconclusive',
      why: 'the engine changed while the mutated gtest ran',
    };
  }
  const wanted = control.expect.map((label) => JSON.stringify(label)).join(', ');
  const reds = mutated.runs.filter((run) => run.verdict.reason !== undefined);
  if (!reds.every((run) => run.verdict.reason === 'test-failures' || diedIn(run) !== undefined)) {
    return {
      ...base,
      outcome: 'wrong-red',
      why: `expected ${wanted}; gtest failed with reason=${mutated.reason ?? 'unknown'} instead of failing cases`,
    };
  }
  const allow = control.allow ?? [];
  const all = gtestAssertionFailures(mutated);
  const judged = judgeLabels(control.expect, all, allow);
  if (!judged.matched) {
    const also =
      allow.length === 0
        ? ''
        : ` (allowed besides: ${allow.map((label) => JSON.stringify(label)).join(', ')})`;
    return {
      ...base,
      outcome: 'wrong-red',
      why: `expected ${wanted}${also}; gtest was red at ${describeLabels(all)}`,
    };
  }
  const elsewhere = judged.unrelated.find((entry) => entry.status === DIED);
  if (elsewhere !== undefined) {
    return {
      ...base,
      outcome: 'wrong-red',
      why: `expected ${wanted}; the gtest process died in ${elsewhere.assertion}, which no label names, so later tests did not run`,
    };
  }
  for (let rep = 1; rep <= mutated.plan.repeat; rep += 1) {
    const reds = gtestAssertionFailures(mutated, rep);
    if (judgeLabels(control.expect, reds).missing.length > 0) {
      return {
        ...base,
        outcome: 'wrong-red',
        why: `expected ${wanted} in every repetition; repetition ${rep} was red at ${describeLabels(reds)}`,
      };
    }
  }
  return { ...base, outcome: 'caught' };
}

/**
 * Runs a negative control against native googletest cases: verifies the baseline
 * passes (unless `expectGreen`), applies the diff inside a journal transaction,
 * rebuilds and runs `mach gtest`, restores the engine, and rebuilds the clean state.
 */
export async function runGtestControl(
  workspace: Workspace,
  request: GtestRequest,
  control: GtestControlRequest,
  options: GtestOptions = {}
): Promise<GtestControlResult> {
  planGtest(request);
  refuseLabels({ expect: control.expect, allow: control.allow, green: control.expectGreen });
  const allow = control.allow ?? [];
  const mutation = [workspace, control.diff, control.roots ?? []] as const;
  let { targets, hash: diff } = await mutationTargets(...mutation);
  let paths = targets.map((target) => target.path);
  const full = await lacksRoom(workspace);
  if (full !== undefined) return { outcome: 'inconclusive', why: full, targets: paths, diff };
  const found = options.knownEngineTree ?? (await captureWorktree(workspace.engineDir));
  let engine = found;
  let baseline: GtestResult | undefined;
  if (control.expectGreen !== true) {
    info('Running gtest without the mutation first: a control needs it green.');
    baseline = await runGtest(workspace, request, options);
    engine = baseline.tree;
    if (baseline.reason === 'inconclusive') {
      return {
        outcome: 'inconclusive',
        why: 'the engine changed while the unmutated gtest ran',
        baseline,
        targets: paths,
        engine,
        diff,
      };
    }
    if (!baseline.pass) {
      return {
        outcome: 'baseline-red',
        why: `gtest is not green without the mutation (reason=${baseline.reason ?? 'unknown'})`,
        baseline,
        targets: paths,
        engine,
        diff,
      };
    }
    // An edit made while the build waited is in the engine the cases were green on, so it stays in the mutated one.
    if (engine !== found) {
      ({ targets, hash: diff } = await mutationTargets(...mutation));
      paths = targets.map((target) => target.path);
    }
  }
  let mutated: GtestResult;
  let restoreBuild: 'done' | 'failed' | undefined;
  try {
    // Whatever tree and variant the caller knew, the engine under the mutation is another one.
    mutated = await underMutation(workspace, targets, () =>
      runGtest(workspace, request, {
        ...options,
        build: true,
        knownEngineTree: undefined,
        variantBuilt: false,
      })
    );
  } finally {
    if (!isShuttingDown()) restoreBuild = await rebuild(workspace, options);
  }
  const failures = gtestAssertionFailures(mutated);
  const base: Omit<GtestControlResult, 'outcome' | 'why'> = {
    ...(baseline === undefined ? {} : { baseline }),
    mutated,
    targets: paths,
    engine,
    diff,
    ...(control.expectGreen === true ? { green: true as const } : {}),
    red: [...new Set(failures.map((entry) => entry.assertion))],
    unexpected: [
      ...new Set(
        judgeLabels(control.expect, failures, allow).unrelated.map((entry) => entry.assertion)
      ),
    ],
    ...(restoreBuild === undefined ? {} : { restoreBuild }),
  };
  return judgeGtestMutated(control, mutated, base);
}

/** Formats a gtest negative control result into a CLI TestReport. */
export function gtestControlReport(
  result: GtestControlResult,
  extra: VerdictFields = {}
): TestReport {
  const pass = result.outcome === 'caught';
  const held = pass ? 'held' : 'not-held';
  const control =
    result.green === true && result.outcome !== 'inconclusive' ? held : result.outcome;
  const lines = [
    `${pass ? 'PASS' : 'FAIL'} gtest control=${control} targets=${result.targets.join(',')}`,
  ];
  if (result.why !== undefined) lines.push(`  ${result.why}`);
  lines.push(...furtherReds(result).map((line) => `  ${line}`));
  if (result.restoreBuild === 'failed') {
    lines.push('  Warning: rebuilding the restored engine failed.');
  }
  const document: JsonObject = {
    verdict: pass ? 'pass' : 'fail',
    pass,
    control,
    suite: 'gtest',
    ...(result.why === undefined ? {} : { why: result.why }),
    targets: result.targets,
    ...(result.engine === undefined ? {} : { engine: result.engine }),
    ...(result.diff === undefined ? {} : { diff: result.diff }),
    ...(result.red === undefined ? {} : { red: result.red }),
    ...(result.unexpected === undefined ? {} : { unexpected: result.unexpected }),
    ...(result.restoreBuild === undefined ? {} : { restoreBuild: result.restoreBuild }),
    ...(result.baseline === undefined ? {} : { baseline: resultsDocument(result.baseline) }),
    ...(result.mutated === undefined ? {} : { mutated: resultsDocument(result.mutated) }),
  };
  const fields: VerdictFields = {
    reason: control === 'not-held' ? 'control-not-held' : controlReason(result.outcome),
    control,
    targets: result.targets.length,
    log: result.mutated?.log ?? result.baseline?.log,
    ...extra,
  };
  const failure =
    control === 'not-held'
      ? new FireForgeError(
          'control-not-held',
          `The gtest cases did not stay green with the diff applied: ${result.why ?? ''}.`,
          { exitCode: ExitCode.BUILD_ERROR }
        )
      : controlFailure(result);
  return {
    lines,
    document,
    pass,
    fields,
    ...(failure === undefined ? {} : { failure }),
  };
}
