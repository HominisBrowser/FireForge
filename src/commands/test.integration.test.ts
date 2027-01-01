// SPDX-License-Identifier: EUPL-1.2
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { workspaceLockPath } from '../engine/pool.js';
import type { Workspace } from '../engine/workspace.js';
import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { acquireLock } from '../kernel/lock.js';
import { isProcessAlive } from '../kernel/process/identity.js';
import { saveDispatchDurations } from '../test/durations.js';
import { cliJson as json, type CliResult, runCli, startCli } from '../testing/cli.js';
import { makeEngineProject, makeSourceProject, seedPristine } from '../testing/engine.js';
import { readMachLog, scriptMach } from '../testing/firefox.js';
import { useGateHost, verdict } from '../testing/gate.js';
import { commitAll } from '../testing/git.js';
import {
  harnessScript,
  makeTestWorkspace,
  nativeScript,
  TEST_ENGINE_FILES,
  TEST_PATHS,
  writeScriptMutation,
} from '../testing/harness.js';
import { writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';

const { dir, host, cli } = useGateHost();
const { browserDir: FORK, browserA: A, browserB: B, browserSupport: HEAD } = TEST_PATHS;

/** Runs `fireforge` in the workspace's own project, whose engine/ is the workspace. */
const inProject = (ws: Workspace, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: ws.project.root, env: { FIREFORGE_HOME: host().root } });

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
    expect(verdict(run)).toMatch(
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

  it('says that it could not write the results document: a red keeps its verdict, a green run fails', async () => {
    const ws = await makeTestWorkspace(dir());
    // Below a file no directory can be made.
    const file = join(dir(), 'a-file');
    await writeFile(file, '');
    const results = join(file, 'results.json');
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A], { [A]: 'boom' }));
    const red = await inProject(ws, 'test', A, '--results', results);
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(red.stdout).toContain(`${A}: FAIL (expected PASS) boom`);
    expect(verdict(red)).toMatch(
      /^FIREFORGE-VERDICT: FAIL reason=test-failures checks=3 unexpected=1 log=\S+output\.log$/
    );
    expect(red.stderr).toContain(`The results document could not be written to ${results}`);

    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const green = await inProject(ws, 'test', A, '--results', results);
    expect(green.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(verdict(green)).toMatch(
      /^FIREFORGE-VERDICT: FAIL reason=results-unwritable checks=3 unexpected=0 log=\S+output\.log$/
    );
    expect(green.stderr).toContain(`The results document could not be written to ${results}`);
  });

  it('hands the files to --browsers by how long each took before, the longest first', async () => {
    const names = ['a', 'b', 'c', 'd'].map((name) => `browser_${name}.js`);
    const files = names.map((name) => `${FORK}/${name}`);
    const slow = files.at(-1) ?? '';
    const ws = await makeTestWorkspace(
      dir(),
      {},
      {
        ...Object.fromEntries(files.map((file) => [file, ''])),
        [`${FORK}/browser.toml`]: names.map((name) => `["${name}"]\n`).join('\n'),
      }
    );
    await scriptMach(ws.engineDir, 'mochitest', {
      byArg: Object.fromEntries(files.map((file) => [file, harnessScript([file])])),
    });
    await saveDispatchDurations(ws.project, [
      {
        files: files.map((test) => ({ test, durationMs: test === slow ? 60_000 : 1_000 })),
      },
    ]);
    const run = await inProject(ws, 'test', FORK, '--browsers', '2', '--json');
    expect(run.exitCode).toBe(0);
    const { chunks } = JSON.parse(run.stdout) as { chunks: { tests: number }[] };
    expect(chunks.map((chunk) => chunk.tests)).toEqual([1, 1, 1, 1]);
    const first = (await readMachLog(ws.engineDir)).filter(({ args }) => args[0] === 'mochitest');
    expect(first.slice(0, 2).some(({ args }) => args.includes(slow))).toBe(true);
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
    expect(verdict(red)).toMatch(
      /^FIREFORGE-VERDICT: FAIL reason=test-failures shards=1\/2 browsers=2 chunk=2 chunk-log=\S+chunk-2\.log log=\S+output\.log$/
    );
    expect(red.stdout).toContain(`chunk 2, ${B}`);
    // One browser asked for on the command line overrules it, and so does a window.
    await scriptMach(ws.engineDir, 'mochitest', {
      byArg: { [A]: harnessScript([A]), [B]: harnessScript([B]) },
    });
    const one = await inProject(ws, 'test', FORK, '--browsers', '1');
    expect(verdict(one)).toMatch(/^FIREFORGE-VERDICT: PASS shards=2\/2 log=/);
    const refused = await inProject(ws, 'test', FORK, '--browsers', '2', '--headed');
    expect(refused.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(refused.stderr).toContain('--browsers above 1 needs headless runs');
  });

  it('exits 5 on a red, and writes one JSON document under --json', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A], { [A]: 'boom' }));
    const red = await inProject(ws, 'test', A);
    expect(red.exitCode).toBe(5);
    expect(verdict(red)).toMatch(/^FIREFORGE-VERDICT: FAIL reason=test-failures /);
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
    expect(verdict(run)).toBe('FIREFORGE-VERDICT: FAIL reason=preflight note=not-a-test');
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
      expect(verdict(refused)).toMatch(/^FIREFORGE-VERDICT: FAIL reason=preflight/);
    }
  });

  it('refuses a --profile-file outside the project before leasing anything', async () => {
    const ws = await makeTestWorkspace(dir());
    const run = await inProject(ws, 'test', A, '--profile-file', '../outside');
    expect(run.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(verdict(run)).toBe('FIREFORGE-VERDICT: FAIL reason=preflight note=invalid-argument');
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
    expect(verdict(lost)).toMatch(
      /^FIREFORGE-VERDICT: PASS .* pref-pinned=media\.cubeb\.force_mock_context$/
    );
    // A pin of the value given, and a pin another test's section holds, lose nothing.
    for (const given of ['media.cubeb.force_mock_context=true', 'b.only=2']) {
      const kept = await inProject(ws, 'test', A, '--mach-arg', `--setpref=${given}`);
      expect(kept.exitCode).toBe(0);
      expect(verdict(kept)).not.toContain('pref-pinned');
    }
    const section = await inProject(
      ws,
      'test',
      TEST_PATHS.browserB,
      '--mach-arg',
      '--setpref=b.only=2'
    );
    expect(verdict(section)).toMatch(/ pref-pinned=b\.only$/);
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
    expect(verdict(run)).toMatch(/^FIREFORGE-VERDICT: PASS .*control=caught$/);
    const wrong = await inProject(ws, 'test', A, '--control', diff, '--expect', 'elsewhere');
    expect(wrong.exitCode).toBe(5);
    expect(verdict(wrong)).toMatch(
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
    expect(verdict(allowed)).toMatch(/^FIREFORGE-VERDICT: PASS .*control=caught$/);
    const both = await inProject(
      ws,
      ...['test', A, '--control', diff, '--expect', 'the guard holds'],
      ...['--allow', 'the guard holds']
    );
    expect(both.exitCode).toBe(1);
    expect(both.stdout).toContain('A label is either expected or allowed, not both');
    expect(verdict(both)).toBe('FIREFORGE-VERDICT: FAIL reason=preflight note=negative-control');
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
    expect(verdict(held)).toMatch(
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
    expect(verdict(red)).toMatch(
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
  });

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
    expect(verdict(unfit)).toBe('FIREFORGE-VERDICT: FAIL reason=preflight note=negative-control');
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
    expect(verdict(missing)).toBe(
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
    expect(verdict(listed)).toBe('FIREFORGE-VERDICT: FAIL reason=preflight note=negative-control');
    expect(await readMachLog(ws.engineDir)).toHaveLength(calls);
  });
});

describe('fireforge test --red', () => {
  /** The run directory a red run names in the command that runs its red files again. */
  const named = (run: CliResult): string => {
    const dir = /^Run the red files again with: fireforge test --red '(.+)'$/m.exec(
      run.stdout
    )?.[1];
    expect(dir, run.stdout).toBeDefined();
    return dir ?? '';
  };
  /** The test files of each browser harness call since `from`, and whether it was headless. */
  const browsers = async (
    ws: Workspace,
    from: number
  ): Promise<{ files: string[]; headless: boolean }[]> =>
    (await readMachLog(ws.engineDir))
      .filter((call) => call.args[0] === 'mochitest')
      .slice(from)
      .map((call) => ({
        files: call.args.filter((arg) => arg.endsWith('.js')),
        headless: call.args.includes('--headless'),
      }));

  it('runs only the red files of a run, and says that its pass covers no more', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', {
      byArg: { [A]: harnessScript([A]), [B]: harnessScript([B], { [B]: 'boom' }) },
    });
    const red = await inProject(ws, 'test', FORK);
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    const run = named(red);

    // Still red: the same file, and the new run names its own directory.
    const again = await inProject(ws, 'test', '--red', run);
    expect(again.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(verdict(again)).toMatch(/^FIREFORGE-VERDICT: FAIL reason=test-failures .* only-red=1$/);
    expect(named(again)).not.toBe(run);
    expect(await browsers(ws, 2)).toEqual([{ files: [B], headless: true }]);

    await scriptMach(ws.engineDir, 'mochitest', harnessScript([B]));
    const green = await inProject(ws, 'test', '--red', join(named(again), 'results.json'));
    expect(green.exitCode).toBe(0);
    expect(verdict(green)).toMatch(/^FIREFORGE-VERDICT: PASS checks=3 unexpected=0 .* only-red=1$/);
    expect(green.stdout).toContain('This covers only 1 red file(s) of ');
    expect(green.stdout).not.toContain('Run the red files again');
    const document = json(await inProject(ws, 'test', '--red', run, '--json'));
    expect(document).toMatchObject({
      verdict: 'pass',
      tests: [{ path: B }],
      red: { from: join(run, 'results.json'), files: [B], gone: [], besides: [] },
    });
  });

  it('takes the files of a run that did not end, and those it never started', async () => {
    const ws = await makeTestWorkspace(dir());
    // The browser says that a suite started and no more, so neither file has an end.
    const silent = harnessScript([A, B]);
    await scriptMach(ws.engineDir, 'mochitest', {
      ...silent,
      rawLog: (silent.rawLog ?? []).slice(0, 1),
    });
    const red = await inProject(ws, 'test', FORK, '--no-shard');
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A, B]));
    const green = await inProject(ws, 'test', '--red', named(red));
    expect(verdict(green)).toMatch(/^FIREFORGE-VERDICT: PASS .* only-red=2$/);
  });

  it('runs them in a window and in browsers as the run had them, unless asked otherwise', async () => {
    const ws = await makeTestWorkspace(dir());
    const both = harnessScript([A, B], { [A]: 'boom', [B]: 'boom' });
    await scriptMach(ws.engineDir, 'mochitest', both);
    const red = await inProject(ws, 'test', FORK, '--headed', '--no-shard');
    const run = named(red);
    await inProject(ws, 'test', '--red', run);
    expect(await browsers(ws, 1)).toEqual([{ files: [A, B], headless: false }]);
    await inProject(ws, 'test', '--red', run, '--shard');
    expect((await browsers(ws, 2)).map((call) => call.files.length)).toEqual([1, 1]);
  });

  it('names a red file that is no test any more, and refuses when none is', async () => {
    const ws = await makeTestWorkspace(dir());
    const both = harnessScript([A, B], { [A]: 'boom', [B]: 'boom' });
    await scriptMach(ws.engineDir, 'mochitest', both);
    const run = named(await inProject(ws, 'test', FORK, '--no-shard'));
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    await writeTree(ws.engineDir, { [`${FORK}/browser.toml`]: '["browser_a.js"]\n' });
    await rm(join(ws.engineDir, B));
    const one = await inProject(ws, 'test', '--red', run);
    expect(one.exitCode).toBe(0);
    expect(one.stdout).toContain(`Not run, since they are no tests of the source any more: ${B}`);
    expect(verdict(one)).toMatch(/^FIREFORGE-VERDICT: PASS .* only-red=1 red-gone=1$/);
    await writeTree(ws.engineDir, { [`${FORK}/browser.toml`]: '' });
    const none = await inProject(ws, 'test', '--red', run);
    expect(none.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(verdict(none)).toBe('FIREFORGE-VERDICT: FAIL reason=preflight note=no-tests');
  });

  it('counts no red file that this run skipped', async () => {
    const ws = await makeTestWorkspace(dir());
    const both = harnessScript([A, B], { [A]: 'boom', [B]: 'boom' });
    await scriptMach(ws.engineDir, 'mochitest', both);
    const run = named(await inProject(ws, 'test', FORK));
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    await writeTree(ws.engineDir, {
      [`${FORK}/browser.toml`]: '["browser_a.js"]\n["browser_b.js"]\nskip-if = ["headless"]\n',
    });
    const one = await inProject(ws, 'test', '--red', run);
    expect(verdict(one)).toMatch(/^FIREFORGE-VERDICT: PASS .*skipped=1 .*only-red=1$/);
    expect(one.stdout).toContain(`Skipped by this run: ${B}`);
  });

  it('refuses a second selection, a run that passed and a directory without a document', async () => {
    const ws = await makeTestWorkspace(dir());
    for (const other of [
      [A],
      ['--affected'],
      ['--unstarted', 'list'],
      ['--gtest', 'A.*'],
      ['--control', 'c.diff', '--expect', 'x'],
    ]) {
      const refused = await inProject(ws, 'test', '--red', 'run', ...other);
      expect(refused.exitCode, other.join(' ')).toBe(ExitCode.INVALID_ARGUMENT);
      expect(refused.stderr).toContain('--red');
    }
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const results = join(dir(), 'results.json');
    await inProject(ws, 'test', A, '--results', results);
    for (const [path, message] of [
      [results, 'passed: it has no red file'],
      [join(dir(), 'nowhere'), 'No results document found'],
    ] as const) {
      const refused = await inProject(ws, 'test', '--red', path);
      expect(refused.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
      expect(refused.stdout).toContain(message);
    }
    expect(await browsers(ws, 1)).toEqual([]);
  });
});

describe('fireforge test in the project workspace', () => {
  const config = { config: { test: { mochitestPorts: 'auto' } } };
  const seed = (files: Record<string, string> = {}): Promise<string> =>
    seedPristine(host(), {
      ...TEST_ENGINE_FILES,
      '.mach-state/script-mochitest.json': JSON.stringify(harnessScript([A])),
      ...files,
    });

  it('patch mode: builds an unbuilt engine first, and refuses it under --no-build', async () => {
    await seed();
    const project = await makeEngineProject(dir(), config);
    expect((await cli(project, 'download')).exitCode).toBe(ExitCode.SUCCESS);
    const stale = await cli(project, 'test', A, '--no-build');
    expect(stale.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(verdict(stale)).toBe('FIREFORGE-VERDICT: FAIL reason=preflight note=build-stale');

    const run = await cli(project, 'test', A);
    expect(run.exitCode).toBe(ExitCode.SUCCESS);
    expect(verdict(run)).toMatch(/^FIREFORGE-VERDICT: PASS checks=3 unexpected=0 /);
    const calls = await readMachLog(join(project.root, 'engine'));
    expect(calls.map((call) => call.args[0])).toEqual(['build', 'mochitest']);
    const pool = await cli(project, 'test', A, '--workspace', 'w1');
    expect(pool.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
  });

  it('refuses a checkout path before --build builds anything', async () => {
    await seed();
    const project = await makeEngineProject(dir(), config);
    expect((await cli(project, 'download')).exitCode).toBe(ExitCode.SUCCESS);
    const refused = await cli(project, 'test', `src/${A}`, '--build');
    expect(refused.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(verdict(refused)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=preflight note=test-path-missing'
    );
    expect(await readMachLog(join(project.root, 'engine'))).toEqual([]);
  });

  it('source mode: leases a workspace holding the checkout, builds it and tests there', async () => {
    await seed();
    const project = await makeSourceProject(dir(), {
      ...config,
      files: { 'src/browser/base/content/panel.mjs': 'export const panel = 1;\n' },
    });
    // Two paths in one argument are refused before a workspace is leased.
    const unsplit = await cli(project, 'test', `${A} ${TEST_PATHS.browserB}`);
    expect(unsplit.stdout).toContain('which the shell did not split');
    expect(verdict(unsplit)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=preflight note=test-path-missing'
    );
    expect(await readdir(join(host().workspaces)).catch(() => [])).toEqual([]);
    const run = await cli(project, 'test', A, '--json');
    expect(run.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(run)).toMatchObject({ verdict: 'pass', summary: { passed: 1 } });
    const engine = join(host().workspaces, 'w1', 'engine');
    expect(await readFile(join(engine, 'browser/base/content/panel.mjs'), 'utf8')).toContain(
      'panel = 1'
    );
    expect((await readMachLog(engine)).map((call) => call.args[0])).toEqual(['build', 'mochitest']);
    // The build is fresh for this checkout, so the next run builds nothing.
    expect((await cli(project, 'test', A, '--no-build')).exitCode).toBe(ExitCode.SUCCESS);
  });

  it.each([
    ['a source it tests', 'src/browser/base/content/panel.mjs', ExitCode.INCONCLUSIVE],
    ['nothing a workspace takes', 'docs/notes.md', ExitCode.SUCCESS],
  ])(
    'source mode: held behind another command while %s is edited',
    async (_what, path, exit) => {
      await seed();
      const project = await makeSourceProject(dir(), {
        ...config,
        files: { 'src/browser/base/content/panel.mjs': 'export const panel = 1;\n' },
      });
      expect((await cli(project, 'build')).exitCode).toBe(ExitCode.SUCCESS);
      await writeTree(host().root, { 'host.json': '{ "maxWorkspaces": 1 }' });
      const engine = join(host().workspaces, 'w1', 'engine');
      const lease = await acquireLock(workspaceLockPath(host(), 'w1'));
      const held = startCli(['test', A], {
        cwd: project.root,
        env: { FIREFORGE_HOME: host().root },
      });
      try {
        await waitUntil(async () => {
          const listed = json(await cli(project, 'workspace', 'list', '--json'));
          return (listed['waiters'] as unknown[]).length > 0;
        }, 'the test to wait');
        await writeTree(project.root, { [path]: 'export const panel = 2;\n' });
      } finally {
        await lease.release();
      }
      const run = await held.result;
      expect(run.exitCode, run.stderr).toBe(exit);
      const calls = (await readMachLog(engine)).map((call) => call.args[0]);
      if (exit === ExitCode.SUCCESS) {
        expect(calls).toContain('mochitest');
        return;
      }
      expect(run.stdout).toContain(`no test ran: ${path}`);
      expect(verdict(run)).toContain('note=checkout-moved');
      expect(calls).not.toContain('mochitest');
      expect(await readFile(join(engine, 'browser/base/content/panel.mjs'), 'utf8')).toContain(
        '= 1'
      );
    },
    120_000
  );

  // A process killed outright is a POSIX signal; Windows ends a process another way, which this does not model.
  it.skipIf(process.platform === 'win32').each([
    ['source', makeSourceProject],
    ['patch', makeEngineProject],
  ])(
    '%s mode: a build ends what the harness of a killed test left running, before it builds',
    async (_mode, make) => {
      const go = join(dir(), 'harness-go');
      const pidFile = join(dir(), 'server.pid');
      const serve =
        'require("node:fs").writeFileSync(process.argv[1], String(process.pid));' +
        'setInterval(() => {}, 1000);';
      await seed({
        '.mach-state/script-mochitest.json': JSON.stringify({
          ...harnessScript([A]),
          helper: [process.execPath, '-e', serve, pidFile],
          waitFor: go,
        }),
      });
      const project = await make(dir(), config);
      if (project.mode === 'patches') await cli(project, 'download');
      const child = startCli(['test', A], {
        cwd: project.root,
        env: { FIREFORGE_HOME: host().root },
      });
      try {
        await waitUntil(() => exists(pidFile), 'the killed test to start its harness');
        child.kill('SIGKILL');
        await child.result;
        await writeFile(go, '');
        const build = await cli(project, 'build', '--ui', '--wait-lock', '60');
        expect(build.exitCode).toBe(ExitCode.SUCCESS);
        expect(build.stderr).toContain('an earlier test run of this workspace left behind');
        expect(isProcessAlive(Number(await readFile(pidFile, 'utf8')))).toBe(false);
      } finally {
        child.kill('SIGKILL');
        await writeFile(go, '');
        const left = Number(await readFile(pidFile, 'utf8').catch(() => '0'));
        if (left > 0 && isProcessAlive(left)) process.kill(left, 'SIGKILL');
      }
    },
    180_000
  );

  it('source mode: says so when a file of nobody came into the engine while the run built', async () => {
    const notes = join(host().workspaces, 'w1', 'engine', 'browser/notes.md');
    await seed({
      '.mach-state/script-build.json': JSON.stringify({ writes: { [notes]: 'words\n' } }),
    });
    const project = await makeSourceProject(dir(), config);
    const run = await cli(project, 'test', A);
    expect(run.exitCode).toBe(ExitCode.SUCCESS);
    expect(verdict(run)).toMatch(/^FIREFORGE-VERDICT: PASS .*\bforeign-files=1\b/);
    expect(run.stderr).toContain(
      'not as the checkout and its components left them: browser/notes.md'
    );
  });

  it('source mode: runs in an engine with files of nobody, says so, and records nothing for a commit', async () => {
    await seed();
    const scratch = join(dir(), 'scratch');
    await writeTree(scratch, {
      '.mach-state/script-mochitest.json': JSON.stringify(harnessScript([A])),
    });
    const diff = join(dir(), 'guard.diff');
    await writeScriptMutation(scratch, 'mochitest', harnessScript([A], { [A]: 'x' }), diff);
    const project = await makeSourceProject(dir(), config);
    expect((await cli(project, 'test', A)).exitCode).toBe(ExitCode.SUCCESS);
    const engine = join(host().workspaces, 'w1', 'engine');
    const mochitests = async (): Promise<number> =>
      (await readMachLog(engine)).filter((call) => call.args[0] === 'mochitest').length;
    // What git ignores in the engine is nobody's concern.
    await writeTree(engine, { 'obj-fireforge/notes.txt': 'generated\n' });
    expect(verdict(await cli(project, 'test', A))).not.toContain('foreign-files');

    await writeTree(engine, {
      'browser/base/content/experiment.mjs': 'export const tried = 1;\n',
      'browser/base/content/browser.js': 'export const browserTitle = "tried";\n',
    });
    const run = await cli(project, 'test', A);
    expect(run.exitCode).toBe(ExitCode.SUCCESS);
    expect(verdict(run)).toMatch(/^FIREFORGE-VERDICT: PASS .*\bforeign-files=2\b/);
    expect(run.stderr).toContain(
      '2 file(s) in the engine of workspace "w1" are not as the checkout and its components left them: browser/base/content/browser.js, browser/base/content/experiment.mjs'
    );

    // The pass was not recorded, so a control runs its tests without the mutation itself, and proves nothing.
    const before = await mochitests();
    const control = await cli(project, 'test', A, '--control', diff, '--expect', 'x');
    expect(control.exitCode).toBe(ExitCode.SUCCESS);
    expect(await mochitests()).toBe(before + 2);
    const recorded = JSON.parse(
      await readFile(join(project.root, '.fireforge', 'gate', 'controls.json'), 'utf8')
    ) as { runs: { against: { tree?: string } }[] };
    expect(recorded.runs).toHaveLength(1);
    expect(recorded.runs[0]?.against.tree).toBeUndefined();
  });

  it('source mode: a control whose build changed the engine it looked at is no proof', async () => {
    await seed();
    const scratch = join(dir(), 'scratch');
    await writeTree(scratch, {
      '.mach-state/script-mochitest.json': JSON.stringify(harnessScript([A])),
    });
    const diff = join(dir(), 'guard.diff');
    await writeScriptMutation(scratch, 'mochitest', harnessScript([A], { [A]: 'x' }), diff);
    const project = await makeSourceProject(dir(), config);
    expect((await cli(project, 'test', A)).exitCode).toBe(ExitCode.SUCCESS);
    const engine = join(host().workspaces, 'w1', 'engine');
    // Another test file: the build is not behind it, but the engine is another one.
    const writes = { [join(engine, B)]: '// written by mach\n' };
    await writeTree(project.root, {
      'src/.mach-state/script-build.json': JSON.stringify({ writes }),
      'src/browser/base/content/browser.js': 'export const browserTitle = "next";\n',
    });
    await commitAll(project.root, 'a build that writes into the engine');
    const control = await cli(project, 'test', A, '--control', diff, '--expect', 'x');
    expect(control.exitCode).toBe(ExitCode.SUCCESS);
    expect(verdict(control)).toMatch(/^FIREFORGE-VERDICT: PASS .*\bforeign-files=1\b/);
    expect(control.stderr).toContain(`not as the checkout and its components left them: ${B}`);
    const recorded = JSON.parse(
      await readFile(join(project.root, '.fireforge', 'gate', 'controls.json'), 'utf8')
    ) as { runs: { outcome: string; against: { tree?: string } }[] };
    expect(recorded.runs).toMatchObject([{ outcome: 'caught' }]);
    expect(recorded.runs[0]?.against.tree).toBeUndefined();
  });
});

describe('fireforge test --gtest', () => {
  it('runs the cases a filter selects and ends with one verdict line and a record per test', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'gtest', nativeScript(false));
    const run = await inProject(ws, 'test', '--gtest', 'Layers.*', '--json');
    expect(run.exitCode).toBe(0);
    expect(json(run)).toMatchObject({
      verdict: 'pass',
      suite: 'gtest',
      filter: 'Layers.*',
      tests: [{ test: 'Layers.Clip', status: 'PASS', unexpected: false }],
    });
    const plain = await inProject(ws, 'test', '--gtest', 'Layers.*');
    expect(verdict(plain)).toMatch(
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
    await scriptMach(ws.engineDir, 'gtest', nativeScript(true));
    const red = await inProject(ws, 'test', '--gtest', 'Layers.*');
    expect(red.exitCode).toBe(5);
    expect(verdict(red)).toMatch(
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
    expect(verdict(refused)).toBe('FIREFORGE-VERDICT: FAIL reason=preflight note=invalid-argument');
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
    expect(verdict(ok)).toBe('FIREFORGE-VERDICT: PASS note=check-only');
    const results = join(dir(), 'results.json');
    const written = await inProject(
      ws,
      'test',
      '--control',
      diff,
      '--check-only',
      '--results',
      results
    );
    expect(verdict(written)).toBe(`FIREFORGE-VERDICT: PASS note=check-only results=${results}`);
    const okJson = await inProject(ws, 'test', '--control', diff, '--check-only', '--json');
    expect(okJson.exitCode).toBe(0);
    expect(json(okJson)).toMatchObject({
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
    expect(verdict(bad)).toBe('FIREFORGE-VERDICT: FAIL reason=preflight note=negative-control');

    // Combining --check-only with execution-only flags is rejected as invalid usage.
    const repeated = await inProject(
      ws,
      'test',
      '--control',
      diff,
      '--check-only',
      '--repeat',
      '1'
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
    expect(verdict(res)).toBe('FIREFORGE-VERDICT: FAIL reason=preflight note=negative-control');
  });
});
