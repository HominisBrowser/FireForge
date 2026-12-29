// SPDX-License-Identifier: EUPL-1.2
/**
 * Whole gtest runs in a synthetic workspace whose stand-in `mach` plays the
 * gtest process: it prints scripted output and writes the structured log
 * where `MOZ_GTEST_LOG_PATH` says.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { holdBrowserSlot, readHostLocks } from '../engine/hostLocks.js';
import { captureWorktree } from '../git/capture.js';
import { acquireLock } from '../kernel/lock.js';
import { useMachSandbox } from '../testing/engine.js';
import { type MachScript, readMachLog, scriptMach } from '../testing/firefox.js';
import {
  calls,
  gtestScript,
  makeTestWorkspace,
  record,
  writeScriptMutation,
} from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { gtestControlReport, gtestReport, planGtest, runGtest, runGtestControl } from './gtest.js';

const dir = useTempDir();
useMachSandbox();

describe('planGtest', () => {
  it('joins filters, keeps one that excludes tests, and reads the deadline', () => {
    expect(planGtest({ filters: ['Layers.*', 'Gfx.Clip'] })).toMatchObject({
      filter: 'Layers.*:Gfx.Clip',
      repeat: 1,
      timeoutMs: 20 * 60_000,
    });
    expect(planGtest({ filters: ['Layers.*-Layers.Slow*'], repeat: 3 })).toMatchObject({
      filter: 'Layers.*-Layers.Slow*',
      repeat: 3,
    });
    expect(planGtest({ filters: ['-Layers.Slow*'] }).filter).toBe('*-Layers.Slow*');
    expect(planGtest({ filters: ['A.*'], machArgs: ['--timeout=90'] }).timeoutMs).toBe(90_000);
  });

  it('refuses what googletest or the run would not take as given', () => {
    expect(() => planGtest({ filters: [] })).toThrow(/at least one filter/);
    expect(() => planGtest({ filters: ['Layers.* Gfx.*'] })).toThrow(/not a gtest filter/);
    expect(() => planGtest({ filters: ['A.*-A.B', 'C.*'] })).toThrow(/cannot be combined/);
    expect(() => planGtest({ filters: ['A.*'], machArgs: ['--setpref=a=b'] })).toThrow(
      /not accepted for gtest/
    );
    expect(() => planGtest({ filters: ['A.*'], env: { GTEST_FILTER: 'B.*' } })).toThrow(
      /set by the gtest run itself/
    );
  });
});

describe('runGtest', () => {
  it('takes one of the host`s browser slots for its process, and starts none while every slot is taken', async () => {
    const ws = await makeTestWorkspace(dir());
    await writeTree(ws.project.host.root, { 'host.json': JSON.stringify({ browserSlots: 1 }) });
    await scriptMach(ws.engineDir, 'gtest', gtestScript(['Layers.Clip']));
    const taken = await holdBrowserSlot(ws.project.host, { waitMs: 0 });
    await expect(runGtest(ws, { filters: ['Layers.*'] }, { waitMs: 0 })).rejects.toMatchObject({
      code: 'lock-timeout',
      message: expect.stringContaining('the browser slots lock') as string,
    });
    expect(await calls(ws, 'gtest')).toEqual([]);
    await taken.release();
    expect(await runGtest(ws, { filters: ['Layers.*'] }, { waitMs: 0 })).toMatchObject({
      pass: true,
    });
    expect(await calls(ws, 'gtest')).toHaveLength(1);
  });

  it('builds the gtest variant, runs the filter in one process and judges each test', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'gtest', gtestScript(['Layers.Clip', 'Layers.Radius']));
    const result = await runGtest(ws, { filters: ['Layers.*'], env: { GFX_TEST: '1' } });
    expect(result).toMatchObject({ pass: true, reaped: 0 });
    expect(result.runs).toMatchObject([{ run: 1, exitCode: 0, source: 'log', verdict: {} }]);
    expect((await calls(ws, 'build')).at(-1)).toEqual(['build', 'recurse_gtest']);
    expect(await calls(ws, 'gtest')).toEqual([
      ['gtest', '--combine-suites', '--jobs=1', 'Layers.*'],
    ]);
    const env = (await readMachLog(ws.engineDir)).at(-1)?.env ?? {};
    expect(env['MOZ_GTEST_LOG_PATH']).toMatch(/run1\.gtest\.jsonl$/);
    expect(await readFile(result.log, 'utf8')).toContain('$ mach gtest');
    const report = gtestReport(result, { results: '/r.json' });
    expect(report).toMatchObject({ pass: true });
    expect(report.failure).toBeUndefined();
    expect(report.fields).toMatchObject({ tests: 2, unexpected: 0, results: '/r.json' });
    expect(report.lines).toEqual(['PASS tests=2 unexpected=0  gtest Layers.*']);
    expect(report.document).toMatchObject({
      verdict: 'pass',
      pass: true,
      suite: 'gtest',
      filter: 'Layers.*',
      summary: { tests: 2, passed: 2, failed: 0, skipped: 0, unfinished: 0 },
    });
  });

  it('reports a failed test with its message and where it is', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(
      ws.engineDir,
      'gtest',
      gtestScript(['Layers.Clip', 'Layers.Radius'], ['Layers.Radius'])
    );
    const kept = join(dir(), 'kept.log');
    const result = await runGtest(ws, { filters: ['Layers.*'] }, { keepLog: kept });
    expect(result).toMatchObject({ pass: false, reason: 'test-failures' });
    const report = gtestReport(result);
    expect(report.fields).toMatchObject({ reason: 'test-failures', tests: 2, unexpected: 1 });
    expect(report.failure).toMatchObject({ code: 'test-failure', exitCode: 5 });
    expect(report.lines).toContain(
      '  Layers.Radius: FAIL Value of: radius (gfx/tests/gtest/TestLayers.cpp:42)'
    );
    expect(report.document['tests']).toMatchObject([
      { test: 'Layers.Clip', run: 1, finished: true, status: 'PASS', unexpected: false },
      {
        test: 'Layers.Radius',
        status: 'FAIL',
        unexpected: true,
        failures: [{ message: 'Value of: radius', stack: 'gfx/tests/gtest/TestLayers.cpp:42' }],
      },
    ]);
    expect(await readFile(kept, 'utf8')).toContain('$ mach gtest');
  });

  it('reads a process that died in a test as a crash naming it, from its output when it left no log', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'gtest', {
      stdout: [
        ' 0:00.51 SUITE_START: gtest - running 0 tests',
        ' 0:00.52 TEST_START: Layers.Clip',
        ' 0:00.53 TEST_END: PASS',
        ' 0:00.54 TEST_START: Layers.Radius',
      ],
      exit: 139,
    });
    const result = await runGtest(ws, { filters: ['Layers.*'] });
    expect(result).toMatchObject({ pass: false, reason: 'crash' });
    expect(result.runs[0]).toMatchObject({ source: 'output', exitCode: 139 });
    const report = gtestReport(result);
    expect(report.fields).toMatchObject({
      reason: 'crash',
      note: 'died-in-test',
      unfinished: 'Layers.Radius',
    });
    expect(report.lines.join('\n')).toContain('died while Layers.Radius ran (exit 139)');
  });

  it('reads a filter that selects no test as no-tests, never as a pass', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'gtest', gtestScript([]));
    const result = await runGtest(ws, { filters: ['Nothing.*'] });
    expect(result).toMatchObject({ pass: false, reason: 'no-tests' });
    expect(gtestReport(result).lines.join('\n')).toContain('the filter Nothing.* selects none');
  });

  it('runs every repetition in a process of its own', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'gtest', gtestScript(['Layers.Clip']));
    const result = await runGtest(ws, { filters: ['Layers.Clip'], repeat: 2 });
    expect(result.pass).toBe(true);
    expect(await calls(ws, 'gtest')).toHaveLength(2);
    expect(gtestReport(result).fields).toMatchObject({ runs: '2/2' });
  });

  it('keeps a red repetition as the reason beside one that ran no test', async () => {
    const ws = await makeTestWorkspace(dir());
    const none = gtestScript([]);
    await scriptMach(ws.engineDir, 'gtest', {
      ...gtestScript(['Layers.Clip'], ['Layers.Clip']),
      writes: { [join(ws.engineDir, '.mach-state/script-gtest.json')]: JSON.stringify(none) },
    });
    const result = await runGtest(ws, { filters: ['Layers.Clip'], repeat: 2 });
    expect(result.runs.map((run) => run.verdict.reason)).toEqual(['test-failures', 'no-tests']);
    expect(result.reason).toBe('test-failures');
  });

  it('ends a process that passes its deadline and reads it as a crash', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'gtest', {
      stdout: [' 0:00.51 SUITE_START: gtest - running 0 tests', ' 0:00.52 TEST_START: Slow.Test'],
      sleep: 60,
    });
    const result = await runGtest(ws, { filters: ['Slow.*'], machArgs: ['--timeout=10'] });
    expect(result).toMatchObject({ pass: false, reason: 'crash' });
    expect(gtestReport(result).fields).toMatchObject({ note: 'timeout', unfinished: 'Slow.Test' });
  });

  it('refuses a stale build, and fails as a build when the gtest variant does not build', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'gtest', gtestScript(['Layers.Clip']));
    await writeTree(ws.engineDir, { '.mach-state/fail-build': '' });
    await expect(runGtest(ws, { filters: ['Layers.*'] })).rejects.toMatchObject({
      code: 'build-failed',
      exitCode: 5,
    });
    expect(await calls(ws, 'gtest')).toEqual([]);
  });

  it('judges nothing when the engine was edited after its build was checked', async () => {
    const ws = await makeTestWorkspace(dir());
    const edited = 'browser/modules/Edited.cpp';
    // While the variant is built, which may have read the file before that.
    await scriptMach(ws.engineDir, 'build', {
      writes: { [join(ws.engineDir, edited)]: 'int edited;\n' },
    });
    await scriptMach(ws.engineDir, 'gtest', gtestScript(['Layers.Clip']));
    expect(await runGtest(ws, { filters: ['Layers.*'] })).toMatchObject({
      pass: false,
      reason: 'inconclusive',
      engineMoved: [edited],
    });
  });

  it('runs a negative control against gtest, catches expected failures, and restores the engine', async () => {
    const ws = await makeTestWorkspace(dir());
    const green = gtestScript(['Layers.Clip', 'Layers.Radius']);
    const red = gtestScript(['Layers.Clip', 'Layers.Radius'], ['Layers.Clip']);
    await scriptMach(ws.engineDir, 'gtest', green);
    const diffPath = join(dir(), 'clip.diff');
    await writeScriptMutation(ws.engineDir, 'gtest', red, diffPath);
    const result = await runGtestControl(
      ws,
      { filters: ['Layers.*'] },
      { diff: diffPath, expect: ['Layers.Clip'] }
    );
    expect(result.outcome).toBe('caught');
    expect(result.targets).toEqual(['.mach-state/script-gtest.json']);
    expect(result.restoreBuild).toBe('done');
    const report = gtestControlReport(result);
    expect(report.pass).toBe(true);
    expect(report.fields).toMatchObject({ control: 'caught', targets: 1 });
    expect(report.lines.join('\n')).not.toContain('Also red');
    const more = gtestControlReport({ ...result, unexpected: ['Layers.Radius'] });
    expect(more.lines).toContain('  Also red with the mutation: Layers.Radius.');
    // Restored script passes again.
    expect((await runGtest(ws, { filters: ['Layers.*'] })).pass).toBe(true);
  });

  it('makes the mutation from the engine the baseline ran on, edited while its build waited', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'gtest', gtestScript(['Layers.Clip']));
    const diff = join(dir(), 'clip.diff');
    const red = gtestScript(['Layers.Clip'], ['Layers.Clip']);
    await writeScriptMutation(ws.engineDir, 'gtest', red, diff, 'mutated');
    await writeTree(ws.engineDir, { 'dom/base/Thing.cpp': 'int thing;\n' });
    const quiet = await acquireLock(join(ws.project.host.locks, 'quiet'));
    const control = runGtestControl(
      ws,
      { filters: ['Layers.*'] },
      { diff, expect: ['Layers.Clip'] },
      { build: true, waitMs: 30_000 }
    );
    try {
      await waitUntil(
        async () => (await readHostLocks(ws.project.host)).quiet.waiting === 1,
        'the build to wait for the quiet lock'
      );
      await writeTree(ws.engineDir, {
        'browser/base/content/browser.js': 'export const browserTitle = "edited";\n',
      });
    } finally {
      await quiet.release();
    }
    await expect(control).rejects.toMatchObject({ code: 'negative-control' });
    expect(await calls(ws, 'gtest')).toHaveLength(1);
  });

  it('ends a control that did not pass with its own reason and code, and one that must stay green as held or not', async () => {
    const ws = await makeTestWorkspace(dir());
    const green = gtestScript(['Layers.Clip']);
    await scriptMach(ws.engineDir, 'gtest', green);
    const harmless = join(dir(), 'harmless.diff');
    await writeScriptMutation(ws.engineDir, 'gtest', { ...green, stderr: ['x'] }, harmless);
    const breaking = join(dir(), 'breaking.diff');
    const red = gtestScript(['Layers.Clip'], ['Layers.Clip']);
    await writeScriptMutation(ws.engineDir, 'gtest', red, breaking);
    const request = { filters: ['Layers.*'] };

    const missed = gtestControlReport(
      await runGtestControl(ws, request, { diff: harmless, expect: ['Layers.Clip'] })
    );
    expect(missed).toMatchObject({
      pass: false,
      fields: { control: 'missed', reason: 'control-missed' },
      failure: { code: 'control-missed', exitCode: 5 },
    });
    const wrong = gtestControlReport(
      await runGtestControl(ws, request, { diff: breaking, expect: ['Layers.Radius'] })
    );
    expect(wrong).toMatchObject({
      fields: { control: 'wrong-red', reason: 'control-wrong-red' },
      failure: { code: 'control-wrong-red', exitCode: 5 },
    });
    const held = gtestControlReport(
      await runGtestControl(ws, request, { diff: harmless, expect: [], expectGreen: true })
    );
    expect(held).toMatchObject({
      pass: true,
      fields: { control: 'held', reason: undefined },
      document: { verdict: 'pass', control: 'held' },
    });
    const broken = gtestControlReport(
      await runGtestControl(ws, request, { diff: breaking, expect: [], expectGreen: true })
    );
    expect(broken).toMatchObject({
      pass: false,
      fields: { control: 'not-held', reason: 'control-not-held' },
      document: { verdict: 'fail', control: 'not-held' },
      failure: { code: 'control-not-held', exitCode: 5 },
    });
  });

  /** A process that dies in `test` after the tests before it, with the exit status `exit`. */
  const dying = (test: string, exit: number, before: readonly string[] = []): MachScript => ({
    rawLog: [
      record('suite_start', { source: 'gtest', name: 'gtest', tests: {} }),
      ...before.flatMap((name) => [
        record('test_start', { test: name }),
        record('test_end', { test: name, status: 'PASS' }),
      ]),
      record('test_start', { test }),
    ],
    exit,
  });

  it.each([
    ['caught', 'in the test a label names', 'Layers.Radius', 139, ['Layers.Radius']],
    ['wrong-red', 'in another test', 'Layers.Clip', 139, ['Layers.Radius']],
    [
      'wrong-red',
      'before another expected test ran',
      'Layers.Clip',
      139,
      ['Layers.Clip', 'Layers.Radius'],
    ],
    ['wrong-red', 'by a signal from outside', 'Layers.Radius', 137, ['Layers.Radius']],
    ['wrong-red', 'only by its log, with exit code 0', 'Layers.Radius', 0, ['Layers.Radius']],
  ])(
    'reads a control as %s when its process dies %s',
    async (outcome, _where, test, exit, expected) => {
      const ws = await makeTestWorkspace(dir());
      await scriptMach(ws.engineDir, 'gtest', gtestScript(['Layers.Clip', 'Layers.Radius']));
      const diff = join(dir(), 'dies.diff');
      const before = test === 'Layers.Radius' ? ['Layers.Clip'] : [];
      await writeScriptMutation(ws.engineDir, 'gtest', dying(test, exit, before), diff);
      const result = await runGtestControl(
        ws,
        { filters: ['Layers.*'] },
        { diff, expect: expected }
      );
      expect(result).toMatchObject({ outcome, mutated: { reason: 'crash' } });
      if (outcome === 'caught') expect(result.red).toEqual(['Layers.Radius']);
    }
  );

  it('names the test the process died in after the expected red, when no label does', async () => {
    const ws = await makeTestWorkspace(dir());
    const both = ['Layers.Radius', 'Layers.Clip'];
    await scriptMach(ws.engineDir, 'gtest', gtestScript(both));
    const diff = join(dir(), 'dies.diff');
    const red = gtestScript(['Layers.Radius'], ['Layers.Radius']).rawLog ?? [];
    const mutated = {
      rawLog: [
        ...red.filter((entry) => (entry as { action: string }).action !== 'suite_end'),
        record('test_start', { test: 'Layers.Clip' }),
      ],
      exit: 139,
    };
    await writeScriptMutation(ws.engineDir, 'gtest', mutated, diff);
    const control = (expected: string[]): ReturnType<typeof runGtestControl> =>
      runGtestControl(ws, { filters: ['Layers.*'] }, { diff, expect: expected });
    expect(await control(['Layers.Radius'])).toMatchObject({
      outcome: 'wrong-red',
      why: expect.stringContaining('died in Layers.Clip, which no label names') as string,
    });
    expect(await control(both)).toMatchObject({ outcome: 'caught' });
  });

  it('does not take a deadline that passed in the expected test for its red', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'gtest', gtestScript(['Slow.Test']));
    const diff = join(dir(), 'hangs.diff');
    await writeScriptMutation(ws.engineDir, 'gtest', { ...dying('Slow.Test', 0), sleep: 60 }, diff);
    const result = await runGtestControl(
      ws,
      { filters: ['Slow.*'], machArgs: ['--timeout=10'] },
      { diff, expect: ['Slow.Test'] }
    );
    expect(result).toMatchObject({ outcome: 'wrong-red' });
  });

  it('builds the mutation of a control whatever tree and variant its caller found', async () => {
    const ws = await makeTestWorkspace(dir());
    const green = gtestScript(['Layers.Clip']);
    await scriptMach(ws.engineDir, 'gtest', green);
    const diff = join(dir(), 'clip.diff');
    const red = gtestScript(['Layers.Clip'], ['Layers.Clip']);
    await writeScriptMutation(ws.engineDir, 'gtest', red, diff, 'mutated');
    const result = await runGtestControl(
      ws,
      { filters: ['Layers.*'] },
      { diff, expect: ['Layers.Clip'] },
      { knownEngineTree: await captureWorktree(ws.engineDir), variantBuilt: true }
    );
    expect(result).toMatchObject({ outcome: 'caught', mutated: { built: 'ui' } });
    const variants = (await calls(ws, 'build')).filter((args) => args.includes('recurse_gtest'));
    expect(variants).toHaveLength(1);
  });
});
