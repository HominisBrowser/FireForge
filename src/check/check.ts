// SPDX-License-Identifier: EUPL-1.2
/**
 * `check`: the composed static check. It runs the built-in steps (status,
 * verify, lint, typecheck, component validation, design tokens, the declared
 * negative controls) and the
 * project's own `check.extraSteps` as one judgement, each step in this
 * process through the same feature function its own command calls.
 *
 * Steps that work in an engine (typecheck, component validation, an extra
 * step declaring `engine`) share one workspace for the whole check, taken
 * when the first of them starts. A patch-mode engine is taken before any
 * step, and every step reads under that one hold. Steps run side by side
 * unless one is ordered after another.
 */
import { join } from 'node:path';

import { usageError } from '../cli/command.js';
import { CHECK_STEPS, type CheckExtraStep, type CheckStep } from '../config/schema/sections.js';
import type { Workspace } from '../engine/workspace.js';
import { loadFurnaceConfigIfExists } from '../furnace/config.js';
import { type DeploymentResult, hasDeployment, isUndeployable } from '../furnace/deploy.js';
import { componentFindingLine, validateComponents, validationPasses } from '../furnace/validate.js';
import { captureWorktree } from '../git/capture.js';
import { listFiles } from '../git/status.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { exists, writeFile } from '../kernel/fs.js';
import { matchesGlob } from '../kernel/glob.js';
import { type JsonObject, writeJson } from '../kernel/json.js';
import { verbose, warn } from '../kernel/log.js';
import { run } from '../kernel/process/spawn.js';
import { tailLines } from '../kernel/text.js';
import { formatDuration } from '../kernel/time.js';
import { lintReportJson, lintVerdict, renderLintReport } from '../lint/report.js';
import type { Finding } from '../lint/rule.js';
import { runLint } from '../lint/run.js';
import { lintSubject, ownedChanges, ownedFiles, typeCacheDir } from '../mode/changes.js';
import { problemLine, status, verify } from '../mode/report.js';
import { trackedFiles } from '../mode/tracked.js';
import {
  deployComponents,
  furnaceWorkspace,
  requireCurrentTyping,
  withOwnedRead,
  withWorkspace,
  withWorkspaceOnDemand,
} from '../mode/workspace.js';
import type { Project } from '../project/project.js';
import { openRunBelow } from '../test/runDirectory.js';
import { lintTokens, tokenFindingLine } from '../tokens/lint.js';
import { tokenSettings } from '../tokens/model.js';
import { renderTypecheckReport, runTypecheck, typecheckVerdict } from '../typecheck/typecheck.js';
import { judgeControls } from './controls.js';
import { loadReader } from './hostLoad.js';
import { attributeLoad, hostLoad, renderLoad } from './load.js';
import { endGreen, keepGreen, requireLivePaths, standingGreen, stepKey } from './standingSteps.js';
import { testTypes } from './testTypes.js';

/** Steps in flight at once. Most are bound by one thread or one disk, so more buys nothing. */
const CONCURRENCY = 4;
/** What preparing a workspace reports when it holds what a killed command left and that cannot be undone. */
const UNPREPARED = new Set([
  'journal-conflict',
  'journal-busy',
  'materialize-drift',
  'materialize-pin-mismatch',
  'rollback-failed',
]);
/** Lines of a failed extra step's output kept in the report; the log holds the rest. */
const OUTPUT_TAIL = 30;

/** How one step ended. */
export interface StepResult {
  name: string;
  kind: 'builtin' | 'extra';
  /**
   * `inconclusive`: the step said nothing about the project. It ended on its timeout while the host
   * was overloaded, exited 14, or its output could not be read whole.
   */
  status: 'pass' | 'fail' | 'inconclusive' | 'skipped';
  /** One line: the counts of a judged step, the refusal of a failed one, why a skipped one did not run. */
  detail: string;
  durationMs: number;
  /** For a skipped step: `config` when the project or the invocation left it out, `unavailable` when it has nothing to run. */
  skipped?: 'config' | 'unavailable';
  /** For a passed step that did not run: when the green run it stands on ended (ISO). */
  stood?: string;
  /** What a failed step reported, for a person: all of it, but for an extra step, whose last lines. */
  output: string[];
  /** The file holding the whole output of a step that reported any; a built-in step has it only when it did not pass. */
  log?: string;
}

/** The result of a check. */
export interface CheckReport {
  pass: boolean;
  /** The steps that keep the check from passing, by name. */
  failed: string[];
  /** The steps that could not be judged, by name; with no failed step the check is inconclusive, not red. */
  inconclusive: string[];
  steps: StepResult[];
  durationMs: number;
}

/** How {@link runCheck} runs. */
export interface CheckOptions {
  /** Run these steps only. */
  only?: readonly string[];
  /** Leave these steps out, besides `check.skip`. */
  skip?: readonly string[];
  /** Run every step, also one whose last green run stands. */
  fresh?: boolean | undefined;
  /** How long to wait for the workspace, in milliseconds. */
  waitMs?: number | undefined;
  /** Source mode: lease this pool workspace. */
  workspace?: string | undefined;
  /** The workspace the caller already holds; the check then takes none. */
  held?: Workspace;
  /** When true, also print output lines from passing extra steps (their full output is always saved to a log when non-empty). */
  verbose?: boolean | undefined;
  /**
   * Called with a step's rendered row and its output lines as the step ends,
   * so a reader sees progress while the check runs; the steps left out are
   * reported first. The report still holds every step.
   */
  onStep?: (lines: string[]) => void;
}

/** What a step's body reports; a thrown error is a failure with its message. */
type Outcome =
  | { pass: boolean; detail: string; output?: string[]; full?: string }
  | { unavailable: string }
  | { inconclusive: string; output: string[]; full?: string };

interface Step {
  name: string;
  kind: 'builtin' | 'extra';
  after: readonly string[];
  /** Whether it works in the engine with the components deployed. */
  engine: (project: Project) => boolean | Promise<boolean>;
  run: (shared: Shared) => Promise<Outcome>;
  /** Everything its result depends on, beside these owned paths; undefined when the step has to run. */
  key?: (shared: Shared, owned: () => Promise<string[]>) => Promise<string | undefined>;
}

/** What the steps of one check share, each computed at most once. */
interface Shared {
  project: Project;
  /** Take no earlier green run of a step. */
  fresh: boolean;
  /** Runs a read of the owned changes while nothing changes them (the engine held shared in patch mode). */
  read: <T>(body: () => Promise<T>) => Promise<T>;
  /** The workspace, with whatever components are deployed there. */
  workspace: () => Promise<Workspace>;
  /** The workspace, with the project's components deployed. */
  engine: () => Promise<Workspace>;
  /** The git tree of that engine as it is at this moment. */
  engineTree: () => Promise<string>;
  /** Engine paths the project owns and still holds, as the steps of this check are told them. */
  ownedPaths: () => Promise<string[]>;
  /** The same, as they are at this moment. */
  ownedNow: () => Promise<string[]>;
  /** The file that lists {@link ownedPaths} for the project's commands. Each check has its own. */
  ownedListing: () => Promise<string>;
  /** Whether `typecheck` is among the steps, so `lint` leaves the projects to it. */
  typechecks: boolean;
  /** CheckJs findings computed by `lint` when it ran in this check, reused by `typecheck`. */
  ownedFindings?: readonly Finding[] | undefined;
}

function once<T>(compute: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => (value ??= compute());
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

async function statusStep({ project, read }: Shared): Promise<Outcome> {
  const report = await read(() => status(project));
  const { failOn, allow = [] } = project.config.check.status ?? {};
  const failing = report.pending.filter(
    (problem) => (failOn?.includes(problem.code) ?? true) && !allow.includes(problem.code)
  );
  if (failing.length === 0) {
    return { pass: true, detail: `${plural(report.owned.length, 'owned path')}, nothing failing` };
  }
  const counts = new Map<string, number>();
  for (const problem of failing) counts.set(problem.code, (counts.get(problem.code) ?? 0) + 1);
  return {
    pass: false,
    detail: [...counts].map(([code, count]) => `${count} ${code}`).join(', '),
    output: failing.map(problemLine),
  };
}

async function warnDeadGateGlobs(project: Project): Promise<void> {
  const worktree = project.checkout.worktree;
  const lanes = project.config.gate?.lanes ?? [];
  if (worktree === undefined || lanes.length === 0) return;
  const tracked = await listFiles(worktree).catch(() => []);
  if (tracked.length === 0) return;
  for (const lane of lanes) {
    for (const glob of lane.paths ?? []) {
      if (!tracked.some((file) => matchesGlob(file, glob, { basename: true }))) {
        warn(`fireforge.json: lane:${lane.id} path glob "${glob}" matches no tracked file.`);
      }
    }
  }
}

async function verifyStep({ project, read }: Shared): Promise<Outcome> {
  const { problems } = await read(() => verify(project));
  if (problems.length === 0) await warnDeadGateGlobs(project);
  return {
    pass: problems.length === 0,
    detail: problems.length === 0 ? 'sound' : plural(problems.length, 'problem'),
    output: problems.map(problemLine),
  };
}

async function lintStep(shared: Shared): Promise<Outcome> {
  const { project, read } = shared;
  const subject = await read(() => lintSubject(project, { scope: 'queue' }));
  const report = await runLint(subject.changes, subject.engine, project.config, {
    projectRoot: project.root,
    sequential: subject.sequential,
    components: subject.components,
    cacheDir: typeCacheDir(project),
    testTypes:
      shared.typechecks || project.mode === 'patches' ? undefined : testTypes(project, subject),
    ...(subject.tokens === undefined ? {} : { tokens: subject.tokens }),
  });
  if (
    project.mode === 'source' &&
    project.config.patchLint.rules?.['checkjs-type-error'] !== 'off'
  ) {
    shared.ownedFindings = report.findings.filter(
      (finding) => finding.rule === 'checkjs-type-error'
    );
  }
  const verdict = lintVerdict(report, project.config.check.maxWarnings?.lint);
  const { lintReport } = project.config.check;
  if (lintReport !== undefined) {
    await writeJson(join(project.root, lintReport), lintReportJson(report, verdict));
  }
  return {
    pass: verdict.pass,
    detail: `${plural(verdict.errors, 'error')}, ${plural(verdict.warnings, 'warning')}`,
    output: verdict.pass ? [] : renderLintReport(report, verdict, false),
  };
}

async function typecheckStep({ project, engine, ownedFindings }: Shared): Promise<Outcome> {
  if (project.config.typecheck === undefined) {
    return { unavailable: 'no "typecheck" block in fireforge.json' };
  }
  await requireCurrentTyping(project);
  const workspace = await engine();
  const subject = await lintSubject(project, { workspace });
  const report = await runTypecheck({
    config: project.config,
    projectRoot: project.root,
    engineDir: workspace.engineDir,
    changes: subject.changes,
    engine: subject.engine,
    cacheDir: typeCacheDir(project),
    ...(ownedFindings === undefined ? {} : { ownedFindings }),
  });
  const verdict = typecheckVerdict(report);
  return {
    pass: verdict.pass,
    detail: `${plural(verdict.errors, 'error')}, ${plural(verdict.warnings, 'warning')}`,
    output: verdict.pass ? [] : renderTypecheckReport(report),
  };
}

async function furnaceStep({ project, workspace, engine }: Shared): Promise<Outcome> {
  if (!(await exists(project.paths.furnace))) return { unavailable: 'no furnace.json' };
  const judged = await engine().catch((error: unknown) => {
    // Components that cannot be deployed are what this step reports.
    if (isUndeployable(error)) return workspace();
    throw error;
  });
  const report = await validateComponents(project, await trackedFiles(project), {
    workspace: furnaceWorkspace(judged),
  });
  return {
    pass: validationPasses(report, project.config.check.maxWarnings?.furnace),
    detail: `${plural(report.judged, 'component')}: ${plural(report.errors, 'error')}, ${plural(report.warnings, 'warning')}`,
    output: report.findings.map(componentFindingLine),
  };
}

/** Judges the token file with the project's conventions over the owned stylesheets, held still. */
async function tokenLintStep({ project, read }: Shared): Promise<Outcome> {
  const furnace = await loadFurnaceConfigIfExists(project);
  const settings = tokenSettings(furnace, project.config.binaryName);
  return read(async () => {
    const owned = await ownedFiles(project);
    if ((await owned.read(settings.file)) === undefined) {
      return { unavailable: `the project has no token file (${settings.file})` };
    }
    const { filesScanned, findings } = await lintTokens(owned, settings);
    return {
      pass: findings.length === 0,
      detail: `${plural(findings.length, 'finding')} in ${plural(filesScanned, 'stylesheet')}`,
      output: findings.map(tokenFindingLine),
    };
  });
}

/** Judges the declared negative controls without a workspace, so one that cannot run is found before a gate. */
async function controlsStep({ project }: Shared): Promise<Outcome> {
  if ((project.config.gate?.controls ?? []).length === 0) {
    return { unavailable: 'fireforge.json declares no gate.controls' };
  }
  const { judged, findings, engine } = await judgeControls(project);
  const unread = engine
    ? ''
    : '; hunks and tests not judged: the engine this checkout builds cannot be read here';
  return {
    pass: findings.length === 0,
    detail: `${plural(judged, 'control')}, ${plural(findings.length, 'finding')}${unread}`,
    output: findings.map((finding) => `${finding.id}: ${finding.message}`),
  };
}

/** Whether the project has components, or the engine still holds some to take away. */
const hasComponents = async (project: Project): Promise<boolean> =>
  (await exists(project.paths.furnace)) || (await hasDeployment(project.paths));

const BUILTIN: Readonly<
  Record<CheckStep, Pick<Step, 'run'> & Partial<Pick<Step, 'after' | 'engine'>>>
> = {
  status: { run: statusStep },
  verify: { run: verifyStep },
  lint: { run: lintStep },
  // Both type passes write one result cache.
  typecheck: {
    after: ['lint'],
    engine: (project) => project.config.typecheck !== undefined,
    run: typecheckStep,
  },
  'furnace-validate': { engine: hasComponents, run: furnaceStep },
  'token-lint': { run: tokenLintStep },
  controls: { run: controlsStep },
};

/**
 * Runs a project command as a step. Its environment names the project root
 * (`FIREFORGE_PROJECT_ROOT`), a file listing the owned engine paths one per
 * line (`FIREFORGE_OWNED_PATHS`), the lint step's report when
 * `check.lintReport` is set (`FIREFORGE_CHECK_LINT_REPORT`), and, for a step
 * declaring `engine`, the engine directory (`FIREFORGE_ENGINE`).
 */
async function extraStep(shared: Shared, step: CheckExtraStep): Promise<Outcome> {
  const { project } = shared;
  const listing = await shared.ownedListing();
  const { lintReport } = project.config.check;
  const [program = '', ...args] = step.command;
  const startLoad = loadReader.sample();
  const result = await run(program, args, {
    cwd: project.root,
    env: {
      FIREFORGE_PROJECT_ROOT: project.root,
      FIREFORGE_OWNED_PATHS: listing,
      ...(lintReport === undefined
        ? {}
        : { FIREFORGE_CHECK_LINT_REPORT: join(project.root, lintReport) }),
      ...(step.engine ? { FIREFORGE_ENGINE: (await shared.engine()).engineDir } : {}),
    },
    timeoutMs: step.timeout * 1000,
    timeoutIsResult: true,
    processGroup: true,
  });
  const full = `${result.stdout}\n${result.stderr}`.trim();
  const lines = tailLines(full, OUTPUT_TAIL);
  if (result.timedOut) {
    const detail = `timed out after ${step.timeout}s`;
    // The judgement of the gate's load note: load above the CPU count, or a git call above the host's limit.
    const load = await attributeLoad(startLoad, hostLoad(project.host));
    const starved =
      load !== undefined &&
      (Math.max(load.start ?? 0, load.end ?? 0) > (load.cpus ?? Infinity) ||
        (load.callMs ?? 0) > (load.limitMs ?? Infinity));
    return starved
      ? { inconclusive: `${detail}; ${renderLoad(load)}`, output: lines, full }
      : { pass: false, detail, output: lines, full };
  }
  if (result.exitCode === ExitCode.INCONCLUSIVE) {
    const load = await attributeLoad(startLoad, hostLoad(project.host));
    const loadNote = load === undefined ? '' : `; ${renderLoad(load)}`;
    return {
      inconclusive: `exit ${ExitCode.INCONCLUSIVE} (inconclusive)${loadNote}`,
      output: lines,
      full,
    };
  }
  return result.exitCode === 0
    ? { pass: true, detail: '', ...(full === '' ? {} : { output: lines, full }) }
    : { pass: false, detail: `exit ${result.exitCode}`, output: lines, full };
}

/** The steps the invocation selected, and the rows of those it left out by name. */
function selectSteps(
  project: Project,
  options: CheckOptions
): { steps: Step[]; excluded: StepResult[] } {
  const extras = project.config.check.extraSteps ?? [];
  const all: Step[] = [
    ...CHECK_STEPS.map((name): Step => ({
      name,
      kind: 'builtin',
      after: BUILTIN[name].after ?? [],
      engine: BUILTIN[name].engine ?? (() => false),
      run: BUILTIN[name].run,
    })),
    ...extras.map((step): Step => ({
      name: step.name,
      kind: 'extra',
      after: step.after ?? [],
      engine: () => step.engine,
      run: (shared) => extraStep(shared, step),
      key: (shared, owned) =>
        stepKey(shared.project, step, async () => ({
          owned: await owned(),
          engine: step.engine ? await shared.engineTree() : undefined,
        })),
    })),
  ];
  const known = new Set(all.map((step) => step.name));
  for (const name of [...(options.only ?? []), ...(options.skip ?? [])]) {
    if (!known.has(name)) {
      throw usageError(`"${name}" is not a check step`, `Steps: ${[...known].join(', ')}.`);
    }
  }
  const only = options.only ?? [];
  const candidates = only.length === 0 ? all : all.filter((step) => only.includes(step.name));
  const configured: readonly string[] = project.config.check.skip ?? [];
  const why = (name: string): string | undefined =>
    options.skip?.includes(name) === true
      ? 'skipped by --skip'
      : configured.includes(name)
        ? 'skipped by check.skip in fireforge.json'
        : undefined;
  return {
    steps: candidates.filter((step) => why(step.name) === undefined),
    excluded: candidates.flatMap((step): StepResult[] => {
      const detail = why(step.name);
      return detail === undefined
        ? []
        : [
            {
              name: step.name,
              kind: step.kind,
              status: 'skipped',
              detail,
              durationMs: 0,
              skipped: 'config',
              output: [],
            },
          ];
    }),
  };
}

/** Writes a step's whole output and gives the log's path, or undefined when it could not be written. */
type WriteLog = (step: string, text: string) => Promise<string | undefined>;

/**
 * The logs of a check that is starting: `<step>.log` in the run's directory,
 * which the first write creates. A log is a copy for a person to read, so a
 * write that fails is reported once and the step keeps its result.
 */
function checkLogs(runDirectory: () => ReturnType<typeof openRunBelow>): WriteLog {
  let warned = false;
  return async (step, text) => {
    try {
      const path = join((await runDirectory()).dir, `${step}.log`);
      await writeFile(path, text.endsWith('\n') ? text : `${text}\n`, { durable: false });
      return path;
    } catch (error: unknown) {
      if (!warned) {
        warned = true;
        warn(`The output of a check step could not be kept: ${toError(error).message}`);
      }
      return undefined;
    }
  };
}

/** The result with the log of its whole output, for a non-passing step or a passing extra step that reported output. */
async function withLog(result: StepResult, logs: WriteLog, full?: string): Promise<StepResult> {
  if (
    result.status !== 'fail' &&
    result.status !== 'inconclusive' &&
    !(
      result.status === 'pass' &&
      result.kind === 'extra' &&
      full !== undefined &&
      full.trim() !== ''
    )
  ) {
    return result;
  }
  const text = full ?? result.output.join('\n');
  if (text.trim() === '') return result;
  const log = await logs(result.name, text);
  return log === undefined ? result : { ...result, log };
}

async function runStep(step: Step, logs: WriteLog, shared: Shared): Promise<StepResult> {
  const { project } = shared;
  const startedAt = Date.now();
  const startLoad = loadReader.sample();
  const base = { name: step.name, kind: step.kind };
  try {
    const outcome = await step.run(shared);
    const durationMs = Date.now() - startedAt;
    if ('unavailable' in outcome) {
      return {
        ...base,
        status: 'skipped',
        detail: outcome.unavailable,
        durationMs,
        skipped: 'unavailable',
        output: [],
      };
    }
    if ('inconclusive' in outcome) {
      const { inconclusive: detail, output, full } = outcome;
      return await withLog(
        { ...base, status: 'inconclusive', detail, durationMs, output },
        logs,
        full
      );
    }
    return await withLog(
      {
        ...base,
        status: outcome.pass ? 'pass' : 'fail',
        detail: outcome.detail,
        durationMs,
        output: outcome.pass
          ? step.kind === 'extra'
            ? (outcome.output ?? [])
            : []
          : (outcome.output ?? []),
      },
      logs,
      outcome.pass ? (step.kind === 'extra' ? outcome.full : undefined) : outcome.full
    );
  } catch (error: unknown) {
    // A lock that never came says nothing about the project: the check did not run.
    if (
      error instanceof FireForgeError &&
      (error.code === 'lock-timeout' ||
        error.code === 'workspace-setup-failed' ||
        (UNPREPARED.has(error.code) && error.exitCode === ExitCode.INCONCLUSIVE))
    ) {
      throw error;
    }
    const failure = toError(error);
    const hint = error instanceof FireForgeError ? error.hint : undefined;
    if (error instanceof FireForgeError && error.code === 'command-output-incomplete') {
      const load = await attributeLoad(startLoad, hostLoad(project.host));
      const loadNote = load === undefined ? '' : `; ${renderLoad(load)}`;
      return withLog(
        {
          ...base,
          status: 'inconclusive',
          detail: `${failure.message.split('\n')[0] ?? ''}${loadNote}`,
          durationMs: Date.now() - startedAt,
          output: [failure.message, ...(hint === undefined ? [] : [hint])],
        },
        logs
      );
    }
    return withLog(
      {
        ...base,
        status: 'fail',
        detail: failure.message.split('\n')[0] ?? '',
        durationMs: Date.now() - startedAt,
        output: [failure.message, ...(hint === undefined ? [] : [hint])],
      },
      logs
    );
  }
}

/**
 * Runs a step, unless its last green run stands for what it depends on now.
 * A green run is kept only when nothing of that changed while it ran; a red
 * one ends the greens of what it started on and of what it ended on.
 */
async function runOrStand(step: Step, logs: WriteLog, shared: Shared): Promise<StepResult> {
  const { project } = shared;
  const startedAt = Date.now();
  const before = await step.key?.(shared, shared.ownedPaths);
  const stood =
    before === undefined || shared.fresh ? undefined : await standingGreen(project, before);
  if (stood !== undefined) {
    return {
      name: step.name,
      kind: step.kind,
      status: 'pass',
      detail: `stood on its run of ${stood}`,
      durationMs: Date.now() - startedAt,
      output: [],
      stood,
    };
  }
  const result = await runStep(step, logs, shared);
  if (result.status !== 'pass' && result.status !== 'fail') return result;
  const after = await step.key?.(shared, shared.ownedNow);
  if (result.status === 'fail') {
    for (const key of new Set([before, after])) {
      if (key !== undefined) await endGreen(project, key);
    }
  } else if (before !== undefined && after === before) {
    await keepGreen(project, before, startedAt);
  } else if (before !== undefined) {
    verbose(`The green run of step "${step.name}" is not kept: what it reads changed meanwhile.`);
  }
  return result;
}

/** Runs steps as soon as their `after` dependencies finish, bounded by {@link CONCURRENCY}. */
async function runSteps(
  steps: readonly Step[],
  logs: WriteLog,
  shared: Shared,
  done: (result: StepResult) => void
): Promise<StepResult[]> {
  const selected = new Set(steps.map((step) => step.name));
  const finished = new Map<string, StepResult>();
  const pending = [...steps];
  const inFlight = new Set<Promise<void>>();
  const failure: { error?: unknown; set: boolean } = { set: false };
  const readyIndex = (): number =>
    pending.findIndex((step) =>
      step.after.every((name) => !selected.has(name) || finished.has(name))
    );
  while (!failure.set && (pending.length > 0 || inFlight.size > 0)) {
    while (inFlight.size < CONCURRENCY) {
      const idx = readyIndex();
      if (idx < 0) break;
      const [step] = pending.splice(idx, 1);
      if (step === undefined) break;
      const task = runOrStand(step, logs, shared)
        .then(
          (result) => {
            finished.set(result.name, result);
            done(result);
          },
          (error: unknown) => {
            if (!failure.set) {
              failure.set = true;
              failure.error = error;
            }
          }
        )
        .finally(() => {
          inFlight.delete(task);
        });
      inFlight.add(task);
    }
    if (inFlight.size === 0) break;
    await Promise.race(inFlight);
  }
  if (inFlight.size > 0) await Promise.allSettled(inFlight);
  if (failure.set) throw failure.error;
  return steps.flatMap((step) => finished.get(step.name) ?? []);
}

async function usesEngine(project: Project, steps: readonly Step[]): Promise<boolean> {
  for (const step of steps) if (await step.engine(project)) return true;
  return false;
}

/**
 * Brings the components of a patch-mode engine in line before the check shares
 * it with other commands. Only a deployment that changes the engine takes it
 * for itself, so checks with nothing to deploy run side by side.
 */
async function deployAlone(
  project: Project,
  wait: { command: string; waitMs: number | undefined }
): Promise<void> {
  if (!(await hasComponents(project))) return;
  const deploy = (dryRun: boolean): Promise<DeploymentResult> =>
    withWorkspace(project, { ...wait, write: !dryRun }, (engine) =>
      deployComponents(engine, { dryRun, waitMs: wait.waitMs })
    );
  if ((await deploy(true)).changed) await deploy(false);
}

/**
 * Runs the composed static check.
 *
 * @param project - The project
 * @param options - See {@link CheckOptions}
 * @returns The report; a red step is a result, not an exception
 * @throws `invalid-argument` for an unknown step name, `config-invalid` when
 *   `paths` of a step match no file, `lock-timeout` (exit
 *   code 15) when the workspace never came free, and in patch mode
 *   `engine-missing` before `download`
 */
export async function runCheck(project: Project, options: CheckOptions = {}): Promise<CheckReport> {
  const startedAt = Date.now();
  const { held } = options;
  const { steps, excluded } = selectSteps(project, options);
  await requireLivePaths(
    project,
    steps.map((step) => step.name)
  );
  // The check takes a patch-mode engine itself, beside other commands that read it.
  const sharesEngine = held === undefined && project.mode === 'patches';
  const body = async (workspace: () => Promise<Workspace>): Promise<CheckReport> => {
    const holdsEngine = sharesEngine && (await usesEngine(project, steps));
    const wait = { command: 'check', waitMs: options.waitMs };
    const runDirectory = once(() =>
      openRunBelow(join(project.paths.stateDir, 'check', 'runs'), project.host)
    );
    const ownedNow = async (): Promise<string[]> =>
      (await shared.read(() => ownedChanges(project)))
        .net()
        .filter((change) => change.kind !== 'delete')
        .map((change) => change.path);
    const shared: Shared = {
      project,
      fresh: options.fresh === true,
      // Whoever holds the workspace, a caller (the gate) or this check, keeps the owned changes still. One
      // more hold of a patch-mode engine would wait behind a writer that itself waits for that one.
      read: (run) =>
        held !== undefined || holdsEngine ? run() : withOwnedRead(project, wait, run),
      workspace,
      typechecks: steps.some((step) => step.name === 'typecheck'),
      engine: once(async () => {
        try {
          if (sharesEngine) await deployAlone(project, wait);
          const leased = await workspace();
          if (!sharesEngine && (held === undefined || project.mode === 'patches')) {
            await deployComponents(leased, { waitMs: options.waitMs });
          }
          return leased;
        } catch (error: unknown) {
          // A workspace that holds what a killed command left, and that could not be put right, judged nothing of the project.
          if (error instanceof FireForgeError && UNPREPARED.has(error.code)) {
            throw new FireForgeError(error.code, error.message, {
              exitCode: ExitCode.INCONCLUSIVE,
              ...(error.hint === undefined ? {} : { hint: error.hint }),
              cause: error,
            });
          }
          throw error;
        }
      }),
      engineTree: async () => captureWorktree((await shared.engine()).engineDir),
      ownedPaths: once(ownedNow),
      ownedNow,
      ownedListing: once(async () => {
        const { dir } = await runDirectory();
        const listing = join(dir, 'owned-paths.txt');
        const paths = await shared.ownedPaths();
        await writeFile(listing, paths.map((path) => `${path}\n`).join(''));
        return listing;
      }),
    };
    const width = rowWidth([...steps, ...excluded]);
    const report = (result: StepResult): void =>
      options.onStep?.(renderStep(result, width, options.verbose === true));
    for (const row of excluded) report(row);
    if (holdsEngine) {
      await shared.engine().catch((error: unknown) => {
        // Components that cannot be deployed are what the steps that work with them report.
        if (!isUndeployable(error)) throw error;
      });
      await workspace();
    }
    const results = [
      ...(await runSteps(steps, checkLogs(runDirectory), shared, report)),
      ...excluded,
    ];
    const order = new Map(
      [...CHECK_STEPS, ...(project.config.check.extraSteps ?? []).map((step) => step.name)].map(
        (name, index) => [name, index]
      )
    );
    results.sort((a, b) => (order.get(a.name) ?? 0) - (order.get(b.name) ?? 0));
    const { failOnSkipped } = project.config.check;
    const failed = results
      .filter((step) => step.status === 'fail' || (failOnSkipped && step.skipped === 'unavailable'))
      .map((step) => step.name);
    const inconclusive = results
      .filter((step) => step.status === 'inconclusive')
      .map((step) => step.name);
    return {
      pass: failed.length === 0 && inconclusive.length === 0,
      failed,
      inconclusive,
      steps: results,
      durationMs: Date.now() - startedAt,
    };
  };
  if (held !== undefined) return body(() => Promise.resolve(held));
  // Every step only reads the engine, so a patch-mode one is taken shared.
  return withWorkspaceOnDemand(
    project,
    {
      command: 'check',
      waitMs: options.waitMs,
      workspace: options.workspace,
      write: false,
      needs: 'source',
      deploy: false,
    },
    body
  );
}

/** The width of the name column: the longest step name, at least four. */
function rowWidth(steps: readonly { name: string }[]): number {
  return Math.max(...steps.map((step) => step.name.length), 4);
}

/**
 * One step for a person: its row, then what a failed or inconclusive step
 * (or a passing extra step under `verbose`) reported.
 */
function renderStep(step: StepResult, width: number, showPassingExtra = false): string[] {
  const time = step.status === 'skipped' ? '' : formatDuration(step.durationMs);
  const showDetails = step.status !== 'pass' || (showPassingExtra && step.kind === 'extra');
  return [
    `${step.name.padEnd(width)}  ${step.status.padEnd(7)}  ${time.padStart(6)}  ${step.detail}`.trimEnd(),
    ...(showDetails ? step.output.map((line) => `    ${line}`) : []),
    ...(showDetails && step.log !== undefined ? [`    whole output: ${step.log}`] : []),
  ];
}

/** How many steps did not run because an earlier green run stands. */
export const stoodCount = (report: CheckReport): number =>
  report.steps.filter((step) => step.stood !== undefined).length;

/** The closing line of a report for a person. */
export function renderCheckSummary(report: CheckReport): string {
  const count = (state: StepResult['status']): number =>
    report.steps.filter((step) => step.status === state).length;
  const unjudged = report.inconclusive.length;
  const stood = stoodCount(report);
  const outcome = report.pass
    ? 'passed'
    : report.failed.length === 0
      ? `inconclusive (${report.inconclusive.join(', ')})`
      : `failed (${report.failed.join(', ')})`;
  return (
    `Check ${outcome}: ${count('pass')} passed${stood === 0 ? '' : ` (${stood} stood on an earlier run; --fresh runs all)`}, ${count('fail')} failed, ` +
    `${unjudged === 0 ? '' : `${unjudged} inconclusive, `}${count('skipped')} skipped in ${formatDuration(report.durationMs)}.`
  );
}

/**
 * The report for a person: one row per step, the output of each failed
 * step under its row, and a summary line.
 */
export function renderCheck(report: CheckReport): string[] {
  const width = rowWidth(report.steps);
  return [...report.steps.flatMap((step) => renderStep(step, width)), renderCheckSummary(report)];
}

/** The report as the `--json` document of `check`. */
export function checkJson(report: CheckReport): JsonObject {
  return {
    pass: report.pass,
    failed: report.failed,
    inconclusive: report.inconclusive,
    durationMs: report.durationMs,
    steps: report.steps.map((step) => ({
      name: step.name,
      kind: step.kind,
      status: step.status,
      detail: step.detail,
      durationMs: step.durationMs,
      skipped: step.skipped ?? null,
      stood: step.stood ?? null,
      output: step.output,
      log: step.log ?? null,
    })),
  };
}
