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
import { readHostConfig, withQuiet } from '../engine/hostLocks.js';
import { runBrowser } from '../engine/run.js';
import type { Workspace } from '../engine/workspace.js';
import { copyFile, ensureDir, exists, move, readTextIfExists, remove } from '../kernel/fs.js';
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
import { runValidator, type Validated } from '../test/host.js';
import { type PlannedDispatch, planTests, type TestPlan, type TestRequest } from '../test/plan.js';
import { describeLostPref, lostPrefs } from '../test/prefPins.js';
import {
  buildIdentity,
  type ChunkWorkspacePool,
  describeInconclusive,
  holdsPortsExclusively,
  lastFailure,
  runTests,
  type TestRunResult,
} from '../test/run.js';
import { controlReport, runReport, writeResults } from '../test/verdict.js';
import { recordGreen } from './gateBaselines.js';
import { recoverFlakyLane } from './gateFlakes.js';
import { compareLaneScenes, compareRedLaneScenes, scenesDir, sceneSuffix } from './gateScenes.js';
import type { PeakLoad } from './hostLoad.js';
import type { Failed } from './hostWatch.js';
import { type ControlWay, controlWay } from './proofs.js';
import { type Blocked, type GateEntry, type RunRecorder } from './record.js';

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
   * end, saying that `who` does when it has not, and gives its entry
   * (undefined when the check threw). What must not run beside
   * the check asks: a control changes the engine the check reads, and a
   * quiet entry measures a host the check keeps busy.
   */
  afterCheck?: ((who: string) => Promise<GateEntry | undefined>) | undefined;
  /**
   * In a workspace other than the gate's own: the engine tree the gate's own
   * workspace holds after its build, which a control must have run against.
   */
  reference?: string | undefined;
  /** Reads the highest mid-entry host load observed so far during this entry. */
  peakLoad?: (() => PeakLoad | undefined) | undefined;
  /** Defers recording of passing overlay controls until the worker verifies its engine tree. */
  waveBatch?: ControlWaveBatch | undefined;
  /** Optional scene baseline override (commit or directory) for feedback `--lane` runs. */
  against?: string | undefined;
  /** Optional multi-workspace chunk pool so idle wave workspaces can help run chunks of a split lane. */
  chunkWorkspaces?: ChunkWorkspacePool | undefined;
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
  /** For a control: true when statically known to require engine mutation rather than an app-bundle overlay. */
  engineOnly?: (() => Promise<boolean>) | undefined;
}

/** Paths that can never travel via a symlinked app-bundle overlay (compiled sources, build defs, test harnesses/files). */
const STATIC_ENGINE_ONLY_PATH =
  /(?:\.(?:c|cc|cpp|cxx|h|hh|hpp|m|mm|rs|idl|webidl|ipdl|toml|ini)$|(?:^|\/)moz\.build$|(?:^|\/)(?:browser_|test_|head_|head\.)[^/]*\.m?js$)/i;

/** Returns true when a control's diff statically targets only/any non-overlayable file (or runs gtest). */
async function isStaticallyEngineOnly(
  project: Project,
  entry: NonNullable<GateConfig['controls']>[number]
): Promise<boolean> {
  if (entry.gtest !== undefined) return true;
  const text = await readTextIfExists(join(project.root, entry.diff)).catch(() => undefined);
  if (text === undefined) return false;
  for (const line of text.split(/\r?\n/)) {
    const match = /^(?:\+\+\+|---) (?:[ab]\/)?(.+)$/.exec(line);
    const target = match?.[1]?.trim();
    if (target !== undefined && target !== '/dev/null' && STATIC_ENGINE_ONLY_PATH.test(target)) {
      return true;
    }
  }
  return false;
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
 * workspaces take `gate.browsers`: its own number or the gate's ceiling
 * (`gate.browsers * workers` when explicitly declared for multi-workspace
 * sharding), whichever is lower. A lane whose output is judged (a validator,
 * scenes) is split only when it says so itself: a chunk's output directory
 * is not the lane's, and what reads it must be declared for that. Undefined
 * for a headed lane (a window holds the display) or a quiet lane that did
 * not explicitly opt into multiple browsers.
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
  if (declared.quiet && (declared.browsers ?? 1) < 2) return undefined;
  const most = gate?.browsers ?? 1;
  const rawCap = most * Math.max(1, workers);
  const cap = browserSlots === undefined ? rawCap : Math.min(rawCap, browserSlots);
  const judged = declared.validate !== undefined || declared.scenes !== undefined;
  if (declared.browsers !== undefined) return Math.min(declared.browsers, cap);
  return judged ? 1 : Math.min(most, cap);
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
  options: { shuffle?: number | undefined; workers?: number } = {}
): Promise<TestPlan> {
  const { shuffle, workers = 1 } = options;
  const host = (project as { host?: typeof project.host }).host;
  const browserSlots =
    host === undefined
      ? undefined
      : (await readHostConfig(host).catch(() => undefined))?.browserSlots;
  const browsers = laneBrowsers(project.config.gate, declared, workers, browserSlots) ?? 1;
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
    against?: string | undefined;
    rerun: () => Promise<TestRunResult>;
  }
): Promise<{ scenes: GateEntry['scenes']; retryResult?: TestRunResult }> {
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
    const retry = await context.rerun();
    if (!retry.pass) {
      await compareRedLaneScenes(project, sceneLane, context.artifacts, context.against);
      return { scenes: undefined, retryResult: retry };
    }
    scenes = await compareLaneScenes(
      project,
      sceneLane,
      context.artifacts,
      context.head,
      context.against
    );
    return { scenes, retryResult: retry };
  }
  return { scenes };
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
    ...(passed ? {} : { findings: result.validateFindings }),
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

/** Extracts owner-workspace green dispatches for `green.json`, excluding flake-recovered files and helper chunks. */
function primaryGreenDispatches(
  result: TestRunResult,
  neutral: GateLane['neutral'],
  flaky: readonly string[] | undefined
): PlannedDispatch[] {
  const flakySet = new Set(flaky ?? []);
  const primaryResult =
    result.helperChunks === undefined
      ? result
      : {
          ...result,
          dispatches: result.dispatches.filter(
            (dispatch) => dispatch.chunk === undefined || !result.helperChunks?.has(dispatch.chunk)
          ),
        };
  return greenDispatches(primaryResult, neutral).filter(
    (dispatch) => !dispatch.paths.some((path) => flakySet.has(path))
  );
}

function lane(project: Project, id: string, declared: GateLane): Declared['run'] {
  return async (
    { workspace, waitMs, source, head, turns, peakLoad, against, chunkWorkspaces },
    artifacts
  ) => {
    const shuffleSeed = declared.shuffle ? Math.floor(Math.random() * 0x7ffffffe) + 1 : undefined;
    const plan = await lanePlan(project, workspace, declared, artifacts, {
      shuffle: shuffleSeed,
      workers: chunkWorkspaces?.maxWorkspaces ?? 1,
    });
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
      ...(chunkWorkspaces === undefined ? {} : { chunkWorkspaces }),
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
      result = withValidated(
        result,
        await validateRed({ workspace, turns }, plan, result.helperChunks)
      );
    }
    let redChunks = await keepChunkLogs(result, artifacts);
    await writeResults(join(artifacts, 'results.json'), runReport(result).document);
    // Recover isolated high-load flakes before comparing scenes so regenerated captures are included.
    const recovery = await recoverFlakyLane({
      project,
      id,
      declared,
      result,
      plan,
      source,
      workspace,
      artifacts,
      head,
      peakLoad,
      beside: options.beside,
      waitMs,
      portsTurn: turns.ports,
      dispatchOf,
      validateOnce: () => validateRed({ workspace, turns }, plan, result.helperChunks),
    });
    let { flaky, flakeNote } = recovery;
    // What the validator said once the flaked files had run again stands for what it said before.
    if (recovery.rejected !== undefined) {
      result = withValidated(result, recovery.rejected);
      await writeResults(join(artifacts, 'results.json'), runReport(result).document);
    }
    // Only a full gate compares for its commit; a feedback run compares the working tree.
    let scenes: GateEntry['scenes'];
    if (declared.scenes !== undefined) {
      const judged = await judgeLaneScenes(
        project,
        id,
        { id: declared.id, scenes: declared.scenes },
        {
          passed: result.pass || (flaky !== undefined && flaky.length > 0),
          artifacts,
          head: source === 'gate' ? head : undefined,
          against: source === 'feedback' ? against : undefined,
          rerun: async () => {
            await ensureChunkDirs(artifacts, plan, declared.uploadDir);
            return runOne();
          },
        }
      );
      scenes = judged.scenes;
      if (judged.retryResult !== undefined) {
        result = judged.retryResult;
        // The full recheck retry supersedes any prior flake recovery so a red retry is never masked as pass.
        flaky = undefined;
        flakeNote = '';
        if (result.reason === 'test-failures') {
          result = withValidated(
            result,
            await validateRed({ workspace, turns }, plan, result.helperChunks)
          );
        }
        redChunks = await keepChunkLogs(result, artifacts);
        await writeResults(join(artifacts, 'results.json'), runReport(result).document);
      }
    }
    // What a full gate's lane passed stands as the unmutated run of the controls that follow.
    // Exclude flake-recovered files and helper-executed chunks so recorded baselines match `workspace`'s build.
    if (source === 'gate') {
      await recordGreen(artifacts, {
        from: id,
        engineDir: workspace.engineDir,
        tree: result.tree,
        headed: plan.headed,
        build,
        dispatches: primaryGreenDispatches(result, declared.neutral, flaky),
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

function controlOverlayMode(project: Project, session: ControlSession | undefined): 'off' | 'on' {
  return session?.forceEngine === true ? 'off' : (project.config.gate?.controlOverlay ?? 'off');
}

function control(
  project: Project,
  declared: Control,
  way: ControlWay,
  cachedPlan?: (workspace: Workspace) => Promise<TestPlan>
): Declared['run'] {
  if (declared.gtest !== undefined) return gtestControl(project, declared);
  const expect = declared.assertions ?? [];
  const expectCrash = declared.expectCrash === true;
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
        expect,
        ...(declared.allowed === undefined ? {} : { allow: declared.allowed }),
        ...(expectCrash ? { expectCrash: true } : {}),
        roots: await mutationRoots(project),
        overlay: controlOverlayMode(project, session),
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
      expect,
      allow: declared.allowed,
      ...(expectCrash ? { expectCrash: true } : {}),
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
        engineOnly: () => isStaticallyEngineOnly(project, entry),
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
