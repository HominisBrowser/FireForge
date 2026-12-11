// SPDX-License-Identifier: EUPL-1.2
/**
 * What a checkout remembers about the negative controls it ran: one record
 * per run, written by the full gate, a feedback run and `test --control`
 * alike, in `.fireforge/gate/controls.json`.
 *
 * A record names the diff by content and path, the declared control when it
 * has an ID, the tests and expected labels, what the run was against (the
 * commit and tree of a clean checkout, and the engine state the test runner
 * judges by), how it came out, and which assertions actually went red. The
 * record informs and never blocks: a file that cannot be read reads as empty,
 * and a write that fails is a warning.
 *
 * The file is bounded: the newest runs of each control, and a cap on all.
 *
 * A run that caught a declared control on a clean committed tree is also
 * shared with every worktree of the repository as a proof
 * (`controlProofs.ts`), whichever way it ran. A proof speaks for the control
 * as the gate runs it, so a run counts for a declared control only when it
 * ran the gate's own plan of it (the declared test and window, and what it
 * takes from the lane it names, nothing else added), applied the bytes the
 * record names, and ran on a checkout that was clean at the same commit
 * before the run and after it.
 */
import { join, relative, resolve } from 'node:path';

import { proofSemanticsVersion } from '../cli/version.js';
import { controlTarget } from '../config/schema/gate.js';
import { pinKey } from '../engine/pin.js';
import { resolveRevision } from '../git/repo.js';
import { status, userExcludesFile } from '../git/status.js';
import { toError } from '../kernel/errors.js';
import { isInside, readBytesIfExists, toPosixPath } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { readJsonIfExists, writeJson } from '../kernel/json.js';
import { withLock } from '../kernel/lock.js';
import { info, warn } from '../kernel/log.js';
import { type Infer, s } from '../kernel/schema.js';
import type { Project } from '../project/project.js';
import type { ControlResult } from './control.js';
import { type ControlProof, shareControlProofs } from './controlProofs.js';
import { DEFAULT_GTEST_TIMEOUT_MS, type GtestControlResult, type GtestPlan } from './gtest.js';
import { normalizeRequest, type TestPlan } from './plan.js';

/** Runs of one control that stay in the record. */
const KEPT_PER_CONTROL = 3;
/** Runs the record holds in all. */
const KEPT_RUNS = 200;
const RECORD_VERSION = 1;

const runSchema = s.object({
  at: s.string(),
  /** Which way the control ran. */
  source: s.enum(['gate', 'feedback', 'test']),
  /** The declared control's ID, when it ran as one. */
  id: s.string().optional(),
  diff: s.object({
    /** Project-relative with forward slashes, or absolute for a diff outside the project. */
    path: s.string(),
    /** SHA-256 of the diff's bytes; empty when it could not be read. */
    hash: s.string(),
  }),
  /** The tests as requested (a file, directory or manifest each). */
  tests: s.array(s.string()),
  expect: s.array(s.string()),
  /** Labels of reds the control allowed without requiring them; absent reads as none. */
  allow: s.array(s.string()).optional(),
  /** Whether the control expected a process crash rather than named assertions. */
  expectCrash: s.boolean().optional(),
  against: s.object({
    /** The checked-out commit and its tree, when the working tree was clean. */
    commit: s.string().optional(),
    tree: s.string().optional(),
    /** The tree of the engine's working tree before the mutation. */
    engine: s.string().optional(),
  }),
  outcome: s.enum(['caught', 'missed', 'wrong-red', 'baseline-red', 'inconclusive']),
  /** The assertions that went red with the mutation, expected or not. */
  red: s.array(s.string()),
  /** The reds no expected label names. */
  unexpected: s.array(s.string()),
  /** Every red of the mutated run: its file, its test function, and the assertion's message. */
  seen: s
    .array(s.object({ test: s.string(), name: s.string(), message: s.string().optional() }))
    .optional(),
  why: s.string().optional(),
  /**
   * Where the green of the unmutated tests came from: `run`, `lane:<id>` or
   * `stress:<id>` (that entry of the same gate passed them), or `recorded`.
   */
  baseline: s.string().optional(),
  /** For a control that asked for a clone of the application: how the mutation of the judged run reached the browser. */
  via: s.enum(['overlay', 'engine']).optional(),
  /** For a control that asked for a clone of the application and was judged in the engine: why. */
  overlay: s.string().optional(),
  /** Whether the mutated run had a window. */
  headed: s.boolean().optional(),
  /**
   * Whether the run was the plan the gate makes of a declared control: its
   * tests in the default dispatch, once, with nothing set beside the window.
   */
  plain: s.boolean().optional(),
  /** What the run took from the lane its declared control names: the gate's own plan of that control. */
  lane: s.string().optional(),
  /** The FireForge build that judged the run, as `fireforge version` prints it. */
  tool: s.string().optional(),
  /** The pinned Firefox it ran on. */
  pin: s.string().optional(),
});

/** One control run. */
export type ControlRun = Infer<typeof runSchema>;

const fileSchema = s.object({ version: s.int(), runs: s.array(runSchema) });

/**
 * The file holding a checkout's control runs.
 *
 * @param project - The project
 */
function controlRecordPath(project: Pick<Project, 'paths'>): string {
  return join(project.paths.stateDir, 'gate', 'controls.json');
}

/**
 * The control runs this checkout recorded, oldest first. A missing or
 * unreadable record reads as empty.
 *
 * @param project - The project
 */
export async function readControlRuns(project: Pick<Project, 'paths'>): Promise<ControlRun[]> {
  const file = await readJsonIfExists(controlRecordPath(project), fileSchema).catch(
    () => undefined
  );
  return file?.version === RECORD_VERSION ? file.runs : [];
}

/** The identity of a diff as the record keeps it: where it is, and what it holds. */
async function diffIdentity(
  project: Pick<Project, 'root'>,
  diff: string
): Promise<ControlRun['diff']> {
  const absolute = resolve(project.root, diff);
  const bytes = await readBytesIfExists(absolute);
  return {
    path: isInside(project.root, absolute)
      ? toPosixPath(relative(project.root, absolute))
      : toPosixPath(absolute),
    hash: bytes === undefined ? '' : hash(bytes),
  };
}

/**
 * Whether a plan is the one the gate makes of a declared control: the
 * tests, with or without a window, and nothing that changes how they run.
 */
function isPlainPlan(plan: TestPlan): boolean {
  const dispatch = plan.dispatch ?? 'shards';
  const plainDispatch =
    dispatch === 'shards' || (dispatch === 'one-browser' && plan.tests.length === 1);
  return (
    plainDispatch &&
    plan.chunks === undefined &&
    plan.repeat === 1 &&
    plan.shuffle === undefined &&
    (plan.exclude ?? []).length === 0 &&
    (plan.machArgs ?? []).length === 0 &&
    Object.keys(plan.env ?? {}).length === 0 &&
    plan.uploadDir === undefined &&
    plan.coverageDir === undefined &&
    plan.validate === undefined &&
    plan.throttle !== true &&
    (plan.profileFiles ?? []).length === 0
  );
}

/**
 * The checked-out commit and tree when the working tree equals it, judged as
 * the gate judges a clean tree: a file only the user's own ignore file
 * excludes does not count.
 *
 * @param project - The project
 */
export async function cleanCheckout(
  project: Pick<Project, 'checkout'>
): Promise<{ commit: string; tree: string } | undefined> {
  const repository = project.checkout.worktree;
  if (repository === undefined) return undefined;
  const commit = await resolveRevision(repository, 'HEAD', 'commit');
  const tree = commit === undefined ? undefined : await resolveRevision(repository, commit, 'tree');
  if (commit === undefined || tree === undefined) return undefined;
  const excludesFile = await userExcludesFile(repository);
  return (await status(repository, { excludesFile })).length === 0 ? { commit, tree } : undefined;
}

/**
 * The Firefox a project's controls run on, as a proof names it: the pin, and
 * the pristine commit when the project pins one.
 *
 * @param project - The project
 */
export function controlPin(project: Pick<Project, 'config'>): string {
  const commit = project.config.source?.pristineCommit;
  return `${pinKey(project.config.firefox)}${commit === undefined ? '' : `@${commit}`}`;
}

const sameLabels = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);

/** Canonicalizes a control target string (`<test>` or `gtest:<filter>`) for matching. */
export const normalizeControlTarget = (target: string): string => {
  if (target.startsWith('gtest:')) return target;
  try {
    return normalizeRequest(target);
  } catch {
    return toPosixPath(target).replace(/^\.\//, '');
  }
};

/** Whether a gtest plan matches the default gate control plan (no extra env, timeout, or repeats). */
const isPlainGtestPlan = (plan: GtestPlan): boolean =>
  plan.repeat === 1 &&
  plan.timeoutMs === DEFAULT_GTEST_TIMEOUT_MS &&
  Object.keys(plan.env).length === 0;

/**
 * The declared controls a caught run proves: the one it ran as, or for a run
 * without an ID every declared control whose diff, test, labels, crash mode,
 * window and lane it repeats.
 */
function provenControls(
  project: Project,
  run: ControlRun
): NonNullable<NonNullable<Project['config']['gate']>['controls']> {
  const [rawTest] = run.tests;
  if (rawTest === undefined || run.tests.length !== 1) return [];
  const declared = project.config.gate?.controls ?? [];
  // A run under another plan (an environment, a pref, a repetition) proves something else.
  if (run.plain !== true) return [];
  if (run.id !== undefined) {
    const own = declared.find((control) => control.id === run.id);
    return own === undefined ? [] : [own];
  }
  const test = normalizeControlTarget(rawTest);
  return declared.filter(
    (control) =>
      toPosixPath(control.diff).replace(/^\.\//, '') === run.diff.path &&
      normalizeControlTarget(controlTarget(control)) === test &&
      sameLabels(control.assertions ?? [], run.expect) &&
      sameLabels(control.allowed ?? [], run.allow ?? []) &&
      (control.expectCrash === true) === (run.expectCrash === true) &&
      control.headed === (run.headed === true) &&
      run.lane === undefined &&
      control.lane === undefined
  );
}

function proofEntries(project: Project, run: ControlRun): { id: string; proof: ControlProof }[] {
  const { tree, commit } = run.against;
  const [test] = run.tests;
  const { tool } = run;
  if (run.outcome !== 'caught' || tree === undefined) return [];
  if (test === undefined || run.diff.hash === '' || tool === undefined) return [];
  const matched = provenControls(project, run);
  if (matched.length === 0) return [];
  return matched.map((control) => ({
    id: control.id,
    proof: {
      diff: run.diff.hash,
      test: controlTarget(control),
      assertions: run.expect,
      ...((run.allow ?? []).length === 0 ? {} : { allowed: run.allow }),
      ...(run.expectCrash === true ? { expectCrash: true } : {}),
      headed: run.headed === true,
      ...(run.lane === undefined ? {} : { lane: run.lane }),
      tree,
      ...(commit === undefined ? {} : { commit }),
      tool,
      pin: run.pin ?? controlPin(project),
      at: run.at,
    },
  }));
}

/** Shares a batch of caught control runs in one ref update instead of one CAS write per control. */
export async function shareControlRuns(
  project: Project,
  runs: readonly ControlRun[]
): Promise<void> {
  try {
    const repository = project.checkout.worktree;
    if (repository === undefined || runs.length === 0) return;
    const grouped: Record<string, ControlProof[]> = {};
    for (const run of runs) {
      for (const built of proofEntries(project, run)) {
        const list = grouped[built.id] ?? [];
        list.push(built.proof);
        grouped[built.id] = list;
      }
    }
    const count = Object.keys(grouped).length;
    if (count === 0) return;
    if (!(await shareControlProofs(repository, grouped))) {
      warn(`The proof(s) of ${count} control(s) were not shared with the other worktrees.`);
    }
  } catch (error: unknown) {
    warn(`The proofs of controls were not shared: ${toError(error).message}`);
  }
}

/**
 * Shares a caught run of a declared control on a committed tree as a proof.
 * Call it once nothing can still show that the checkout moved under the run.
 * Never throws: a proof that was not shared is a warning.
 */
async function shareControlRun(project: Project, run: ControlRun): Promise<void> {
  try {
    const repository = project.checkout.worktree;
    if (repository === undefined) return;
    const entries = proofEntries(project, run);
    if (entries.length === 0) {
      if (run.source === 'test' && run.outcome === 'caught' && run.against.tree === undefined) {
        const matching = provenControls(project, run).map((control) => control.id);
        if (matching.length > 0) {
          info(
            `Control proof was not shared for declared control(s) (${matching.join(', ')}): commit or stash uncommitted changes first.`
          );
        }
      }
      return;
    }
    const grouped: Record<string, ControlProof[]> = {};
    for (const entry of entries) {
      const list = grouped[entry.id] ?? [];
      list.push(entry.proof);
      grouped[entry.id] = list;
    }
    const ids = Object.keys(grouped);
    if (!(await shareControlProofs(repository, grouped))) {
      warn(`The proof of control ${ids.join(', ')} was not shared with the other worktrees.`);
    } else if (run.source === 'test' && run.id === undefined) {
      info(`Recorded shared proof for declared control(s): ${ids.join(', ')}.`);
    }
  } catch (error: unknown) {
    warn(`The proof of a control was not shared: ${toError(error).message}`);
  }
}

/** What {@link recordControlRun} needs to know about a run. */
export interface ControlRunInput {
  source: ControlRun['source'];
  /** The declared control's ID. */
  id?: string | undefined;
  /** The diff as given: absolute, or project-relative. */
  diff: string;
  /** The tests as requested. */
  tests: readonly string[];
  expect: readonly string[];
  /** Labels of reds the control allowed without requiring them. */
  allow?: readonly string[] | undefined;
  /** Whether the control expected a process crash rather than named assertions. */
  expectCrash?: boolean | undefined;
  /** What a declared control's run took from the lane it names; its plan is then the gate's own. */
  lane?: string | undefined;
  result: ControlResult | GtestControlResult;
  /**
   * The clean checkout the caller read before the run ({@link cleanCheckout});
   * undefined when it was not clean. The run is recorded against it only when
   * the checkout reads the same after the run.
   */
  against: { commit: string; tree: string } | undefined;
  /**
   * `later` leaves sharing the proof to the caller ({@link shareControlRun}),
   * for a run inside a gate that has yet to check that its checkout did not
   * move. Default: shared here.
   */
  share?: 'now' | 'later';
}

/** Whether a control result came from a browser/xpcshell control run rather than a gtest control run. */
function isBrowserControlResult(
  result: ControlResult | GtestControlResult
): result is ControlResult {
  return result.mutated !== undefined && 'headed' in result.mutated.plan;
}

/** Extracts browser/gtest-specific fields for a recorded control run. */
function resultExtras(
  result: ControlResult | GtestControlResult,
  lane: string | undefined
): Partial<ControlRun> {
  const extras: Partial<ControlRun> = {
    ...(result.why === undefined ? {} : { why: result.why }),
  };
  if ('via' in result || 'baselineFrom' in result || 'seen' in result) {
    if (result.seen !== undefined) extras.seen = result.seen;
    if (result.baselineFrom !== undefined) extras.baseline = result.baselineFrom;
    if (result.via !== undefined) extras.via = result.via;
    if (result.overlay !== undefined) extras.overlay = result.overlay;
  }
  if (result.mutated !== undefined) {
    if (isBrowserControlResult(result)) {
      extras.headed = result.mutated.plan.headed;
      extras.plain = lane !== undefined || isPlainPlan(result.mutated.plan);
    } else {
      extras.headed = false;
      extras.plain = isPlainGtestPlan(result.mutated.plan);
    }
  }
  return extras;
}

/**
 * Appends a control run to the record, dropping the oldest beyond the bounds,
 * and shares a caught run of a declared control on a clean committed tree as
 * a proof. Never throws: a record that cannot be written is a warning.
 *
 * @param project - The project
 * @param input - The run
 * @returns The run as recorded, or undefined when it could not be
 */
export async function recordControlRun(
  project: Project,
  input: ControlRunInput
): Promise<ControlRun | undefined> {
  try {
    const after = input.against === undefined ? undefined : await cleanCheckout(project);
    const checkout =
      after?.commit === input.against?.commit && after?.tree === input.against?.tree
        ? after
        : undefined;
    const named = await diffIdentity(project, input.diff);
    const run: ControlRun = {
      at: new Date().toISOString(),
      source: input.source,
      ...(input.id === undefined ? {} : { id: input.id }),
      // The bytes the run applied, which a file replaced during the run no longer holds.
      diff: { path: named.path, hash: input.result.diff ?? named.hash },
      tests: [...input.tests],
      expect: [...input.expect],
      ...((input.allow ?? []).length === 0 ? {} : { allow: [...(input.allow ?? [])] }),
      ...(input.expectCrash === true ? { expectCrash: true } : {}),
      against: {
        ...(checkout === undefined ? {} : { commit: checkout.commit, tree: checkout.tree }),
        ...(input.result.engine === undefined ? {} : { engine: input.result.engine }),
      },
      outcome: input.result.outcome,
      red: input.result.red ?? [],
      unexpected: input.result.unexpected ?? [],
      ...resultExtras(input.result, input.lane),
      ...(input.lane === undefined ? {} : { lane: input.lane }),
      tool: await proofSemanticsVersion(),
      pin: controlPin(project),
    };
    const path = controlRecordPath(project);
    await withLock(
      join(project.paths.stateDir, 'gate', '.lock-controls'),
      { label: 'control record', waitMs: 10_000 },
      async () => {
        const runs = [...(await readControlRuns(project)), run];
        await writeJson(path, { version: RECORD_VERSION, runs: bound(runs) });
      }
    );
    if (input.share !== 'later') await shareControlRun(project, run);
    return run;
  } catch (error: unknown) {
    warn(`The control record was not updated: ${toError(error).message}`);
    return undefined;
  }
}

/**
 * Marks locally recorded `caught` runs for `ids` at or after `since` as
 * `inconclusive` when an end-of-wave workspace tree check shows the engine
 * moved during an overlay wave. Never throws.
 */
export async function invalidateControlRuns(
  project: Pick<Project, 'paths'>,
  ids: ReadonlySet<string>,
  since: string
): Promise<void> {
  if (ids.size === 0) return;
  try {
    const path = controlRecordPath(project);
    await withLock(
      join(project.paths.stateDir, 'gate', '.lock-controls'),
      { label: 'control record', waitMs: 10_000 },
      async () => {
        const runs = await readControlRuns(project);
        const next = runs.map((run) =>
          run.id !== undefined && ids.has(run.id) && run.outcome === 'caught' && run.at >= since
            ? {
                ...run,
                outcome: 'inconclusive' as const,
                why: 'the engine changed while overlay controls ran',
              }
            : run
        );
        if (next.some((run, index) => run !== runs[index])) {
          await writeJson(path, { version: RECORD_VERSION, runs: next });
        }
      }
    );
  } catch (error: unknown) {
    warn(`The control record could not be invalidated: ${toError(error).message}`);
  }
}

/** What a run belongs to: the declared ID, else the diff. */
const keyOf = (run: ControlRun): string => run.id ?? `diff:${run.diff.path}`;

/** The newest runs of each control, and the newest of all. */
function bound(runs: readonly ControlRun[]): ControlRun[] {
  const seen = new Map<string, number>();
  const kept: ControlRun[] = [];
  for (const run of [...runs].reverse()) {
    const count = (seen.get(keyOf(run)) ?? 0) + 1;
    seen.set(keyOf(run), count);
    if (count <= KEPT_PER_CONTROL) kept.push(run);
  }
  return kept.slice(0, KEPT_RUNS).reverse();
}
