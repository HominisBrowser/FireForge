// SPDX-License-Identifier: EUPL-1.2
/**
 * What a project's gate declares, as things that can be run: each lane,
 * stress run, negative control and smoke start of `fireforge.json`, in the
 * order the gate runs them, and the selection of some of them by name.
 */
import { join } from 'node:path';

import { usageError } from '../cli/command.js';
import { ARTIFACTS_PLACEHOLDER, type GateConfig, type GateLane } from '../config/index.js';
import { runBrowser, withQuiet, type Workspace } from '../engine/index.js';
import { ensureDir } from '../kernel/fs.js';
import { info } from '../kernel/log.js';
import { run } from '../kernel/process/index.js';
import type { InTurn } from '../kernel/turns.js';
import type { EngineReader } from '../lint/index.js';
import { checkoutEngine, mutationRoots } from '../mode/index.js';
import type { Project } from '../project/index.js';
import {
  buildIdentity,
  controlReport,
  type ControlRun,
  type ControlSession,
  describeInconclusive,
  greenDispatches,
  gtestReport,
  holdsPortsExclusively,
  lastFailure,
  planTests,
  preflightControl,
  recordControlRun,
  runControl,
  runGtest,
  runReport,
  runTests,
  type TestPlan,
  type TestRequest,
  type TestRunResult,
  validatorEnvironment,
  writeResults,
} from '../test/index.js';
import { recordGreen } from './gateBaselines.js';
import { compareLaneScenes, sceneSuffix } from './gateScenes.js';
import type { Failed } from './hostWatch.js';
import { type ControlWay, controlWay } from './proofs.js';
import type { Blocked, GateEntry, RunRecorder } from './record.js';

/** What the entries of one gate take turns in, whichever workspaces they run in. */
export interface Turns {
  /** The validators: they run one at a time, so no two read or write the same scratch path at once. */
  validator: InTurn;
  /** The runs that need the host's ports as they are: they follow each other before a host lock is asked. */
  ports: InTurn;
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
   * In a workspace other than the gate's own: the engine tree the gate's own
   * workspace holds after its build, which a control must have run against.
   */
  reference?: string | undefined;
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
  /** What a lane's scenes came to. */
  scenes?: GateEntry['scenes'];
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
  /** For a lane or a stress run: the globs of repository paths that can affect it. */
  paths?: readonly string[] | undefined;
  /** For a lane or a stress run: the engine-relative test files, directories, manifests or globs it runs. */
  tests?: readonly string[] | undefined;
}

const expand = (value: string, artifacts: string): string =>
  value.replaceAll(ARTIFACTS_PLACEHOLDER, artifacts);

const expandEnv = (
  env: Readonly<Record<string, string>> | undefined,
  artifacts: string
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env ?? {}).map(([name, value]) => [name, expand(value, artifacts)])
  );

type Validate = NonNullable<GateLane['validate']>;
type Control = NonNullable<GateConfig['controls']>[number];

const validator = (
  project: Project,
  validate: Validate,
  artifacts: string
): { command: string[]; cwd: string } => ({
  command: validate.command.map((word) => expand(word, artifacts)),
  cwd: project.root,
});

/** Runs a validator in the gate's validator turn, printing what it prints, and gives its exit status. */
async function validated(
  { workspace, turns }: Pick<RunContext, 'workspace' | 'turns'>,
  { command, cwd }: { command: readonly string[]; cwd: string },
  env: Readonly<Record<string, string>> = {}
): Promise<number> {
  const [program = '', ...args] = command;
  const judged = await turns.validator(() =>
    run(program, args, { cwd, env: { ...env, ...validatorEnvironment(workspace) }, onLine: info })
  );
  return judged.exitCode;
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

function lane(project: Project, id: string, declared: GateLane): Declared['run'] {
  return async ({ workspace, waitMs, source, head, turns }, artifacts) => {
    const plan = await planTests(workspace.engineDir, {
      paths: declared.files,
      headed: declared.headed,
      ...(await dispatchOf(declared, artifacts)),
      ...(declared.exclude === undefined ? {} : { exclude: declared.exclude }),
      ...(declared.repeat === undefined ? {} : { repeat: declared.repeat }),
      ...(declared.validate === undefined
        ? {}
        : { validate: validator(project, declared.validate, artifacts) }),
    });
    // The gate built before its entries: a lane tests that build and never starts a compile of its own.
    const build = await buildIdentity(workspace);
    const options = {
      build: false,
      keepLog: join(artifacts, 'output.log'),
      validating: turns.validator,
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
    // Runs that need the ports as they are follow each other here, before a host lock is asked for them.
    let result = (await holdsPortsExclusively(workspace, plan))
      ? await turns.ports(test)
      : await test();
    // Tests that ran to their end and were red leave what the validator judges: both reds are found in one run.
    if (result.reason === 'test-failures' && plan.validate !== undefined) {
      info(`Validating the harness output: ${plan.validate.command.join(' ')}`);
      const validateExit = await validated({ workspace, turns }, plan.validate, plan.env);
      result = { ...result, validateExit };
    }
    await writeResults(join(artifacts, 'results.json'), runReport(result).document);
    // What a full gate's lane passed stands as the unmutated run of the controls that follow.
    if (source === 'gate') {
      await recordGreen(artifacts, {
        from: id,
        engineDir: workspace.engineDir,
        tree: result.tree,
        headed: plan.headed,
        build,
        dispatches: greenDispatches(result),
      });
    }
    const files = `${plan.tests.length} test file(s)${plan.repeat > 1 ? ` x ${plan.repeat}` : ''}`;
    const alsoJudged =
      result.reason !== 'test-failures' || result.validateExit === undefined
        ? ''
        : `; its validator ${result.validateExit === 0 ? 'passed' : `exited ${result.validateExit}`}`;
    const why =
      result.reason === 'inconclusive'
        ? `inconclusive: ${describeInconclusive(result)}`
        : `reason=${result.reason ?? 'unknown'}${alsoJudged}`;
    // Only a full gate compares for its commit; a feedback run compares the working tree.
    const scenes =
      result.pass && declared.scenes !== undefined
        ? await compareLaneScenes(
            project,
            { id: declared.id, scenes: declared.scenes },
            artifacts,
            source === 'gate' ? head : undefined
          )
        : undefined;
    const compared = declared.scenes === undefined ? '' : sceneSuffix(scenes);
    return {
      pass: result.pass,
      detail: result.pass ? `${files}${compared}` : `${files}, ${why}`,
      ...(result.reason === 'inconclusive' ? { blocked: 'inconclusive' as const } : {}),
      ...(scenes === undefined ? {} : { scenes }),
      tree: result.tree,
      failed: lastFailure(result),
    };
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
    paths: [declared.test],
    headed: way.headed,
    ...(way.lane === undefined ? {} : await dispatchOf(way.lane, artifacts)),
  });

function control(project: Project, declared: Control, way: ControlWay): Declared['run'] {
  return async ({ workspace, waitMs, session, source, head, proofs, reference }, artifacts) => {
    const plan = await controlPlan(workspace, way, declared, artifacts);
    const diff = join(project.root, declared.diff);
    const result = await runControl(
      workspace,
      plan,
      {
        diff,
        expect: declared.assertions,
        ...(declared.allowed === undefined ? {} : { allow: declared.allowed }),
        roots: await mutationRoots(project),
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
    const recorded = await recordControlRun(project, {
      source,
      id: declared.id,
      diff,
      tests: [declared.test],
      expect: declared.assertions,
      allow: declared.allowed,
      lane: way.key,
      result,
      against: head,
      share: proofs === undefined ? 'now' : 'later',
    });
    if (recorded !== undefined) proofs?.push(recorded);
    await writeResults(join(artifacts, 'results.json'), controlReport(result).document);
    return {
      pass: result.outcome === 'caught',
      detail: result.why === undefined ? result.outcome : `${result.outcome}: ${result.why}`,
      control: result.outcome,
      ...(result.baselineFrom === undefined ? {} : { baseline: result.baselineFrom }),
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
    const exit = await validated(
      { workspace, turns },
      validator(project, declared.validate, artifacts)
    );
    return exit === 0
      ? { pass: true, detail: started }
      : { pass: false, detail: `${started}; its validator exited ${exit}` };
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
  const lanes = (kind: string, entries: readonly GateLane[] = []): Declared[] =>
    entries.map((entry) => ({
      id: `${kind}:${entry.id}`,
      run: lane(project, `${kind}:${entry.id}`, entry),
      deep: entry.deep,
      paths: entry.paths,
      tests: entry.files,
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
      return {
        id: `control:${entry.id}`,
        deep: entry.deep,
        run: control(project, entry, way),
        // A plan that names the control's output directory is made only when the control runs.
        ...(way.lane !== undefined && usesArtifacts(way.lane)
          ? {}
          : { plan: (workspace: Workspace) => controlPlan(workspace, way, entry, '') }),
        preflight: async () => {
          engine ??= checkoutEngine(project);
          await preflightControl(project, {
            diff: entry.diff,
            expect: entry.assertions,
            allow: entry.allowed,
            tests: [entry.test],
            roots: await mutationRoots(project),
            engine: await engine,
          });
        },
      };
    }),
    ...(gate?.runs ?? []).map((entry) => ({
      id: `run:${entry.id}`,
      run: smoke(project, entry),
      deep: false,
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
