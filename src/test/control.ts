// SPDX-License-Identifier: EUPL-1.2
/**
 * Negative controls: proof that tests catch what they claim to. The unmutated tests must be green,
 * then the mutation is applied and every expected assertion must go red. docs/testing.md has the
 * rules for users.
 *
 * The mutation lives in a journal transaction, so an error, a signal or a crash puts the engine
 * back. A mutation that needed a build is followed by a build of the restored engine. When that
 * fails, the staleness of the build refuses any test of it.
 *
 * A control that asks for a clone tries its mutation there first (`overlay.ts`). Only `caught` is
 * taken from a clone; every other outcome is judged by a run in the engine.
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
import { firstFew } from '../kernel/text.js';
import type { InTurn } from '../kernel/turns.js';
import {
  mutated as mutatedBytes,
  type MutationRoot,
  readTargets,
  refuseLabels,
} from './controlDiff.js';
import {
  type Cloner,
  createOverlayPool,
  type OverlayPool,
  type OverlayRefusal,
  planOverlay,
  withOverlay,
} from './overlay.js';
import { type PlannedDispatch, type TestPlan } from './plan.js';
import { type AssertionFailure, clip } from './rawLog.js';
import {
  describeInconclusive,
  type DispatchResult,
  type RunOptions,
  runTests,
  type TestRunResult,
} from './run.js';
import { buildIdentity, isRecordedGreen, planKey } from './runDirectory.js';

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
   * Labels of the reds the mutation must produce, every one of them; other
   * reds are reported and judge nothing. A label is an assertion's message or
   * the name of the test function it failed in.
   */
  expect: readonly string[];
  /**
   * Labels of further reds the mutation is known to produce: they are left
   * out of the reds reported as unexpected, and none of them has to go red.
   * They decide one thing: a file that ended at its timeout is accounted for
   * when one of them is what the harness said of that end.
   */
  allow?: readonly string[];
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
  /** Why it is not `caught`. */
  why?: string;
  /** The unmutated run; absent when a recorded green or one of a gate entry stood in. */
  baseline?: TestRunResult;
  /**
   * Where the green of the unmutated tests came from: `run` (the control, or
   * the run it is part of, ran them), `lane:<id>` or `stress:<id>` (that
   * entry of a gate of the commit passed them on this engine), or `recorded` (the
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
  /** The green unmutated run, when the session made it. */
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
  /** Whether a green run the workspace has on record is a baseline; without it only what this session ran or adopted. */
  takesRecorded: boolean;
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
  engineTurn?: InTurn;
}

/**
 * An empty {@link ControlSession}.
 *
 * @param workspace - The workspace, for a pool of application clones
 * @param options - `takesRecorded`: see {@link ControlSession} (default true)
 */
export function controlSession(
  workspace?: Workspace,
  options: { takesRecorded?: boolean } = {}
): ControlSession {
  return {
    restoreOwed: false,
    takesRecorded: options.takesRecorded ?? true,
    green: new Map(),
    inFlightBaselines: new Map(),
    ...(workspace === undefined ? {} : { overlayPool: createOverlayPool(workspace) }),
  };
}

/** Drops what a session knows of the engine and its build, which another engine tree makes untrue. */
function forgetEngine(session: ControlSession): void {
  session.engineTree = undefined;
  session.buildFreshFor = undefined;
  session.buildIdentity = undefined;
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

/** Most reds a control result lists. */
const SEEN_LIMIT = 20;

/** The reds of a mutated run as a control result lists them: once each, bounded. */
function seenReds(failures: readonly FileRed[]): SeenRed[] {
  const seen = new Map<string, SeenRed>();
  for (const entry of failures) {
    const red: SeenRed = {
      test: entry.test,
      name: clip(entry.assertion),
      ...(entry.message === undefined ? {} : { message: clip(entry.message) }),
    };
    seen.set(JSON.stringify(red), red);
  }
  return [...seen.values()].slice(0, SEEN_LIMIT);
}

/** How the harness opens the message of an exception a test did not catch. */
const UNCAUGHT = 'Uncaught exception in test - ';

/** What `Assert.throws` and `Assert.rejects` put before a test's own message when nothing was thrown. */
const NOTHING_THROWN = /^Missing expected exception(?: \([^)]*\))?\.? /;

/**
 * What the harness said of a red beside its name: the message, of an
 * uncaught exception also its own, and of a throw that did not happen also
 * the message the test gave.
 */
function messagesOf({ message = '' }: AssertionFailure): string[] {
  const uncaught = message.startsWith(UNCAUGHT) ? message.slice(UNCAUGHT.length) : '';
  const given = NOTHING_THROWN.test(message) ? message.replace(NOTHING_THROWN, '') : '';
  return [message, uncaught, given].filter((text) => text !== '');
}

/**
 * Whether a control's label names a red: the name the harness reports it
 * under (the test function it failed in, or the assertion's message where
 * the harness reports no function), the assertion's message, or that message
 * without the ` - <details>` a harness or `Assert` adds or the lines that
 * follow its first. An uncaught
 * exception's red (a timed-out `waitForCondition`) is also named by its
 * details: the exception's own message, with or without what follows it. The
 * red of a throw that did not happen is also named by the message the test
 * gave `Assert.throws` or `Assert.rejects`.
 */
export function matchesLabel(entry: AssertionFailure, label: string): boolean {
  return (
    entry.assertion === label ||
    messagesOf(entry).some(
      (text) => text === label || text.startsWith(`${label} - `) || text.startsWith(`${label}\n`)
    )
  );
}

/** What an allowed label ending with `*` names the beginning of; undefined for a label that names a whole text. */
function allowedPrefix(label: string): string | undefined {
  const prefix = label.endsWith('*') ? label.slice(0, -1) : '';
  return prefix.trim() === '' ? undefined : prefix;
}

/**
 * Whether an allowed label names a red: as {@link matchesLabel} says, or by
 * how the red begins when the label ends with `*` (e.g. a tripwire prefix
 * whose trailing leaked values vary across runs).
 */
function matchesAllowed(entry: AssertionFailure, label: string): boolean {
  const prefix = allowedPrefix(label);
  if (prefix === undefined) return matchesLabel(entry, label);
  return [entry.assertion, ...messagesOf(entry)].some((text) => text.startsWith(prefix));
}

/** Whether an allowed label is what the harness said of a file that ended at its timeout. */
function namesTimeout(message: string, label: string): boolean {
  const prefix = allowedPrefix(label);
  return prefix === undefined ? message === label : message.startsWith(prefix);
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
 * @param allowed - Labels of further known reds, which the reason names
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
 * @param allowed - Labels of further known reds, one of which can name the timeout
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
      const { message } = file;
      if (file.stoppedAtReds === true) continue;
      if (!file.started) found.push(`${file.test} never started`);
      else if (!file.finished) found.push(`${file.test} never finished`);
      else if (
        file.status === 'TIMEOUT' &&
        message !== undefined &&
        allowed.some((label) => namesTimeout(message, label))
      )
        continue;
      else if (file.status !== undefined && !ENDED.has(file.status)) {
        found.push(`${file.test} ended ${file.status}`);
      } else if (cut !== undefined) {
        found.push(`${file.test} with ${JSON.stringify(clip(cut.assertion))} ending ${cut.status}`);
      } else if (file.status !== undefined && file.status !== file.expected && !red) {
        const said = message === undefined ? '' : ` (${clip(message)})`;
        found.push(`${file.test} ended ${file.status} with no failing assertion${said}`);
      }
    }
  }
  if (found.length === 0) return undefined;
  const wanted = expected.map((label) => JSON.stringify(label)).join(', ');
  return (
    `expected ${wanted} to go red in a run that ends; besides its failing assertions the run had ` +
    firstFew([...new Set(found)], 5, '; ')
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
  refuseLabels(request);
  const allow = request.allow ?? [];
  const mutation = [workspace, request.diff, request.roots ?? []] as const;
  let { targets, hash: diff } = await mutationTargets(...mutation);
  let paths = targets.map((target) => target.path);
  const full = await lacksRoom(workspace);
  if (full !== undefined) return { outcome: 'inconclusive', why: full, targets: paths, diff, plan };
  const found =
    session?.engineTree ?? options.knownEngineTree ?? (await captureWorktree(workspace.engineDir));
  if (session !== undefined) session.engineTree = found;
  const key = planKey(plan);
  // Controls at work beside each other share the workspace as the chunks of a split run do.
  const beside = session?.engineTurn === undefined ? options : { ...options, beside: true };
  const unmutated = await unmutatedRun(workspace, plan, {
    engine: found,
    session,
    options: beside,
  });
  const baseline = unmutated.result;
  // A run that built first looked at the engine again, and may have found another tree.
  const engine = baseline?.tree ?? found;
  const refused = baseline === undefined ? undefined : baselineRefusal(baseline, paths, engine);
  if (refused !== undefined) return { ...refused, diff, baselineFrom: unmutated.from, plan };
  // An edit made while the build waited is in the engine the tests were green on, so it stays in the mutated one.
  if (engine !== found) {
    ({ targets, hash: diff } = await mutationTargets(...mutation));
    paths = targets.map((target) => target.path);
  }
  if (session !== undefined && session.green.get(key)?.engine !== engine) {
    session.green.set(key, { engine, from: unmutated.from });
  }
  // A control is caught by its expected reds and by no later one, so they end its mutated run.
  const judged: RunOptions = {
    ...options,
    stopAtReds: (reds) => judgeLabels(request.expect, reds.filter(isAssertionFailure)).matched,
  };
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
      ...(request.overlay === 'on' ? { via } : {}),
      ...(stoppedAtReds(run.mutated) ? { stopped: true as const } : {}),
      ...(run.restoreBuild === undefined ? {} : { restoreBuild: run.restoreBuild }),
    };
    return judgeMutated({ expect: request.expect, allow }, run.mutated, base);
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
      if (settles(result, overlaid.mutated)) return result;
      overlay = `over a clone of the application it read ${result.outcome}${result.why === undefined ? '' : ` (${result.why})`}`;
      info(
        `Over a clone of the application the control read ${result.outcome}: only "caught" is taken from a clone, so it runs once more in the engine.`
      );
    }
  }
  const mutated = await inEngineTurn(workspace, engine, session, () =>
    runMutated(workspace, plan, targets, judged, session)
  );
  if (mutated === undefined) {
    const why = 'the engine changed while the control waited for its turn to change it';
    return { outcome: 'inconclusive', why, targets: paths, engine, diff, plan };
  }
  return { ...judge(mutated, 'engine'), ...(overlay === undefined ? {} : { overlay }) };
}

/**
 * Runs `mutate` when it is the control's turn to change the engine, or not at
 * all when the engine is not `engine` by then: the tests of other controls ran
 * while it waited.
 */
async function inEngineTurn(
  workspace: Workspace,
  engine: string,
  session: ControlSession | undefined,
  mutate: () => Promise<MutatedRun>
): Promise<MutatedRun | undefined> {
  if (session?.engineTurn === undefined) return mutate();
  return session.engineTurn(async () => {
    if ((await captureWorktree(workspace.engineDir)) === engine) return mutate();
    forgetEngine(session);
    return undefined;
  });
}

/**
 * Whether a run over a clone settles its control: it was caught, or the engine
 * is not the one the mutation was read from, which no second run may mutate.
 */
const settles = (result: ControlResult, run: TestRunResult): boolean =>
  result.outcome === 'caught' || run.engineMoved !== undefined;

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
    if ((await buildStaleness(workspace, engine)).state !== 'fresh') {
      return { refused: 'the build does not match the engine' };
    }
    if (session !== undefined) {
      session.buildFreshFor = engine;
      session.buildIdentity = undefined;
    }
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
        // The unmutated run, or the capture that found it recorded, left the engine at this tree.
        knownEngineTree: engine,
        buildVerified: true,
        ...(session === undefined ? {} : { skipLeftovers: true }),
      });
    },
    { clone: request.clone, pool: session?.overlayPool }
  );
  if ('refused' in ran) return ran;
  if (session !== undefined && ran.engineMoved !== undefined) forgetEngine(session);
  return { mutated: ran };
}

/** A run of tests under a mutation, and the build of the restored engine when the mutation needed one. */
export interface MutatedRun {
  mutated: TestRunResult;
  restoreBuild?: NonNullable<ControlResult['restoreBuild']>;
}

/**
 * Runs `body` with a mutation in the engine, inside a journal transaction
 * that puts every byte back however it ends. What the build of the restored
 * engine needs is the caller's to know.
 *
 * @param workspace - The workspace, held by the caller
 * @param targets - The files as {@link mutationTargets} read them
 * @param body - The run of the tests
 */
export async function underMutation<T>(
  workspace: Workspace,
  targets: readonly Target[],
  body: () => Promise<T>
): Promise<T> {
  const journal = join(workspace.stateDir, 'journals', 'negative-control');
  const result = await temporaryTransaction(journal, 'a negative control', async (tx) => {
    for (const target of targets) {
      if (target.mutated === undefined) await tx.remove(target.absolute);
      else await tx.write(target.absolute, target.mutated);
    }
    info(`Applied the control to ${targets.map((target) => target.path).join(', ')}.`);
    return body();
  });
  info('Restored the engine.');
  return result;
}

/**
 * Runs the tests under a mutation. One that was built leaves the build of
 * the restored engine to the session, or builds it here without one.
 */
async function runMutated(
  workspace: Workspace,
  plan: TestPlan,
  targets: readonly Target[],
  options: RunOptions,
  session?: ControlSession
): Promise<MutatedRun> {
  // A build an earlier control left mutated stays owed until a build of the restored engine.
  const owed = session?.restoreOwed === true;
  if (session !== undefined) {
    session.restoreOwed = true;
    forgetEngine(session);
  }
  let mutated: TestRunResult | undefined;
  let restoreBuild: ControlResult['restoreBuild'];
  try {
    // Whatever tree the caller knew, the engine holds another one under the mutation.
    mutated = await underMutation(workspace, targets, () =>
      runTests(workspace, plan, {
        ...options,
        build: true,
        knownEngineTree: undefined,
        unrecorded: true,
      })
    );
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

const RECORDED_GREEN =
  'These tests are recorded green on this engine state; the unmutated run is not repeated.';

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
      from === 'recorded'
        ? RECORDED_GREEN
        : `These tests passed in ${from} on this engine state: that run is the baseline, and they are not run again without the mutation.`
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
    if (session?.takesRecorded !== false && (await isRecordedGreen(workspace, plan, engine))) {
      info(RECORDED_GREEN);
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
            knownEngineTree: engine,
            ...(session === undefined
              ? {}
              : {
                  ...(session.engineTurn === undefined
                    ? {}
                    : { beside: true, skipLeftovers: true }),
                  ...(session.buildFreshFor === engine
                    ? { build: false, buildVerified: true }
                    : {}),
                }),
          }
    );
    // An owed run that had nothing to build found the build to match the restored engine.
    if (owed && (baseline.built !== undefined || baseline.engineMoved === undefined)) {
      session.restoreOwed = false;
    }
    if (session !== undefined && baseline.pass && baseline.engineMoved === undefined) {
      session.green.set(key, { engine: baseline.tree, from: 'run', result: baseline });
      if (baseline.tree !== engine) session.engineTree = baseline.tree;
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

/** The outcome of a control from its mutated run. */
function judgeMutated(
  labels: { expect: readonly string[]; allow: readonly string[] },
  mutated: TestRunResult,
  base: Omit<ControlResult, 'outcome' | 'why'>
): ControlResult {
  const { expect, allow } = labels;
  if (mutated.pass) {
    return { ...base, outcome: 'missed', why: 'the tests stayed green with the mutation applied' };
  }
  // A part of the run that never started may hold the expected red, or another one.
  const cut = mutated.dispatches.some(
    ({ verdict }) => verdict.signature?.verdictReason !== undefined
  );
  if (mutated.reason === 'inconclusive' || (cut && mutated.reason !== 'crash')) {
    const why = `${describeInconclusive(mutated)} with the mutation`;
    return { ...base, outcome: 'inconclusive', why };
  }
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
  let moved = false;
  for (const plan of plans) {
    const key = planKey(plan);
    if (session.green.get(key)?.engine === engine) continue;
    if (session.takesRecorded && (await isRecordedGreen(workspace, plan, engine))) {
      session.green.set(key, { engine, from: 'recorded' });
      continue;
    }
    if ((await halted?.()) !== undefined) break;
    info('Running the tests of a control without its mutation first.');
    // The look after each run has found this tree, or the loop has ended.
    const result = await runTests(workspace, plan, { ...options, knownEngineTree: engine });
    if (result.engineMoved !== undefined || result.tree !== engine) {
      moved = true;
      forgetEngine(session);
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
export const runsPlain = (plan: TestPlan, neutral: NeutralSettings = {}): boolean => {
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
 * @param build - The build identity the workspace holds now; undefined takes a run of any build
 * @param rule - See {@link BaselineRule} (default `invocation`)
 */
export function greenFor(
  plan: TestPlan,
  runs: readonly GreenRun[],
  engine: string,
  build: string | undefined,
  rule: BaselineRule = 'invocation'
): GreenRun | undefined {
  if (rule === 'run' || plan.repeat !== 1 || !runsPlain(plan)) return undefined;
  return runs.find(
    (candidate) =>
      candidate.tree === engine &&
      (build === undefined || candidate.build === build) &&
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
    await ensureBuilt(workspace, { tree: engine });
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
      greenFor(plan, same, engine, build, rule) ?? greenFor(plan, other, engine, undefined, rule);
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
