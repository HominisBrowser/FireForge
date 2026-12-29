// SPDX-License-Identifier: EUPL-1.2
/**
 * Direct Python test harness invocation: bypasses `./mach` bootstrap, venv
 * re-exec, and mozbuild configure loading when an already-built object
 * directory holds the installed mochitest or xpcshell runner directly.
 *
 * Returns undefined whenever any prerequisite is absent (or `test.directHarness`
 * is `"off"`), so callers fall back seamlessly to `./mach`. A test copy has no
 * `./mach`: there it throws instead.
 */
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';

import { installTestSymlinks } from '../engine/installManifests.js';
import type { Workspace } from '../engine/workspace.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { listDir, realPath, realPathIfExists } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import type { ServerPorts } from './host.js';
import type { RunApp } from './overlay.js';
import type { PlannedDispatch, TestPlan } from './plan.js';

/** Direct Python launch parameters handed to `runMach(..., { direct })`. */
export interface DirectLaunch {
  readonly python: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/** Whether a path leads to something: false for a missing file and for a link whose target is gone. */
const leadsSomewhere = (path: string): Promise<boolean> =>
  realPath(path).then(
    () => true,
    () => false
  );

/** The first of these paths that leads to something. */
async function firstPresent(paths: readonly string[]): Promise<string | undefined> {
  for (const path of paths) {
    if (await leadsSomewhere(path)) return path;
  }
  return undefined;
}

/** The first of these paths that leads nowhere. */
async function firstMissing(paths: readonly string[]): Promise<string | undefined> {
  for (const path of paths) {
    if (!(await leadsSomewhere(path))) return path;
  }
  return undefined;
}

/**
 * Locates the mach common virtualenv Python, checking both Mozilla's srcdir
 * state directory (`$MOZBUILD_STATE_PATH/srcdirs/<name>-<sha256[:12]>/_virtualenvs/common`)
 * and `<objDir>/_virtualenvs/common` (where a test copy has its own).
 */
export async function venvPython(engineDir: string, objDir: string): Promise<string | undefined> {
  const stateBase = process.env['MOZBUILD_STATE_PATH'] ?? join(homedir(), '.mozbuild');
  const resolvedEngine = await realPathIfExists(engineDir);
  const srcdirHash = hash(resolvedEngine).slice(0, 12);
  const srcdirVenv = join(
    stateBase,
    'srcdirs',
    `${basename(resolvedEngine)}-${srcdirHash}`,
    '_virtualenvs',
    'common',
    'bin'
  );
  return firstPresent(
    [srcdirVenv, join(objDir, '_virtualenvs', 'common', 'bin')].flatMap((binDir) => [
      join(binDir, 'python3'),
      join(binDir, 'python'),
    ])
  );
}

/** Finds the executable of the overlay `app`, or of the build when there is none. */
export async function builtBinary(
  workspace: Workspace,
  app: RunApp | undefined
): Promise<string | undefined> {
  if (app !== undefined) {
    return firstPresent([join(app.dir, 'Contents', 'MacOS', app.binary)]);
  }
  const binaryName = workspace.project.config.binaryName;
  const dist = join(workspace.objDir, 'dist');
  const bundles = (await listDir(dist)).filter(
    (entry) => entry.kind === 'directory' && entry.name.endsWith('.app')
  );
  return firstPresent([
    ...bundles.flatMap((bundle) =>
      [binaryName, `${binaryName}-bin`, 'firefox', 'firefox-bin'].map((name) =>
        join(dist, bundle.name, 'Contents', 'MacOS', name)
      )
    ),
    ...[binaryName, 'firefox'].map((name) => join(dist, 'bin', name)),
  ]);
}

/** Collects Python package paths from the engine and objdir for direct harness execution. */
async function harnessPythonPath(engineDir: string, objDir: string): Promise<string> {
  const roots = [
    join(objDir, '_tests', 'testing', 'mochitest'),
    join(objDir, '_tests', 'xpcshell'),
    join(engineDir, 'testing', 'marionette', 'client'),
    join(engineDir, 'testing', 'marionette', 'harness'),
    join(engineDir, 'testing', 'mochitest'),
    join(engineDir, 'testing', 'xpcshell'),
  ];
  for (const container of [join(engineDir, 'testing', 'mozbase'), join(engineDir, 'python')]) {
    for (const entry of await listDir(container)) {
      if (entry.kind === 'directory') roots.push(join(container, entry.name));
    }
  }
  const present: string[] = [];
  for (const dir of roots) {
    if (await leadsSomewhere(dir)) present.push(dir);
  }
  const existing = process.env['PYTHONPATH'];
  return existing === undefined || existing === ''
    ? present.join(delimiter)
    : `${present.join(delimiter)}${delimiter}${existing}`;
}

interface DirectContext {
  rawLog: string;
  app?: RunApp | undefined;
  marionetteArgs: readonly string[];
  serverPorts?: ServerPorts | undefined;
  testListFile?: string | undefined;
  xpcshellAppArgs?: readonly string[] | undefined;
}

/**
 * What a harness that does not come to its first test by itself comes to: in
 * a workspace nothing, since `./mach` starts it there. A test copy has no
 * `./mach`, so the run judges nothing.
 *
 * @param workspace - Where the tests were to run
 * @param why - The reason, as the end of a sentence
 * @throws `test-copy-broken` (exit code of an inconclusive run) in a copy
 */
export function refuseInCopy({ copy }: Workspace, why: string): void {
  if (copy === undefined) return;
  throw new FireForgeError(
    'test-copy-broken',
    `The tests cannot run from the copy of workspace "${copy.workspace.name}": ${why}.`,
    {
      exitCode: ExitCode.INCONCLUSIVE,
      hint: 'Nothing was judged. Run the tests again. If that does not help, set "directHarness" to "off" under "test" in fireforge.json: no test runs from a copy then.',
    }
  );
}

function lacks(workspace: Workspace, what: string): DirectLaunch | undefined {
  refuseInCopy(workspace, `it lacks ${what}`);
  return undefined;
}

/**
 * Inline Python bootstrap that injects FireForge-leased server ports into
 * `mozprofile.DEFAULT_PORTS` before executing `runtests.py`, so desktop mochitest (whose CLI parser has no `--http-port`
 * flag) uses dedicated ports across every manifest restart in the dispatch.
 */
const MOCHITEST_PORT_BOOTSTRAP = [
  'import os, runpy, sys',
  'try:',
  '  import mozprofile',
  '  mozprofile.DEFAULT_PORTS.update({"http": os.environ["FIREFORGE_HTTP_PORT"], "https": os.environ["FIREFORGE_SSL_PORT"], "ws": os.environ["FIREFORGE_WS_PORT"], "wss": os.environ["FIREFORGE_SSL_PORT"]})',
  'except (ImportError, AttributeError) as err:',
  '  sys.stderr.write(f"FireForge: could not override mozprofile.DEFAULT_PORTS: {err}\\n")',
  '  sys.exit(1)',
  'sys.argv = sys.argv[1:]',
  'sys.path.insert(0, os.path.dirname(os.path.abspath(sys.argv[0])))',
  'runpy.run_path(sys.argv[0], run_name="__main__")',
].join('\n');

async function resolveMochitest(
  workspace: Workspace,
  plan: TestPlan,
  dispatch: PlannedDispatch,
  context: DirectContext,
  python: string
): Promise<DirectLaunch | undefined> {
  const runner = join(workspace.objDir, '_tests', 'testing', 'mochitest', 'runtests.py');
  const utilityPath = join(workspace.objDir, 'dist', 'bin');
  const certPath = join(workspace.engineDir, 'build', 'pgo', 'certs');
  const binary = await builtBinary(workspace, context.app);
  if (binary === undefined) return lacks(workspace, 'the built application');
  const absent = await firstMissing([runner, utilityPath, certPath]);
  if (absent !== undefined) return lacks(workspace, absent);
  if (
    !(await installTestSymlinks(workspace.engineDir, workspace.objDir, dispatch.paths, 'mochitest'))
  ) {
    return lacks(workspace, 'a file the tests install');
  }
  const browserRoot = join(workspace.objDir, '_tests', 'testing', 'mochitest', 'browser');
  const test = await firstMissing(dispatch.paths.map((path) => join(browserRoot, path)));
  if (test !== undefined) return lacks(workspace, test);
  const testingModulesDir = join(workspace.objDir, '_tests', 'modules');
  const hasTestingModules = await leadsSomewhere(testingModulesDir);
  const pythonPath = await harnessPythonPath(workspace.engineDir, workspace.objDir);
  const runnerArgs = [
    runner,
    `--appname=${binary}`,
    `--utility-path=${utilityPath}`,
    `--certificate-path=${certPath}`,
    ...(hasTestingModules ? [`--testing-modules-dir=${testingModulesDir}`] : []),
    '--flavor=browser',
    '--keep-open=false',
    ...(plan.headed ? [] : ['--headless']),
    `--log-raw=${context.rawLog}`,
    '--log-mach=-',
    ...(dispatch.restart ? ['--restart-between-tests'] : []),
    ...(plan.shuffle === undefined ? [] : ['--shuffle']),
    ...context.marionetteArgs,
    ...(context.testListFile === undefined
      ? []
      : [`--testrun-manifest-file=${context.testListFile}`]),
    ...(plan.profileFiles ?? []).map((file) => `--extra-profile-file=${file}`),
    ...(plan.machArgs ?? []),
    ...dispatch.paths,
  ];
  const { serverPorts } = context;
  return {
    python,
    args: serverPorts === undefined ? runnerArgs : ['-c', MOCHITEST_PORT_BOOTSTRAP, ...runnerArgs],
    env: {
      PYTHONPATH: pythonPath,
      ...(serverPorts === undefined
        ? {}
        : {
            FIREFORGE_HTTP_PORT: String(serverPorts.http),
            FIREFORGE_SSL_PORT: String(serverPorts.ssl),
            FIREFORGE_WS_PORT: String(serverPorts.ws),
          }),
    },
  };
}

async function resolveXpcshell(
  workspace: Workspace,
  plan: TestPlan,
  dispatch: PlannedDispatch,
  context: DirectContext,
  python: string
): Promise<DirectLaunch | undefined> {
  const engineRunner = join(workspace.engineDir, 'testing', 'xpcshell', 'runxpcshelltests.py');
  const objRunner = join(workspace.objDir, '_tests', 'xpcshell', 'runxpcshelltests.py');
  const runner = await firstPresent([engineRunner, objRunner]);
  const manifest = join(workspace.objDir, '_tests', 'xpcshell', 'xpcshell.toml');
  const xpcshellBin =
    context.app === undefined
      ? join(workspace.objDir, 'dist', 'bin', 'xpcshell')
      : join(context.app.dir, 'Contents', 'MacOS', 'xpcshell');
  if (runner === undefined) return lacks(workspace, engineRunner);
  const absent = await firstMissing([manifest, xpcshellBin]);
  if (absent !== undefined) return lacks(workspace, absent);
  if (
    !(await installTestSymlinks(workspace.engineDir, workspace.objDir, dispatch.paths, 'xpcshell'))
  ) {
    return lacks(workspace, 'a file the tests install');
  }
  const xpcshellRoot = join(workspace.objDir, '_tests', 'xpcshell');
  const test = await firstMissing(dispatch.paths.map((path) => join(xpcshellRoot, path)));
  if (test !== undefined) return lacks(workspace, test);
  const mozinfo = join(workspace.objDir, 'mozinfo.json');
  const testingModulesDir = join(workspace.objDir, '_tests', 'modules');
  const utilityPath = join(workspace.objDir, 'dist', 'bin');
  const pythonPath = await harnessPythonPath(workspace.engineDir, workspace.objDir);
  return {
    python,
    args: [
      runner,
      `--xpcshell=${xpcshellBin}`,
      `--manifest=${manifest}`,
      ...((await leadsSomewhere(mozinfo)) ? [`--build-info-json=${mozinfo}`] : []),
      ...((plan.machArgs ?? []).some((arg) => arg.startsWith('--app-path='))
        ? []
        : (context.xpcshellAppArgs ?? [])),
      ...((await leadsSomewhere(testingModulesDir))
        ? [`--testing-modules-dir=${testingModulesDir}`]
        : []),
      ...((await leadsSomewhere(utilityPath)) ? [`--utility-path=${utilityPath}`] : []),
      '--no-logfiles',
      // Like mach: a file run by itself logs each assertion as it is made. A
      // green one would otherwise leave one result and no output at all.
      ...(dispatch.paths.length === 1 ? ['--verbose'] : []),
      `--log-raw=${context.rawLog}`,
      '--log-mach=-',
      ...(plan.machArgs ?? []),
      ...dispatch.paths,
    ],
    env: {
      PYTHONPATH: pythonPath,
      ...(plan.headed ? {} : { MOZ_HEADLESS: '1' }),
    },
  };
}

/**
 * Resolves a direct Python invocation for a browser-chrome mochitest or
 * xpcshell dispatch, or undefined when `./mach` should handle it.
 *
 * @throws `test-copy-broken` when it cannot be resolved from a test copy
 */
export async function resolveDirectHarness(
  workspace: Workspace,
  plan: TestPlan,
  dispatch: PlannedDispatch,
  context: DirectContext
): Promise<DirectLaunch | undefined> {
  if (
    workspace.project.config.test.directHarness === 'off' ||
    plan.coverageDir !== undefined ||
    dispatch.suite === 'generic'
  ) {
    return lacks(workspace, './mach');
  }
  const python = await venvPython(workspace.engineDir, workspace.objDir);
  if (python === undefined) return lacks(workspace, "the harness's Python environment");
  return dispatch.suite === 'mochitest'
    ? resolveMochitest(workspace, plan, dispatch, context, python)
    : resolveXpcshell(workspace, plan, dispatch, context, python);
}
