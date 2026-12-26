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
import { copyFile, ensureDir, exists, move, readTextIfExists, remove } from '../kernel/fs.js';
import { info, warn } from '../kernel/log.js';
import type { InTurn } from '../kernel/turns.js';
import type { EngineReader } from '../lint/rule.js';
import { checkoutEngine, mutationRoots } from '../mode/changes.js';
import type { Project } from '../project/project.js';
import {
  type ControlSession,
  greenDispatches,
  type GreenRun,
  runControl,
} from '../test/control.js';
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
import { runValidator, type Validated } from '../test/host.js';
import { planDispatches, planTests, type TestPlan, type TestRequest } from '../test/plan.js';
import { describeLostPref, lostPrefs } from '../test/prefPins.js';
import {
  buildIdentity,
  type ChunkWorkspacePool,
  describeInconclusive,
  holdsPortsExclusively,
  lastFailure,
  runTests,
  skippedFiles,
  type TestRunResult,
} from '../test/run.js';
import { copyRefusal } from '../test/testCopy.js';
import { controlReport, runReport, writeResults } from '../test/verdict.js';
import { recordGreens } from './gateBaselines.js';
import { excuseReds, type RerunBudget } from './gateFlakes.js';
import { compareLaneScenes, compareRedLaneScenes, scenesDir, sceneSuffix } from './gateScenes.js';
import type { PeakLoad } from './hostLoad.js';
import type { Failed } from './hostWatch.js';
import { type ControlWay, controlWay } from './proofs.js';
import { type Blocked, type GateEntry, type RunRecorder } from './record.js';

/** What the entries of one gate share, whichever workspaces they run in. */
export interface Turns {
  /** The validators: they run one at a time, so no two read or write the same scratch path at once. */
  validator: InTurn;
  /** The runs that need the host's ports as they are: they follow each other before a host lock is asked. */
  ports: InTurn;
  /** How many red test files of its lanes the gate may still run again. */
  reruns: RerunBudget;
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
   * end, saying that `who` does when it has not, and gives its entry
   * (undefined when the check threw). What must not run beside
   * the check asks: a control changes the engine the check reads, and a
   * quiet entry measures a host the check keeps busy.
   */
  afterCheck?: ((who: string) => Promise<GateEntry | undefined>) | undefined;
  /** The engine tree the gate's own workspace holds after its build, which a control must have run against. */
  reference?: string | undefined;
  /** Reads the highest mid-entry host load observed so far during this entry. */
  peakLoad?: (() => PeakLoad | undefined) | undefined;
  /** Optional scene baseline override (commit or directory) for feedback `--lane` runs. */
  against?: string | undefined;
  /** Optional multi-workspace chunk pool so idle wave workspaces can help run chunks of a split lane. */
  chunkWorkspaces?: ChunkWorkspacePool | undefined;
  /** The browser slots of the host (`browserSlots` of `host.json`), when it sets them. */
  browserSlots?: number | undefined;
  /** Hears that a browser of a lane has its slot of the host. */
  onBrowser?: (() => void) | undefined;
}

/** How one declared entry came out. */
export interface Judged {
  pass: boolean;
  detail: string;
  /** Set on a red that says nothing about the commit. */
  blocked?: Blocked | undefined;
  /** A negative control's outcome. */
  control?: GateEntry['control'];
  /** Where the green of a control's unmutated tests came from. */
  baseline?: GateEntry['baseline'];
  /** How a control's mutation reached the browser. */
  via?: GateEntry['via'];
  /** What a lane's scenes came to. */
  scenes?: GateEntry['scenes'];
  /** The red test files a lane passed with, as they were green when run by themselves. */
  flaky?: readonly string[] | undefined;
  /** What a validator that rejected the run's output found. */
  findings?: readonly string[] | undefined;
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
  /**
   * Total browsers explicitly requested by a spreadable multi-browser lane
   * (may exceed per-workspace `gate.browsers` when multiple workspaces run).
   */
  spreadBrowsers?: number | undefined;
  /**
   * For a lane or a stress run: plans it in the workspace, writing into
   * `artifacts`, before it runs there or from a test copy of the workspace's
   * build. The copy holds the planned tests alone, so nothing is planned there.
   */
  fromCopy?: (
    workspace: Workspace,
    artifacts: string,
    browserSlots?: number
  ) => Promise<CopiedLane>;
}

/** A lane planned before it is known whether it runs from a test copy. */
export interface CopiedLane {
  plan: TestPlan;
  /** Runs it as planned, given the workspace or the copy's. */
  run: Declared['run'];
  /** Why it can only run in the workspace, as the end of a sentence; undefined when it can run from a copy. */
  refusal?: string | undefined;
}

/**
 * A declared value with its placeholders filled in: the output directory of
 * the entry, or of one chunk of a split lane, and the lane's own, which is
 * the same directory wherever the entry is not split.
 */
const expand = (value: string, artifacts: string, lane = artifacts): string =>
  value.replaceAll(ARTIFACTS_PLACEHOLDER, artifacts).replaceAll(LANE_PLACEHOLDER, lane);

/** Whether a declared value names an output directory, which only a run of the entry has. */
const namesOutput = (value: string): boolean =>
  value.includes(ARTIFACTS_PLACEHOLDER) || value.includes(LANE_PLACEHOLDER);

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
 * workspaces take `gate.browsers`: its own number or the gate's ceiling
 * (`gate.browsers * workers` when explicitly declared for multi-workspace
 * sharding), whichever is lower. A lane whose output is judged (a validator,
 * scenes) is split only when it says so itself: a chunk's output directory
 * is not the lane's, and what reads it must be declared for that. Undefined
 * for a lane that has its workspace to itself: a headed one (a window holds
 * the display), or a quiet one that does not name its browsers. A quiet lane
 * that names them, be it one, shares the workspace with the gate's others.
 *
 * @param gate - The gate's declaration
 * @param declared - The lane
 * @param workers - Maximum workspaces participating in the wave (default 1)
 */
export function laneBrowsers(
  gate: GateConfig | undefined,
  declared: GateLane,
  workers = 1,
  browserSlots?: number
): number | undefined {
  if (declared.headed) return undefined;
  if (declared.quiet && declared.browsers === undefined) return undefined;
  const most = gate?.browsers ?? 1;
  const rawCap = most * Math.max(1, workers);
  const cap = browserSlots === undefined ? rawCap : Math.min(rawCap, browserSlots);
  const judged = declared.validate !== undefined || declared.scenes !== undefined;
  if (declared.browsers !== undefined) return Math.min(declared.browsers, cap);
  return judged ? 1 : Math.min(most, cap);
}

/** What a lane says of the tests it runs, beside how each of them is run ({@link dispatchOf}). */
const laneRequest = (
  project: Project,
  declared: GateLane,
  shuffle: number | undefined
): Pick<TestRequest, 'paths' | 'headed' | 'runAlone' | 'shuffle' | 'exclude' | 'repeat'> => {
  const { runAlone } = project.config.test;
  return {
    paths: declared.files,
    headed: declared.headed,
    ...(runAlone === undefined ? {} : { runAlone }),
    ...(shuffle === undefined ? {} : { shuffle }),
    ...(declared.exclude === undefined ? {} : { exclude: declared.exclude }),
    ...(declared.repeat === undefined ? {} : { repeat: declared.repeat }),
  };
};

/** The tests of a lane cut over the browsers it may have, weighted by recorded file durations when available. */
const laneCut = async (
  workspace: Workspace,
  declared: GateLane,
  browsers: number,
  shuffle?: number
): Promise<TestPlan> => {
  const { project, engineDir } = workspace;
  const weights = browsers >= 2 ? await readTestDurations(project) : undefined;
  return planTests(engineDir, {
    ...laneRequest(project, declared, shuffle),
    browsers,
    dispatch: declared.dispatch,
    ...(weights === undefined || weights.size === 0 ? {} : { weights }),
    ...(declared.machArgs === undefined ? {} : { machArgs: declared.machArgs }),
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
  options: {
    shuffle: number | undefined;
    workers: number;
    browserSlots: number | undefined;
  }
): Promise<TestPlan> {
  const { shuffle, workers, browserSlots } = options;
  const browsers = laneBrowsers(project.config.gate, declared, workers, browserSlots) ?? 1;
  const whole = (): Promise<TestPlan> =>
    dispatchOf(declared, artifacts).then((dispatch) =>
      planTests(workspace.engineDir, {
        ...laneRequest(project, declared, shuffle),
        ...dispatch,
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
 * @returns The first exit status that is not 0, else 0, with what those that rejected found; undefined when the lane has no validator
 */
async function validateRed(
  context: Pick<RunContext, 'workspace' | 'turns'>,
  plan: TestPlan,
  helperChunks?: ReadonlyMap<number, Workspace>
): Promise<Validated | undefined> {
  const validators = [
    ...(plan.chunks ?? []).map((chunk) => ({
      workspace: helperChunks?.get(chunk.index) ?? context.workspace,
      validate: chunk.validate,
      env: chunk.env,
    })),
    { workspace: context.workspace, validate: plan.validate, env: plan.env },
  ];
  let all: Validated | undefined;
  for (const { workspace, validate, env } of validators) {
    if (validate === undefined) continue;
    const judged = await runValidator(
      workspace,
      validate,
      env ?? {},
      'the harness output',
      context.turns.validator
    );
    if (judged === undefined) continue;
    all = {
      exit: all === undefined || all.exit === 0 ? judged.exit : all.exit,
      findings: [...(all?.findings ?? []), ...judged.findings],
    };
  }
  return all;
}

/** A red run with its validator's judgement beside the tests'. */
function withValidated(result: TestRunResult, judged: Validated | undefined): TestRunResult {
  if (judged === undefined) return result;
  const both: TestRunResult = { ...result, validateExit: judged.exit };
  delete both.validateFindings;
  if (judged.findings.length > 0) both.validateFindings = judged.findings;
  return both;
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

/** Whether how a lane runs a test needs the output directory of the run. */
const usesArtifacts = (declared: GateLane): boolean =>
  declared.uploadDir || Object.values(declared.env ?? {}).some(namesOutput);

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

/** A judged run of a lane, and what its detail says of its red chunks. */
interface LaneRun {
  result: TestRunResult;
  redChunks: string;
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
    against?: string | undefined;
    rerun: () => Promise<LaneRun>;
  }
): Promise<{ scenes: GateEntry['scenes']; rerun?: LaneRun }> {
  if (!context.passed) {
    // A red lane still wrote its captures, and the comparison is what one reads to judge the red.
    await compareRedLaneScenes(project, sceneLane, context.artifacts, context.against);
    return { scenes: undefined };
  }
  let scenes = await compareLaneScenes(
    project,
    sceneLane,
    context.artifacts,
    context.head,
    context.against
  );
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
    const rerun = await context.rerun();
    if (!rerun.result.pass) {
      await compareRedLaneScenes(project, sceneLane, context.artifacts, context.against);
      return { scenes: undefined, rerun };
    }
    scenes = await compareLaneScenes(
      project,
      sceneLane,
      context.artifacts,
      context.head,
      context.against
    );
    return { scenes, rerun };
  }
  return { scenes };
}

/** Summarizes a finished lane run into a {@link Judged} gate outcome. */
function judgeLaneResult(params: {
  result: TestRunResult;
  plan: TestPlan;
  declared: GateLane;
  pinned: string;
  redChunks: string;
  scenes: GateEntry['scenes'];
  flaky: string[] | undefined;
  note: string;
  findings: string[] | undefined;
}): Judged {
  const { result, plan, declared, pinned, redChunks, scenes, flaky, note, findings } = params;
  const passed = result.pass || flaky !== undefined;
  const spread = result.chunks === undefined ? '' : ` in ${result.chunks.length} browsers`;
  const shuffled = plan.shuffle === undefined ? '' : `, shuffle=${plan.shuffle}`;
  const skipped = [...new Set(skippedFiles({ plan, dispatches: result.dispatches }).skipped)];
  const rest = skipped.length > 3 ? ` and ${skipped.length - 3} more` : '';
  const notRun =
    skipped.length === 0
      ? ''
      : `, ${skipped.length} skipped: ${skipped.slice(0, 3).join(', ')}${rest}`;
  const files = `${plan.tests.length + (plan.leftOut?.length ?? 0)} test file(s)${plan.repeat > 1 ? ` x ${plan.repeat}` : ''}${spread}${shuffled}${pinned}${notRun}`;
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
    detail: passed ? `${files}${compared}${note}` : `${files}, ${why}${redChunks}${note}`,
    ...(inconclusive ? { blocked: 'inconclusive' as const } : {}),
    ...(flaky === undefined ? {} : { flaky }),
    ...(scenes === undefined ? {} : { scenes }),
    ...(passed ? {} : { findings }),
    tree: result.tree,
    failed: passed ? undefined : lastFailure(result),
  };
}

/** Ensures every chunk output directory (and upload subdirectory when declared) exists. */
async function ensureChunkDirs(
  artifacts: string,
  plan: TestPlan,
  uploadDir: boolean | undefined
): Promise<void> {
  for (const chunk of plan.chunks ?? []) {
    const own = chunkDir(artifacts, chunk.index);
    await ensureDir(uploadDir ? join(own, 'upload') : own);
  }
}

/**
 * What a run of a lane passed in each workspace that ran tests of it. A chunk
 * another workspace helped with tested the build of that one, so it stands
 * for controls there as a lane of that workspace does, and what ran from a
 * test copy tested the build of the workspace the copy was made from.
 */
async function laneGreens(
  id: string,
  own: { workspace: Workspace; build: string },
  plan: TestPlan,
  result: TestRunResult,
  neutral: GateLane['neutral']
): Promise<GreenRun[]> {
  const greens: GreenRun[] = [];
  const ranIn = (chunk: number | undefined): Workspace =>
    (chunk === undefined ? undefined : result.helperChunks?.get(chunk)) ?? own.workspace;
  for (const where of new Set([own.workspace, ...(result.helperChunks?.values() ?? [])])) {
    const dispatches = greenDispatches(
      { ...result, dispatches: result.dispatches.filter(({ chunk }) => ranIn(chunk) === where) },
      neutral
    );
    if (dispatches.length === 0) continue;
    greens.push({
      from: id,
      engineDir: (where.copy?.workspace ?? where).engineDir,
      tree: result.tree,
      headed: plan.headed,
      build: where === own.workspace ? own.build : await buildIdentity(where),
      dispatches,
    });
  }
  return greens;
}

/** What a lane takes from the engine before its tests run: its plan, and what its line says of it. */
interface PlannedLane {
  plan: TestPlan;
  pinned: string;
}

async function planLane(
  project: Project,
  context: Pick<RunContext, 'workspace' | 'chunkWorkspaces' | 'browserSlots'>,
  id: string,
  declared: GateLane,
  artifacts: string
): Promise<PlannedLane> {
  const { workspace, chunkWorkspaces, browserSlots } = context;
  const plan = await lanePlan(project, workspace, declared, artifacts, {
    shuffle: declared.shuffle ? Math.floor(Math.random() * 0x7ffffffe) + 1 : undefined,
    workers: chunkWorkspaces?.maxWorkspaces ?? 1,
    browserSlots,
  });
  return { plan, pinned: await pinnedPrefs(workspace, id, declared, plan) };
}

/**
 * Why the validator of a lane needs the workspace, as the end of a sentence:
 * it judges something else than what the lane wrote, or that as well.
 */
async function validatorRefusal(
  project: Project,
  { validate }: GateLane
): Promise<string | undefined> {
  if (validate === undefined) return undefined;
  if (!validate.command.some(namesOutput)) {
    return 'its validator names no output of the lane, so it may judge the engine or the build';
  }
  for (const word of validate.command) {
    const script = await readTextIfExists(join(project.root, word)).catch(() => undefined);
    if (script?.includes('FIREFORGE_ENGINE') === true)
      return `its validator ${word} reads the engine`;
  }
  return undefined;
}

/** Plans a lane before it runs ({@link Declared.fromCopy}). */
function copiedLane(
  project: Project,
  id: string,
  declared: GateLane
): NonNullable<Declared['fromCopy']> {
  return async (workspace, artifacts, browserSlots) => {
    const planned = await planLane(project, { workspace, browserSlots }, id, declared, artifacts);
    return {
      plan: planned.plan,
      run: lane(project, id, declared, planned),
      refusal:
        (await validatorRefusal(project, declared)) ?? (await copyRefusal(workspace, planned.plan)),
    };
  };
}

/** How a lane runs; `made` is its plan when that was made before. */
function lane(
  project: Project,
  id: string,
  declared: GateLane,
  made?: PlannedLane
): Declared['run'] {
  return async (context, artifacts) => {
    const { workspace, waitMs, source, head, turns, peakLoad, against, chunkWorkspaces } = context;
    const { plan, pinned } = made ?? (await planLane(project, context, id, declared, artifacts));
    // The output directory is cleared right before the entry runs, after a plan that was made before.
    await ensureChunkDirs(artifacts, plan, declared.uploadDir);
    // The gate built before its entries: a lane tests that build and never starts a compile of its own.
    const build = await buildIdentity(workspace);
    const options = {
      build: false,
      keepLog: join(artifacts, 'output.log'),
      validating: turns.validator,
      toTheLastFile: true,
      // Another entry may be at work in this workspace.
      beside: (project.config.gate?.browsers ?? 1) > 1,
      ...(waitMs === undefined ? {} : { waitMs }),
      ...(chunkWorkspaces === undefined ? {} : { chunkWorkspaces }),
      onBrowser: context.onBrowser,
    };
    // Runs that need the ports as they are follow each other here, before a host lock is asked for them.
    const hold = async <T>(body: () => Promise<T>): Promise<T> => {
      const info = { command: 'gate', entry: id, checkout: project.root };
      const atRest = (): Promise<T> =>
        declared.quiet ? withQuiet(project.host, { waitMs, info }, body) : body();
      return (await holdsPortsExclusively(workspace, plan)) ? turns.ports(atRest) : atRest();
    };
    const run = async (): Promise<LaneRun> => {
      let result = await hold(() => runTests(workspace, plan, options));
      // Tests that ran to their end and were red leave what the validator judges: both reds are found in one run.
      if (result.reason === 'test-failures') {
        result = withValidated(
          result,
          await validateRed({ workspace, turns }, plan, result.helperChunks)
        );
      }
      const redChunks = await keepChunkLogs(result, artifacts);
      await writeResults(join(artifacts, 'results.json'), runReport(result).document);
      return { result, redChunks };
    };
    let { result, redChunks } = await run();
    // What a red file captured is part of a lane with scenes, so its red is no matter of the file alone.
    const excusable =
      source === 'gate' && id.startsWith('lane:') && declared.scenes === undefined && !result.pass;
    const { flaky, note, findings } =
      excusable && head !== undefined
        ? await excuseReds({
            project,
            id,
            workspace,
            plan,
            result,
            artifacts,
            commit: head.commit,
            peak: peakLoad?.(),
            budget: turns.reruns,
            planFiles: async ({ test, paths }, output) => {
              const tests = plan.tests.filter(({ path }) => paths.includes(path));
              const { runAlone } = project.config.test;
              return {
                ...(await dispatchOf(declared, output)),
                paths,
                tests,
                dispatches: planDispatches(tests, declared.dispatch, runAlone),
                repeat: 1,
                headed: plan.headed,
                ...(declared.validate === undefined
                  ? {}
                  : {
                      validate: { ...validator(project, declared.validate, output), rerun: test },
                    }),
              };
            },
            hold,
            options,
          })
        : { note: '', findings: undefined };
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
          against: source === 'feedback' ? against : undefined,
          rerun: async () => {
            await ensureChunkDirs(artifacts, plan, declared.uploadDir);
            return run();
          },
        }
      );
      scenes = judged.scenes;
      if (judged.rerun !== undefined) ({ result, redChunks } = judged.rerun);
    }
    // What a full gate's lane passed stands as the unmutated run of the controls that follow; an excused red never does.
    if (source === 'gate') {
      await recordGreens(
        artifacts,
        await laneGreens(id, { workspace, build }, plan, result, declared.neutral)
      );
    }
    return judgeLaneResult({
      result,
      plan,
      declared,
      pinned,
      redChunks,
      scenes,
      flaky,
      note,
      findings: findings ?? result.validateFindings,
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

/**
 * What stands for an entry that ran in a workspace whose engine was not the
 * one the gate built: nothing about the commit.
 *
 * @param where - The workspace it ran in
 * @param id - The entry
 */
export const otherEngine = (where: Workspace, id: string): Judged => ({
  pass: false,
  detail: `the engine of workspace "${where.name}" was not the one the gate built when ${id} ran in it, so the run says nothing about the commit`,
  blocked: 'inconclusive',
});

/** A control's run, whichever harness its test has. */
interface RanControl {
  result: ControlRunInput['result'];
  document: Parameters<typeof writeResults>[1];
  /** What only a control of a browser test says. */
  extra?: Pick<ControlRunInput, 'lane'> & Pick<Judged, 'baseline' | 'via' | 'failed'>;
}

/** Runs a control whose test is a native one. */
async function runNativeControl(
  project: Project,
  declared: Control,
  { workspace, waitMs, session }: RunContext,
  artifacts: string
): Promise<RanControl> {
  const turn: InTurn = session?.engineTurn ?? ((body) => body());
  const result = await turn(async () => {
    try {
      const ran = await runGtestControl(
        workspace,
        { filters: [declared.gtest ?? ''] },
        {
          diff: join(project.root, declared.diff),
          expect: declared.assertions ?? [],
          ...(declared.allowed === undefined ? {} : { allow: declared.allowed }),
          roots: await mutationRoots(project),
        },
        {
          // An engine control before it may have left the build behind its restored engine.
          build: session?.restoreOwed === true,
          keepLog: join(artifacts, 'output.log'),
          ...(waitMs === undefined ? {} : { waitMs }),
        }
      );
      if (session !== undefined && ran.restoreBuild !== undefined) {
        session.restoreOwed = ran.restoreBuild === 'failed';
      }
      return ran;
    } finally {
      if (session !== undefined) {
        session.buildFreshFor = undefined;
        session.buildIdentity = undefined;
      }
    }
  });
  return { result, document: gtestControlReport(result).document };
}

/** Runs a control whose test is one of a browser harness, the way the lane it names runs it. */
async function runBrowserControl(
  project: Project,
  declared: Control,
  lane: string | undefined,
  plan: TestPlan,
  { workspace, waitMs, session }: RunContext
): Promise<RanControl> {
  const result = await runControl(
    workspace,
    plan,
    {
      diff: join(project.root, declared.diff),
      expect: declared.assertions ?? [],
      ...(declared.allowed === undefined ? {} : { allow: declared.allowed }),
      roots: await mutationRoots(project),
      overlay: project.config.gate?.controlOverlay ?? 'off',
    },
    waitMs === undefined ? {} : { waitMs },
    session
  );
  return {
    result,
    document: controlReport(result).document,
    extra: {
      lane,
      ...(result.baselineFrom === undefined ? {} : { baseline: result.baselineFrom }),
      ...(result.via === undefined ? {} : { via: result.via }),
      failed: lastFailure(result.outcome === 'baseline-red' ? result.baseline : result.mutated),
    },
  };
}

function control(
  project: Project,
  declared: Control,
  way: ControlWay,
  cachedPlan?: (workspace: Workspace) => Promise<TestPlan>
): Declared['run'] {
  return async (context, artifacts) => {
    const { workspace, source, head, proofs, reference } = context;
    const planned = (): Promise<TestPlan> =>
      cachedPlan?.(workspace) ?? controlPlan(workspace, way, declared, artifacts);
    const { result, document, extra } =
      declared.gtest === undefined
        ? await runBrowserControl(project, declared, way.key, await planned(), context)
        : await runNativeControl(project, declared, context, artifacts);
    // A control proves something only on the engine the gate built: nothing else is recorded.
    if (reference !== undefined && result.engine !== undefined && result.engine !== reference) {
      return otherEngine(workspace, `control:${declared.id}`);
    }
    const { lane, ...judged } = extra ?? {};
    const recorded = await recordControlRun(project, {
      source,
      id: declared.id,
      diff: join(project.root, declared.diff),
      tests: [controlTarget(declared)],
      expect: declared.assertions ?? [],
      allow: declared.allowed,
      lane,
      result,
      against: head,
      share: proofs === undefined ? 'now' : 'later',
    });
    if (recorded !== undefined) proofs?.push(recorded);
    await writeResults(join(artifacts, 'results.json'), document);
    return {
      pass: result.outcome === 'caught',
      detail: result.why === undefined ? result.outcome : `${result.outcome}: ${result.why}`,
      control: result.outcome,
      ...(result.outcome === 'inconclusive' ? { blocked: 'inconclusive' as const } : {}),
      ...judged,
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
    const judged = await runValidator(
      workspace,
      validator(project, declared.validate, artifacts),
      {},
      'the smoke output',
      turns.validator
    );
    return judged === undefined || judged.exit === 0
      ? { pass: true, detail: started }
      : {
          pass: false,
          detail: `${started}; its validator exited ${judged.exit}`,
          findings: judged.findings,
        };
  };
}

/** How many browsers a lane takes of its workspace: the chunks it is cut into. Nothing for a lane that runs alone. */
function lanePacking(
  gate: GateConfig | undefined,
  declared: GateLane
): Pick<Declared, 'browsers' | 'spreadBrowsers'> {
  const most = laneBrowsers(gate, declared);
  if (most === undefined) return {};
  return {
    browsers: async (workspace) =>
      most < 2 ? 1 : ((await laneCut(workspace, declared, most)).chunks?.length ?? 1),
    ...(declared.browsers !== undefined && declared.browsers >= 2
      ? { spreadBrowsers: declared.browsers }
      : {}),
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
      fromCopy: copiedLane(project, `${kind}:${entry.id}`, entry),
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
        deep: false,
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
 * one, so the landing that moves the lines a control's diff patches is
 * refused, and not the deep run after it. A feedback run that names no
 * control judges none.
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
