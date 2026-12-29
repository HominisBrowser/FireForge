// SPDX-License-Identifier: EUPL-1.2
/**
 * A built workspace with browser-chrome and xpcshell tests, and scripts that
 * make the stand-in `mach` play a test harness: the output a real suite
 * prints and the raw log it writes.
 */
import { chmod, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { build } from '../engine/build.js';
import { OBJDIR_NAME, type Workspace } from '../engine/workspace.js';
import { hash } from '../kernel/hash.js';
import { type ControlOutcome, type ControlResult } from '../test/control.js';
import { planTests, type TestRequest } from '../test/plan.js';
import { type RunOptions, runTests, type TestRunResult } from '../test/run.js';
import { makeEngineProject, makeProjectEngine } from './engine.js';
import { type MachScript, readMachLog } from './firefox.js';
import { type FileTree, writeTree } from './temp.js';

/** Paths of the tests in {@link makeTestWorkspace}. */
export const TEST_PATHS = {
  browserDir: 'browser/base/content/test/fork',
  browserA: 'browser/base/content/test/fork/browser_a.js',
  browserB: 'browser/base/content/test/fork/browser_b.js',
  browserSupport: 'browser/base/content/test/fork/head.js',
  xpcshellDir: 'browser/modules/test/unit',
  xpcshellX: 'browser/modules/test/unit/test_x.js',
  xpcshellY: 'browser/modules/test/unit/test_y.js',
} as const;

/**
 * The engine files of the tests in {@link TEST_PATHS}, with a mochitest
 * harness that moves busy server ports by itself, and the stand-in recording
 * the harness markers in its log.
 */
export const TEST_ENGINE_FILES: FileTree = {
  [`${TEST_PATHS.browserDir}/browser.toml`]:
    '[DEFAULT]\nsupport-files = ["head.js"]\n\n["browser_a.js"]\n\n["browser_b.js"]\n',
  [TEST_PATHS.browserA]: '',
  [TEST_PATHS.browserB]: '',
  [TEST_PATHS.browserSupport]: '',
  [`${TEST_PATHS.xpcshellDir}/xpcshell.toml`]: '["test_x.js"]\n["test_y.js"]\n',
  [TEST_PATHS.xpcshellX]: '',
  [TEST_PATHS.xpcshellY]: '',
  'testing/mochitest/runtests.py':
    'log.info("%s port %d already in use, falling back to port %d")\n("httpPort", 8888)\nself._port_in_use(port)\n',
  '.mach-state/record-env':
    'FIREFORGE_TEST_RUN FIREFORGE_TEST_ENGINE TMPDIR TEMP TMP SUITE_SETTING\n',
};

/**
 * A patch-mode project whose engine has two browser-chrome and two xpcshell
 * tests, built once. The engine's mochitest harness moves busy server ports
 * by itself and the project allows it, so no listener on the host can
 * refuse a run. The stand-in records the harness markers in its log.
 *
 * @param directory - The test's temporary directory
 * @param config - Keys merged into `fireforge.json`
 * @param files - Engine files added to those of the tests
 */
export async function makeTestWorkspace(
  directory: string,
  config: Readonly<Record<string, unknown>> = {},
  files: FileTree = {}
): Promise<Workspace> {
  const project = await makeEngineProject(directory, {
    config: { test: { mochitestPorts: 'auto' }, ...config },
  });
  const workspace = await makeProjectEngine(project, { ...TEST_ENGINE_FILES, ...files });
  await build(workspace);
  return workspace;
}

/** Plans what a request asks for and runs it in the workspace. */
export async function runRequest(
  ws: Workspace,
  request: TestRequest,
  options: RunOptions = {}
): Promise<TestRunResult> {
  return runTests(ws, await planTests(ws.engineDir, request), options);
}

/** The arguments of each call of a mach command the stand-in of a workspace received, oldest first. */
export const calls = async (ws: Workspace, command: string): Promise<string[][]> =>
  (await readMachLog(ws.engineDir))
    .filter((call) => call.args[0] === command)
    .map((call) => call.args);

/**
 * Writes a diff that replaces the stand-in's script for `command` with
 * `script`: a mutation of the behaviour the harness shows, for a negative
 * control. It applies to the script as it is now. With `title`, it also
 * changes a front-end file, so that applying the mutation needs a build.
 *
 * @param engineDir - The synthetic engine
 * @param command - The mach command, such as `mochitest`
 * @param script - The script with the mutation
 * @param diffPath - Where the diff goes
 * @param title - The title the front-end file is changed to, when it is changed
 */
export async function writeScriptMutation(
  engineDir: string,
  command: string,
  script: MachScript,
  diffPath: string,
  title?: string
): Promise<void> {
  const path = `.mach-state/script-${command}.json`;
  const before = await readFile(join(engineDir, path), 'utf8');
  await writeFile(
    diffPath,
    [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      '@@ -1 +1 @@',
      `-${before}`,
      '\\ No newline at end of file',
      `+${JSON.stringify(script)}`,
      '\\ No newline at end of file',
      ...(title === undefined
        ? []
        : [
            'diff --git a/browser/base/content/browser.js b/browser/base/content/browser.js',
            '--- a/browser/base/content/browser.js',
            '+++ b/browser/base/content/browser.js',
            '@@ -1 +1 @@',
            '-export const browserTitle = "baseline";',
            `+export const browserTitle = "${title}";`,
          ]),
      '',
    ].join('\n')
  );
}

/**
 * A mutation of the `mochitest` script from `before` to `after`, as text, for
 * a control's diff file: it is written in a scratch directory that holds
 * `before` as the script, so the engine need not.
 *
 * @param scratch - A directory for the stand-in script and the diff
 * @param before - The script the diff applies to
 * @param after - The script with the mutation
 * @param title - See {@link writeScriptMutation}
 */
export async function scratchMutation(
  scratch: string,
  before: MachScript,
  after: MachScript,
  title?: string
): Promise<string> {
  await writeTree(scratch, { '.mach-state/script-mochitest.json': JSON.stringify(before) });
  const path = join(scratch, 'control.diff');
  await writeScriptMutation(scratch, 'mochitest', after, path, title);
  return readFile(path, 'utf8');
}

/** One line of a harness's structured log. */
export const record = (
  action: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> => ({
  action,
  ...extra,
});

/**
 * What a harness prints and logs for a suite of `files`: each passes unless
 * `reds` names the assertion it fails at.
 *
 * @param files - Engine-relative test files, in run order
 * @param reds - Failing assertion by file
 * @param suite - The harness, for the suite name
 */
export function harnessScript(
  files: readonly string[],
  reds: Readonly<Record<string, string>> = {},
  suite: 'mochitest-browser' | 'xpcshell' = 'mochitest-browser'
): MachScript {
  const failed = files.filter((file) => reds[file] !== undefined);
  return {
    stdout: [
      ` 0:00.24 SUITE_START: ${suite} - running ${files.length} tests`,
      ...files.flatMap((file) => [
        ` 0:01.00 TEST_START: ${file}`,
        ...(reds[file] === undefined
          ? []
          : [` 0:01.50 TEST-UNEXPECTED-FAIL | ${file} | ${reds[file]}`]),
        ` 0:02.00 TEST_END: ${reds[file] === undefined ? 'Test PASS' : 'Test FAIL'}`,
      ]),
      ' 0:03.00 SUITE_END',
      `Ran ${files.length * 3} checks (${files.length * 3} subtests, 0 tests)`,
      `Unexpected results: ${failed.length}`,
      failed.length === 0 ? 'OK' : 'FAILED',
    ],
    exit: failed.length === 0 ? 0 : 1,
    rawLog: [
      record('suite_start', { tests: { default: files } }),
      ...files.flatMap((file) => [
        record('test_start', { test: file, time: 1000 }),
        ...(reds[file] === undefined
          ? []
          : [
              record('test_status', {
                test: file,
                subtest: reds[file],
                status: 'FAIL',
                expected: 'PASS',
              }),
            ]),
        record('test_end', { test: file, status: 'OK', time: 1400 }),
      ]),
      record('suite_end'),
    ],
  };
}

/** The structured log of a gtest process that ran `tests`, failing those in `failing`. */
export const gtestScript = (
  tests: readonly string[],
  failing: readonly string[] = []
): MachScript => ({
  rawLog: [
    record('suite_start', { source: 'gtest', name: 'gtest', tests: {} }),
    ...tests.flatMap((test) =>
      failing.includes(test)
        ? [
            record('test_start', { test }),
            record('test_status', {
              test,
              subtest: '',
              status: 'FAIL',
              expected: 'PASS',
              message: 'Value of: radius',
              stack: 'gfx/tests/gtest/TestLayers.cpp:42',
            }),
            record('test_end', { test, status: 'FAIL', expected: 'PASS' }),
          ]
        : [record('test_start', { test }), record('test_end', { test, status: 'PASS' })]
    ),
    record('suite_end', { source: 'gtest' }),
  ],
  exit: failing.length > 0 ? 1 : 0,
});

/** What a run of one native test, `Layers.Clip`, logs. */
export const nativeScript = (failing: boolean): MachScript =>
  gtestScript(['Layers.Clip'], failing ? ['Layers.Clip'] : []);

/**
 * What the browser harness prints and logs when `hung` stops answering: the
 * file is red twice, by its task and by its own end, the browser is closed in
 * order and the files behind it never start. The files before it pass.
 *
 * @param files - Engine-relative test files, in run order
 * @param hung - The file that hangs
 */
export function hungScript(files: readonly string[], hung: string): MachScript {
  const before = files.slice(0, files.indexOf(hung));
  const { stdout = [], rawLog = [] } = harnessScript(before);
  const ended = { status: 'FAIL', expected: 'PASS', message: 'Test timed out' };
  return {
    stdout: [
      ...stdout.slice(0, stdout.indexOf(' 0:03.00 SUITE_END')),
      ` 0:02.50 TEST_START: ${hung}`,
      ` 0:47.50 TEST-UNEXPECTED-TIMEOUT | ${hung} | Test timed out`,
      ' 0:47.60 SUITE_END',
      `Ran ${files.length} checks (${files.length} subtests, 0 tests)`,
      'Unexpected results: 2',
      'FAILED',
    ],
    exit: 1,
    rawLog: [
      record('suite_start', { tests: { default: files } }),
      ...rawLog.slice(1, -1),
      record('test_start', { test: hung, time: 1500 }),
      record('test_status', { ...ended, test: hung, subtest: 'test_that_hangs' }),
      record('test_end', { ...ended, test: hung, status: 'TIMEOUT', time: 46500 }),
      record('suite_end'),
    ],
  };
}

/** The engine files a harness started without mach reads, and one that only its search path names. */
export const DIRECT_ENGINE_FILES: FileTree = {
  'build/pgo/certs/cert9.db': '',
  'testing/mozbase/mozlog/mozlog/__init__.py': '',
  'testing/xpcshell/runxpcshelltests.py': '',
  'tools/search/found.py': '',
};

/**
 * A stand-in for the harness's Python: an `sh` script that says where it runs
 * and with what, waits until a file exists, and then plays `script`. It waits
 * no longer than its own file is there, so a failed test leaves none behind.
 *
 * @param script - What the harness prints and logs
 * @param files - `says` takes its directory and its arguments, one per line; it goes on once `go` exists, at once without one
 */
export function directScript(
  script: MachScript,
  { says, go }: { says: string; go?: string }
): string {
  const lines = (script.rawLog ?? []).map((entry) => JSON.stringify(entry));
  return [
    '#!/bin/sh',
    `{ pwd; printf '%s\\n' "$@"; } > "${says}"`,
    ...(go === undefined ? [] : [`while [ ! -e "${go}" ] && [ -e "$0" ]; do sleep 0.05; done`]),
    'for arg in "$@"; do case "$arg" in --log-raw=*) raw="${arg#--log-raw=}";; esac; done',
    `cat > "$raw" <<'END'\n${lines.join('\n')}\nEND`,
    `cat <<'END'\n${(script.stdout ?? []).join('\n')}\nEND`,
    `exit ${script.exit ?? 0}`,
    '',
  ].join('\n');
}

/**
 * Lays into a built object directory what a harness started without mach
 * needs on macOS, as a build leaves it: the runners, the tests of
 * {@link TEST_PATHS} as links into the engine, files that say where the
 * engine is, and remains of earlier runs. mach's Python environments of the
 * engine go beside them, in the state directory `useMachSandbox` made; the
 * interpreter is the script `python`.
 *
 * @param engineDir - A built engine with {@link TEST_ENGINE_FILES} and {@link DIRECT_ENGINE_FILES}
 * @param python - From {@link directScript}
 * @returns The environment the harness runs in
 */
export async function layDirectHarness(engineDir: string, python: string): Promise<string> {
  const objDir = join(engineDir, OBJDIR_NAME);
  const real = await realpath(engineDir);
  const environments = join(
    process.env['MOZBUILD_STATE_PATH'] ?? '',
    `srcdirs/${basename(real)}-${hash(real).slice(0, 12)}/_virtualenvs`
  );
  const packages = 'lib/python3.12/site-packages';
  const contents = 'dist/Synthetic.app/Contents';
  const place = `<string>${engineDir}</string>\n`;
  await writeTree(environments, {
    'common/bin/python3': python,
    [`common/${packages}/mach.pth`]: [
      `${engineDir}/testing`,
      `${engineDir}/testing/mozbase/mozlog`,
      `${engineDir}/tools/search`,
      `${environments}/mach/${packages}`,
      `import sys; sys.path.append('${environments}/common/${packages}')`,
      '',
    ].join('\n'),
    [`mach/${packages}/psutil/__init__.py`]: '',
  });
  await writeTree(objDir, {
    '_tests/testing/mochitest/runtests.py': '',
    '_tests/testing/mochitest/tests/SimpleTest/SimpleTest.js': '',
    '_tests/testing/mochitest/websock.log': 'of an earlier run',
    '_tests/testing/mochitest/fireforge-tests-1.json': '[]',
    '_tests/modules/Module.sys.mjs': '',
    '_tests/xpcshell/xpcshell.toml': '',
    'dist/bin/components/httpd.sys.mjs': '',
    'dist/bin/elsewhere': 'not in the bundle',
    'dist/bin/helper.app/Contents/Info.plist': place,
    'dist/xpi-stage/mochijar/api.js': '',
    'dist/xpi-stage/webcompat/api.js': '',
    [`${contents}/Info.plist`]: place,
    [`${contents}/MacOS/helper.app/Contents/Info.plist`]: place,
    [`${contents}/MacOS/xpcshell`]: '',
    'mozinfo.json': JSON.stringify({ appname: 'firefox', topsrcdir: engineDir }),
  });
  await chmod(join(environments, 'common/bin/python3'), 0o755);
  const links: [string, string][] = [
    [`_tests/testing/mochitest/browser/${TEST_PATHS.browserA}`, TEST_PATHS.browserA],
    [`_tests/xpcshell/${TEST_PATHS.xpcshellX}`, TEST_PATHS.xpcshellX],
    [`_tests/xpcshell/${TEST_PATHS.xpcshellY}`, TEST_PATHS.xpcshellY],
    [`${contents}/Resources/front.js`, 'browser/base/content/browser.js'],
    [`${contents}/Resources/unbuilt`, 'nowhere'],
  ];
  for (const [path, source] of links) {
    await mkdir(dirname(join(objDir, path)), { recursive: true });
    await rm(join(objDir, path), { force: true });
    await symlink(join(engineDir, source), join(objDir, path));
  }
  await rm(join(objDir, 'dist/bin/xpcshell'), { force: true });
  await symlink(join(objDir, contents, 'MacOS/xpcshell'), join(objDir, 'dist/bin/xpcshell'));
  return join(environments, 'common');
}

/** The mutated run of a control under the plan the gate makes of it. */
export const plainRun = (): NonNullable<ControlResult['mutated']> =>
  ({ plan: { headed: false, repeat: 1, tests: [], dispatches: [] } }) as unknown as NonNullable<
    ControlResult['mutated']
  >;

/** What a run of a control gives, for a test of what is recorded and concluded from it. */
export const controlResult = (
  outcome: ControlOutcome,
  extra: Partial<ControlResult> = {}
): ControlResult => ({
  outcome,
  targets: ['x'],
  engine: 'engine-tree',
  red: [],
  unexpected: [],
  mutated: plainRun(),
  ...extra,
});
