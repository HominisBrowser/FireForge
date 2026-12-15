// SPDX-License-Identifier: EUPL-1.2
import { join, resolve } from 'node:path';

import {
  type Affected,
  affectedJson,
  affectedTests,
  renderAffected,
  topAffectedReasons,
} from '../check/affected.js';
import { waitForHostCapacity } from '../check/hostBackpressure.js';
import { arg, defineCommand, lockWaitMs, opt, usageError } from '../cli/command.js';
import type { Out, VerdictFields } from '../cli/output.js';
import { withHostAwake } from '../engine/hostLocks.js';
import { buildStaleness } from '../engine/staleness.js';
import type { Workspace } from '../engine/workspace.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { pathInfo, readTextIfExists, toPosixPath } from '../kernel/fs.js';
import { info, warn } from '../kernel/log.js';
import { checkoutEngine, checkoutLacks, mutationRoots } from '../mode/changes.js';
import {
  deployComponents,
  materializeIn,
  pendingCheckoutOverlay,
  withWorkspace,
} from '../mode/workspace.js';
import { loadProject, type Project } from '../project/project.js';
import { runControl, runHeld } from '../test/control.js';
import { preflightControl } from '../test/controlDiff.js';
import { cleanCheckout, recordControlRun } from '../test/controlRecord.js';
import {
  gtestControlReport,
  gtestReport,
  planGtest,
  runGtest,
  runGtestControl,
} from '../test/gtest.js';
import { requireThrottle, resolveProfileFiles } from '../test/options.js';
import { planOverlay, withOverlay } from '../test/overlay.js';
import {
  envAssignments,
  planTests,
  refuseMissingPaths,
  type TestPlan,
  type TestRequest,
} from '../test/plan.js';
import { describeLostPref, type LostPref, lostPrefs } from '../test/prefPins.js';
import { buildIdentity, runTests, type TestRunResult } from '../test/run.js';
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

/** Strips a leading `<source.root>/` prefix in source mode so repository paths work beside engine-relative ones. */
function stripSourceRoot(project: Project, rawPaths: readonly string[]): string[] {
  if (project.mode !== 'source') return [...rawPaths];
  const prefix = `${project.config.source.root}/`;
  return rawPaths.map((path) => {
    const clean = toPosixPath(path).replace(/^\.\//, '');
    return clean.startsWith(prefix) ? clean.slice(prefix.length) : path;
  });
}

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
  configuredBrowsers: number,
  runAlone?: readonly string[]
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
    ...(runAlone === undefined ? {} : { runAlone }),
    dispatch,
    headed: opts.headed,
    // The project's number is for runs that can be split: a window or a coverage run is one browser.
    browsers:
      opts.browsers ?? (opts.headed || opts.coverage !== undefined ? 1 : configuredBrowsers),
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

/**
 * Attempts a front-end CoW overlay test run without materializing into the
 * workspace engine or rebuilding; returns undefined when overlay cannot cover
 * the checkout's changes so the caller falls back to normal materialization.
 */
async function tryOverlayBuildRun(
  workspace: Workspace,
  buildPlan: () => Promise<TestPlan>,
  run: { build: boolean; waitMs: number; keepLog?: string },
  extra: Readonly<Record<string, string | number | undefined>>
): Promise<TestReport | undefined> {
  const staleness = await buildStaleness(workspace);
  if (staleness.state !== 'fresh') {
    info(
      `Overlay build skipped (workspace build is ${staleness.state}); falling back to normal build.`
    );
    return undefined;
  }
  const pending = await pendingCheckoutOverlay(workspace);
  if ('refused' in pending) {
    info(`Overlay build skipped (${pending.refused}); falling back to normal materialize.`);
    return undefined;
  }
  const { files } = pending;
  if (files.some((file) => file.original === undefined || file.mutated === undefined)) {
    info(
      'Overlay build skipped (checkout adds or removes engine files); falling back to normal materialize.'
    );
    return undefined;
  }
  const plan = await buildPlan();
  if (files.length === 0) {
    info('Overlay build: workspace already matches checkout with a fresh build.');
    return runReport(await runTests(workspace, plan, { ...run, build: false }), extra);
  }
  const overlay = await planOverlay(workspace, plan, files, await buildIdentity(workspace));
  if ('refused' in overlay) {
    info(`Overlay build skipped (${overlay.refused}); falling back to normal materialize.`);
    return undefined;
  }
  const ran = await withOverlay(workspace, overlay, files, (app) => {
    info(
      `Overlay build: testing ${files.length} front-end file(s) over a CoW application clone without rebuilding.`
    );
    return runTests(workspace, plan, { ...run, build: false, app });
  });
  if ('refused' in ran) {
    info(`Overlay build skipped (${ran.refused}); falling back to normal materialize.`);
    return undefined;
  }
  return runReport(ran, extra);
}

/** Runs up to two continuation passes over unstarted files after an incomplete run, preserving the original verdict. */
async function continueUnstartedPasses(
  workspace: Workspace,
  initial: TestRunResult,
  opts: PlanOptions,
  profileFiles: readonly string[],
  run: { build: boolean; waitMs: number; keepLog?: string }
): Promise<TestRunResult> {
  let pending = [
    ...new Set(initial.dispatches.flatMap((d) => d.verdict.incomplete?.unstarted ?? [])),
  ];
  const allDispatches = initial.dispatches.map((d) => ({ ...d, files: [...d.files] }));
  const allPlanDispatches = [...initial.plan.dispatches];
  let lastUnstartedFile = initial.unstartedFile;
  let movedEngine: string[] | undefined;
  const continuedStarted = new Set<string>();
  // Do not pass `keepLog` to continuation runs so the initial crashing/timing-out run's log is preserved.
  const contRunOptions = { build: false, waitMs: run.waitMs };
  for (let pass = 1; pass <= 2 && pending.length > 0; pass += 1) {
    info(
      `Continuing ${pending.length} unstarted test file(s) after incomplete run (pass ${pass}/2).`
    );
    const contPlan = await planTests(
      workspace.engineDir,
      requestOf(
        opts,
        pending,
        profileFiles,
        workspace.project.config.test.browsers,
        workspace.project.config.test.runAlone
      )
    );
    const cont = await runTests(workspace, contPlan, contRunOptions);
    if (cont.engineMoved !== undefined) {
      movedEngine = cont.engineMoved;
      break;
    }
    const offset = allDispatches.length;
    allPlanDispatches.push(...contPlan.dispatches);
    for (const dispatch of cont.dispatches) {
      const nextIndex = offset + dispatch.index;
      allDispatches.push({
        ...dispatch,
        index: nextIndex,
        files: dispatch.files.map((file) => ({ ...file, dispatch: nextIndex })),
      });
      for (const file of dispatch.files) {
        if (file.planned && file.started) continuedStarted.add(file.test);
      }
    }
    const nextPending = [
      ...new Set(cont.dispatches.flatMap((d) => d.verdict.incomplete?.unstarted ?? [])),
    ];
    lastUnstartedFile = cont.unstartedFile;
    if (nextPending.length >= pending.length) break;
    pending = nextPending;
  }
  // Remove files that started during continuation passes from earlier dispatches' unstarted lists so summaries do not contradict each other.
  const reconciled = allDispatches.map((dispatch, idx) => {
    if (idx >= initial.dispatches.length || continuedStarted.size === 0) return dispatch;
    const keptFiles = dispatch.files.filter(
      (file) => file.started || !continuedStarted.has(file.test)
    );
    const inc = dispatch.verdict.incomplete;
    if (inc === undefined) return { ...dispatch, files: keptFiles };
    const remaining = (inc.unstarted ?? []).filter((file) => !continuedStarted.has(file));
    return {
      ...dispatch,
      files: keptFiles,
      verdict: {
        ...dispatch.verdict,
        incomplete: {
          ...inc,
          unstarted: remaining,
        },
      },
    };
  });
  const merged: TestRunResult = {
    ...initial,
    plan: { ...initial.plan, dispatches: allPlanDispatches },
    dispatches: reconciled,
    ...(movedEngine === undefined ? {} : { engineMoved: movedEngine, reason: 'inconclusive' }),
  };
  if (lastUnstartedFile === undefined) delete merged.unstartedFile;
  else merged.unstartedFile = lastUnstartedFile;
  return merged;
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
    overlayBuild: boolean;
    control: string | undefined;
    expect: readonly string[];
    allow: readonly string[];
    expectGreen: boolean;
    expectCrash: boolean;
    overlay: 'off' | 'on' | undefined;
    continueUnstarted: boolean;
  };
  run: { build: boolean; waitMs: number; keepLog?: string };
  extra: Readonly<Record<string, string | number | undefined>>;
  against: { commit: string; tree: string } | undefined;
  onLost: (prefs: readonly LostPref[]) => void;
}

/** Executes the requested test, gtest, or control inside a leased workspace. */
async function executeInWorkspace(
  workspace: Workspace,
  params: WorkspaceExecutionParams
): Promise<TestReport> {
  const { project, paths, requested, profileFiles, gtest, opts, run, extra, against } = params;
  const planFor = async (): Promise<TestPlan> => {
    const plan = await planTests(
      workspace.engineDir,
      requestOf(
        opts,
        requested,
        profileFiles,
        workspace.project.config.test.browsers,
        workspace.project.config.test.runAlone
      )
    );
    const lost = await lostPrefs(workspace.engineDir, plan.tests, opts.machArg);
    for (const pref of lost) warn(describeLostPref(pref));
    params.onLost(lost);
    return plan;
  };
  if (opts.overlayBuild) {
    const overlaid = await tryOverlayBuildRun(workspace, planFor, run, extra);
    if (overlaid !== undefined) return overlaid;
    await materializeIn(workspace);
  }
  await deployComponents(workspace, { waitMs: run.waitMs });
  if (gtest !== undefined) {
    if (opts.control === undefined) {
      return gtestReport(await runGtest(workspace, gtest, run), extra);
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
        against,
      });
    }
    return gtestControlReport(gtestResult, extra);
  }
  const plan = await planFor();
  if (opts.control === undefined) {
    const initial = await runTests(workspace, plan, run);
    const result =
      opts.continueUnstarted && !initial.pass && initial.engineMoved === undefined
        ? await continueUnstartedPasses(workspace, initial, opts, profileFiles, run)
        : initial;
    return runReport(result, extra);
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
      ...(opts.expectCrash ? { expectCrash: true } : {}),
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
    ...(opts.expectCrash ? { expectCrash: true } : {}),
    result,
    against,
  });
  return controlReport(result, extra);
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
    expectCrash: boolean;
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
    !opts.expectCrash &&
    opts.expect.length === 0
  ) {
    throw usageError('--control requires --expect, --expect-crash or --expect-green');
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
    expectCrash: boolean;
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
    green: opts.expectGreen || (opts.checkOnly && !opts.expectCrash && opts.expect.length === 0),
    expectCrash: opts.expectCrash,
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
    'Runs mochitest, xpcshell and reftest files, directories or manifests through mach and ends with ' +
    'one verdict line. With --gtest it runs the native googletest cases a filter selects ' +
    'instead, one verdict per test. A crash, a hang, a file that never started or finished, or an engine that ' +
    'changed under the harness never reads as a pass. With --control, runs a negative control: the ' +
    'tests must be green without the diff and red at exactly the --expect labels with it, each an ' +
    'assertion message or the name of the test function that fails; --allow names a red the ' +
    'mutation may also produce. With --control and --expect-green the tests must stay green with ' +
    'the diff applied instead. ' +
    'With --affected it also runs the test files that what differs between --since (default: the ' +
    'merge base of HEAD and the verified commit) and the working tree can affect, found without a ' +
    'workspace; --list prints them with their reasons and runs nothing. ' +
    'A build that does not match the engine is built first.',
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
      'With --affected: refuse to run when more than this many test files are affected, printing the widest fan-out reasons',
      { valueName: 'n', min: 1 }
    ),
    unstarted: opt.path(
      'Run the test files listed in an earlier incomplete run’s unstarted.txt (pass the file or its run directory)'
    ),
    continueUnstarted: opt.flag(
      'After a mid-run crash or timeout leaves unstarted files, automatically run up to 2 continuation passes over the remaining files while keeping the original failure verdict'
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
      'An assertion message or test function name the control must redden; repeat for each',
      { valueName: 'label' }
    ),
    allow: opt.list(
      'An assertion message or test function name the control may also redden and need not; repeat for each',
      { valueName: 'label' }
    ),
    expectGreen: opt.flag(
      'With --control: the tests must stay green with the diff applied, the fixed half of a race proof'
    ),
    expectCrash: opt.flag(
      'With --control: the mutation must crash the test process rather than fail named assertions'
    ),
    overlay: opt.enum(
      ['off', 'on'],
      'With --control: "on" lays the mutation over a copy-on-write clone of the built application where the build allows it, instead of mutating the engine (default: gate.controlOverlay, else off)',
      { valueName: 'way' }
    ),
    overlayBuild: opt.flag(
      'Source mode: test changed symlinked front-end files over a CoW clone of a freshly built workspace without mutating the engine or rebuilding; falls back automatically if non-overlay files changed'
    ),
    checkOnly: opt.flag(
      'With --control: verify the control diff applies cleanly to the checkout engine without leasing a workspace or running tests'
    ),
    ...workspaceOptions,
  },
  constraints: {
    exclusive: [
      ['shard', 'standalone'],
      ['expectGreen', 'expect'],
      ['expectGreen', 'allow'],
      ['expectCrash', 'expect'],
      ['expectCrash', 'allow'],
      ['expectCrash', 'expectGreen'],
      ['expectCrash', 'gtest'],
      ['max', 'list'],
      ['gtest', 'paths'],
      ['control', 'affected'],
      ['control', 'unstarted'],
      ['control', 'continueUnstarted'],
      ['affected', 'unstarted'],
      ['gtest', 'unstarted'],
      ['gtest', 'continueUnstarted'],
      ['checkOnly', 'unstarted'],
      ['checkOnly', 'continueUnstarted'],
      ['expectGreen', 'overlay'],
      ['overlayBuild', 'control'],
      ['checkOnly', 'affected'],
      ['checkOnly', 'overlayBuild'],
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
          'overlayBuild',
          'throttle',
          'profileFile',
        ] as const
      ).map((option) => ['gtest', option] as const),
    ],
    requires: {
      expect: ['control'],
      allow: ['control'],
      expectGreen: ['control'],
      expectCrash: ['control'],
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
      const normalizedPaths = stripSourceRoot(project, paths);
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
              expectCrash: opts.expectCrash,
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
            return withWorkspace(
              project,
              {
                command: 'test',
                workspace: opts.workspace,
                waitMs,
                giveBack: true,
                materialize: !opts.overlayBuild,
              },
              (workspace) =>
                executeInWorkspace(workspace, {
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
                })
            );
          }));
      }
    } catch (error: unknown) {
      for (const line of refusalLines(error)) ctx.out.line(line);
      ctx.out.verdict(false, refusalVerdict(error));
      throw error;
    }
    if (opts.results !== undefined) await writeResults(opts.results, report.document);
    for (const line of report.lines) ctx.out.line(line);
    ctx.out.json(
      found === undefined ? report.document : { ...report.document, affected: affectedJson(found) }
    );
    ctx.out.verdict(report.pass, verdictFields(report, found, lost));
    if (report.failure !== undefined) throw report.failure;
  },
});
