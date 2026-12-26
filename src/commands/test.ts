// SPDX-License-Identifier: EUPL-1.2
import { join, resolve } from 'node:path';

import {
  type Affected,
  affectedJson,
  affectedTests,
  renderAffected,
  topAffectedReasons,
} from '../check/affected.js';
import { requireConsumed, requireUnmoved } from '../check/gateHead.js';
import { waitForHostCapacity } from '../check/hostBackpressure.js';
import { arg, defineCommand, lockWaitMs, opt, usageError } from '../cli/command.js';
import type { Out, VerdictFields } from '../cli/output.js';
import { withHostAwake } from '../engine/hostLocks.js';
import type { Workspace } from '../engine/workspace.js';
import { captureWorktree } from '../git/capture.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { pathInfo, readTextIfExists } from '../kernel/fs.js';
import { info, warn } from '../kernel/log.js';
import { checkoutEngine, checkoutLacks, mutationRoots } from '../mode/changes.js';
import { describeForeign, foreignFiles } from '../mode/foreign.js';
import { deployComponents, withWorkspace } from '../mode/workspace.js';
import { engineRelative, loadProject, type Project } from '../project/project.js';
import { runControl, runHeld } from '../test/control.js';
import { preflightControl } from '../test/controlDiff.js';
import { cleanCheckout, recordControlRun } from '../test/controlRecord.js';
import { readTestDurations } from '../test/durations.js';
import {
  gtestControlReport,
  gtestReport,
  planGtest,
  runGtest,
  runGtestControl,
} from '../test/gtest.js';
import { requireThrottle, resolveProfileFiles } from '../test/options.js';
import {
  envAssignments,
  planTests,
  refuseMissingPaths,
  type TestPlan,
  type TestRequest,
} from '../test/plan.js';
import { describeLostPref, type LostPref, lostPrefs } from '../test/prefPins.js';
import { type RunOptions, runTests } from '../test/run.js';
import { clearDeadCopies } from '../test/testCopy.js';
import {
  controlReport,
  heldReport,
  refusalLines,
  refusalVerdict,
  runReport,
  type TestReport,
  writeResults,
} from '../test/verdict.js';
import { workspaceOptions } from './workspace.js';

/** The files a change affects, as the paths a run takes. */
const affectedPaths = (found: Affected | undefined): string[] =>
  found === undefined ? [] : found.tests.map((test) => test.path);

/** The report of a run that starts no harness: the listing of what is affected, or a change that affects nothing. */
function idleReport(
  found: Affected | undefined,
  listing: boolean,
  requested: readonly string[],
  explicit: readonly string[]
): TestReport | undefined {
  if (found === undefined || !(listing || requested.length === 0)) return undefined;
  const fields = { note: listing ? 'list' : 'nothing-affected' };
  const listed = listing ? explicit.map((path) => ({ path })) : [];
  return {
    lines: [],
    document: { verdict: 'pass', pass: true, tests: listed, ...fields },
    pass: true,
    fields,
  };
}

/**
 * The report of a run whose `--results` document could not be written: a red
 * run keeps its verdict and exit code, and a green one fails, since what it
 * was asked to leave behind is missing.
 */
function withoutResults(report: TestReport, path: string, error: Error): TestReport {
  const said = `The results document could not be written to ${path}: ${error.message}`;
  const fields = { ...report.fields, results: undefined };
  if (report.failure !== undefined) {
    warn(said);
    return { ...report, fields };
  }
  const reason = 'results-unwritable';
  return {
    lines: report.lines,
    document: { ...report.document, verdict: 'fail', pass: false, reason },
    pass: false,
    fields: { ...fields, reason },
    failure: new FireForgeError(reason, said, {
      exitCode: ExitCode.GENERAL_ERROR,
      hint: 'The tests passed. Name a path that can be written and run them again.',
    }),
  };
}

/** The options that shape what a plan holds and how it is cut. */
interface PlanOptions {
  standalone: boolean;
  shard: boolean | undefined;
  affected: boolean;
  headed: boolean;
  browsers: number | undefined;
  repeat: number;
  shuffle: number | undefined;
  machArg: readonly string[];
  env: readonly string[];
  coverage: string | undefined;
  throttle: boolean;
}

/** Reads non-empty test paths from a previous run's `unstarted.txt` file or run directory. */
async function readUnstartedPaths(cwd: string, target: string): Promise<string[]> {
  const resolved = resolve(cwd, target);
  const stat = await pathInfo(resolved);
  const file = stat?.kind === 'directory' ? join(resolved, 'unstarted.txt') : resolved;
  const text = await readTextIfExists(file);
  if (text === undefined) {
    throw new FireForgeError('invalid-argument', `No unstarted test list found at ${file}.`, {
      exitCode: ExitCode.INVALID_ARGUMENT,
      hint: 'Pass the unstarted.txt path or run directory printed by a previous incomplete run.',
    });
  }
  const paths = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  if (paths.length === 0) {
    throw new FireForgeError('invalid-argument', `${file} lists no unstarted test files.`, {
      exitCode: ExitCode.INVALID_ARGUMENT,
    });
  }
  return paths;
}

/** What `planTests` is asked for. */
function requestOf(
  opts: PlanOptions,
  paths: readonly string[],
  profileFiles: readonly string[],
  cut: Pick<TestRequest, 'browsers' | 'runAlone' | 'weights'>
): TestRequest {
  // Large --affected runs use one-browser by default so 100s of affected files
  // do not spawn 100s of separate mach + Firefox cold startups; explicit --shard opts back in.
  const dispatch = opts.standalone
    ? 'standalone'
    : opts.shard === true
      ? 'shards'
      : opts.shard === false || (opts.affected && paths.length > 1)
        ? 'one-browser'
        : 'shards';
  return {
    paths,
    ...cut,
    dispatch,
    headed: opts.headed,
    repeat: opts.repeat,
    ...(opts.shuffle === undefined ? {} : { shuffle: opts.shuffle }),
    machArgs: opts.machArg,
    env: envAssignments(opts.env),
    ...(opts.coverage === undefined ? {} : { coverageDir: opts.coverage }),
    ...(opts.throttle ? { throttle: true } : {}),
    ...(profileFiles.length === 0 ? {} : { profileFiles }),
  };
}

/** Affected-test count above which `--affected` prints a fan-out summary. */
const FAN_OUT_THRESHOLD = 25;
/** Most fan-out reasons shown in `--affected` summaries and `--max` refusals. */
const FAN_OUT_LIMIT = 5;

/** Throws `affected-limit` when `--affected` exceeds `--max`, listing widest fan-out reasons. */
function enforceAffectedLimit(found: Affected, max: number | undefined, listing: boolean): void {
  if (listing || max === undefined || found.tests.length <= max) return;
  const top = topAffectedReasons(found, FAN_OUT_LIMIT);
  const summary =
    top.length === 0
      ? ''
      : ` Widest fan-out: ${top.map(({ reason, count }) => `${reason} (${count})`).join(', ')}.`;
  throw new FireForgeError(
    'affected-limit',
    `--affected selected ${found.tests.length} test file(s), above --max ${max}.${summary}`,
    {
      exitCode: ExitCode.GENERAL_ERROR,
      hint: 'Inspect with --affected --list, raise --max, or run targeted test paths directly.',
    }
  );
}

/** Finds what the change affects and tells the person: the notes and the count on stderr, the files on stdout. */
async function announceAffected(
  out: Out,
  project: Project,
  since: string | undefined,
  explicit: readonly string[] = []
): Promise<Affected> {
  const found = await affectedTests(project, since === undefined ? {} : { since });
  for (const note of found.notes) warn(note);
  info(
    `${found.tests.length} test file(s) affected by the ${found.changed} path(s) changed since ${found.since}.`
  );
  for (const line of renderAffected(found)) out.line(line);
  if (explicit.length > 0) {
    const affectedSet = new Set(affectedPaths(found));
    for (const extraPath of explicit) {
      if (!affectedSet.has(extraPath)) out.line(`${extraPath}  (explicit)`);
    }
  }
  if (found.tests.length >= FAN_OUT_THRESHOLD) {
    const top = topAffectedReasons(found, FAN_OUT_LIMIT);
    if (top.length > 0) {
      info(
        `Top fan-out reasons: ${top.map(({ reason, count }) => `${reason} (${count})`).join(', ')}.`
      );
    }
  }
  return found;
}

/** What a run of this command passes to every run of tests it makes. */
type TestRun = { build: boolean; waitMs: number } & Pick<
  RunOptions,
  'keepLog' | 'knownEngineTree' | 'unrecorded'
>;

/** Warns of the files of an engine tree nobody accounts for. Returns their field of the verdict line. */
async function foreignField(
  workspace: Workspace,
  tree: string
): Promise<{ 'foreign-files'?: number }> {
  const foreign = await foreignFiles(workspace, tree);
  if (foreign.length === 0) return {};
  warn(
    `These tests say nothing about a commit: ${describeForeign(workspace, foreign)}. ` +
      'A pass is not recorded, and "fireforge gate" refuses this engine.'
  );
  return { 'foreign-files': foreign.length };
}

/**
 * Looks at the engine once for all that follows until something writes into
 * it, and says which of its files nobody accounts for: a deliberate
 * experiment is run, but its result stands for no commit.
 */
async function lookAtEngine(
  workspace: Workspace,
  params: Pick<WorkspaceExecutionParams, 'run' | 'extra' | 'against'>
): Promise<Pick<WorkspaceExecutionParams, 'run' | 'extra' | 'against'>> {
  const tree = await captureWorktree(workspace.engineDir);
  const run = { ...params.run, knownEngineTree: tree };
  const foreign = await foreignField(workspace, tree);
  if (foreign['foreign-files'] === undefined) return { ...params, run };
  return {
    run: { ...run, unrecorded: true },
    extra: { ...params.extra, ...foreign },
    against: undefined,
  };
}

/**
 * The commit a control's run says something about: the one that was checked
 * out before the workspace was prepared, unless the engine was written to
 * since it was looked at, or holds files the commit does not have. It is
 * asked once the run is over, since a workspace given back during the run is
 * prepared again.
 */
async function judgedCommit(
  workspace: Workspace,
  params: Pick<WorkspaceExecutionParams, 'run' | 'against'>,
  engine: string | undefined
): Promise<WorkspaceExecutionParams['against']> {
  const { run, against } = params;
  if (against === undefined || engine !== run.knownEngineTree) return undefined;
  try {
    await requireUnmoved(workspace.project, against.commit);
    await requireConsumed(workspace, against.commit);
    return against;
  } catch (error: unknown) {
    warn(`This run proves nothing for a commit: ${toError(error).message}`);
    return undefined;
  }
}

interface WorkspaceExecutionParams {
  project: Project;
  paths: readonly string[];
  requested: readonly string[];
  profileFiles: readonly string[];
  gtest:
    | {
        filters: readonly string[];
        repeat: number;
        machArgs: readonly string[];
        env: Readonly<Record<string, string>>;
      }
    | undefined;
  opts: PlanOptions & {
    control: string | undefined;
    expect: readonly string[];
    allow: readonly string[];
    expectGreen: boolean;
    overlay: 'off' | 'on' | undefined;
  };
  run: TestRun;
  extra: Readonly<Record<string, string | number | undefined>>;
  against: { commit: string; tree: string } | undefined;
  onLost: (prefs: readonly LostPref[]) => void;
}

/** The plan of the requested tests, and the prefs their manifests take back from the command line. */
async function planRequested(
  workspace: Workspace,
  { requested, profileFiles, opts, onLost }: WorkspaceExecutionParams
): Promise<TestPlan> {
  const { project, engineDir } = workspace;
  const { browsers: usual, runAlone } = project.config.test;
  // The project's number is for runs that can be split: a window or a coverage run is one browser.
  const browsers = opts.browsers ?? (opts.headed || opts.coverage !== undefined ? 1 : usual);
  const plan = await planTests(
    engineDir,
    requestOf(opts, requested, profileFiles, {
      browsers,
      ...(runAlone === undefined ? {} : { runAlone }),
      ...(browsers < 2 ? {} : { weights: await readTestDurations(project) }),
    })
  );
  const lost = await lostPrefs(engineDir, plan.tests, opts.machArg);
  for (const pref of lost) warn(describeLostPref(pref));
  onLost(lost);
  return plan;
}

/** Executes the requested test, gtest, or control inside a leased workspace. */
async function executeInWorkspace(
  workspace: Workspace,
  params: WorkspaceExecutionParams,
  release: (() => Promise<boolean>) | undefined
): Promise<TestReport> {
  const { project, paths, gtest, opts } = params;
  await deployComponents(workspace, { waitMs: params.run.waitMs });
  const { run, extra, against } = await lookAtEngine(workspace, params);
  /** `extra` for a run that tested `tree`: what was written while it built is in it. */
  const extraOf = async (tree = run.knownEngineTree): Promise<typeof extra> =>
    tree === undefined || tree === run.knownEngineTree
      ? extra
      : { ...extra, ...(await foreignField(workspace, tree)) };
  if (gtest !== undefined) {
    if (opts.control === undefined) {
      const result = await runGtest(workspace, gtest, run);
      return gtestReport(result, await extraOf(result.tree));
    }
    const roots = await mutationRoots(project);
    const gtestResult = await runGtestControl(
      workspace,
      gtest,
      {
        diff: opts.control,
        expect: opts.expect,
        allow: opts.allow,
        roots,
        expectGreen: opts.expectGreen,
      },
      run
    );
    if (!opts.expectGreen) {
      await recordControlRun(project, {
        source: 'test',
        diff: opts.control,
        tests: gtest.filters.map((filter) => `gtest:${filter}`),
        expect: opts.expect,
        allow: opts.allow,
        result: gtestResult,
        against: await judgedCommit(workspace, { run, against }, gtestResult.engine),
      });
    }
    return gtestControlReport(gtestResult, await extraOf(gtestResult.engine));
  }
  const plan = await planRequested(workspace, params);
  if (opts.control === undefined) {
    // What the engine says is asked before it is given back: another command may write into it then.
    let fields: typeof extra | undefined;
    const result = await runTests(workspace, plan, {
      ...run,
      toTheLastFile: true,
      ...(release === undefined
        ? {}
        : {
            release: async (tree: string) => {
              fields = await extraOf(tree);
              return release();
            },
          }),
    });
    return runReport(result, fields ?? (await extraOf(result.tree)));
  }
  const roots = await mutationRoots(project);
  if (opts.expectGreen) {
    return heldReport(await runHeld(workspace, plan, { diff: opts.control, roots }, run), extra);
  }
  const result = await runControl(
    workspace,
    plan,
    {
      diff: opts.control,
      expect: opts.expect,
      allow: opts.allow,
      roots,
      overlay: opts.overlay ?? project.config.gate?.controlOverlay ?? 'off',
    },
    run
  );
  await recordControlRun(project, {
    source: 'test',
    diff: opts.control,
    tests: paths,
    expect: opts.expect,
    allow: opts.allow,
    result,
    against: await judgedCommit(workspace, { run, against }, result.engine),
  });
  return controlReport(result, await extraOf(result.engine));
}

/** The fields of the verdict line: the count of affected files first, the run's own after. */
function verdictFields(
  report: TestReport,
  found: Affected | undefined,
  lost: readonly LostPref[]
): VerdictFields {
  return {
    ...(found === undefined ? {} : { affected: found.tests.length }),
    ...report.fields,
    ...(lost.length === 0
      ? {}
      : { 'pref-pinned': [...new Set(lost.map((pref) => pref.name))].join(',') }),
  };
}

/** Validates mutually dependent `test` CLI arguments before loading the project. */
function validateTestArgs(
  paths: readonly string[],
  opts: {
    control: string | undefined;
    checkOnly: boolean;
    expectGreen: boolean;
    expect: readonly string[];
    gtest: readonly string[];
    affected: boolean;
    unstarted: string | undefined;
    repeat: number;
  }
): void {
  if (opts.checkOnly && opts.repeat !== 1) {
    throw usageError('--check-only cannot be combined with --repeat');
  }
  if (
    opts.control !== undefined &&
    !opts.checkOnly &&
    !opts.expectGreen &&
    opts.expect.length === 0
  ) {
    throw usageError('--control requires --expect or --expect-green');
  }
  if (
    paths.length === 0 &&
    opts.gtest.length === 0 &&
    !opts.affected &&
    opts.unstarted === undefined &&
    !opts.checkOnly
  ) {
    throw usageError('One of <paths>, --affected, --unstarted, --gtest is required');
  }
}

/** Preflights a `--control` diff before leasing a workspace, returning checked and skipped target paths. */
async function preflightControlOption(
  project: Project,
  normalizedPaths: readonly string[],
  opts: {
    control: string;
    expect: readonly string[];
    allow: readonly string[];
    expectGreen: boolean;
    checkOnly: boolean;
  }
): Promise<{ targets: string[]; skipped: string[] }> {
  const engine = await checkoutEngine(project);
  if (opts.checkOnly && engine === undefined) {
    throw new FireForgeError(
      'negative-control',
      'Cannot check the control diff: the engine of this checkout could not be read.',
      { exitCode: ExitCode.GENERAL_ERROR }
    );
  }
  const skipped: string[] = [];
  const targets = await preflightControl(project, {
    diff: opts.control,
    expect: opts.expect,
    green: opts.expectGreen || (opts.checkOnly && opts.expect.length === 0),
    allow: opts.allow,
    tests: normalizedPaths,
    roots: await mutationRoots(project),
    engine,
    ...(opts.checkOnly
      ? {
          onSkipped: (path) => {
            skipped.push(path);
          },
        }
      : {}),
  });
  return { targets, skipped };
}

/** Builds the dry-run report for `fireforge test --control <diff> --check-only`. */
function checkOnlyReport(targets: readonly string[], skipped: readonly string[]): TestReport {
  const checked = targets.filter((target) => !skipped.includes(target));
  const lines = [
    checked.length > 0
      ? `Control diff fits: ${checked.join(', ')}.`
      : 'Control diff parsed cleanly.',
    ...(skipped.length > 0
      ? [`Not verified without a workspace (deployed or unreadable): ${skipped.join(', ')}.`]
      : []),
  ];
  return {
    lines,
    document: {
      schemaVersion: 1,
      verdict: 'pass',
      pass: true,
      checkOnly: true,
      targets: [...targets],
      ...(skipped.length > 0 ? { skipped: [...skipped] } : {}),
    },
    pass: true,
    fields: { note: 'check-only' },
  };
}

export const test = defineCommand({
  name: 'test',
  summary: 'Run tests in the workspace and judge the result',
  description:
    'Runs mochitest, xpcshell and reftest files, directories or manifests and ends with one ' +
    'verdict line. A build that does not match the engine is built first. A crash, a hang, a ' +
    'file that never started or an engine that changed during the run is never a pass. ' +
    '--affected adds the tests that the changes since --since can affect. --gtest runs native ' +
    'googletest cases instead. --control runs a negative control: the tests must be green ' +
    'without the diff and red at every --expect label with it. See docs/testing.md.',
  group: 'Daily',
  args: {
    paths: arg.list('Engine-relative test files, directories or manifests'),
  },
  options: {
    build: opt.flag(
      'Build first when the build does not match the engine; --no-build refuses instead',
      { negatable: true, default: true }
    ),
    headed: opt.flag('Show the browser, holding the host display lock (default headless)'),
    shard: opt.toggle(
      'Give each mochitest file a browser of its own (default on, except --affected with multiple files where --no-shard is default; pass --shard to opt back in)'
    ),
    standalone: opt.flag(
      'Run each mochitest file in an invocation of its own that tells the harness it runs standalone'
    ),
    browsers: opt.integer(
      'Spread the tests over up to this many headless browsers at work at once, each with a chunk of the files (default: test.browsers, else 1)',
      { min: 1 }
    ),
    repeat: opt.integer('Run everything this many times; every run must pass', {
      min: 1,
      default: 1,
    }),
    shuffle: opt.integer('Permute the mochitest files with this seed', {
      valueName: 'seed',
      min: 0,
    }),
    machArg: opt.list(
      'Pass to mach: --setpref=<name>=<value>, --timeout=<s> or --app-path=<path>',
      {
        valueName: 'arg',
      }
    ),
    env: opt.list('Set NAME=VALUE in the harness environment', { valueName: 'NAME=VALUE' }),
    throttle: opt.flag('Run the harness and its browser at background priority (macOS and Linux)'),
    profileFile: opt.list(
      'Copy this project file or directory into the test profile (mochitest); repeat for each',
      { valueName: 'path' }
    ),
    affected: opt.flag(
      'Also run the test files the change since --since can affect: the tests that changed, take a file that changed, are selected by a control that patches one, or are mapped by test.affected'
    ),
    since: opt.string(
      'With --affected: the revision the change is counted from (default: the merge base of HEAD and refs/fireforge/verified)',
      { valueName: 'rev' }
    ),
    list: opt.flag(
      'With --affected: print the affected test files, each with why it is in, and run nothing'
    ),
    max: opt.integer(
      'With --affected: refuse to run when more than this many test files are affected, and name what affects the most',
      { valueName: 'n', min: 1 }
    ),
    unstarted: opt.path(
      'Run the test files listed in an earlier incomplete run’s unstarted.txt (pass the file or its run directory)'
    ),
    gtest: opt.list(
      'Run the native googletest cases this filter selects (Suite.Name, * and ?); repeat for more',
      { valueName: 'filter' }
    ),
    results: opt.path('Write the per-file results document here'),
    keepLog: opt.path("Also keep the run's complete output here"),
    coverage: opt.path("Write the harnesses' per-test JavaScript coverage under this directory"),
    control: opt.path('Run a negative control with the mutation in this diff'),
    expect: opt.list(
      'With --control: an assertion message or test function name that must go red; repeat for each',
      { valueName: 'label' }
    ),
    allow: opt.list(
      'With --control: a further label known to go red, or the message of the timeout a file ends at; repeat for each',
      { valueName: 'label' }
    ),
    expectGreen: opt.flag(
      'With --control: the tests must stay green with the diff applied, as the fixed half of a race proof'
    ),
    overlay: opt.enum(
      ['off', 'on'],
      'With --control: "on" lays the mutation over a clone of the built application where the build allows it, "off" mutates the engine (default: gate.controlOverlay, else off)',
      { valueName: 'way' }
    ),
    checkOnly: opt.flag(
      'With --control: only check that the diff applies, without taking a workspace or running a test'
    ),
    ...workspaceOptions,
  },
  constraints: {
    exclusive: [
      ['shard', 'standalone'],
      ['expectGreen', 'expect'],
      ['expectGreen', 'allow'],
      ['max', 'list'],
      ['gtest', 'paths'],
      ['control', 'affected'],
      ['control', 'unstarted'],
      ['affected', 'unstarted'],
      ['gtest', 'unstarted'],
      ['checkOnly', 'unstarted'],
      ['expectGreen', 'overlay'],
      ['checkOnly', 'affected'],
      ['checkOnly', 'headed'],
      ['checkOnly', 'shard'],
      ['checkOnly', 'standalone'],
      ['checkOnly', 'browsers'],
      ['checkOnly', 'shuffle'],
      ['checkOnly', 'coverage'],
      ['checkOnly', 'overlay'],
      ['checkOnly', 'throttle'],
      ['checkOnly', 'profileFile'],
      ['checkOnly', 'workspace'],
      ['checkOnly', 'gtest'],
      ['checkOnly', 'machArg'],
      ['checkOnly', 'env'],
      ['checkOnly', 'keepLog'],
      ...(
        [
          'affected',
          'shard',
          'standalone',
          'headed',
          'browsers',
          'shuffle',
          'coverage',
          'overlay',
          'throttle',
          'profileFile',
        ] as const
      ).map((option) => ['gtest', option] as const),
    ],
    requires: {
      expect: ['control'],
      allow: ['control'],
      expectGreen: ['control'],
      since: ['affected'],
      list: ['affected'],
      max: ['affected'],
      overlay: ['control'],
      checkOnly: ['control'],
    },
  },
  json: true,
  verdict: true,
  run: async (ctx, { paths }, opts) => {
    const waitMs = lockWaitMs(opts.waitLock);
    const run = {
      build: opts.build,
      waitMs,
      ...(opts.keepLog === undefined ? {} : { keepLog: opts.keepLog }),
    };
    const extra = opts.results === undefined ? {} : { results: opts.results };
    let report: TestReport | undefined;
    let found: Affected | undefined;
    // The command-line prefs a manifest of the plan overrides, read once the plan exists.
    let lost: readonly LostPref[] = [];
    validateTestArgs(paths, opts);
    try {
      const project = await loadProject(ctx.cwd, ctx.env);
      const normalizedPaths = engineRelative(project, paths);
      // What the change affects, found from the repository alone, before any wait for a workspace.
      if (opts.affected) {
        found = await announceAffected(
          ctx.out,
          project,
          opts.since,
          opts.list ? normalizedPaths : []
        );
        enforceAffectedLimit(found, opts.max, opts.list);
      }
      const unstartedPaths =
        opts.unstarted === undefined ? [] : await readUnstartedPaths(ctx.cwd, opts.unstarted);
      const requested = [...normalizedPaths, ...affectedPaths(found), ...unstartedPaths];
      const gtest =
        opts.gtest.length === 0
          ? undefined
          : {
              filters: opts.gtest,
              repeat: opts.repeat,
              machArgs: opts.machArg,
              env: envAssignments(opts.env),
            };
      // A filter googletest would not read as given is refused before the wait for a workspace.
      if (gtest !== undefined) planGtest(gtest);
      if (opts.throttle) requireThrottle();
      const profileFiles = await resolveProfileFiles(project.root, ctx.cwd, opts.profileFile);
      // A control that cannot run is refused before the wait for a workspace.
      const preflighted =
        opts.control === undefined
          ? undefined
          : await preflightControlOption(project, normalizedPaths, {
              control: opts.control,
              expect: opts.expect,
              allow: opts.allow,
              expectGreen: opts.expectGreen,
              checkOnly: opts.checkOnly,
            });
      // A path the checkout's engine does not hold is refused before the wait for a workspace.
      if (gtest === undefined && requested.length > 0) {
        await refuseMissingPaths(requested, (named) => checkoutLacks(project, named));
      }
      if (opts.checkOnly) {
        report = checkOnlyReport(preflighted?.targets ?? [], preflighted?.skipped ?? []);
      } else {
        // A listing, or a change that affects no test file: nothing to run, so no workspace.
        const idle = idleReport(found, opts.list, requested, normalizedPaths);
        // Held from before the lease, so preparing the workspace is covered too.
        report =
          idle ??
          (await withHostAwake(project.host, async () => {
            await waitForHostCapacity(project, { waitMs, label: 'test run' });
            // What the control runs against, read after any host backpressure wait and before workspace materialization.
            const against = opts.control === undefined ? undefined : await cleanCheckout(project);
            await clearDeadCopies(project.host);
            return withWorkspace(
              project,
              {
                command: 'test',
                workspace: opts.workspace,
                waitMs,
                giveBack: true,
              },
              (workspace, release) =>
                executeInWorkspace(
                  workspace,
                  {
                    project,
                    paths: normalizedPaths,
                    requested,
                    profileFiles,
                    gtest,
                    opts,
                    run,
                    extra,
                    against,
                    onLost: (prefs) => {
                      lost = prefs;
                    },
                  },
                  release
                )
            );
          }));
      }
    } catch (error: unknown) {
      for (const line of refusalLines(error)) ctx.out.line(line);
      ctx.out.verdict(false, refusalVerdict(error));
      throw error;
    }
    if (opts.results !== undefined) {
      try {
        await writeResults(opts.results, report.document);
      } catch (error: unknown) {
        report = withoutResults(report, opts.results, toError(error));
      }
    }
    for (const line of report.lines) ctx.out.line(line);
    ctx.out.json(
      found === undefined ? report.document : { ...report.document, affected: affectedJson(found) }
    );
    ctx.out.verdict(report.pass, verdictFields(report, found, lost));
    if (report.failure !== undefined) throw report.failure;
  },
});
