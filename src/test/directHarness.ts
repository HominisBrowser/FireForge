// SPDX-License-Identifier: EUPL-1.2
/**
 * Direct Python test harness invocation: bypasses `./mach` bootstrap, venv
 * re-exec, and mozbuild configure loading when an already-built object
 * directory holds the installed mochitest or xpcshell runner directly.
 *
 * Returns undefined whenever any prerequisite is absent (or `test.directHarness`
 * is `"off"`), so callers fall back seamlessly to `./mach`.
 */
import { delimiter, join } from 'node:path';

import type { Workspace } from '../engine/workspace.js';
import { exists, listDir } from '../kernel/fs.js';
import type { RunApp } from './overlay.js';
import type { PlannedDispatch, TestPlan } from './plan.js';

/** Direct Python launch parameters handed to `runMach(..., { direct })`. */
export interface DirectLaunch {
  readonly python: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/** Locates the mach common virtualenv Python inside an object directory. */
async function venvPython(objDir: string): Promise<string | undefined> {
  for (const name of ['python3', 'python']) {
    const candidate = join(objDir, '_virtualenvs', 'common', 'bin', name);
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

/**
 * Resolves a direct Python invocation for a browser-chrome mochitest or
 * xpcshell dispatch, or undefined when `./mach` should handle it.
 */
export async function resolveDirectHarness(
  workspace: Workspace,
  plan: TestPlan,
  dispatch: PlannedDispatch,
  context: {
    rawLog: string;
    app?: RunApp | undefined;
    marionetteArgs: readonly string[];
    testListFile?: string | undefined;
  }
): Promise<DirectLaunch | undefined> {
  if (workspace.project.config.test.directHarness === 'off') return undefined;
  if (plan.coverageDir !== undefined || dispatch.suite === 'generic') return undefined;
  const python = await venvPython(workspace.objDir);
  if (python === undefined) return undefined;

  if (dispatch.suite === 'mochitest') {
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
    const browserRoot = join(workspace.objDir, '_tests', 'testing', 'mochitest', 'browser');
    const installed: string[] = [];
    for (const path of dispatch.paths) {
      const target = join(browserRoot, path);
      if (!(await exists(target))) return undefined;
      installed.push(target);
    }
    const pythonPath = await harnessPythonPath(workspace.engineDir, workspace.objDir);
    return {
      python,
      args: [
        runner,
        `--appname=${binary}`,
        `--utility-path=${utilityPath}`,
        `--certificate-path=${certPath}`,
        '--flavor=browser',
        '--keep-open=false',
        ...(plan.headed ? [] : ['--headless']),
        `--log-raw=${context.rawLog}`,
        ...(dispatch.restart ? ['--restart-between-tests'] : []),
        ...(plan.shuffle === undefined ? [] : ['--shuffle']),
        ...context.marionetteArgs,
        ...(context.testListFile === undefined
          ? []
          : [`--testrun-manifest-file=${context.testListFile}`]),
        ...(plan.profileFiles ?? []).map((file) => `--extra-profile-file=${file}`),
        ...(plan.machArgs ?? []),
        ...installed,
      ],
      env: { PYTHONPATH: pythonPath },
    };
  }

  // xpcshell
  const runner = join(workspace.objDir, '_tests', 'xpcshell', 'runxpcshelltests.py');
  const xpcshellBin =
    context.app === undefined
      ? join(workspace.objDir, 'dist', 'bin', 'xpcshell')
      : join(context.app.dir, 'Contents', 'MacOS', 'xpcshell');
  if (!(await exists(runner)) || !(await exists(xpcshellBin))) return undefined;
  const xpcshellRoot = join(workspace.objDir, '_tests', 'xpcshell');
  const installed: string[] = [];
  for (const path of dispatch.paths) {
    const target = join(xpcshellRoot, path);
    if (!(await exists(target))) return undefined;
    installed.push(target);
  }
  const pythonPath = await harnessPythonPath(workspace.engineDir, workspace.objDir);
  return {
    python,
    args: [
      runner,
      `--log-raw=${context.rawLog}`,
      ...(plan.machArgs ?? []),
      xpcshellBin,
      ...installed,
    ],
    env: { PYTHONPATH: pythonPath },
  };
}
