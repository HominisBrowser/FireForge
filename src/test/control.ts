// SPDX-License-Identifier: EUPL-1.2
/**
 * Negative controls: proof that tests catch what they claim to. A control
 * applies a reviewed mutation to the engine, builds what the mutation needs,
 * runs the tests, and requires every expected assertion to go red. Reds at
 * other assertions are reported and judge nothing. Then every byte is put
 * back. Since later reds judge nothing, the mutated run of a control over one
 * browser test file ends at the last expected one.
 *
 * A control means something only if the same tests are green without the
 * mutation, so the unmutated tests run first, unless the workspace recorded
 * a green run of exactly these tests on exactly this engine state.
 *
 * The mutation lives inside a journal transaction that is undone however
 * the control ends: bytes, modes, links and created directories come back,
 * and a signal or a crash restores the engine too (a crash on the next
 * transaction over the same journal). When the mutation needed a build, the
 * restored engine is built again so the workspace does not keep a mutated
 * binary; if that build fails, the build's staleness still refuses any test
 * of it.
 *
 * A control that asks for it first tries its mutation over a clone of the
 * built application (`overlay.ts`), which touches neither the engine nor the
 * build. Only `caught` is taken from a clone: any other outcome there, and a
 * mutation that cannot travel that way, runs in the engine as described
 * above, and that run is the one reported.
 */
import { join } from 'node:path';

import { ensureBuilt } from '../engine/build.js';
import { readHostConfig } from '../engine/hostLocks.js';
import { buildStaleness } from '../engine/staleness.js';
import type { Workspace } from '../engine/workspace.js';
import { captureWorktree } from '../git/capture.js';
import { diskReader, GIB, gib } from '../kernel/disk.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { exists, readBytesIfExists, resolveInside } from '../kernel/fs.js';
import { temporaryTransaction } from '../kernel/journal.js';
import { info, warn } from '../kernel/log.js';
import { isShuttingDown } from '../kernel/signals.js';
import type { InTurn } from '../kernel/turns.js';
import { isSignalExit, NO_OUTPUT_TIMEOUT } from './classify.js';
import {
  labelOverlap,
  mutated as mutatedBytes,
  type MutationRoot,
  readTargets,
} from './controlDiff.js';
import {
  type Cloner,
  createOverlayPool,
  type OverlayPool,
  type OverlayRefusal,
  planOverlay,
  withOverlay,
} from './overlay.js';
import { type PlannedDispatch, refusal, type TestPlan } from './plan.js';
import type { AssertionFailure } from './rawLog.js';
import {
  buildIdentity,
  describeInconclusive,
  type DispatchResult,
  type FileResult,
  isRecordedGreen,
  planKey,
  type RunOptions,
  runTests,
  type TestRunResult,
} from './run.js';

/**
 * How a control came out: `caught` (red at every expected assertion),
 * `missed` (green with the mutation), `wrong-red` (red with the mutation, but
 * an expected assertion stayed green, or the run failed some other way than by
 * failing assertions), `baseline-red` (red without the
 * mutation), or `inconclusive` (one of its runs could not judge the tests, or
 * the mutation was not applied because the engine could not have been put
 * back).
 */
export type ControlOutcome = 'caught' | 'missed' | 'wrong-red' | 'baseline-red' | 'inconclusive';

/** What a control asks. */
export interface ControlRequest {
  /**
   * Absolute path of the diff holding the mutation. A path inside names an
   * engine file: engine-relative, under `engine/`, or under one of `roots`.
   */
  diff: string;
  /**
   * Labels of the reds the mutation must produce, every one and no other. A
   * label is an assertion's message or the name of the test function it
   * failed in.
   */
  expect: readonly string[];
  /**
   * Labels of reds the mutation may also produce: a red they name is not held
   * against the control, and none of them has to go red. For an assertion the
   * same mutation breaks that the run cannot be relied on to reach, such as a
   * later test function of an xpcshell file, which ends at its first failure.
   */
  allow?: readonly string[];
  /** When true, the mutation must crash the test process rather than fail named assertions. */
  expectCrash?: boolean;
  /**
   * Directories of the checkout whose files the engine holds, so a diff
   * taken from the checkout (`git diff`) names engine files.
   */
  roots?: readonly MutationRoot[];
  /**
   * `on` first lays the mutation over a copy-on-write clone of the built
   * application, where what the build installed allows it, and takes
   * `caught` from that run; everything else runs in the engine. `off`, the
   * default, always mutates the engine.
   */
  overlay?: 'off' | 'on';
  /** Makes the clone of the application; the file system's own by default. */
  clone?: Cloner;
}

/** How a control's mutation reached the browser: over a clone of the application, or in the engine. */
export type ControlVia = 'overlay' | 'engine';

/** A red a mutated run produced, as a person would name it. */
export interface SeenRed {
  /** The test file. */
  test: string;
  /** The test function (task) it failed in; empty when the harness named none. */
  name: string;
  /** The assertion's message, when the harness gave one beside the name. */
  message?: string;
}

/** What a control did. */
export interface ControlResult {
  outcome: ControlOutcome;
  /** The test plan requested, preserved even when baseline fails or disk is low before mutation runs. */
  plan?: TestPlan;
  /** Whether this control expected a process crash rather than named assertions. */
  expectCrash?: boolean;
  /** Why it is not `caught`. */
  why?: string;
  /** The unmutated run; absent when a green run of the same tests on the same engine stood in. */
  baseline?: TestRunResult;
  /**
   * Where the green of the unmutated tests came from: `run` (the control, or
   * the run it is part of, ran them), `lane:<id>` or `stress:<id>` (that
   * entry of the same gate passed them on this engine), or `recorded` (the
   * workspace recorded a green run of them on this engine and build).
   */
  baselineFrom?: string;
  /** The mutated run. */
  mutated?: TestRunResult;
  /** Engine paths the mutation changed. */
  targets: string[];
  /**
   * The build of the restored engine, when the mutation needed one:
   * `deferred` leaves it to the next control of a {@link ControlSession}, or to
   * {@link settleControls}.
   */
  restoreBuild?: 'done' | 'failed' | 'deferred';
  /** The engine state the control ran against: a tree of the engine's working tree before the mutation. */
  engine?: string;
  /** SHA-256 of the diff's bytes as the control read and applied them. */
  diff?: string;
  /** The assertions that went red with the mutation. */
  red?: string[];
  /** The reds no expected or allowed label names; reported, never held against the control. */
  unexpected?: string[];
  /** Every red of the mutated run, by file, test function and message. */
  seen?: SeenRed[];
  /**
   * How the mutation of the run that was judged reached the browser, for a
   * control that asked for a clone; one that did not always mutates the
   * engine and says nothing.
   */
  via?: ControlVia;
  /** The mutated run was judged once every expected label had gone red, and the rest of its test file was not run. */
  stopped?: true;
  /**
   * For a control that asked for a clone and was judged in the engine: why
   * the mutation was not laid over a clone, or what the clone's run read.
   */
  overlay?: string;
}

/** Where a plan's tests are green: the engine tree, the origin as {@link ControlResult.baselineFrom} names it, and the run when one stands. */
interface Green {
  engine: string;
  from: string;
  /** The green unmutated run {@link proveBaselines} made. */
  result?: TestRunResult;
}

/**
 * What several controls on one workspace share: whether the engine is
 * restored but still built with a mutation, and which tests are proven green
 * on which engine state. Controls run in turn through one session build once
 * for the restored engine instead of once per control.
 */
export interface ControlSession {
  /** The engine holds the original bytes, but the build may still hold a mutation. */
  restoreOwed: boolean;
  /** Plan fingerprint to where its tests are green. */
  green: Map<string, Green>;
  /** Cached clean engine tree hash for this session, cleared before any engine mutation. */
  engineTree?: string | undefined;
  /** Engine tree hash for which the build is known fresh; cleared on any engine mutation. */
  buildFreshFor?: string | undefined;
  /** Cached build identity for `buildFreshFor`; cleared on any engine mutation. */
  buildIdentity?: string | undefined;
  /** Reusable CoW application clone pool for overlay controls in this session. */
  overlayPool?: OverlayPool | undefined;
  /** Deduplicates concurrent baseline runs for the same engine tree and test plan in overlay mode. */
  inFlightBaselines?:
    Map<string, Promise<{ result: TestRunResult | undefined; from: string }>> | undefined;
  /**
   * Set by a caller that runs controls of this workspace beside each other:
   * runs what changes the engine or its build, one such body at a time and
   * only while no other control of the workspace has a clone or its tests at
   * work. Without it a control changes the engine when it gets there.
   */
  /** When true, forces engine-mutation execution rather than an app-bundle overlay (used by engine-only worker drains). */
  forceEngine?: boolean;
  engineTurn?: InTurn;
}

/** An empty {@link ControlSession}. */
export function controlSession(workspace?: Workspace): ControlSession {
  return {
    restoreOwed: false,
    green: new Map(),
    inFlightBaselines: new Map(),
    ...(workspace === undefined ? {} : { overlayPool: createOverlayPool(workspace) }),
  };
}

/** A red at an assertion that should have passed, as opposed to an unexpected pass. */
const isAssertionFailure = (entry: AssertionFailure): boolean =>
  ['FAIL', 'ERROR'].includes(entry.status) && ['PASS', 'OK'].includes(entry.expected);

/** A red with the file and the harness it came from. */
interface FileRed extends AssertionFailure {
  test: string;
  suite: string;
}

/** The reds of a run that were expected to pass, each with its file; of one repetition when given. */
function assertionFailures(run: TestRunResult, repetition?: number): FileRed[] {
  return run.dispatches
    .filter((dispatch) => repetition === undefined || dispatch.run === repetition)
    .flatMap((dispatch) =>
      dispatch.files.flatMap((file) =>
        file.failures
          .filter(isAssertionFailure)
          .map((entry) => ({ ...entry, test: file.test, suite: dispatch.suite }))
      )
    );
}

/** Most reds a control result lists, and the longest text of one. */
const SEEN_LIMIT = 20;
const SEEN_TEXT = 400;

const clipped = (text: string): string =>
  text.length <= SEEN_TEXT ? text : `${text.slice(0, SEEN_TEXT)}…`;

/** The reds of a mutated run as a control result lists them: once each, bounded. */
function seenReds(failures: readonly FileRed[]): SeenRed[] {
  const seen = new Map<string, SeenRed>();
  for (const entry of failures) {
    const red: SeenRed = {
      test: entry.test,
      name: clipped(entry.assertion),
      ...(entry.message === undefined ? {} : { message: clipped(entry.message) }),
    };
    seen.set(JSON.stringify(red), red);
  }
  return [...seen.values()].slice(0, SEEN_LIMIT);
}

/** How the harness opens the message of an exception a test did not catch. */
const UNCAUGHT = 'Uncaught exception in test - ';

/**
 * Whether a control's label names a red: the name the harness reports it
 * under (the test function it failed in, or the assertion's message where
 * the harness reports no function), the assertion's message, or that message
 * without the ` - <details>` a harness or `Assert` adds or the lines that
 * follow its first. An uncaught
 * exception's red (a timed-out `waitForCondition`) is also named by its
 * details: the exception's own message, with or without what follows it.
 *
 * @param entry - The red
 * @param label - The label
 */
export function matchesLabel(entry: AssertionFailure, label: string): boolean {
  if (entry.assertion === label) return true;
  const names = (text: string): boolean =>
    text === label || text.startsWith(`${label} - `) || text.startsWith(`${label}\n`);
  if (entry.message === undefined) return false;
  const uncaught = entry.message.startsWith(UNCAUGHT) ? entry.message.slice(UNCAUGHT.length) : '';
  return names(entry.message) || (uncaught !== '' && names(uncaught));
}

/** Exact text match, or prefix match when `label` ends with `*` after a non-whitespace prefix. */
function matchesAllowedText(text: string, label: string): boolean {
  const prefix = label.endsWith('*') ? label.slice(0, -1) : '';
  return prefix.trim().length > 0 ? text.startsWith(prefix) : text === label;
}

/**
 * Whether an allowed label names a red: exact match via {@link matchesLabel},
 * or prefix match when `label` ends with `*` (e.g. a tripwire prefix whose
 * trailing leaked values vary across runs).
 */
function matchesAllowed(entry: AssertionFailure, label: string): boolean {
  const prefix = label.endsWith('*') ? label.slice(0, -1) : '';
  if (prefix.trim().length === 0) return matchesLabel(entry, label);
  if (entry.assertion.startsWith(prefix)) return true;
  if (entry.message === undefined) return false;
  const uncaught = entry.message.startsWith(UNCAUGHT) ? entry.message.slice(UNCAUGHT.length) : '';
  return entry.message.startsWith(prefix) || (uncaught !== '' && uncaught.startsWith(prefix));
}

/**
 * Judges a control's labels against the reds it produced: it matches when
 * every expected label went red. `unrelated` lists the reds no label names.
 *
 * @param expected - The labels that must go red
 * @param failures - The failing assertions
 * @param allowed - Labels of further reds the control knows of (exact or trailing `*` prefix); none of them has to go red
 */
export function judgeLabels(
  expected: readonly string[],
  failures: readonly AssertionFailure[],
  allowed: readonly string[] = []
): { matched: boolean; missing: string[]; unrelated: AssertionFailure[] } {
  const missing = expected.filter((label) => !failures.some((entry) => matchesLabel(entry, label)));
  const unrelated = failures.filter(
    (entry) =>
      !expected.some((label) => matchesLabel(entry, label)) &&
      !allowed.some((label) => matchesAllowed(entry, label))
  );
  return {
    matched: expected.length > 0 && missing.length === 0,
    missing,
    unrelated,
  };
}

/**
 * Each red's labels, as a person would copy them into `--expect`: the test
 * function, and the assertion's message when the harness gave one.
 */
export function describeLabels(failures: readonly AssertionFailure[]): string {
  if (failures.length === 0) return 'no failing assertion';
  const shown = failures.map((entry) =>
    entry.message === undefined
      ? JSON.stringify(entry.assertion)
      : entry.assertion === ''
        ? `assertion ${JSON.stringify(entry.message)}`
        : `${JSON.stringify(entry.assertion)} (assertion ${JSON.stringify(entry.message)})`
  );
  return [...new Set(shown)].join(', ');
}

/** The reds of several files, each file named before its reds. */
function describeReds(failures: readonly FileRed[]): string {
  const files = [...new Set(failures.map((entry) => entry.test))];
  if (files.length < 2) return describeLabels(failures);
  return files
    .map((file) => `${file}: ${describeLabels(failures.filter((entry) => entry.test === file))}`)
    .join('; ');
}

/**
 * Why an expected label may be missing through no fault of the mutation: an
 * xpcshell file ends at its first failing assertion, so a label of a later
 * assertion or test function of a file that already went red where expected
 * cannot go red in the same run.
 */
function xpcshellNote(
  expected: readonly string[],
  failures: readonly FileRed[],
  allowed: readonly string[]
): string {
  const { missing, unrelated } = judgeLabels(expected, failures, allowed);
  const stopped = failures.some((entry) => entry.suite === 'xpcshell');
  if (missing.length === 0 || unrelated.length > 0 || !stopped) return '';
  return (
    '. An xpcshell file ends at its first failing assertion, so a label of a later assertion or ' +
    'test function of the same file cannot go red in the same run: expect only the first and ' +
    'name the later one as allowed (--allow, or "allowed" of a declared control), or give the ' +
    'later one a control of its own'
  );
}

/**
 * Why a mutated run does not prove the labels, or undefined when it does:
 * every expected label met, over the run and in each repetition.
 *
 * @param expected - The labels that must go red
 * @param run - The mutated run
 * @param allowed - Labels a red may also carry
 */
export function labelRefusal(
  expected: readonly string[],
  run: TestRunResult,
  allowed: readonly string[] = []
): string | undefined {
  const wanted = expected.map((label) => JSON.stringify(label)).join(', ');
  const all = assertionFailures(run);
  if (!judgeLabels(expected, all, allowed).matched) {
    const also =
      allowed.length === 0
        ? ''
        : ` (allowed besides: ${allowed.map((label) => JSON.stringify(label)).join(', ')})`;
    return `expected ${wanted}${also}; the run was red at ${describeReds(all)}${xpcshellNote(expected, all, allowed)}`;
  }
  for (let repetition = 1; repetition <= run.plan.repeat; repetition += 1) {
    const reds = assertionFailures(run, repetition);
    if (judgeLabels(expected, reds).missing.length > 0) {
      return `expected ${wanted} in every repetition; repetition ${repetition} was red at ${describeReds(reds)}`;
    }
  }
  return undefined;
}

/** File outcomes an expected assertion can explain: the file ran to its end, red or not. */
const ENDED = new Set(['OK', 'PASS', 'FAIL', 'ERROR', 'SKIP']);

/**
 * How a mutated run failed other than by failing assertions, or undefined
 * when it did not: a dispatch that did not end as plain test failures, a
 * file that never started or never finished, one that crashed or timed out
 * or held a subtest that did, and one that ended red with no failing
 * assertion to show for it. A label
 * that matched does not account for any of these, so a control that has one
 * is not caught, whatever else went red as expected.
 *
 * A file the run itself ended at the expected reds (`stoppedAtReds`) is
 * accounted for: what it would have done after them was not asked.
 *
 * A file that ended `TIMEOUT` is accounted for when an allowed label is what
 * the harness said of that end (`Test timed out`): a task that hangs after
 * its expected red leaves the file to its timeout.
 *
 * @param expected - The labels
 * @param run - The mutated run
 * @param allowed - Labels a red may also carry
 */
export function unaccounted(
  expected: readonly string[],
  run: TestRunResult,
  allowed: readonly string[] = []
): string | undefined {
  const found: string[] = [];
  for (const dispatch of run.dispatches) {
    if (dispatch.verdict.kind !== 'pass' && dispatch.verdict.kind !== 'test-failures') {
      // A browser the harness gave up on was ended at once: name the file that hung.
      const hung = dispatch.files.filter((file) => file.timedOut === true);
      if (hung.length > 0) found.push(...hung.map((file) => `${file.test} timed out`));
      else found.push(`${dispatch.paths.join(', ')} ended as ${dispatch.verdict.kind}`);
      continue;
    }
    for (const file of dispatch.files) {
      const red = file.failures.some(isAssertionFailure);
      const cut = file.failures.find((entry) => !ENDED.has(entry.status));
      if (file.stoppedAtReds === true) continue;
      if (!file.started) found.push(`${file.test} never started`);
      else if (!file.finished) found.push(`${file.test} never finished`);
      else if (
        file.status === 'TIMEOUT' &&
        file.message !== undefined &&
        allowed.some((label) => matchesAllowedText(file.message ?? '', label))
      )
        continue;
      else if (file.status !== undefined && !ENDED.has(file.status)) {
        found.push(`${file.test} ended ${file.status}`);
      } else if (cut !== undefined) {
        found.push(
          `${file.test} with ${JSON.stringify(clipped(cut.assertion))} ending ${cut.status}`
        );
      } else if (file.status !== undefined && file.status !== file.expected && !red) {
        const said = file.message === undefined ? '' : ` (${clipped(file.message)})`;
        found.push(`${file.test} ended ${file.status} with no failing assertion${said}`);
      }
    }
  }
  if (found.length === 0) return undefined;
  const wanted = expected.map((label) => JSON.stringify(label)).join(', ');
  const shown = [...new Set(found)];
  const rest = shown.length - 5;
  return (
    `expected ${wanted} to go red in a run that ends; besides its failing assertions the run had ` +
    `${shown.slice(0, 5).join('; ')}${rest > 0 ? ` and ${rest} more` : ''}`
  );
}

/** One file the mutation changes: its bytes before and with the mutation (undefined: absent). */
export interface Target {
  path: string;
  absolute: string;
  original: Buffer | undefined;
  mutated: Buffer | undefined;
}

/**
 * The engine files a control changes, each read once and mutated in memory:
 * the sections of the diff for one file apply one after another.
 */
export async function mutationTargets(
  workspace: Workspace,
  diff: string,
  roots: readonly MutationRoot[]
): Promise<{ targets: Target[]; hash: string }> {
  const targets: Target[] = [];
  const read = await readTargets(
    diff,
    { engineDirs: [workspace.engineDir], pool: workspace.project.host.workspaces, roots },
    (path) => exists(resolveInside(workspace.engineDir, path))
  );
  for (const target of read.targets) {
    const absolute = resolveInside(workspace.engineDir, target.path);
    const original = await readBytesIfExists(absolute);
    targets.push({
      path: target.path,
      absolute,
      original,
      mutated: mutatedBytes(target, original),
    });
  }
  return { targets, hash: read.hash };
}

/**
 * Why a control must not mutate the engine now, or undefined when it may:
 * putting the engine back writes to the workspace's volume, so a volume
 * below the host's floor gets no mutation.
 */
export async function lacksRoom(workspace: Workspace): Promise<string | undefined> {
  const { minFreeGb } = await readHostConfig(workspace.project.host);
  const free = await diskReader.free(workspace.engineDir).catch(() => undefined);
  if (free === undefined || free >= minFreeGb * GIB) return undefined;
  return (
    `only ${gib(free)} GB are free on the workspace's volume, below the ` +
    `${minFreeGb} GB "minFreeGb" in host.json keeps free, so the mutation was not applied: a ` +
    'control must be able to put the engine back. Free disk space and run it again'
  );
}

/** Validates a control request's expect/allow/expectCrash invariants before mutating anything. */
function validateControlRequest(request: ControlRequest): readonly string[] {
  const allow = request.allow ?? [];
  if (request.expectCrash === true) {
    if (request.expect.length > 0 || allow.length > 0) {
      throw refusal(
        'negative-control',
        'expectCrash cannot be combined with expect or allow labels.'
      );
    }
    return allow;
  }
  if (request.expect.length === 0) {
    throw refusal('negative-control', 'A control names at least one expected assertion.');
  }
  const both = labelOverlap(request.expect, allow);
  if (both !== undefined) throw refusal('negative-control', both);
  return allow;
}

/**
 * What ends the mutated run of a control at its expected reds: it is caught by
 * those and by no later one. One that expects a crash waits for the crash.
 */
function stopOptions(request: ControlRequest): Pick<RunOptions, 'stopAtReds'> {
  if (request.expectCrash === true) return {};
  return {
    stopAtReds: (reds) => judgeLabels(request.expect, reds.filter(isAssertionFailure)).matched,
  };
}

/** Whether a mutated run was ended at the reds its control expected. */
const stoppedAtReds = (run: TestRunResult): boolean =>
  run.dispatches.some((dispatch) => dispatch.files.some((file) => file.stoppedAtReds === true));

/**
 * Runs a negative control: the tests green without the mutation, then red
 * at every expected assertion with it. Call it while holding the
 * workspace.
 *
 * With a `session`, the build of the restored engine is left to whoever
 * builds next: the next control's mutated run builds the restored engine and
 * its own mutation in one step, and {@link settleControls} builds it when no
 * control follows. Tests proven green earlier in the session on the same
 * engine state are not run again.
 *
 * @param workspace - The workspace
 * @param plan - The tests that must catch the mutation
 * @param request - The diff and the labels
 * @param options - As for `runTests`; the mutated run always builds what it needs
 * @param session - Shared by the controls of one run on this workspace
 * @throws `negative-control` when the diff cannot be read or applied, and what `runTests` throws
 */
export async function runControl(
  workspace: Workspace,
  plan: TestPlan,
  request: ControlRequest,
  options: RunOptions = {},
  session?: ControlSession
): Promise<ControlResult> {
  const allow = validateControlRequest(request);
  const { targets, hash: diff } = await mutationTargets(
    workspace,
    request.diff,
    request.roots ?? []
  );
  const paths = targets.map((target) => target.path);
  const full = await lacksRoom(workspace);
  if (full !== undefined) return { outcome: 'inconclusive', why: full, targets: paths, diff, plan };
  const engine = session?.engineTree ?? (await captureWorktree(workspace.engineDir));
  if (session !== undefined) session.engineTree = engine;
  const key = planKey(plan);
  // Controls at work beside each other share the workspace as the chunks of a split run do.
  const beside = session?.engineTurn === undefined ? options : { ...options, beside: true };
  const unmutated = await unmutatedRun(workspace, plan, { engine, session, options: beside });
  const baseline = unmutated.result;
  const refused = baseline === undefined ? undefined : baselineRefusal(baseline, paths, engine);
  if (refused !== undefined) return { ...refused, diff, baselineFrom: unmutated.from, plan };
  if (session !== undefined && session.green.get(key)?.engine !== engine) {
    session.green.set(key, { engine, from: unmutated.from });
  }
  const judged = { ...options, ...stopOptions(request) };
  const judge = (run: MutatedRun, via: ControlVia): ControlResult => {
    const failures = assertionFailures(run.mutated);
    const base = {
      ...(baseline === undefined ? {} : { baseline }),
      baselineFrom: unmutated.from,
      mutated: run.mutated,
      targets: paths,
      engine,
      diff,
      red: [...new Set(failures.map((entry) => entry.assertion))],
      seen: seenReds(failures),
      unexpected: [
        ...new Set(
          judgeLabels(request.expect, failures, allow).unrelated.map((entry) => entry.assertion)
        ),
      ],
      ...(request.expectCrash === true ? { expectCrash: true } : {}),
      ...(request.overlay === 'on' ? { via } : {}),
      ...(stoppedAtReds(run.mutated) ? { stopped: true as const } : {}),
      ...(run.restoreBuild === undefined ? {} : { restoreBuild: run.restoreBuild }),
    };
    return judgeMutated(
      { expect: request.expect, allow, expectCrash: request.expectCrash === true },
      run.mutated,
      base
    );
  };
  let overlay: string | undefined;
  if (request.overlay === 'on') {
    const overlaid = await runOverlaid(workspace, plan, targets, {
      engine,
      options: judged,
      session,
      request,
    });
    if ('refused' in overlaid) {
      overlay = `not laid over a clone of the application: ${overlaid.refused}`;
      info(`The control runs in the engine: it is ${overlay}.`);
    } else {
      const result = judge(overlaid, 'overlay');
      if (result.outcome === 'caught') return result;
      overlay = `over a clone of the application it read ${result.outcome}${result.why === undefined ? '' : ` (${result.why})`}`;
      info(
        `Over a clone of the application the control read ${result.outcome}: only "caught" is taken from a clone, so it runs once more in the engine.`
      );
    }
  }
  const turn: InTurn = session?.engineTurn ?? ((body) => body());
  const mutated = await turn(() => runMutated(workspace, plan, targets, judged, session));
  return { ...judge(mutated, 'engine'), ...(overlay === undefined ? {} : { overlay }) };
}

/**
 * Runs the tests against a clone of the built application that holds the
 * mutation, when the mutation can travel that way now: the build matches the
 * engine and holds no earlier control's mutation, and everything the build
 * installs of the mutated files is a link inside the application. The engine
 * and the build are not touched.
 */
async function runOverlaid(
  workspace: Workspace,
  plan: TestPlan,
  targets: readonly Target[],
  context: {
    engine: string;
    options: RunOptions;
    session: ControlSession | undefined;
    request: ControlRequest;
  }
): Promise<MutatedRun | OverlayRefusal> {
  const { engine, options, session, request } = context;
  if (session?.restoreOwed === true) {
    return { refused: "the workspace's build still holds the mutation of an earlier control" };
  }
  if (session?.buildFreshFor !== engine) {
    if ((await buildStaleness(workspace)).state !== 'fresh') {
      return { refused: 'the build does not match the engine' };
    }
    if (session !== undefined) session.buildFreshFor = engine;
  }
  const build = session?.buildIdentity ?? (await buildIdentity(workspace));
  if (session !== undefined) session.buildIdentity = build;
  const overlay = await planOverlay(workspace, plan, targets, build);
  if ('refused' in overlay) return overlay;
  const ran = await withOverlay(
    workspace,
    overlay,
    targets,
    (app) => {
      info(
        `Laid the control over a clone of the application (${targets.map((target) => target.path).join(', ')}); the engine is not touched.`
      );
      return runTests(workspace, plan, {
        ...options,
        build: false,
        beside: true,
        app,
        ...(session === undefined
          ? {}
          : {
              knownEngineTree: engine,
              buildVerified: true,
              skipLeftovers: true,
              skipPostTreeCheck: true,
            }),
      });
    },
    { clone: request.clone, pool: session?.overlayPool }
  );
  return 'refused' in ran ? ran : { mutated: ran };
}

/** A run of tests under a mutation, and the build of the restored engine when the mutation needed one. */
export interface MutatedRun {
  mutated: TestRunResult;
  restoreBuild?: NonNullable<ControlResult['restoreBuild']>;
}

/**
 * Runs the tests with a mutation applied, inside a journal transaction that
 * puts every byte back however the run ends. A mutation that was built
 * leaves the build of the restored engine to the session, or builds it here
 * without one.
 */
async function runMutated(
  workspace: Workspace,
  plan: TestPlan,
  targets: readonly Target[],
  options: RunOptions,
  session?: ControlSession
): Promise<MutatedRun> {
  const journal = join(workspace.stateDir, 'journals', 'negative-control');
  // A build an earlier control left mutated stays owed until a build of the restored engine.
  const owed = session?.restoreOwed === true;
  if (session !== undefined) {
    session.restoreOwed = true;
    session.engineTree = undefined;
    session.buildFreshFor = undefined;
    session.buildIdentity = undefined;
  }
  let mutated: TestRunResult | undefined;
  let restoreBuild: ControlResult['restoreBuild'];
  try {
    mutated = await temporaryTransaction(journal, 'a negative control', async (tx) => {
      for (const target of targets) {
        if (target.mutated === undefined) await tx.remove(target.absolute);
        else await tx.write(target.absolute, target.mutated);
      }
      info(`Applied the control to ${targets.map((target) => target.path).join(', ')}.`);
      return runTests(workspace, plan, { ...options, build: true });
    });
    info('Restored the engine.');
  } finally {
    // A run that threw may have built the mutation before it did.
    const built = mutated === undefined || mutated.built !== undefined;
    if (session !== undefined) session.restoreOwed = owed || built;
    else if (built && !isShuttingDown()) restoreBuild = await rebuild(workspace, options);
  }
  if (session !== undefined && mutated.built !== undefined) restoreBuild = 'deferred';
  return { mutated, ...(restoreBuild === undefined ? {} : { restoreBuild }) };
}

/**
 * Runs tests that must stay green under a diff: the half of a proof in which
 * an injection that reddens the tests without a fix leaves them green with
 * it. The diff is applied, built and put back as a control's mutation is.
 * The claim is about the mutated engine alone, so the tests are not run
 * without the diff. Call it while holding the workspace.
 *
 * @param workspace - The workspace
 * @param plan - The tests that must stay green
 * @param request - The diff, and the checkout directories its paths may name
 * @param options - As for `runTests`; the run always builds what it needs
 * @throws `negative-control` when the diff cannot be read or applied,
 *   `control-inconclusive` when the engine could not have been put back, and what `runTests` throws
 */
export async function runHeld(
  workspace: Workspace,
  plan: TestPlan,
  request: Pick<ControlRequest, 'diff' | 'roots'>,
  options: RunOptions = {}
): Promise<MutatedRun> {
  const { targets } = await mutationTargets(workspace, request.diff, request.roots ?? []);
  const full = await lacksRoom(workspace);
  if (full !== undefined) {
    throw new FireForgeError('control-inconclusive', `Negative control inconclusive: ${full}.`, {
      exitCode: ExitCode.INCONCLUSIVE,
    });
  }
  return runMutated(workspace, plan, targets, options);
}

/**
 * How the unmutated run of a control's tests stands, and where its green
 * came from: an earlier proof, a gate entry that passed them, a recorded
 * green, or a run now.
 */
async function unmutatedRun(
  workspace: Workspace,
  plan: TestPlan,
  context: { engine: string; session: ControlSession | undefined; options: RunOptions }
): Promise<{ result: TestRunResult | undefined; from: string }> {
  const { engine, session, options } = context;
  const key = planKey(plan);
  const green = session?.green.get(key);
  if (green?.engine === engine) {
    const { from } = green;
    if (green.result !== undefined) return { result: green.result, from };
    info(
      from === 'run'
        ? 'These tests were green on this engine state earlier in this run; they are not repeated.'
        : `These tests passed in ${from} of this gate on this engine state: that run is the baseline, and they are not run again without the mutation.`
    );
    return { result: undefined, from };
  }
  const inFlightKey = `${engine}:${key}`;
  const inFlight = session?.inFlightBaselines?.get(inFlightKey);
  if (inFlight !== undefined) return inFlight;
  const resolveBaseline = async (): Promise<{
    result: TestRunResult | undefined;
    from: string;
  }> => {
    // `engine` was captured by the caller, and nothing has run since.
    if (await isRecordedGreen(workspace, plan, engine)) {
      info(
        'These tests are recorded green on this engine state; the unmutated run is not repeated.'
      );
      return { result: undefined, from: 'recorded' };
    }
    info('Running the tests without the mutation first: a control needs them green.');
    // A mutated build an earlier control left is rebuilt by this run, which needs the restored engine.
    const owed = session?.restoreOwed === true;
    const baseline = await runTests(
      workspace,
      plan,
      owed
        ? { ...options, build: true }
        : {
            ...options,
            ...(session === undefined
              ? {}
              : {
                  knownEngineTree: engine,
                  ...(session.engineTurn === undefined
                    ? {}
                    : { beside: true, skipLeftovers: true }),
                  ...(session.buildFreshFor === engine
                    ? { build: false, buildVerified: true }
                    : {}),
                }),
          }
    );
    if (session !== undefined && baseline.built !== undefined) session.restoreOwed = false;
    if (session !== undefined && baseline.pass && baseline.engineMoved === undefined) {
      session.green.set(key, { engine, from: 'run', result: baseline });
    }
    return { result: baseline, from: 'run' };
  };
  if (session?.inFlightBaselines === undefined || session.restoreOwed) return resolveBaseline();
  const pending = resolveBaseline().finally(() => {
    if (session.inFlightBaselines?.get(inFlightKey) === pending) {
      session.inFlightBaselines.delete(inFlightKey);
    }
  });
  session.inFlightBaselines.set(inFlightKey, pending);
  return pending;
}

/** The result of a control whose tests are not green without the mutation, or undefined when they are. */
function baselineRefusal(
  baseline: TestRunResult,
  targets: string[],
  engine: string
): ControlResult | undefined {
  if (baseline.reason === 'inconclusive' || baseline.reason === 'server-startup') {
    const why = `${describeInconclusive(baseline)} without the mutation`;
    return { outcome: 'inconclusive', why, baseline, targets, engine };
  }
  if (baseline.pass) return undefined;
  return {
    outcome: 'baseline-red',
    why: `the tests are not green without the mutation (reason=${baseline.reason ?? 'unknown'}), so a red says nothing about it`,
    baseline,
    targets,
    engine,
  };
}

/** Harness or process crash markers in a test file's end message or failure output. */
const CRASH_MESSAGE =
  /xpcshell return code:\s*-\d+|PROCESS-CRASH|MOZ_CRASH|Main app process:\s*killed by SIG\w+|Crash dump filename|Thread \d+ \(crashed\)|Segmentation fault|\bSIG(?:SEGV|ABRT|BUS|ILL|FPE|TRAP)\b|minidump/i;

/** Whether a mutated run timed out (file-level timeout or harness no-output timeout signature). */
function hasTimeoutEvidence(mutated: TestRunResult, files: readonly FileResult[]): boolean {
  if (files.some((file) => file.timedOut === true || file.status === 'TIMEOUT')) return true;
  return mutated.dispatches.some(
    (dispatch) =>
      /timeout/i.test(dispatch.verdict.signature?.reason ?? '') ||
      NO_OUTPUT_TIMEOUT.test(dispatch.verdict.failureLine ?? '') ||
      (dispatch.verdict.failureBlocks ?? []).some((block) => NO_OUTPUT_TIMEOUT.test(block))
  );
}

/** Whether a mutated run contains positive evidence of a process crash (not merely an opaque `crash` verdict). */
function hasCrashEvidence(mutated: TestRunResult, files: readonly FileResult[]): boolean {
  const dispatchCrash = mutated.dispatches.some(
    (dispatch) =>
      dispatch.silentSegfault ||
      (typeof dispatch.exitCode === 'number' && isSignalExit(dispatch.exitCode)) ||
      CRASH_MESSAGE.test(dispatch.verdict.failureLine ?? '') ||
      CRASH_MESSAGE.test(dispatch.verdict.signature?.line ?? '') ||
      (dispatch.verdict.failureBlocks ?? []).some((block) => CRASH_MESSAGE.test(block))
  );
  if (dispatchCrash) return true;
  return files.some(
    (file) =>
      file.unexpected &&
      file.started &&
      (file.status === 'CRASH' || CRASH_MESSAGE.test(file.message ?? ''))
  );
}

/** Judges a mutated run for a control that expects a process crash rather than named assertions. */
function judgeCrashMutated(
  mutated: TestRunResult,
  base: Omit<ControlResult, 'outcome' | 'why'>
): ControlResult {
  const resultBase = { ...base, expectCrash: true };
  const files = mutated.dispatches.flatMap((dispatch) => dispatch.files);
  // Application and no-output timeouts report reason='crash', so reject timeouts first.
  if (hasTimeoutEvidence(mutated, files)) {
    return {
      ...resultBase,
      outcome: 'wrong-red',
      why: 'expected a process crash; the run timed out instead of crashing',
    };
  }
  const nonCrashAssertions = assertionFailures(mutated).filter(
    (failure) => failure.status !== 'CRASH' && !CRASH_MESSAGE.test(failure.message ?? '')
  );
  if (nonCrashAssertions.length > 0) {
    return {
      ...resultBase,
      outcome: 'wrong-red',
      why: 'expected a process crash; the run failed assertions instead of crashing',
    };
  }
  // A crash before any planned non-skipped test starts (e.g. startup segfault) is wrong-red, not caught.
  const planned = files.filter((file) => file.planned);
  if (planned.length > 0 && !planned.some((file) => file.started && !file.skipped)) {
    const unstarted = planned.find((file) => !file.started || file.skipped);
    return {
      ...resultBase,
      outcome: 'wrong-red',
      why: `expected a process crash; ${unstarted?.test ?? 'the planned test'} did not start or finish before the process crashed`,
    };
  }
  if (hasCrashEvidence(mutated, files)) {
    return { ...resultBase, outcome: 'caught' };
  }
  const incomplete = files.find((file) => !file.started || !file.finished);
  if (incomplete !== undefined) {
    return {
      ...resultBase,
      outcome: 'wrong-red',
      why: `expected a process crash; ${incomplete.test} did not start or finish cleanly without a crash signal`,
    };
  }
  return {
    ...resultBase,
    outcome: 'wrong-red',
    why: `expected a process crash; the run failed without crash evidence (reason=${mutated.reason ?? 'unknown'})`,
  };
}

/** The outcome of a control from its mutated run. */
export function judgeMutated(
  labels: { expect: readonly string[]; allow: readonly string[]; expectCrash?: boolean },
  mutated: TestRunResult,
  base: Omit<ControlResult, 'outcome' | 'why'>
): ControlResult {
  const { expect, allow, expectCrash } = labels;
  if (mutated.pass) {
    return { ...base, outcome: 'missed', why: 'the tests stayed green with the mutation applied' };
  }
  if (mutated.reason === 'inconclusive' || mutated.reason === 'server-startup') {
    const why = `${describeInconclusive(mutated)} with the mutation`;
    return { ...base, outcome: 'inconclusive', why };
  }
  if (expectCrash === true) return judgeCrashMutated(mutated, base);
  if (mutated.reason !== 'test-failures') {
    const wanted = expect.map((label) => JSON.stringify(label)).join(', ');
    return {
      ...base,
      outcome: 'wrong-red',
      why: `expected ${wanted}; the run failed with reason=${mutated.reason ?? 'unknown'} instead of failing assertions`,
    };
  }
  const refused = labelRefusal(expect, mutated, allow) ?? unaccounted(expect, mutated, allow);
  return refused === undefined
    ? { ...base, outcome: 'caught' }
    : { ...base, outcome: 'wrong-red', why: refused };
}

/**
 * Runs the unmutated tests of every plan not yet known green, on the engine
 * and the build as they are, before any control of a run mutates anything.
 * A control that follows finds its baseline in the session, so no baseline
 * needs the engine rebuilt between two mutations. Call it while holding the
 * workspace, with the build fresh.
 *
 * @param workspace - The workspace
 * @param plans - The plans of the controls about to run
 * @param session - The session those controls run through
 * @param options - As for `runTests`
 * @param halted - Asked before each run: a reason to start no further one
 * @throws What `runTests` throws, such as `build-stale`; the controls then run their own baselines
 */
export async function proveBaselines(
  workspace: Workspace,
  plans: readonly TestPlan[],
  session: ControlSession,
  options: RunOptions = {},
  halted?: () => Promise<string | undefined>
): Promise<void> {
  const engine = session.engineTree ?? (await captureWorktree(workspace.engineDir));
  // The tree above still stands for the engine until a run of tests has been made.
  let ran = false;
  let moved = false;
  for (const plan of plans) {
    const key = planKey(plan);
    if (session.green.get(key)?.engine === engine) continue;
    if (await isRecordedGreen(workspace, plan, ran ? undefined : engine)) {
      session.green.set(key, { engine, from: 'recorded' });
      continue;
    }
    if ((await halted?.()) !== undefined) break;
    info('Running the tests of a control without its mutation first.');
    ran = true;
    const result = await runTests(workspace, plan, options);
    if (result.engineMoved !== undefined) {
      moved = true;
      session.engineTree = undefined;
      session.buildFreshFor = undefined;
      session.buildIdentity = undefined;
      break;
    }
    // A red is not kept: the control runs these tests itself, where its caller can see how the run went.
    if (!result.pass) continue;
    session.green.set(key, { engine, from: 'run', result });
  }
  if (!moved) session.engineTree = engine;
}

/** A passed run of a gate entry, as far as it can stand in for the unmutated run of a control. */
export interface GreenRun {
  /** The entry that ran, as a control names its baseline: `lane:<id>`. */
  from: string;
  /** The engine directory the run tested in. */
  engineDir: string;
  /** The engine tree it tested. */
  tree: string;
  /** Whether it ran with a window: a test can pass with one and fail without. */
  headed: boolean;
  /** The build it tested, as {@link buildIdentity} gives it. */
  build: string;
  /** Whether this green was produced in the current gate invocation on a valid build (eligible for cross-workspace adoption). */
  currentRun?: boolean;
  /** Its invocations that passed with nothing unexpected. */
  dispatches: PlannedDispatch[];
}

/**
 * What a lane declares does not change how a test runs (`neutral` of a gate
 * lane): names of its environment, and whether its upload directory is one.
 */
export interface NeutralSettings {
  env?: readonly string[] | undefined;
  uploadDir?: boolean | undefined;
}

/**
 * Whether a plan sets nothing that changes how its tests run, beside the
 * window and the repetitions: no environment and no upload directory but
 * what `neutral` names, in the plan and in each of its chunks, and no mach
 * argument, shuffle, coverage, throttle or profile file.
 */
const runsPlain = (plan: TestPlan, neutral: NeutralSettings = {}): boolean => {
  const envNeutral = (env: Readonly<Record<string, string>> | undefined): boolean =>
    Object.keys(env ?? {}).every((name) => neutral.env?.includes(name) === true);
  const uploadNeutral = (dir: string | undefined): boolean =>
    dir === undefined || neutral.uploadDir === true;
  return (
    plan.shuffle === undefined &&
    (plan.machArgs ?? []).length === 0 &&
    envNeutral(plan.env) &&
    uploadNeutral(plan.uploadDir) &&
    (plan.chunks ?? []).every((chunk) => envNeutral(chunk.env) && uploadNeutral(chunk.uploadDir)) &&
    plan.coverageDir === undefined &&
    plan.throttle !== true &&
    (plan.profileFiles ?? []).length === 0
  );
};

const sameDispatch = (
  a: Pick<PlannedDispatch, 'suite' | 'paths'>,
  b: Pick<PlannedDispatch, 'suite' | 'paths'>
): boolean =>
  a.suite === b.suite &&
  a.paths.length === b.paths.length &&
  a.paths.every((path, index) => path === b.paths[index]);

/** Whether one invocation ended as a pass in which every file ran to its end with nothing unexpected and none was skipped. */
const ranClean = (ran: DispatchResult): boolean =>
  ran.verdict.kind === 'pass' &&
  ran.exitCode === 0 &&
  ran.attempts === 1 &&
  !ran.silentSegfault &&
  ran.files.filter((file) => file.planned).length === ran.paths.length &&
  ran.files.every(
    (file) =>
      !file.unexpected &&
      !file.skipped &&
      file.failures.length === 0 &&
      (!file.planned || file.finished)
  );

/**
 * The invocations of a run that can stand as the unmutated run of a control:
 * none unless the run passed as a whole on an engine that did not move and
 * ran its tests the way a control runs them (no environment, pref, upload
 * directory, coverage or profile file of its own, beside the environment
 * names and the upload directory `neutral` declares do not change how a
 * test runs), and then those that passed in every repetition, at the first
 * attempt, with every file run to its end and nothing unexpected.
 *
 * @param result - A finished run
 * @param neutral - What of the run's settings its lane declares neutral; default none
 */
export function greenDispatches(
  result: TestRunResult,
  neutral: NeutralSettings = {}
): PlannedDispatch[] {
  const { plan } = result;
  if (!result.pass || result.engineMoved !== undefined || !runsPlain(plan, neutral)) return [];
  return plan.dispatches.filter((planned) => {
    const runs = result.dispatches.filter((ran) => sameDispatch(ran, planned));
    return runs.length === plan.repeat && runs.every(ranClean);
  });
}

/**
 * Which passes of a gate's entries stand as the unmutated run of a control
 * (`gate.controlBaseline`): `invocation`, an invocation of exactly the
 * control's test files; `file`, also an invocation that ran them among
 * others, in lane order; `run`, none.
 */
export type BaselineRule = 'invocation' | 'file' | 'run';

/** Whether a clean invocation of an entry ran what one invocation of a control runs, as the rule allows. */
const coveredBy = (
  green: PlannedDispatch,
  dispatch: PlannedDispatch,
  rule: BaselineRule
): boolean =>
  green.restart === dispatch.restart &&
  (sameDispatch(green, dispatch) ||
    (rule === 'file' &&
      green.suite === dispatch.suite &&
      dispatch.paths.every((path) => green.paths.includes(path))));

/**
 * The passed run that stands as the unmutated run of a control, if one does:
 * it ran on this engine tree and this build, with the window the control's
 * plan has, and every invocation the plan makes passed in it the way the
 * plan runs it, or under the `file` rule among other files of one
 * invocation.
 *
 * @param plan - The control's plan
 * @param runs - The passed runs of the same engine directory
 * @param engine - The engine tree the workspace holds now
 * @param build - The build identity the workspace holds now
 * @param rule - See {@link BaselineRule} (default `invocation`)
 */
export function greenFor(
  plan: TestPlan,
  runs: readonly GreenRun[],
  engine: string,
  build: string,
  rule: BaselineRule = 'invocation'
): GreenRun | undefined {
  if (rule === 'run' || plan.repeat !== 1 || !runsPlain(plan)) return undefined;
  return runs.find(
    (candidate) =>
      candidate.tree === engine &&
      candidate.build === build &&
      candidate.headed === plan.headed &&
      plan.dispatches.every((dispatch) =>
        candidate.dispatches.some((green) => coveredBy(green, dispatch, rule))
      )
  );
}

/**
 * Takes the passed runs of gate entries as the unmutated runs of the
 * controls about to run in this workspace, where they are exactly that: the
 * entry ran on the engine tree and the build the workspace holds now and with
 * the same window, every invocation the control's plan makes passed in it, and
 * the workspace's build still matches the engine. When `crossWorkspace` is
 * true, a lane that passed on the exact same engine tree in another workspace
 * of the same gate also stands once this workspace's build is verified fresh
 * (a same-workspace lane still requires matching `build` so a rebuilt resumed
 * gate never reuses an earlier build's green).
 */
export async function adoptBaselines(
  workspace: Workspace,
  session: ControlSession,
  plans: readonly TestPlan[],
  runs: readonly GreenRun[],
  options: { crossWorkspace?: boolean } = {}
): Promise<TestPlan[]> {
  const same = runs.filter((run) => run.engineDir === workspace.engineDir);
  const other =
    options.crossWorkspace === true
      ? runs.filter(
          (run) =>
            run.engineDir !== workspace.engineDir &&
            run.currentRun === true &&
            run.build !== 'interrupted' &&
            run.build !== 'unbuilt'
        )
      : [];
  const rule = workspace.project.config.gate?.controlBaseline ?? 'invocation';
  if ((same.length === 0 && other.length === 0) || plans.length === 0 || rule === 'run') return [];
  const engine = session.engineTree ?? (await captureWorktree(workspace.engineDir));
  if (session.buildFreshFor !== engine) {
    await ensureBuilt(workspace);
    session.buildIdentity = undefined;
  }
  session.engineTree = engine;
  session.buildFreshFor = engine;
  const build = session.buildIdentity ?? (await buildIdentity(workspace));
  session.buildIdentity = build;
  const adopted: TestPlan[] = [];
  for (const plan of plans) {
    const key = planKey(plan);
    if (session.green.get(key)?.engine === engine) continue;
    const run =
      greenFor(plan, same, engine, build, rule) ??
      other.find(
        (candidate) =>
          plan.repeat === 1 &&
          runsPlain(plan) &&
          candidate.tree === engine &&
          candidate.headed === plan.headed &&
          plan.dispatches.every((dispatch) =>
            candidate.dispatches.some((green) => coveredBy(green, dispatch, rule))
          )
      );
    if (run === undefined) continue;
    session.green.set(key, { engine, from: run.from });
    adopted.push(plan);
  }
  return adopted;
}

/**
 * Builds the restored engine when a {@link ControlSession} left it owed: after
 * the last control of a run, and before anything else uses the build.
 *
 * @param workspace - The workspace
 * @param session - The session the controls ran through
 * @param options - `waitMs` is for the host build slot
 * @returns Undefined when nothing was owed; otherwise how the build came out
 */
export async function settleControls(
  workspace: Workspace,
  session: ControlSession,
  options: RunOptions = {}
): Promise<'done' | 'failed' | undefined> {
  if (!session.restoreOwed) return undefined;
  session.restoreOwed = false;
  return rebuild(workspace, options);
}

/** Builds whatever the restored engine needs; a failure is reported, not thrown. */
export async function rebuild(
  workspace: Workspace,
  options: RunOptions
): Promise<'done' | 'failed'> {
  try {
    info('Building the restored engine, so the workspace keeps no mutated build.');
    await ensureBuilt(workspace, { build: true, waitMs: options.waitMs });
    return 'done';
  } catch (error: unknown) {
    warn(
      `The build of the restored engine failed (${toError(error).message}); its staleness keeps the mutated build from being tested.`
    );
    return 'failed';
  }
}
