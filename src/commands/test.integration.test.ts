// SPDX-License-Identifier: EUPL-1.2
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Workspace } from '../engine/workspace.js';
import { ExitCode } from '../kernel/errors.js';
import { hostPaths } from '../project/project.js';
import { type CliResult, runCli } from '../testing/cli.js';
import {
  makeEngineProject,
  makeSourceProject,
  seedPristine,
  useMachSandbox,
} from '../testing/engine.js';
import { readMachLog, scriptMach } from '../testing/firefox.js';
import {
  harnessScript,
  makeTestWorkspace,
  TEST_ENGINE_FILES,
  TEST_PATHS,
  writeScriptMutation,
} from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';

const dir = useTempDir();
useMachSandbox();
const { browserDir: FORK, browserA: A, browserB: B, browserSupport: HEAD } = TEST_PATHS;

/** Runs `fireforge` in the workspace's own project, whose engine/ is the workspace. */
const inProject = (ws: Workspace, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: ws.project.root, env: { FIREFORGE_HOME: join(dir(), 'home') } });
const verdictLine = (stdout: string): string => stdout.trimEnd().split('\n').at(-1) ?? '';

describe('fireforge test', () => {
  it('says in its help which way of dispatching mochitest files is the default', async () => {
    const help = (await runCli(['test', '--help'], { cwd: dir() })).stdout.replace(/\s+/g, ' ');
    expect(help).toContain(
      '--shard Give each mochitest file a browser of its own (default on, except --affected with multiple files where --no-shard is default; pass --shard to opt back in)'
    );
    expect(help).toContain('--no-shard Turn off --shard');
  });

  it('ends a green run with the verdict line and writes the results document', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const results = join(dir(), 'results.json');
    const kept = join(dir(), 'kept.log');
    const run = await inProject(ws, 'test', A, '--results', results, '--keep-log', kept);
    expect(run.exitCode).toBe(0);
    expect(verdictLine(run.stdout)).toMatch(
      /^FIREFORGE-VERDICT: PASS checks=3 unexpected=0 log=\S+output\.log results=\S+results\.json$/
    );
    const document = JSON.parse(await readFile(results, 'utf8')) as Record<string, unknown>;
    expect(document).toMatchObject({
      schemaVersion: 1,
      verdict: 'pass',
      summary: { files: 1, passed: 1, failed: 0, unfinished: 0, neverStarted: 0 },
    });
    expect(await readFile(kept, 'utf8')).toContain(`TEST_START: ${A}`);
  });

  it('spreads the files over --browsers, or the project`s test.browsers, and names the red chunk on the verdict line', async () => {
    const ws = await makeTestWorkspace(dir(), {
      test: { mochitestPorts: 'auto', browsers: 2 },
    });
    await scriptMach(ws.engineDir, 'mochitest', {
      harness: { together: 2, reds: { [B]: 'boom' } },
    });
    // The project's number splits the run: both harnesses are at work at once.
    const red = await inProject(ws, 'test', FORK);
    expect(red.exitCode).toBe(5);
    expect(verdictLine(red.stdout)).toMatch(
      /^FIREFORGE-VERDICT: FAIL reason=test-failures shards=1\/2 browsers=2 chunk=2 chunk-log=\S+chunk-2\.log log=\S+output\.log$/
    );
    expect(red.stdout).toContain(`chunk 2, ${B}`);
    // One browser asked for on the command line overrules it, and so does a window.
    await scriptMach(ws.engineDir, 'mochitest', {
      byArg: { [A]: harnessScript([A]), [B]: harnessScript([B]) },
    });
    const one = await inProject(ws, 'test', FORK, '--browsers', '1');
    expect(verdictLine(one.stdout)).toMatch(/^FIREFORGE-VERDICT: PASS shards=2\/2 log=/);
    const refused = await inProject(ws, 'test', FORK, '--browsers', '2', '--headed');
    expect(refused.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(refused.stderr).toContain('--browsers above 1 needs headless runs');
  });

  it('exits 5 on a red, and writes one JSON document under --json', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A], { [A]: 'boom' }));
    const red = await inProject(ws, 'test', A);
    expect(red.exitCode).toBe(5);
    expect(verdictLine(red.stdout)).toMatch(/^FIREFORGE-VERDICT: FAIL reason=test-failures /);
    const json = await inProject(ws, 'test', A, '--json');
    expect(json.exitCode).toBe(5);
    expect(JSON.parse(json.stdout)).toMatchObject({
      schemaVersion: 1,
      verdict: 'fail',
      pass: false,
      reason: 'test-failures',
    });
  });

  it('refuses before the harness with reason=preflight and the refusal on stdout', async () => {
    const ws = await makeTestWorkspace(dir());
    const run = await inProject(ws, 'test', HEAD);
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain('is a support file, not a test');
    expect(verdictLine(run.stdout)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=preflight note=not-a-test'
    );
    const usage = await inProject(ws, 'test', A, '--standalone', '--no-shard');
    expect(usage.exitCode).toBe(8);
    const lone = await inProject(ws, 'test', A, '--expect', 'x');
    expect(lone.exitCode).toBe(8);
    // Allowed labels belong to a control, and a control still names what it must redden.
    const allowAlone = await inProject(ws, 'test', A, '--allow', 'x');
    expect(allowAlone.exitCode).toBe(8);
    const noExpect = await inProject(ws, 'test', A, '--control', 'c.diff', '--allow', 'x');
    expect(noExpect.exitCode).toBe(8);
    for (const env of ['NOVALUE', '=x', 'FIREFORGE_TEST_RUN=1']) {
      const refused = await inProject(ws, 'test', A, '--env', env);
      expect(refused.exitCode).toBe(8);
      expect(verdictLine(refused.stdout)).toMatch(/^FIREFORGE-VERDICT: FAIL reason=preflight/);
    }
  });

  it('refuses a --profile-file outside the project before leasing anything', async () => {
    const ws = await makeTestWorkspace(dir());
    const run = await inProject(ws, 'test', A, '--profile-file', '../outside');
    expect(run.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(verdictLine(run.stdout)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=preflight note=invalid-argument'
    );
    expect(run.stdout).toContain('is not inside the project');
  });

  it('names a --setpref a manifest pins to another value on the verdict line, and still runs', async () => {
    const ws = await makeTestWorkspace(dir());
    const manifest = TEST_PATHS.browserDir;
    await writeTree(ws.engineDir, {
      [`${manifest}/browser.toml`]:
        '[DEFAULT]\nsupport-files = ["head.js"]\nprefs = ["media.cubeb.force_mock_context=true"]\n\n["browser_a.js"]\n\n["browser_b.js"]\nprefs = ["b.only=1"]\n',
    });
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A, TEST_PATHS.browserB]));
    const lost = await inProject(
      ws,
      'test',
      A,
      '--mach-arg',
      '--setpref=media.cubeb.force_mock_context=false'
    );
    expect(lost.exitCode).toBe(0);
    expect(verdictLine(lost.stdout)).toMatch(
      /^FIREFORGE-VERDICT: PASS .* pref-pinned=media\.cubeb\.force_mock_context$/
    );
    // A pin of the value given, and a pin another test's section holds, lose nothing.
    for (const given of ['media.cubeb.force_mock_context=true', 'b.only=2']) {
      const kept = await inProject(ws, 'test', A, '--mach-arg', `--setpref=${given}`);
      expect(kept.exitCode).toBe(0);
      expect(verdictLine(kept.stdout)).not.toContain('pref-pinned');
    }
    const section = await inProject(
      ws,
      'test',
      TEST_PATHS.browserB,
      '--mach-arg',
      '--setpref=b.only=2'
    );
    expect(verdictLine(section.stdout)).toMatch(/ pref-pinned=b\.only$/);
  });

  it('hands --env assignments to the harness', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const run = await inProject(ws, 'test', A, '--env', 'SUITE_SETTING=a=b');
    expect(run.exitCode).toBe(0);
    const calls = await readMachLog(ws.engineDir);
    expect(calls.at(-1)?.env['SUITE_SETTING']).toBe('a=b');
  });

  it('runs a negative control: caught exits 0 with control=caught', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const diff = join(dir(), 'control.diff');
    await writeScriptMutation(
      ws.engineDir,
      'mochitest',
      harnessScript([A], { [A]: 'the guard holds' }),
      diff
    );
    const run = await inProject(ws, 'test', A, '--control', diff, '--expect', 'the guard holds');
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain('Negative control caught');
    expect(verdictLine(run.stdout)).toMatch(/^FIREFORGE-VERDICT: PASS .*control=caught$/);
    const wrong = await inProject(ws, 'test', A, '--control', diff, '--expect', 'elsewhere');
    expect(wrong.exitCode).toBe(5);
    expect(verdictLine(wrong.stdout)).toMatch(
      /^FIREFORGE-VERDICT: FAIL reason=control-wrong-red .*control=wrong-red control-red=the%20guard%20holds$/
    );
    expect(wrong.stdout).toContain(
      'Negative control FAILED, red at the wrong assertions: expected "elsewhere"; the run was red at "the guard holds"'
    );
    expect(wrong.stdout).not.toContain('inconclusive');
    expect(wrong.stderr).toContain('control-wrong-red');
    expect(wrong.stderr).not.toContain('inconclusive');

    // A red an allowed label names is not held against the control; a label in both lists is refused.
    const allowed = await inProject(
      ws,
      ...['test', A, '--control', diff, '--expect', 'the guard holds'],
      ...['--allow', 'a later red', '--allow', 'another']
    );
    expect(allowed.exitCode).toBe(0);
    expect(verdictLine(allowed.stdout)).toMatch(/^FIREFORGE-VERDICT: PASS .*control=caught$/);
    const both = await inProject(
      ws,
      ...['test', A, '--control', diff, '--expect', 'the guard holds'],
      ...['--allow', 'the guard holds']
    );
    expect(both.exitCode).toBe(1);
    expect(both.stdout).toContain('A label is either expected or allowed, not both');
    expect(verdictLine(both.stdout)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=preflight note=negative-control'
    );
  });

  it('--expect-green: runs the tests under the diff alone, held when they stay green and control-not-held at a red, and records no control', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const BROWSER_JS = 'browser/base/content/browser.js';
    const ran = async (): Promise<number> =>
      (await readMachLog(ws.engineDir)).filter((call) => call.args[0] === 'mochitest').length;
    // An injection the tests stay green under.
    const injection = join(dir(), 'injection.diff');
    await writeFile(
      injection,
      [
        `--- a/${BROWSER_JS}`,
        `+++ b/${BROWSER_JS}`,
        '@@ -1 +1 @@',
        '-export const browserTitle = "baseline";',
        '+export const browserTitle = "delayed";',
        '',
      ].join('\n')
    );
    const before = await ran();
    const held = await inProject(ws, 'test', A, '--control', injection, '--expect-green');
    expect(held.exitCode).toBe(0);
    expect(held.stdout).toContain('The tests stayed green with the diff applied.');
    expect(verdictLine(held.stdout)).toMatch(
      /^FIREFORGE-VERDICT: PASS checks=3 unexpected=0 .*control=held control-restore-build=done$/
    );
    // One run, under the diff: the tests are not run without it, and the engine is put back.
    expect(await ran()).toBe(before + 1);
    expect(await readFile(join(ws.engineDir, BROWSER_JS), 'utf8')).toContain('"baseline"');

    const breaking = join(dir(), 'breaking.diff');
    await writeScriptMutation(
      ws.engineDir,
      'mochitest',
      harnessScript([A], { [A]: 'the guard holds' }),
      breaking
    );
    const red = await inProject(ws, 'test', A, '--control', breaking, '--expect-green');
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(verdictLine(red.stdout)).toMatch(
      /^FIREFORGE-VERDICT: FAIL reason=control-not-held .*control=not-held control-red=the%20guard%20holds$/
    );
    expect(red.stdout).toContain(
      `Not held: the tests went red with the diff applied, first at ${A}, "the guard holds".`
    );
    expect(red.stderr).toContain('control-not-held');
    // Neither run is in the control record, where a green one would read as a missed control.
    await expect(
      readFile(join(ws.project.root, '.fireforge', 'gate', 'controls.json'), 'utf8')
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // It is a control's other wanted outcome: it takes no label, and a control names one of the two.
    for (const args of [
      ['--control', injection, '--expect-green', '--expect', 'x'],
      ['--control', injection, '--expect-green', '--allow', 'x'],
      ['--control', injection],
      ['--expect-green'],
    ]) {
      expect((await inProject(ws, 'test', A, ...args)).exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    }
  }, 60_000);

  it('refuses a control whose diff does not fit, or whose test is missing, before the harness runs', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const calls = (await readMachLog(ws.engineDir)).length;
    const diff = join(dir(), 'control.diff');
    await writeFile(
      diff,
      [
        '--- b/browser/base/content/browser.js',
        '+++ a/browser/base/content/browser.js',
        '@@ -1 +1 @@',
        '-export const browserTitle = "something else";',
        '+export const browserTitle = "x";',
        '',
      ].join('\n')
    );
    const unfit = await inProject(ws, 'test', A, '--control', diff, '--expect', 'x');
    expect(unfit.exitCode).toBe(1);
    expect(unfit.stdout).toContain('The control does not apply to browser/base/content/browser.js');
    expect(verdictLine(unfit.stdout)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=preflight note=negative-control'
    );
    await writeFile(diff, (await readFile(diff, 'utf8')).replace('something else', 'baseline'));
    const missing = await inProject(
      ws,
      'test',
      'browser/base/content/test/fork/browser_none.js',
      '--control',
      diff,
      '--expect',
      'x'
    );
    expect(missing.stdout).toContain('Preflight refused:');
    expect(verdictLine(missing.stdout)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=preflight note=test-path-missing'
    );
    // Two functions of the test file in one label would be read as one label no red matches.
    await writeFile(
      join(ws.engineDir, A),
      'add_task(async function test_one() {});\nadd_task(async function test_two() {});\n'
    );
    const listed = await inProject(
      ws,
      ...['test', A, '--control', diff, '--expect', 'test_one; test_two']
    );
    expect(listed.stdout).toContain('lists 2 test functions (test_one, test_two)');
    expect(verdictLine(listed.stdout)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=preflight note=negative-control'
    );
    expect(await readMachLog(ws.engineDir)).toHaveLength(calls);
  });
});

describe('fireforge test in the project workspace', () => {
  const home = (): string => join(dir(), 'home');
  const cli = (project: { root: string }, ...args: string[]): Promise<CliResult> =>
    runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: home() } });
  const config = { config: { test: { mochitestPorts: 'auto' } } };
  const seed = (): Promise<string> =>
    seedPristine(hostPaths({ FIREFORGE_HOME: home() }), {
      ...TEST_ENGINE_FILES,
      '.mach-state/script-mochitest.json': JSON.stringify(harnessScript([A])),
    });

  it('patch mode: builds an unbuilt engine first, and refuses it under --no-build', async () => {
    await seed();
    const project = await makeEngineProject(dir(), config);
    expect((await cli(project, 'download')).exitCode).toBe(ExitCode.SUCCESS);
    const stale = await cli(project, 'test', A, '--no-build');
    expect(stale.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(verdictLine(stale.stdout)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=preflight note=build-stale'
    );

    const run = await cli(project, 'test', A);
    expect(run.exitCode).toBe(ExitCode.SUCCESS);
    expect(verdictLine(run.stdout)).toMatch(/^FIREFORGE-VERDICT: PASS checks=3 unexpected=0 /);
    const calls = await readMachLog(join(project.root, 'engine'));
    expect(calls.map((call) => call.args[0])).toEqual(['build', 'mochitest']);
    const pool = await cli(project, 'test', A, '--workspace', 'w1');
    expect(pool.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
  }, 60_000);

  it('refuses a checkout path before --build builds anything', async () => {
    await seed();
    const project = await makeEngineProject(dir(), config);
    expect((await cli(project, 'download')).exitCode).toBe(ExitCode.SUCCESS);
    const refused = await cli(project, 'test', `src/${A}`, '--build');
    expect(refused.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(verdictLine(refused.stdout)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=preflight note=test-path-missing'
    );
    expect(await readMachLog(join(project.root, 'engine'))).toEqual([]);
  }, 60_000);

  it('source mode: leases a workspace holding the checkout, builds it and tests there', async () => {
    await seed();
    const project = await makeSourceProject(dir(), {
      ...config,
      files: { 'src/browser/base/content/panel.mjs': 'export const panel = 1;\n' },
    });
    // Two paths in one argument are refused before a workspace is leased.
    const unsplit = await cli(project, 'test', `${A} ${TEST_PATHS.browserB}`);
    expect(unsplit.stdout).toContain('which the shell did not split');
    expect(verdictLine(unsplit.stdout)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=preflight note=test-path-missing'
    );
    expect(await readdir(join(home(), 'workspaces')).catch(() => [])).toEqual([]);
    const run = await cli(project, 'test', A, '--json');
    expect(run.exitCode).toBe(ExitCode.SUCCESS);
    expect(JSON.parse(run.stdout)).toMatchObject({ verdict: 'pass', summary: { passed: 1 } });
    const engine = join(home(), 'workspaces', 'w1', 'engine');
    expect(await readFile(join(engine, 'browser/base/content/panel.mjs'), 'utf8')).toContain(
      'panel = 1'
    );
    expect((await readMachLog(engine)).map((call) => call.args[0])).toEqual(['build', 'mochitest']);
    // The build is fresh for this checkout, so the next run builds nothing.
    expect((await cli(project, 'test', A, '--no-build')).exitCode).toBe(ExitCode.SUCCESS);
  }, 60_000);
});

describe('fireforge test --gtest', () => {
  const record = (action: string, fields: Record<string, unknown> = {}): unknown => ({
    action,
    ...fields,
  });
  const ran = (status: string, expected?: string): unknown[] => [
    record('suite_start'),
    record('test_start', { test: 'Layers.Clip' }),
    record('test_end', {
      test: 'Layers.Clip',
      status,
      ...(expected === undefined ? {} : { expected }),
    }),
    record('suite_end'),
  ];

  it('runs the cases a filter selects and ends with one verdict line and a record per test', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'gtest', { rawLog: ran('PASS') });
    const run = await inProject(ws, 'test', '--gtest', 'Layers.*', '--json');
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      verdict: 'pass',
      suite: 'gtest',
      filter: 'Layers.*',
      tests: [{ test: 'Layers.Clip', status: 'PASS', unexpected: false }],
    });
    const plain = await inProject(ws, 'test', '--gtest', 'Layers.*');
    expect(verdictLine(plain.stdout)).toMatch(
      /^FIREFORGE-VERDICT: PASS tests=1 unexpected=0 log=\S+output\.log$/
    );
    expect((await readMachLog(ws.engineDir)).map((call) => call.args[0])).toEqual([
      'build',
      'build',
      'gtest',
      'build',
      'gtest',
    ]);
  });

  it('exits 5 on a failed test', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'gtest', { rawLog: ran('FAIL', 'PASS'), exit: 1 });
    const red = await inProject(ws, 'test', '--gtest', 'Layers.*');
    expect(red.exitCode).toBe(5);
    expect(verdictLine(red.stdout)).toMatch(
      /^FIREFORGE-VERDICT: FAIL reason=test-failures tests=1 unexpected=1 /
    );
  });

  it('takes a filter or paths, not both, and refuses a bad filter before anything runs', async () => {
    const ws = await makeTestWorkspace(dir());
    const calls = (await readMachLog(ws.engineDir)).length;
    expect((await inProject(ws, 'test')).exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect((await inProject(ws, 'test', A, '--gtest', 'Layers.*')).exitCode).toBe(
      ExitCode.INVALID_ARGUMENT
    );
    expect((await inProject(ws, 'test', '--gtest', 'Layers.*', '--headed')).exitCode).toBe(
      ExitCode.INVALID_ARGUMENT
    );
    const refused = await inProject(ws, 'test', '--gtest', 'Layers.* Gfx.*');
    expect(refused.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(verdictLine(refused.stdout)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=preflight note=invalid-argument'
    );
    expect(await readMachLog(ws.engineDir)).toHaveLength(calls);
  });

  it('supports --control --check-only without leasing a workspace or calling mach', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const calls = (await readMachLog(ws.engineDir)).length;
    const diff = join(dir(), 'check-only.diff');
    await writeScriptMutation(
      ws.engineDir,
      'mochitest',
      harnessScript([A], { [A]: 'the guard holds' }),
      diff
    );
    const ok = await inProject(ws, 'test', '--control', diff, '--check-only');
    expect(ok.exitCode).toBe(0);
    expect(verdictLine(ok.stdout)).toBe('FIREFORGE-VERDICT: PASS note=check-only');
    const okJson = await inProject(ws, 'test', '--control', diff, '--check-only', '--json');
    expect(okJson.exitCode).toBe(0);
    expect(JSON.parse(okJson.stdout)).toMatchObject({
      schemaVersion: 1,
      verdict: 'pass',
      pass: true,
      checkOnly: true,
    });
    expect(await readMachLog(ws.engineDir)).toHaveLength(calls);

    // A broken diff is refused before any workspace or mach run.
    const broken = join(dir(), 'broken.diff');
    await writeFile(
      broken,
      'diff --git a/no/such/file.js b/no/such/file.js\n--- a/no/such/file.js\n+++ b/no/such/file.js\n@@ -1 +1 @@\n-old\n+new\n'
    );
    const bad = await inProject(ws, 'test', '--control', broken, '--check-only');
    expect(bad.exitCode).not.toBe(0);
    expect(verdictLine(bad.stdout)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=preflight note=negative-control'
    );

    // Combining --check-only with execution-only flags is rejected as invalid usage.
    const repeated = await inProject(
      ws,
      'test',
      '--control',
      diff,
      '--check-only',
      '--repeat',
      '2'
    );
    expect(repeated.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    const withGtest = await inProject(
      ws,
      'test',
      '--control',
      diff,
      '--check-only',
      '--gtest',
      'A.*'
    );
    expect(withGtest.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    const withMach = await inProject(
      ws,
      'test',
      '--control',
      diff,
      '--check-only',
      '--mach-arg',
      '--timeout=30'
    );
    expect(withMach.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(await readMachLog(ws.engineDir)).toHaveLength(calls);
  });

  it('refuses --control --check-only when the checkout engine cannot be read', async () => {
    const project = await makeEngineProject(dir(), {}, 'no-engine');
    const diff = join(project.root, 'c.diff');
    await writeFile(
      diff,
      'diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-a\n+b\n'
    );
    const res = await runCli(['test', '--control', diff, '--check-only'], {
      cwd: project.root,
      env: { FIREFORGE_HOME: join(dir(), 'home') },
    });
    expect(res.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(verdictLine(res.stdout)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=preflight note=negative-control'
    );
  });
});
