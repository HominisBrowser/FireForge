// SPDX-License-Identifier: EUPL-1.2
/**
 * What a project's gate declares, as things that can be run: each lane,
 * stress run, negative control and smoke start of `fireforge.json`, in the
 * order the gate runs them, and the selection of some of them by name.
 */
import { basename, dirname, join } from 'node:path';

import { usageError } from '../cli/command.js';
import {
  ARTIFACTS_PLACEHOLDER,
  controlTarget,
  DEFAULT_RECHECK_CHANGED_MAX,
  type GateConfig,
  type GateLane,
  LANE_PLACEHOLDER,
} from '../config/schema/gate.js';
import { withQuiet } from '../engine/hostLocks.js';
import { runBrowser } from '../engine/run.js';
import type { Workspace } from '../engine/workspace.js';
import { mergeBase, resolveRevision } from '../git/repo.js';
import { appendText, copyFile, ensureDir, exists, move, remove } from '../kernel/fs.js';
import { info, warn } from '../kernel/log.js';
import type { InTurn } from '../kernel/turns.js';
import type { EngineReader } from '../lint/rule.js';
import { checkoutEngine, mutationRoots } from '../mode/changes.js';
import type { Project } from '../project/project.js';
import { type ControlSession, greenDispatches, runControl } from '../test/control.js';
import { preflightControl } from '../test/controlDiff.js';
import { type ControlRun, type ControlRunInput, recordControlRun } from '../test/controlRecord.js';
import { readTestDurations } from '../test/durations.js';
import {
  gtestControlReport,
  gtestReport,
  planGtest,
  runGtest,
  runGtestControl,
} from '../test/gtest.js';
import { runValidator } from '../test/host.js';
import { planTests, type TestPlan, type TestRequest } from '../test/plan.js';
import { describeLostPref, lostPrefs } from '../test/prefPins.js';
import {
  buildIdentity,
  describeInconclusive,
  holdsPortsExclusively,
  lastFailure,
  runTests,
  type TestRunResult,
} from '../test/run.js';
import { controlReport, runReport, writeResults } from '../test/verdict.js';
import { affectedTests } from './affected.js';
import { recordGreen } from './gateBaselines.js';
import { compareLaneScenes, compareRedLaneScenes, scenesDir, sceneSuffix } from './gateScenes.js';
import { type PeakLoad, sampleLoad } from './hostLoad.js';
import type { Failed } from './hostWatch.js';
import { type ControlWay, controlWay } from './proofs.js';
import {
  type Blocked,
  DEEP_REF,
  type GateEntry,
  type RunRecorder,
  VERIFIED_REF,
} from './record.js';

/** What the entries of one gate take turns in, whichever workspaces they run in. */
export interface Turns {
  /** The validators: they run one at a time, so no two read or write the same scratch path at once. */
  validator: InTurn;
  /** The runs that need the host's ports as they are: they follow each other before a host lock is asked. */
  ports: InTurn;
}

/** Collects passing overlay control runs to commit atomically once the worker verifies its engine tree. */
export interface ControlWaveBatch {
  /** Queues a passing overlay control run for batched recording at wave verification. */
  deferRecord: (input: ControlRunInput, onRecorded?: (run: ControlRun) => void) => void;
  /** Marks an entry ID whose gate pass should be persisted only after wave verification. */
  markProvisional: (id: string) => void;
}

/** What the entries of one run share. */
export interface RunContext {
  workspace: Workspace;
  waitMs: number | undefined;
  /** Wait in the line for the further workspaces of the lanes and of the controls (`--wait-workers`). */
  waitWorkers?: boolean | undefined;
  /**
   * Shared by the controls that run in this workspace: one build restores
   * the engine for all of them. Undefined for an entry that is no control.
   */
  session: ControlSession | undefined;
  /** How the controls are recorded: a full run, or a feedback subset. */
  source: 'gate' | 'feedback';
  /**
   * The clean checkout the run started on, which the controls record they
   * ran against: a full run's commit, or a feedback run's when its working
   * tree equalled the commit.
   */
  head?: { commit: string; tree: string } | undefined;
  /**
   * Collects the control runs of a full run, whose proofs are shared only
   * once the gate has checked that its checkout did not move.
   */
  proofs?: ControlRun[] | undefined;
  /** Where the run records its progress; a feedback run's names the entries at work and keeps no result. */
  recorder?: RunRecorder | undefined;
  /** Entries of an earlier run of this commit that stand and are not run again. */
  reuse?: ReadonlyMap<string, GateEntry> | undefined;
  /** What the entries of the run take turns in. */
  turns: Turns;
  /**
   * In a gate whose check runs beside its entries: waits for that check to
   * end, saying that `who` does when it has not. What must not run beside
   * the check asks: a control changes the engine the check reads, and a
   * quiet entry measures a host the check keeps busy.
   */
  afterCheck?: ((who: string) => Promise<void>) | undefined;
  /**
   * In a workspace other than the gate's own: the engine tree the gate's own
   * workspace holds after its build, which a control must have run against.
   */
  reference?: string | undefined;
  /** Reads the highest mid-entry host load observed so far during this entry. */
  peakLoad?: (() => PeakLoad | undefined) | undefined;
  /** Defers recording of passing overlay controls until the worker verifies its engine tree. */
  waveBatch?: ControlWaveBatch | undefined;
}

/** How one declared entry came out. */
export interface Judged {
  pass: boolean;
  detail: string;
  /** Set on a red that says nothing about the commit. */
  blocked?: Blocked | undefined;
  /** True when a passing overlay control awaits wave-end engine-tree verification before persistence. */
  provisional?: boolean | undefined;
  /** A negative control's outcome. */
  control?: GateEntry['control'];
  /** Where the green of a control's unmutated tests came from. */
  baseline?: GateEntry['baseline'];
  /** How a control's mutation reached the browser. */
  via?: GateEntry['via'];
  /** What a lane's scenes came to. */
  scenes?: GateEntry['scenes'];
  /** Untouched test files that failed under high host load (> 2x CPUs) and passed in isolation. */
  flaky?: readonly string[] | undefined;
  /** The engine tree the run tested, which a run in a further workspace is judged against. */
  tree?: string | undefined;
  /** On a red whose run says so: the test files that failed and when the last of them ended. */
  failed?: Failed | undefined;
}

/** A declared lane, stress run, control or smoke start, ready to run. */
export interface Declared {
  /** `kind:id`. */
  id: string;
  /** Runs it with `artifacts` as its private output directory. A thrown error is a red. */
  run: (context: RunContext, artifacts: string) => Promise<Judged>;
  /** For a control: the plan of its tests, so the unmutated runs of several controls happen before the first mutation. */
  plan?: (workspace: Workspace) => Promise<TestPlan>;
  /** For a control: judges what needs no workspace, and throws what makes the control unable to run. */
  preflight?: () => Promise<void>;
  /** A landing gate leaves it out; a deep run runs it. */
  deep: boolean;
  /** It runs with a window, so the host's input is watched while it runs. */
  headed?: boolean;
  /** It measures a host at rest (`quiet`), so it starts only once the gate's own check has ended. */
  quiet?: boolean;
  /** For a lane or a stress run: the globs of repository paths that can affect it. */
  paths?: readonly string[] | undefined;
  /** For a lane or a stress run: the engine-relative test files, directories, manifests or globs it runs. */
  tests?: readonly string[] | undefined;
  /**
   * How many browsers the entry has at work at once in a workspace, for an
   * entry that can share the workspace with others up to `gate.browsers`.
   * Undefined for one that runs alone in its workspace.
   */
  browsers?: ((workspace: Workspace) => Promise<number>) | undefined;
}

/**
 * A declared value with its placeholders filled in: the output directory of
 * the entry, or of one chunk of a split lane, and the lane's own, which is
 * the same directory wherever the entry is not split.
 */
const expand = (value: string, artifacts: string, lane = artifacts): string =>
  value.replaceAll(ARTIFACTS_PLACEHOLDER, artifacts).replaceAll(LANE_PLACEHOLDER, lane);

const expandEnv = (
  env: Readonly<Record<string, string>> | undefined,
  artifacts: string,
  lane = artifacts
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env ?? {}).map(([name, value]) => [name, expand(value, artifacts, lane)])
  );

type Validate = NonNullable<GateLane['validate']>;
type Control = NonNullable<GateConfig['controls']>[number];

const validator = (
  project: Project,
  validate: Validate,
  artifacts: string,
  lane = artifacts
): { command: string[]; cwd: string } => ({
  command: validate.command.map((word) => expand(word, artifacts, lane)),
  cwd: project.root,
});

/**
 * How many browsers a lane may have at work at once in a gate whose
 * workspaces take `gate.browsers`: its own number or the gate's, whichever
 * is lower. A lane whose output is judged (a validator, scenes) is split
 * only when it says so itself: a chunk's output directory is not the lane's,
 * and what reads it must be declared for that. Undefined for a lane that
 * runs alone: a window holds the display, and a quiet lane measures a host
 * that does nothing else.
 *
 * @param gate - The gate's declaration
 * @param declared - The lane
 */
export function laneBrowsers(gate: GateConfig | undefined, declared: GateLane): number | undefined {
  if (declared.headed || declared.quiet) return undefined;
  const most = gate?.browsers ?? 1;
  const judged = declared.validate !== undefined || declared.scenes !== undefined;
  return Math.min(declared.browsers ?? (judged ? 1 : most), most);
}

/** The tests of a lane cut over the browsers it may have, weighted by recorded file durations when available. */
const laneCut = async (
  workspace: Workspace,
  declared: GateLane,
  browsers: number,
  shuffle?: number
): Promise<TestPlan> => {
  const weights =
    browsers >= 2
      ? await readTestDurations(workspace.project.host, workspace.project.checkout.key)
      : undefined;
  const runAlone = workspace.project.config.test.runAlone;
  return planTests(workspace.engineDir, {
    paths: declared.files,
    headed: declared.headed,
    browsers,
    dispatch: declared.dispatch,
    ...(runAlone === undefined ? {} : { runAlone }),
    ...(weights === undefined || weights.size === 0 ? {} : { weights }),
    ...(shuffle === undefined ? {} : { shuffle }),
    ...(declared.machArgs === undefined ? {} : { machArgs: declared.machArgs }),
    ...(declared.exclude === undefined ? {} : { exclude: declared.exclude }),
    ...(declared.repeat === undefined ? {} : { repeat: declared.repeat }),
  });
};

/** The output directory of one chunk of a split lane. */
const chunkDir = (artifacts: string, chunk: number): string => join(artifacts, `chunk-${chunk}`);

/**
 * The plan of a lane, split over as many browsers as the lane may have. In a
 * split plan each chunk writes into a directory of its own, which is what
 * `{artifacts}` names in the lane's environment and upload directory; a
 * validator that names `{artifacts}` judges one chunk's output and runs for
 * each, and any other judges the lane once.
 */
async function lanePlan(
  project: Project,
  workspace: Workspace,
  declared: GateLane,
  artifacts: string,
  shuffle?: number
): Promise<TestPlan> {
  const browsers = laneBrowsers(project.config.gate, declared) ?? 1;
  const runAlone = project.config.test.runAlone;
  const whole = (): Promise<TestPlan> =>
    dispatchOf(declared, artifacts).then((dispatch) =>
      planTests(workspace.engineDir, {
        paths: declared.files,
        headed: declared.headed,
        ...dispatch,
        ...(runAlone === undefined ? {} : { runAlone }),
        ...(shuffle === undefined ? {} : { shuffle }),
        ...(declared.exclude === undefined ? {} : { exclude: declared.exclude }),
        ...(declared.repeat === undefined ? {} : { repeat: declared.repeat }),
        ...(declared.validate === undefined
          ? {}
          : { validate: validator(project, declared.validate, artifacts) }),
      })
    );
  if (browsers < 2) return whole();
  const cut = await laneCut(workspace, declared, browsers, shuffle);
  if (cut.chunks === undefined) return whole();
  const perChunk =
    declared.validate?.command.some((word) => word.includes(ARTIFACTS_PLACEHOLDER)) === true;
  const chunks = [];
  for (const chunk of cut.chunks) {
    const own = chunkDir(artifacts, chunk.index);
    await ensureDir(declared.uploadDir ? join(own, 'upload') : own);
    chunks.push({
      ...chunk,
      env: expandEnv(declared.env, own, artifacts),
      ...(declared.uploadDir ? { uploadDir: join(own, 'upload') } : {}),
      ...(declared.validate !== undefined && perChunk
        ? { validate: validator(project, declared.validate, own, artifacts) }
        : {}),
    });
  }
  return {
    ...cut,
    chunks,
    env: expandEnv(declared.env, artifacts),
    ...(declared.validate !== undefined && !perChunk
      ? { validate: validator(project, declared.validate, artifacts) }
      : {}),
  };
}

/**
 * Runs the validators of a lane whose tests ran to their end red, so both
 * reds are found in one run: each chunk's own and the lane's.
 *
 * @returns The first exit status that is not 0, else 0; undefined when the lane has no validator
 */
async function validateRed(
  context: Pick<RunContext, 'workspace' | 'turns'>,
  plan: TestPlan
): Promise<number | undefined> {
  const validators = [
    ...(plan.chunks ?? []).map((chunk) => ({ validate: chunk.validate, env: chunk.env })),
    { validate: plan.validate, env: plan.env },
  ];
  let exit: number | undefined;
  for (const { validate, env } of validators) {
    if (validate === undefined) continue;
    const status = await runValidator(
      context.workspace,
      validate,
      env ?? {},
      'the harness output',
      context.turns.validator
    );
    if (status === undefined) continue;
    exit = exit === undefined || exit === 0 ? status : exit;
  }
  return exit;
}

/**
 * Keeps each chunk's output in its directory of the lane's, and says where
 * the red ones are.
 *
 * @returns What a red lane's detail says about its chunks; empty for a lane that is not split
 */
async function keepChunkLogs(result: TestRunResult, artifacts: string): Promise<string> {
  const red: string[] = [];
  for (const chunk of result.chunks ?? []) {
    const kept = join(chunkDir(artifacts, chunk.index), 'output.log');
    const copied = await copyFile(chunk.log, kept).then(
      () => true,
      () => false
    );
    if (!chunk.pass && result.engineMoved === undefined) {
      red.push(`chunk ${chunk.index} (${copied ? kept : chunk.log})`);
    }
  }
  return red.length === 0 ? '' : `, red in ${red.join(', ')}`;
}

/** How a lane runs a test, with its output directory in place of `{artifacts}`; its upload directory is made. */
async function dispatchOf(declared: GateLane, artifacts: string): Promise<Partial<TestRequest>> {
  const uploadDir = join(artifacts, 'upload');
  if (declared.uploadDir) await ensureDir(uploadDir);
  return {
    dispatch: declared.dispatch,
    env: expandEnv(declared.env, artifacts),
    ...(declared.machArgs === undefined ? {} : { machArgs: declared.machArgs }),
    ...(declared.uploadDir ? { uploadDir } : {}),
  };
}

/** Whether how a lane runs a test names its output directory, which only a run of the entry has. */
const usesArtifacts = (declared: GateLane): boolean =>
  declared.uploadDir ||
  Object.values(declared.env ?? {}).some((value) => value.includes(ARTIFACTS_PLACEHOLDER));

/**
 * What a lane's line says of the prefs it sets in vain. A pref the lane sets
 * and a manifest pins to another value never reaches the tests: said, in a
 * warning and here, not refused.
 */
async function pinnedPrefs(
  workspace: Workspace,
  id: string,
  declared: GateLane,
  plan: TestPlan
): Promise<string> {
  const lost = await lostPrefs(workspace.engineDir, plan.tests, declared.machArgs ?? []);
  for (const pref of lost) warn(`${id}: ${describeLostPref(pref)}`);
  if (lost.length === 0) return '';
  return `, pref-pinned=${[...new Set(lost.map((pref) => pref.name))].join(',')}`;
}

/** Compares scene captures for a lane, with optional single re-capture on changed-only pixel diffs. */
async function judgeLaneScenes(
  project: Project,
  id: string,
  sceneLane: { id: string; scenes: NonNullable<GateLane['scenes']> },
  context: {
    passed: boolean;
    artifacts: string;
    head: { commit: string; tree: string } | undefined;
    rerun: () => Promise<TestRunResult>;
  }
): Promise<{ scenes: GateEntry['scenes']; retryResult?: TestRunResult }> {
  if (!context.passed) {
    // A red lane still wrote its captures, and the comparison is what one reads to judge the red.
    await compareRedLaneScenes(project, sceneLane, context.artifacts);
    return { scenes: undefined };
  }
  let scenes = await compareLaneScenes(project, sceneLane, context.artifacts, context.head);
  if (
    sceneLane.scenes.recheckChanged &&
    scenes !== undefined &&
    scenes.counts.changed > 0 &&
    scenes.counts.resized === 0 &&
    scenes.counts.added === 0 &&
    scenes.counts.removed === 0
  ) {
    const max = sceneLane.scenes.recheckChangedMax ?? DEFAULT_RECHECK_CHANGED_MAX;
    if (max > 0 && scenes.counts.changed > max) {
      info(
        `scenes: ${id} had ${scenes.counts.changed} changed scene(s), above recheckChangedMax (${max}); skipping re-capture.`
      );
      return { scenes };
    }
    info(
      `scenes: ${id} had ${scenes.counts.changed} changed scene(s) with recheckChanged enabled; re-running capture once to verify.`
    );
    // Move the first run's capture directory aside so appending JSONL writers do not duplicate rows on rerun.
    const targetDir = scenesDir(sceneLane, context.artifacts);
    if (await exists(targetDir)) {
      const aside =
        targetDir === context.artifacts
          ? join(dirname(targetDir), `${basename(targetDir)}-recheck-first`)
          : join(context.artifacts, 'recheck-first');
      await remove(aside);
      await move(targetDir, aside);
    }
    await ensureDir(targetDir);
    const retry = await context.rerun();
    if (!retry.pass) {
      await compareRedLaneScenes(project, sceneLane, context.artifacts);
      return { scenes: undefined, retryResult: retry };
    }
    scenes = await compareLaneScenes(project, sceneLane, context.artifacts, context.head);
    return { scenes, retryResult: retry };
  }
  return { scenes };
}

/** Maximum untouched failing files eligible for a high-load isolated single-file rerun. */
const MAX_FLAKE_RERUN_FILES = 5;
/** Host load multiplier above logical CPU count required before high-load flake reruns engage. */
const FLAKE_RERUN_LOAD_FACTOR = 2;

/**
 * Returns the unique planned failing test files eligible for isolated flake
 * rerun, or undefined if the run had incomplete dispatches, unplanned
 * unexpected entries, or unattributed unexpected counts (e.g. leak checks).
 */
function isolatedFlakeCandidates(result: TestRunResult): string[] | undefined {
  if (
    result.dispatches.some((dispatch) => dispatch.verdict.incomplete?.firstUnstarted !== undefined)
  ) {
    return undefined;
  }
  const failed = new Set<string>();
  for (const dispatch of result.dispatches) {
    if (dispatch.files.some((file) => !file.planned && file.unexpected)) return undefined;
    const plannedUnexpected = dispatch.files.filter((file) => file.planned && file.unexpected);
    if (dispatch.verdict.kind !== 'pass' && plannedUnexpected.length === 0) return undefined;
    const attributedCount = plannedUnexpected.reduce(
      (sum, file) => sum + Math.max(1, file.failures.length),
      0
    );
    if (
      dispatch.verdict.unexpected !== undefined &&
      dispatch.verdict.unexpected > attributedCount
    ) {
      return undefined;
    }
    for (const file of plannedUnexpected) failed.add(file.test);
  }
  return failed.size > 0 && failed.size <= MAX_FLAKE_RERUN_FILES ? [...failed] : undefined;
}

/** Resolves the affected test set against the relevant gate ref; returns undefined when no base exists or the commit has no diff. */
async function flakeAffectedSet(
  project: Project,
  deep: boolean,
  headCommitOverride: string | undefined
): Promise<Set<string> | undefined> {
  const baseRef = deep ? DEEP_REF : VERIFIED_REF;
  const target = await resolveRevision(project.root, baseRef, 'commit').catch(() => undefined);
  if (target === undefined) return undefined;
  const headCommit =
    headCommitOverride ??
    (await resolveRevision(project.root, 'HEAD', 'commit').catch(() => undefined));
  if (headCommit === undefined) return undefined;
  const since = await mergeBase(project.root, headCommit, target).catch(() => undefined);
  // Fail closed when no merge-base exists or the diff against the relevant gate ref is empty.
  if (since === undefined || since === headCommit) return undefined;
  const affected = await affectedTests(project, { since });
  return new Set(affected.tests.map((test) => test.path));
}

/**
 * When a non-scene full-gate lane fails only in a small set of untouched test
 * files while host load peaked above 2x CPUs, reruns each failing file once in
 * isolation. Returns recovered flaky file paths only if every rerun passes.
 */
async function tryHighLoadFlakeRerun(
  project: Project,
  id: string,
  declared: GateLane,
  result: TestRunResult,
  context: {
    workspace: Workspace;
    artifacts: string;
    head: { commit: string; tree: string } | undefined;
    peakLoad: (() => PeakLoad | undefined) | undefined;
    runOptions: { build: false; beside: boolean; waitMs?: number };
    turns: Turns;
  }
): Promise<{ recovered?: string[]; failedRerun?: string }> {
  if (
    id.startsWith('stress:') ||
    declared.scenes !== undefined ||
    project.config.gate?.flakeRerunOnLoad === false ||
    result.reason !== 'test-failures' ||
    (result.validateExit !== undefined && result.validateExit !== 0)
  ) {
    return {};
  }
  const failedFiles = isolatedFlakeCandidates(result);
  const sample = failedFiles === undefined ? undefined : sampleLoad();
  if (failedFiles === undefined || sample === undefined) return {};
  const peakValue = Math.max(sample.load, context.peakLoad?.()?.load ?? 0);
  if (peakValue <= FLAKE_RERUN_LOAD_FACTOR * sample.cpus) return {};
  let affectedSet: Set<string> | undefined;
  try {
    affectedSet = await flakeAffectedSet(project, declared.deep, context.head?.commit);
  } catch {
    return {};
  }
  if (affectedSet === undefined || failedFiles.some((file) => affectedSet.has(file))) {
    return {};
  }
  const recovered: string[] = [];
  for (let i = 0; i < failedFiles.length; i += 1) {
    const file = failedFiles[i] ?? '';
    warn(
      `Gate: ${id} failed untouched ${file} under high host load (peak ${peakValue.toFixed(1)} on ${sample.cpus} CPUs); rerunning once in isolation.`
    );
    const isoDir = join(context.artifacts, `flake-rerun-${i + 1}`);
    await ensureDir(isoDir);
    const laneDispatch = await dispatchOf(declared, isoDir);
    const isoPlan = await planTests(context.workspace.engineDir, {
      ...laneDispatch,
      paths: [file],
      dispatch: declared.dispatch === 'standalone' ? 'standalone' : 'shards',
      headed: declared.headed,
    });
    const rerun = async (): Promise<TestRunResult> =>
      declared.quiet
        ? withQuiet(
            project.host,
            {
              mode: 'exclusive',
              waitMs: context.runOptions.waitMs,
              info: { command: 'gate', entry: `${id}:flake-rerun`, checkout: project.root },
            },
            () =>
              runTests(context.workspace, isoPlan, {
                ...context.runOptions,
                keepLog: join(isoDir, 'output.log'),
              })
          )
        : runTests(context.workspace, isoPlan, {
            ...context.runOptions,
            keepLog: join(isoDir, 'output.log'),
          });
    const isolated = (await holdsPortsExclusively(context.workspace, isoPlan))
      ? await context.turns.ports(rerun)
      : await rerun();
    if (!isolated.pass) return { failedRerun: file };
    recovered.push(file);
  }
  // Persist host-level flake telemetry so repeat offenders stay visible across rounds.
  try {
    const lines = recovered
      .map((test) =>
        JSON.stringify({
          at: new Date().toISOString(),
          checkout: project.root,
          ...(context.head === undefined ? {} : { commit: context.head.commit }),
          lane: id,
          test,
          peak: Math.round(peakValue * 100) / 100,
          cpus: sample.cpus,
        })
      )
      .join('\n');
    await appendText(join(project.host.root, 'flakes.jsonl'), `${lines}\n`);
  } catch {
    // Telemetry write failure never blocks a recovered pass.
  }
  return { recovered };
}

/** Summarizes a finished lane run into a {@link Judged} gate outcome. */
function judgeLaneResult(params: {
  result: TestRunResult;
  plan: TestPlan;
  declared: GateLane;
  shuffleSeed: number | undefined;
  pinned: string;
  redChunks: string;
  scenes: GateEntry['scenes'];
  flaky: string[] | undefined;
  flakeNote: string;
}): Judged {
  const { result, plan, declared, shuffleSeed, pinned, redChunks, scenes, flaky, flakeNote } =
    params;
  const passed = result.pass || flaky !== undefined;
  const spread = result.chunks === undefined ? '' : ` in ${result.chunks.length} browsers`;
  const shuffled = shuffleSeed === undefined ? '' : `, shuffle=${shuffleSeed}`;
  const files = `${plan.tests.length} test file(s)${plan.repeat > 1 ? ` x ${plan.repeat}` : ''}${spread}${shuffled}${pinned}`;
  const alsoJudged =
    result.reason !== 'test-failures' || result.validateExit === undefined
      ? ''
      : `; its validator ${result.validateExit === 0 ? 'passed' : `exited ${result.validateExit}`}`;
  const inconclusive = result.reason === 'inconclusive' || result.reason === 'server-startup';
  const why = inconclusive
    ? `inconclusive: ${describeInconclusive(result)}`
    : `reason=${result.reason ?? 'unknown'}${alsoJudged}`;
  const compared = declared.scenes === undefined ? '' : sceneSuffix(scenes);
  return {
    pass: passed,
    detail: passed ? `${files}${compared}${flakeNote}` : `${files}, ${why}${redChunks}${flakeNote}`,
    ...(inconclusive ? { blocked: 'inconclusive' as const } : {}),
    ...(flaky === undefined ? {} : { flaky }),
    ...(scenes === undefined ? {} : { scenes }),
    tree: result.tree,
    failed: passed ? undefined : lastFailure(result),
  };
}

/** Wraps high-load flake recovery for a failing non-scene full-gate lane. */
async function recoverFlakyLane(params: {
  project: Project;
  id: string;
  declared: GateLane;
  result: TestRunResult;
  source: RunContext['source'];
  workspace: Workspace;
  artifacts: string;
  head: RunContext['head'];
  peakLoad: RunContext['peakLoad'];
  beside: boolean;
  waitMs: number | undefined;
  turns: Turns;
}): Promise<{ flaky?: string[]; flakeNote: string }> {
  const {
    project,
    id,
    declared,
    result,
    source,
    workspace,
    artifacts,
    head,
    peakLoad,
    beside,
    waitMs,
    turns,
  } = params;
  if (source !== 'gate' || result.pass || declared.scenes !== undefined) return { flakeNote: '' };
  const recovery = await tryHighLoadFlakeRerun(project, id, declared, result, {
    workspace,
    artifacts,
    head,
    peakLoad,
    runOptions: { build: false, beside, ...(waitMs === undefined ? {} : { waitMs }) },
    turns,
  });
  if (recovery.recovered !== undefined && recovery.recovered.length > 0) {
    const sample = sampleLoad();
    const peak = Math.max(sample?.load ?? 0, peakLoad?.()?.load ?? 0);
    const cpus = sample?.cpus ?? 1;
    return {
      flaky: recovery.recovered,
      flakeNote: `, flaky=${recovery.recovered.length} (${recovery.recovered.join(', ')} passed in isolation after peak load ${peak.toFixed(1)}/${cpus})`,
    };
  }
  return {
    flakeNote:
      recovery.failedRerun === undefined
        ? ''
        : `; isolated rerun also failed (${recovery.failedRerun})`,
  };
}

function lane(project: Project, id: string, declared: GateLane): Declared['run'] {
  return async ({ workspace, waitMs, source, head, turns, peakLoad }, artifacts) => {
    const shuffleSeed = declared.shuffle ? Math.floor(Math.random() * 0x7ffffffe) + 1 : undefined;
    const plan = await lanePlan(project, workspace, declared, artifacts, shuffleSeed);
    const pinned = await pinnedPrefs(workspace, id, declared, plan);
    // The gate built before its entries: a lane tests that build and never starts a compile of its own.
    const build = await buildIdentity(workspace);
    const options = {
      build: false,
      keepLog: join(artifacts, 'output.log'),
      validating: turns.validator,
      // Another entry may be at work in this workspace.
      beside: (project.config.gate?.browsers ?? 1) > 1,
      ...(waitMs === undefined ? {} : { waitMs }),
    };
    const test = (): Promise<TestRunResult> =>
      declared.quiet
        ? withQuiet(
            project.host,
            {
              mode: 'exclusive',
              waitMs,
              info: { command: 'gate', entry: id, checkout: project.root },
            },
            () => runTests(workspace, plan, options)
          )
        : runTests(workspace, plan, options);
    const runOne = async (): Promise<TestRunResult> =>
      (await holdsPortsExclusively(workspace, plan)) ? turns.ports(test) : test();
    // Runs that need the ports as they are follow each other here, before a host lock is asked for them.
    let result = await runOne();
    // Tests that ran to their end and were red leave what the validator judges: both reds are found in one run.
    if (result.reason === 'test-failures') {
      const validateExit = await validateRed({ workspace, turns }, plan);
      if (validateExit !== undefined) result = { ...result, validateExit };
    }
    let redChunks = await keepChunkLogs(result, artifacts);
    await writeResults(join(artifacts, 'results.json'), runReport(result).document);
    // Only a full gate compares for its commit; a feedback run compares the working tree.
    let scenes: GateEntry['scenes'];
    if (declared.scenes !== undefined) {
      const judged = await judgeLaneScenes(
        project,
        id,
        { id: declared.id, scenes: declared.scenes },
        {
          passed: result.pass,
          artifacts,
          head: source === 'gate' ? head : undefined,
          rerun: runOne,
        }
      );
      scenes = judged.scenes;
      if (judged.retryResult !== undefined) {
        result = judged.retryResult;
        if (result.reason === 'test-failures') {
          const validateExit = await validateRed({ workspace, turns }, plan);
          if (validateExit !== undefined) result = { ...result, validateExit };
        }
        redChunks = await keepChunkLogs(result, artifacts);
        await writeResults(join(artifacts, 'results.json'), runReport(result).document);
      }
    }
    const { flaky, flakeNote } = await recoverFlakyLane({
      project,
      id,
      declared,
      result,
      source,
      workspace,
      artifacts,
      head,
      peakLoad,
      beside: options.beside,
      waitMs,
      turns,
    });
    // What a full gate's lane passed stands as the unmutated run of the controls that follow.
    // Exclude flake-recovered files so controls always prove their own clean baseline for them.
    if (source === 'gate') {
      const flakySet = new Set(flaky ?? []);
      const baselineDispatches = greenDispatches(result, declared.neutral).filter(
        (dispatch) => !dispatch.paths.some((path) => flakySet.has(path))
      );
      await recordGreen(artifacts, {
        from: id,
        engineDir: workspace.engineDir,
        tree: result.tree,
        headed: plan.headed,
        build,
        dispatches: baselineDispatches,
      });
    }
    return judgeLaneResult({
      result,
      plan,
      declared,
      shuffleSeed,
      pinned,
      redChunks,
      scenes,
      flaky,
      flakeNote,
    });
  };
}

function gtest(id: string, declared: NonNullable<GateConfig['gtest']>[number]): Declared['run'] {
  return async ({ workspace, waitMs }, artifacts) => {
    // The gate built before its entries; the gtest variant of the library is this entry's own compile.
    const result = await runGtest(
      workspace,
      {
        filters: declared.filters,
        ...(declared.repeat === undefined ? {} : { repeat: declared.repeat }),
        ...(declared.env === undefined ? {} : { env: expandEnv(declared.env, artifacts) }),
      },
      {
        build: false,
        keepLog: join(artifacts, 'output.log'),
        ...(waitMs === undefined ? {} : { waitMs }),
      }
    );
    const report = gtestReport(result);
    await writeResults(join(artifacts, 'results.json'), report.document);
    const cases = result.runs.reduce((count, run) => count + run.cases.length, 0);
    const ran = `${cases} native test(s) of ${id}`;
    return {
      pass: result.pass,
      detail: result.pass ? ran : `${ran}, reason=${result.reason ?? 'unknown'}`,
      ...(result.reason === 'inconclusive' ? { blocked: 'inconclusive' as const } : {}),
      tree: result.tree,
    };
  };
}

/** The test of a declared control, with a window when it or its lane asks for one, run the way its lane runs a test. */
const controlPlan = async (
  workspace: Workspace,
  way: ControlWay,
  declared: Control,
  artifacts: string
): Promise<TestPlan> =>
  planTests(workspace.engineDir, {
    paths: [declared.test ?? ''],
    headed: way.headed,
    ...(way.lane === undefined ? {} : await dispatchOf(way.lane, artifacts)),
  });

function gtestControl(project: Project, declared: Control): Declared['run'] {
  return async ({ workspace, waitMs, session, source, head, proofs, reference }, artifacts) => {
    const filter = declared.gtest ?? '';
    const diff = join(project.root, declared.diff);
    const turn: InTurn = session?.engineTurn ?? ((body) => body());
    const result = await turn(async () => {
      try {
        return await runGtestControl(
          workspace,
          { filters: [filter] },
          {
            diff,
            expect: declared.assertions ?? [],
            ...(declared.allowed === undefined ? {} : { allow: declared.allowed }),
            roots: await mutationRoots(project),
          },
          {
            build: false,
            keepLog: join(artifacts, 'output.log'),
            ...(waitMs === undefined ? {} : { waitMs }),
          }
        );
      } finally {
        if (session !== undefined) {
          session.buildFreshFor = undefined;
          session.buildIdentity = undefined;
        }
      }
    });
    if (reference !== undefined && result.engine !== undefined && result.engine !== reference) {
      return {
        pass: false,
        detail: `the engine of workspace "${workspace.name}" was not the gate's own when control:${declared.id} ran in it, so the run says nothing about the commit`,
        blocked: 'inconclusive',
      };
    }
    const recorded = await recordControlRun(project, {
      source,
      id: declared.id,
      diff,
      tests: [controlTarget(declared)],
      expect: declared.assertions ?? [],
      allow: declared.allowed,
      result,
      against: head,
      share: proofs === undefined ? 'now' : 'later',
    });
    if (recorded !== undefined) proofs?.push(recorded);
    await writeResults(join(artifacts, 'results.json'), gtestControlReport(result).document);
    return {
      pass: result.outcome === 'caught',
      detail: result.why === undefined ? result.outcome : `${result.outcome}: ${result.why}`,
      control: result.outcome,
      ...(result.outcome === 'inconclusive' ? { blocked: 'inconclusive' as const } : {}),
    };
  };
}

function control(
  project: Project,
  declared: Control,
  way: ControlWay,
  cachedPlan?: (workspace: Workspace) => Promise<TestPlan>
): Declared['run'] {
  if (declared.gtest !== undefined) return gtestControl(project, declared);
  return async (
    { workspace, waitMs, session, source, head, proofs, reference, waveBatch },
    artifacts
  ) => {
    const plan =
      cachedPlan !== undefined
        ? await cachedPlan(workspace)
        : await controlPlan(workspace, way, declared, artifacts);
    const diff = join(project.root, declared.diff);
    const result = await runControl(
      workspace,
      plan,
      {
        diff,
        expect: declared.assertions ?? [],
        ...(declared.allowed === undefined ? {} : { allow: declared.allowed }),
        ...(declared.expectCrash === true ? { expectCrash: true } : {}),
        roots: await mutationRoots(project),
        overlay: project.config.gate?.controlOverlay ?? 'off',
      },
      waitMs === undefined ? {} : { waitMs },
      session
    );
    // A control in another workspace proves something only on the gate's own engine: nothing else is recorded.
    if (reference !== undefined && result.engine !== undefined && result.engine !== reference) {
      return {
        pass: false,
        detail: `the engine of workspace "${workspace.name}" was not the gate's own when control:${declared.id} ran in it, so the run says nothing about the commit`,
        blocked: 'inconclusive',
      };
    }
    const recordInput: ControlRunInput = {
      source,
      id: declared.id,
      diff,
      tests: [controlTarget(declared)],
      expect: declared.assertions ?? [],
      allow: declared.allowed,
      ...(declared.expectCrash === true ? { expectCrash: true } : {}),
      lane: way.key,
      result,
      against: head,
      share: proofs === undefined ? 'now' : 'later',
    };
    const provisional =
      waveBatch !== undefined && result.via === 'overlay' && result.outcome === 'caught';
    if (provisional) {
      waveBatch.deferRecord(recordInput, (recorded) => {
        proofs?.push(recorded);
      });
      waveBatch.markProvisional(`control:${declared.id}`);
    } else {
      const recorded = await recordControlRun(project, recordInput);
      if (recorded !== undefined) proofs?.push(recorded);
    }
    await writeResults(join(artifacts, 'results.json'), controlReport(result).document);
    return {
      pass: result.outcome === 'caught',
      detail: result.why === undefined ? result.outcome : `${result.outcome}: ${result.why}`,
      control: result.outcome,
      ...(provisional ? { provisional: true } : {}),
      ...(result.baselineFrom === undefined ? {} : { baseline: result.baselineFrom }),
      ...(result.via === undefined ? {} : { via: result.via }),
      ...(result.outcome === 'inconclusive' ? { blocked: 'inconclusive' as const } : {}),
      failed: lastFailure(result.outcome === 'baseline-red' ? result.baseline : result.mutated),
    };
  };
}

function smoke(
  project: Project,
  declared: NonNullable<GateConfig['runs']>[number]
): Declared['run'] {
  return async ({ workspace, waitMs, turns }, artifacts) => {
    await runBrowser(workspace, {
      smokeExit: declared.smokeExit,
      headless: declared.headless,
      captureConsole: join(artifacts, 'console.txt'),
      ...(declared.args === undefined ? {} : { args: declared.args }),
      ...(declared.consoleAllowFile === undefined
        ? {}
        : { consoleAllowFile: join(project.root, declared.consoleAllowFile) }),
      ...(waitMs === undefined ? {} : { waitMs }),
    });
    const started = `smoke start of ${declared.smokeExit}s`;
    if (declared.validate === undefined) return { pass: true, detail: started };
    const exit = await runValidator(
      workspace,
      validator(project, declared.validate, artifacts),
      {},
      'the smoke output',
      turns.validator
    );
    return exit === 0 || exit === undefined
      ? { pass: true, detail: started }
      : { pass: false, detail: `${started}; its validator exited ${exit}` };
  };
}

/** How many browsers a lane takes of its workspace: the chunks it is cut into. Nothing for a lane that runs alone. */
function lanePacking(gate: GateConfig | undefined, declared: GateLane): Pick<Declared, 'browsers'> {
  const most = laneBrowsers(gate, declared);
  if (most === undefined) return {};
  return {
    browsers: async (workspace) =>
      most < 2 ? 1 : ((await laneCut(workspace, declared, most)).chunks?.length ?? 1),
  };
}

/**
 * Everything the project's gate declares, in the order it runs: lanes,
 * stress runs, native tests, controls, smoke starts.
 *
 * @param project - The project
 */
export function declaredEntries(project: Project): Declared[] {
  const gate = project.config.gate;
  // Read once for all controls, and only when a control is judged.
  let engine: Promise<EngineReader | undefined> | undefined;
  let roots: Promise<{ directory: string; engine: string }[]> | undefined;
  const lanes = (kind: string, entries: readonly GateLane[] = []): Declared[] =>
    entries.map((entry) => ({
      id: `${kind}:${entry.id}`,
      run: lane(project, `${kind}:${entry.id}`, entry),
      deep: entry.deep,
      paths: entry.paths,
      tests: entry.files,
      ...(entry.headed ? { headed: true } : {}),
      ...(entry.quiet ? { quiet: true } : {}),
      ...lanePacking(gate, entry),
    }));
  return [
    ...lanes('lane', gate?.lanes),
    ...lanes('stress', gate?.stress),
    ...(gate?.gtest ?? []).map((entry) => ({
      id: `gtest:${entry.id}`,
      run: gtest(`gtest:${entry.id}`, entry),
      deep: entry.deep,
    })),
    ...(gate?.controls ?? []).map((entry) => {
      const way = controlWay(gate, entry);
      const staticPlan =
        entry.gtest === undefined && (way.lane === undefined || !usesArtifacts(way.lane));
      const planCache = new Map<string, Promise<TestPlan>>();
      const cachedPlan = staticPlan
        ? (workspace: Workspace): Promise<TestPlan> => {
            const existing = planCache.get(workspace.engineDir);
            if (existing !== undefined) return existing;
            const pending = controlPlan(workspace, way, entry, '').catch((error: unknown) => {
              planCache.delete(workspace.engineDir);
              throw error;
            });
            planCache.set(workspace.engineDir, pending);
            return pending;
          }
        : undefined;
      return {
        id: `control:${entry.id}`,
        deep: entry.deep,
        ...(way.headed ? { headed: true } : {}),
        run: control(project, entry, way, cachedPlan),
        // A plan that names the control's output directory (or a gtest control) is made only when the control runs.
        ...(cachedPlan === undefined ? {} : { plan: cachedPlan }),
        preflight: async () => {
          if (entry.gtest !== undefined) planGtest({ filters: [entry.gtest] });
          engine ??= checkoutEngine(project).catch((error: unknown) => {
            engine = undefined;
            throw error;
          });
          roots ??= mutationRoots(project).catch((error: unknown) => {
            roots = undefined;
            throw error;
          });
          await preflightControl(project, {
            diff: entry.diff,
            expect: entry.assertions ?? [],
            allow: entry.allowed,
            expectCrash: entry.expectCrash === true,
            tests: entry.test === undefined ? [] : [entry.test],
            roots: await roots,
            engine: await engine,
          });
        },
      };
    }),
    ...(gate?.runs ?? []).map((entry) => ({
      id: `run:${entry.id}`,
      run: smoke(project, entry),
      deep: false,
      ...(entry.headless ? {} : { headed: true }),
    })),
  ];
}

/**
 * The controls a run judges before it waits for a workspace: every declared
 * one, deep ones included, so the landing that moves the lines a deep
 * control's diff patches is refused, and not the deep run after it. A
 * feedback run that names no control judges none.
 *
 * @param project - The project
 * @param named - The entries a feedback run names; absent for a gate of the commit
 */
export function judgedBeforeWait(project: Project, named?: readonly Declared[]): Declared[] {
  const controls = (entry: Declared): boolean => entry.preflight !== undefined;
  return named?.some(controls) === false ? [] : declaredEntries(project).filter(controls);
}

/**
 * The IDs of the declared entries a landing gate leaves to a deep run.
 *
 * @param project - The project
 */
export function deepEntryIds(project: Project): string[] {
  return declaredEntries(project)
    .filter((entry) => entry.deep)
    .map((entry) => entry.id);
}

/** Whether a name selects a declared entry: its `kind:id`, a bare ID, or `kind:*` for every entry of a kind. */
const selects = (entry: Declared, name: string): boolean =>
  entry.id === name ||
  entry.id.endsWith(`:${name}`) ||
  (name.endsWith(':*') && entry.id.startsWith(name.slice(0, -1)));

/**
 * The declared entries an invocation named, in the order the gate runs them.
 *
 * @param all - From {@link declaredEntries}
 * @param names - IDs, `kind:id`, or `kind:*`
 * @throws `invalid-argument` for a name the gate does not declare
 */
export function selectEntries(all: readonly Declared[], names: readonly string[]): Declared[] {
  for (const name of names) {
    if (!all.some((entry) => selects(entry, name))) {
      throw usageError(
        `The gate declares no "${name}"`,
        all.length === 0
          ? 'fireforge.json declares no lanes, stress runs, controls or runs under "gate".'
          : `Declared: ${all.map((entry) => entry.id).join(', ')}.`
      );
    }
  }
  return all.filter((entry) => names.some((name) => selects(entry, name)));
}
