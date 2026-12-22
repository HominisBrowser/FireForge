// SPDX-License-Identifier: EUPL-1.2
/**
 * High-load isolated single-file flake recovery for full-gate lanes.
 * When a non-stress full-gate lane fails only in 1–5 untouched test files
 * while host load peaked above 2x CPUs, reruns each failing file once in
 * isolation (re-running its validator if declared) and logs telemetry to
 * `~/.fireforge/flakes.jsonl`.
 */
import { join } from 'node:path';

import type { GateLane } from '../config/schema/gate.js';
import { withQuiet } from '../engine/hostLocks.js';
import type { Workspace } from '../engine/workspace.js';
import { mergeBase, resolveRevision } from '../git/repo.js';
import { appendText, ensureDir } from '../kernel/fs.js';
import { warn } from '../kernel/log.js';
import type { InTurn } from '../kernel/turns.js';
import type { Project } from '../project/project.js';
import type { Validated } from '../test/host.js';
import { planTests, type TestPlan, type TestRequest } from '../test/plan.js';
import { holdsPortsExclusively, runTests, type TestRunResult } from '../test/run.js';
import { affectedTests } from './affected.js';
import { type PeakLoad, sampleLoad } from './hostLoad.js';
import { DEEP_REF, VERIFIED_REF } from './record.js';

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

/** Runs one failing test file once in isolation under the lane's full environment (without its validator). */
async function rerunSingleFlake(params: {
  project: Project;
  id: string;
  declared: GateLane;
  file: string;
  isoDir: string;
  artifacts: string;
  workspace: Workspace;
  runOptions: { build: false; beside: boolean; waitMs?: number };
  portsTurn: InTurn;
  dispatchOf: (
    lane: GateLane,
    artifacts: string
  ) => Promise<Pick<TestRequest, 'env' | 'machArgs' | 'uploadDir' | 'validate'>>;
}): Promise<boolean> {
  const { project, id, declared, file, isoDir, artifacts, workspace, runOptions, portsTurn } =
    params;
  await ensureDir(isoDir);
  // For scene lanes, point env/args/uploadDir at the lane's artifacts dir so recovered captures land beside the passing ones.
  const dispatchArtifacts = declared.scenes !== undefined ? artifacts : isoDir;
  const laneDispatch = await params.dispatchOf(declared, dispatchArtifacts);
  const isoPlan = await planTests(workspace.engineDir, {
    ...(laneDispatch.env === undefined ? {} : { env: laneDispatch.env }),
    ...(laneDispatch.machArgs === undefined ? {} : { machArgs: laneDispatch.machArgs }),
    ...(laneDispatch.uploadDir === undefined ? {} : { uploadDir: laneDispatch.uploadDir }),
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
            waitMs: runOptions.waitMs,
            info: { command: 'gate', entry: `${id}:flake-rerun`, checkout: project.root },
          },
          () => runTests(workspace, isoPlan, { ...runOptions, keepLog: join(isoDir, 'output.log') })
        )
      : runTests(workspace, isoPlan, { ...runOptions, keepLog: join(isoDir, 'output.log') });
  const isolated = (await holdsPortsExclusively(workspace, isoPlan))
    ? await portsTurn(rerun)
    : await rerun();
  return isolated.pass;
}

/** Records recovered flaky test files to host-level `flakes.jsonl` telemetry (best-effort). */
async function recordFlakeTelemetry(entry: {
  project: Project;
  id: string;
  head: { commit: string; tree: string } | undefined;
  recovered: readonly string[];
  peakValue: number;
  cpus: number;
}): Promise<void> {
  const { project, id, head, recovered, peakValue, cpus } = entry;
  try {
    const lines = recovered
      .map((test) =>
        JSON.stringify({
          at: new Date().toISOString(),
          checkout: project.root,
          ...(head === undefined ? {} : { commit: head.commit }),
          lane: id,
          test,
          peak: Math.round(peakValue * 100) / 100,
          cpus,
        })
      )
      .join('\n');
    await appendText(join(project.host.root, 'flakes.jsonl'), `${lines}\n`);
  } catch {
    // Telemetry write failure never blocks a recovered pass.
  }
}

/** Whether a lane result is structurally eligible for high-load isolated flake recovery. */
function isFlakeEligible(
  project: Project,
  id: string,
  declared: GateLane,
  source: 'gate' | 'feedback',
  result: TestRunResult
): boolean {
  // On scene lanes, a flaked capture test can cause the pre-recovery validator to fail on missing PNGs;
  // validateOnce() re-verifies after isolated recovery regenerates those captures.
  const validatorBlocks =
    declared.scenes === undefined && result.validateExit !== undefined && result.validateExit !== 0;
  return (
    source === 'gate' &&
    !result.pass &&
    !id.startsWith('stress:') &&
    project.config.gate?.flakeRerunOnLoad !== false &&
    result.reason === 'test-failures' &&
    !validatorBlocks
  );
}

/**
 * High-load isolated single-file flake recovery for a failing full-gate lane.
 * Returns `{ flaky, flakeNote }` when every untouched failing file passes in
 * isolation (and any lane validator passes once afterwards); `rejected` is
 * the judgement of that validator when it did not.
 */
export async function recoverFlakyLane(params: {
  project: Project;
  id: string;
  declared: GateLane;
  result: TestRunResult;
  plan: TestPlan;
  source: 'gate' | 'feedback';
  workspace: Workspace;
  artifacts: string;
  head: { commit: string; tree: string } | undefined;
  peakLoad: (() => PeakLoad | undefined) | undefined;
  beside: boolean;
  waitMs: number | undefined;
  portsTurn: InTurn;
  dispatchOf: (
    lane: GateLane,
    artifacts: string
  ) => Promise<Pick<TestRequest, 'env' | 'machArgs' | 'uploadDir' | 'validate'>>;
  validateOnce: () => Promise<Validated | undefined>;
}): Promise<{ flaky?: string[]; flakeNote: string; rejected?: Validated }> {
  const { project, id, declared, result, source, workspace, artifacts, head, peakLoad } = params;
  if (!isFlakeEligible(project, id, declared, source, result)) return { flakeNote: '' };
  const failedFiles = isolatedFlakeCandidates(result);
  const sample = failedFiles === undefined ? undefined : sampleLoad();
  if (failedFiles === undefined || sample === undefined) return { flakeNote: '' };
  const peakValue = Math.max(sample.load, peakLoad?.()?.load ?? 0);
  if (peakValue <= FLAKE_RERUN_LOAD_FACTOR * sample.cpus) return { flakeNote: '' };
  const affectedSet = await flakeAffectedSet(project, declared.deep, head?.commit).catch(
    () => undefined
  );
  if (affectedSet === undefined || failedFiles.some((file) => affectedSet.has(file))) {
    return { flakeNote: '' };
  }
  const runOptions = {
    build: false as const,
    beside: params.beside,
    ...(params.waitMs === undefined ? {} : { waitMs: params.waitMs }),
  };
  const recovered: string[] = [];
  for (let i = 0; i < failedFiles.length; i += 1) {
    const file = failedFiles[i] ?? '';
    warn(
      `Gate: ${id} failed untouched ${file} under high host load (peak ${peakValue.toFixed(1)} on ${sample.cpus} CPUs); rerunning once in isolation.`
    );
    const passed = await rerunSingleFlake({
      project,
      id,
      declared,
      file,
      isoDir: join(artifacts, `flake-rerun-${i + 1}`),
      artifacts,
      workspace,
      runOptions,
      portsTurn: params.portsTurn,
      dispatchOf: params.dispatchOf,
    });
    if (!passed) return { flakeNote: `; isolated rerun also failed (${file})` };
    recovered.push(file);
  }
  const hasValidators =
    params.plan.validate !== undefined ||
    params.plan.chunks?.some((chunk) => chunk.validate !== undefined) === true;
  if (hasValidators) {
    const rejected = await params.validateOnce();
    if (rejected !== undefined && rejected.exit !== 0) {
      return {
        rejected,
        flakeNote: `; isolated rerun also failed (validator exited ${rejected.exit})`,
      };
    }
  }
  await recordFlakeTelemetry({ project, id, head, recovered, peakValue, cpus: sample.cpus });
  return {
    flaky: recovered,
    flakeNote: `, flaky=${recovered.length} (${recovered.join(', ')} passed in isolation after peak load ${peakValue.toFixed(1)}/${sample.cpus})`,
  };
}
