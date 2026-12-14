// SPDX-License-Identifier: EUPL-1.2
/**
 * Direct Python test harness invocation: bypasses `./mach` bootstrap, venv
 * re-exec, and mozbuild configure loading when an already-built object
 * directory holds the installed mochitest or xpcshell runner directly.
 *
 * Returns undefined whenever any prerequisite is absent (or `test.directHarness`
 * is `"off"`), so callers fall back seamlessly to `./mach`.
 */
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';

import { installTestSymlinks } from '../engine/installManifests.js';
import type { Workspace } from '../engine/workspace.js';
import { exists, listDir, realPath } from '../kernel/fs.js';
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

/**
 * Locates the mach common virtualenv Python, checking both Mozilla's srcdir
 * state directory (`$MOZBUILD_STATE_PATH/srcdirs/<name>-<sha256[:12]>/_virtualenvs/common`)
 * and `<objDir>/_virtualenvs/common` (legacy / synthetic layouts).
 */
async function venvPython(engineDir: string, objDir: string): Promise<string | undefined> {
  const candidates: string[] = [];
  const stateBase = process.env['MOZBUILD_STATE_PATH'] ?? join(homedir(), '.mozbuild');
  const resolvedEngine = await realPath(engineDir).catch(() => engineDir);
  const srcdirHash = hash(resolvedEngine).slice(0, 12);
  const srcdirVenv = join(
    stateBase,
    'srcdirs',
    `${basename(resolvedEngine)}-${srcdirHash}`,
    '_virtualenvs',
    'common',
    'bin'
  );
  for (const binDir of [srcdirVenv, join(objDir, '_virtualenvs', 'common', 'bin')]) {
    for (const name of ['python3', 'python']) {
      candidates.push(join(binDir, name));
    }
  }
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  return undefined;
}

/** Finds the built Firefox executable when no overlay `app` was supplied. */
async function builtBinary(
  workspace: Workspace,
  app: RunApp | undefined
): Promise<string | undefined> {
  if (app !== undefined) {
    const mac = join(app.dir, 'Contents', 'MacOS', app.binary);
    if (await exists(mac)) return mac;
    const flat = join(app.dir, app.binary);
    if (await exists(flat)) return flat;
    return undefined;
  }
  const binaryName = workspace.project.config.binaryName;
  const dist = join(workspace.objDir, 'dist');
  for (const entry of await listDir(dist)) {
    if (entry.kind === 'directory' && entry.name.endsWith('.app')) {
      for (const name of [binaryName, `${binaryName}-bin`, 'firefox', 'firefox-bin']) {
        const candidate = join(dist, entry.name, 'Contents', 'MacOS', name);
        if (await exists(candidate)) return candidate;
      }
    }
  }
  for (const name of [binaryName, 'firefox']) {
    const candidate = join(dist, 'bin', name);
    if (await exists(candidate)) return candidate;
  }
  return undefined;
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
    if (await exists(dir)) present.push(dir);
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
 * Inline Python bootstrap that injects FireForge-leased server ports into
 * `mozprofile.DEFAULT_PORTS` and `mochitest_options` before executing
 * `runtests.py`, so desktop mochitest (whose CLI parser has no `--http-port`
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
  if (
    binary === undefined ||
    !(await exists(runner)) ||
    !(await exists(utilityPath)) ||
    !(await exists(certPath))
  ) {
    return undefined;
  }
  if (
    !(await installTestSymlinks(workspace.engineDir, workspace.objDir, dispatch.paths, 'mochitest'))
  ) {
    return undefined;
  }
  const browserRoot = join(workspace.objDir, '_tests', 'testing', 'mochitest', 'browser');
  for (const path of dispatch.paths) {
    const installed = join(browserRoot, path);
    if (!(await exists(installed))) return undefined;
    // Reject dangling symlinks that lstat-based `exists` accepts.
    try {
      await realPath(installed);
    } catch {
      return undefined;
    }
  }
  const testingModulesDir = join(workspace.objDir, '_tests', 'modules');
  const hasTestingModules = await exists(testingModulesDir);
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
  const runner = (await exists(engineRunner))
    ? engineRunner
    : (await exists(objRunner))
      ? objRunner
      : undefined;
  const manifest = join(workspace.objDir, '_tests', 'xpcshell', 'xpcshell.toml');
  const xpcshellBin =
    context.app === undefined
      ? join(workspace.objDir, 'dist', 'bin', 'xpcshell')
      : join(context.app.dir, 'Contents', 'MacOS', 'xpcshell');
  if (runner === undefined || !(await exists(manifest)) || !(await exists(xpcshellBin))) {
    return undefined;
  }
  if (
    !(await installTestSymlinks(workspace.engineDir, workspace.objDir, dispatch.paths, 'xpcshell'))
  ) {
    return undefined;
  }
  const xpcshellRoot = join(workspace.objDir, '_tests', 'xpcshell');
  for (const path of dispatch.paths) {
    const installed = join(xpcshellRoot, path);
    if (!(await exists(installed))) return undefined;
    // Reject dangling symlinks that lstat-based `exists` accepts.
    try {
      await realPath(installed);
    } catch {
      return undefined;
    }
  }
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
      ...((await exists(mozinfo)) ? [`--build-info-json=${mozinfo}`] : []),
      ...((plan.machArgs ?? []).some((arg) => arg.startsWith('--app-path='))
        ? []
        : (context.xpcshellAppArgs ?? [])),
      ...((await exists(testingModulesDir)) ? [`--testing-modules-dir=${testingModulesDir}`] : []),
      ...((await exists(utilityPath)) ? [`--utility-path=${utilityPath}`] : []),
      '--no-logfiles',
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
 */
export async function resolveDirectHarness(
  workspace: Workspace,
  plan: TestPlan,
  dispatch: PlannedDispatch,
  context: DirectContext
): Promise<DirectLaunch | undefined> {
  if (workspace.project.config.test.directHarness === 'off') return undefined;
  if (plan.coverageDir !== undefined || dispatch.suite === 'generic') return undefined;
  const python = await venvPython(workspace.engineDir, workspace.objDir);
  if (python === undefined) return undefined;
  return dispatch.suite === 'mochitest'
    ? resolveMochitest(workspace, plan, dispatch, context, python)
    : resolveXpcshell(workspace, plan, dispatch, context, python);
}
