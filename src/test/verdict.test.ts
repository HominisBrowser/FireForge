// SPDX-License-Identifier: EUPL-1.2
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { useTempDir } from '../testing/temp.js';
import type { HarnessVerdict } from './classify.js';
import type { ControlResult } from './control.js';
import type { TestPlan } from './plan.js';
import { type DispatchResult, lastFailure, type TestRunResult } from './run.js';
import {
  controlReport,
  heldReport,
  refusalLines,
  refusalVerdict,
  runReport,
  writeResults,
} from './verdict.js';

const dir = useTempDir();
const A = 'browser/base/content/test/fork/browser_a.js';
const B = 'browser/base/content/test/fork/browser_b.js';
const C = 'browser/base/content/test/fork/browser_c.js';

function dispatch(
  paths: string[],
  verdict: HarnessVerdict,
  overrides: Partial<DispatchResult> = {}
): DispatchResult {
  return {
    run: 1,
    index: 1,
    suite: 'mochitest',
    paths,
    exitCode: verdict.kind === 'pass' ? 0 : 1,
    attempts: 1,
    verdict,
    rawLog: '/runs/one/run1-dispatch1-attempt1.raw.jsonl',
    silentSegfault: false,
    files: paths.map((test) => ({
      test,
      run: 1,
      dispatch: 1,
      planned: true,
      started: true,
      finished: true,
      unexpected: verdict.kind !== 'pass',
      failures: [],
    })),
    ...overrides,
  };
}

function result(
  dispatches: DispatchResult[],
  overrides: Partial<TestRunResult> = {}
): TestRunResult {
  const plan: TestPlan = {
    paths: dispatches.flatMap((entry) => entry.paths),
    tests: dispatches.flatMap((entry) => entry.paths.map((path) => ({ path, suite: entry.suite }))),
    dispatches: dispatches.map((entry) => ({
      suite: entry.suite,
      paths: entry.paths,
      restart: false,
    })),
    repeat: 1,
    headed: false,
  };
  const pass = dispatches.every((entry) => entry.verdict.kind === 'pass');
  return {
    pass,
    ...(pass ? {} : { reason: 'test-failures' as const }),
    plan,
    dispatches,
    log: '/runs/output.log',
    tree: 'abc',
    reaped: 0,
    ...overrides,
  };
}

describe('lastFailure', () => {
  const FAILED: HarnessVerdict = { kind: 'test-failures' };
  /** A red dispatch of A and B in which `ends` gives when each red file ended; a file not named passed. */
  const red = (ends: Record<string, number | undefined>): DispatchResult => {
    const base = dispatch([A, B], FAILED);
    return {
      ...base,
      files: base.files.map((file) => {
        const endedAt = ends[file.test];
        return {
          ...file,
          unexpected: file.test in ends,
          ...(endedAt === undefined ? {} : { endedAt }),
        };
      }),
    };
  };

  it('names the files a red run failed in and when the last of them ended', () => {
    expect(lastFailure(result([red({ [A]: 5000 })]))).toEqual({ what: A, endedAt: 5000 });
    expect(lastFailure(result([red({ [A]: 9000, [B]: 7000 })]))).toEqual({
      what: `${A} and 1 more`,
      endedAt: 9000,
    });
  });

  it('says nothing for a red that gives no time for all that failed', () => {
    // A file that never ended, a red dispatch with no red file, a green run and no run.
    expect(lastFailure(result([red({ [A]: 5000, [B]: undefined })]))).toBeUndefined();
    expect(lastFailure(result([red({ [A]: 5000 }), red({})]))).toBeUndefined();
    expect(lastFailure(result([dispatch([A], { kind: 'pass' })]))).toBeUndefined();
    expect(lastFailure(undefined)).toBeUndefined();
  });
});

describe('runReport', () => {
  it('passes one dispatch with its counts, its noise note and the log', () => {
    const report = runReport(
      result([
        dispatch([A], { kind: 'pass', checks: 3, unexpected: 0, note: 'exit-noise-ignored' }),
      ]),
      { results: '/runs/results.json' }
    );
    expect(report.pass).toBe(true);
    expect(report.failure).toBeUndefined();
    expect(report.fields).toMatchObject({
      checks: 3,
      unexpected: 0,
      note: 'exit-noise-ignored',
      log: '/runs/output.log',
      results: '/runs/results.json',
    });
    expect(report.lines).toEqual([`PASS checks=3 unexpected=0  ${A}`]);
    expect(report.document).toMatchObject({
      verdict: 'pass',
      summary: { files: 1, passed: 1, failed: 0, unfinished: 0, neverStarted: 0 },
    });
  });

  it('counts the files left out for want of a window as skipped, and names them', () => {
    const ran = result([dispatch([A], { kind: 'pass', checks: 3, unexpected: 0 })]);
    const report = runReport({ ...ran, plan: { ...ran.plan, leftOut: [B] } });
    expect(report).toMatchObject({
      pass: true,
      fields: { skipped: 1 },
      document: { leftOut: [B], summary: { files: 2, passed: 1, skipped: 1 } },
    });
    expect(report.lines.at(-2)).toMatch(/^1 requested file\(s\) were skipped .*browser_b\.js$/);
    expect(report.lines.at(-1)).toBe('1 of them need a window: --headed runs them.');
    const elsewhere = runReport({ ...ran, plan: { ...ran.plan, leftOut: [B], elsewhere: [B] } });
    expect(elsewhere.document).toMatchObject({ leftOut: [B], elsewhere: [B] });
    expect(elsewhere.lines.at(-1)).toBe(
      '1 of them are for another build or system, as their manifest says.'
    );
  });

  it('reports files= and says so when xpcshell ran several files in parallel and counted no assertion', () => {
    const X = ['u/test_a.js', 'u/test_b.js'];
    const counted: HarnessVerdict = { kind: 'pass', checks: 2, unexpected: 0 };
    const parallel = runReport(result([dispatch(X, counted, { suite: 'xpcshell' })]));
    expect(parallel.fields).toMatchObject({ files: 2, unexpected: 0 });
    expect(parallel.fields['checks']).toBeUndefined();
    expect(parallel.lines).toEqual([
      'PASS files=2 unexpected=0  2 xpcshell files',
      expect.stringContaining('kept no per-assertion output for files it ran in parallel'),
    ]);
    // The results document keeps the harness's count where it was.
    expect(parallel.document).toMatchObject({ dispatches: [{ verdict: { checks: 2 } }] });
    // A summary that counted assertions, and another harness, keep checks=.
    for (const other of [
      dispatch(X, { ...counted, checks: 40 }, { suite: 'xpcshell' }),
      dispatch(X, counted),
    ]) {
      const report = runReport(result([other]));
      expect(report.fields).toMatchObject({ checks: other.verdict.checks });
      expect(report.fields['files']).toBeUndefined();
      expect(report.lines).toHaveLength(1);
    }
  });

  it('counts no shard as passed whose browser ended early, though the rest of it passed', () => {
    const cut = dispatch([A, B], { kind: 'test-failures' });
    const rest = dispatch([B], { kind: 'pass' }, { rest: true });
    const other = dispatch([C], { kind: 'pass' }, { index: 2 });
    const { plan } = result([cut, other]);
    expect(runReport(result([cut, rest, other], { plan })).fields['shards']).toBe('1/2');
  });

  it('counts shards and repetitions, and names the deciding dispatch of a red', () => {
    const red: HarnessVerdict = {
      kind: 'test-failures',
      failureLine: 'TEST-UNEXPECTED-FAIL | b | boom',
      incomplete: { started: 1, requested: 2, firstUnstarted: B },
    };
    const shards = runReport(result([dispatch([A], { kind: 'pass' }), dispatch([B], red)]));
    expect(shards.pass).toBe(false);
    expect(shards.fields).toMatchObject({
      reason: 'test-failures',
      shards: '1/2',
      started: '1/2',
      'first-unstarted': B,
    });
    expect(shards.lines).toEqual([
      `PASS  ${A}`,
      `FAIL test-failures  ${B}`,
      `Besides its tests, this stands against the run:\n  - only 1 of 2 requested test files started; the first that never started is ${B}`,
      'TEST-UNEXPECTED-FAIL | b | boom',
    ]);
    expect(shards.failure).toBeInstanceOf(FireForgeError);
    expect(shards.failure).toMatchObject({
      code: 'test-failure',
      exitCode: ExitCode.BUILD_ERROR,
      hint: 'The lines above say what failed; the complete output is /runs/output.log.',
    });

    const repeated = result([
      dispatch([A], { kind: 'pass' }),
      dispatch([A], { kind: 'test-failures' }, { run: 2 }),
    ]);
    repeated.plan.repeat = 2;
    repeated.plan.dispatches = repeated.plan.dispatches.slice(0, 1);
    const report = runReport(repeated);
    expect(report.fields).toMatchObject({ runs: '1/2' });
    expect(report.fields['shards']).toBeUndefined();
    expect(report.lines[0]).toBe(`PASS  run 1, ${A}`);
  });

  it('explains a crash, a server that never started, no tests and a silent SIGSEGV', () => {
    const lines = (verdict: HarnessVerdict, overrides: Partial<DispatchResult> = {}): string =>
      runReport(result([dispatch([A, B], verdict, overrides)])).lines.join('\n');
    expect(
      lines(
        {
          kind: 'crash',
          signature: {
            reason: 'no-output timeout before any test started',
            line: 'timed out after 370 seconds with no output',
            harnessLines: ['httpd on port 8888'],
          },
        },
        { attempts: 2 }
      )
    ).toContain(
      'on all 2 attempt(s).\nRecognized: no-output timeout before any test started\nEvidence: timed out after 370 seconds with no output\nHarness lines before the timeout:\n  httpd on port 8888'
    );
    expect(
      lines({
        kind: 'crash',
        signature: { reason: 'server', line: 'port 8888 in use', verdictReason: 'server-startup' },
      })
    ).toMatch(/^FAIL server-startup {2}2 mochitest files\nA mochitest server failed/);
    expect(lines({ kind: 'no-tests', checks: 0 }, { exitCode: 0 })).toContain(
      'The harness exited 0, but a summary without a single test start is not a result. The summary counted zero checks'
    );
    expect(lines({ kind: 'crash' }, { exitCode: 139, silentSegfault: true })).toContain(
      'The harness died on SIGSEGV (exit 139) having printed nothing at all.'
    );
  });

  it('says what besides its tests stands against a run', () => {
    const report = runReport(
      result([
        dispatch([A, B], {
          kind: 'test-failures',
          unexpected: 1,
          incomplete: {
            started: 1,
            requested: 2,
            firstUnstarted: B,
            unstarted: [B],
            unfinished: [A],
            appExit: 'SIGSEGV',
            crashLine: 'Main app process: killed by SIGSEGV',
            leaks: ['tab leaked 4096 bytes (threshold 0)'],
            exitEvidence: 'the harness exited 1',
          },
        }),
      ])
    );
    expect(report.fields).toMatchObject({ unfinished: 1, 'app-exit': 'SIGSEGV', leaks: 1 });
    const text = report.lines.join('\n');
    expect(text).toContain('  - the browser crashed: Main app process: killed by SIGSEGV\n');
    expect(text).toContain('  - tab leaked 4096 bytes (threshold 0)\n');
    expect(text).toContain('  - the harness exited 1');
  });

  it('fails an engine that moved as inconclusive', () => {
    const moved = runReport(
      result([dispatch([A], { kind: 'pass' })], {
        pass: false,
        reason: 'inconclusive',
        engineMoved: ['browser/a.js'],
      })
    );
    expect(moved.failure).toMatchObject({
      code: 'test-inconclusive',
      exitCode: ExitCode.INCONCLUSIVE,
    });
    expect(moved.lines.at(-1)).toBe(
      'The engine changed while the harness ran, so the result was discarded: browser/a.js'
    );
  });
});

describe('heldReport', () => {
  it('passes a green run as held, fails a red one as not-held with its first red, and leaves an inconclusive one so', () => {
    const green = result([dispatch([A], { kind: 'pass', checks: 3, unexpected: 0 })]);
    const held = heldReport({ mutated: green, restoreBuild: 'done' });
    expect(held).toMatchObject({
      pass: true,
      fields: { checks: 3, control: 'held', 'control-restore-build': 'done' },
      document: { verdict: 'pass', control: 'held', restoreBuild: 'done' },
    });
    expect(held.failure).toBeUndefined();

    const failed = dispatch([A, B], { kind: 'test-failures', unexpected: 1 });
    const [, second] = failed.files;
    if (second !== undefined) {
      second.failures = [
        { assertion: 'test_wait', status: 'FAIL', expected: 'PASS', message: 'm' },
      ];
    }
    const [first] = failed.files;
    if (first !== undefined) first.unexpected = false;
    const red = heldReport({ mutated: result([failed]) });
    expect(red).toMatchObject({
      pass: false,
      fields: { reason: 'control-not-held', control: 'not-held', 'control-red': 'test_wait' },
      document: { reason: 'control-not-held', control: 'not-held' },
      failure: { code: 'control-not-held', exitCode: ExitCode.BUILD_ERROR },
    });
    expect(red.failure?.message).toBe(
      `The tests did not stay green with the diff applied: the first red is ${B}, "test_wait" (assertion "m").`
    );

    const moved = result([dispatch([A], { kind: 'pass' })], {
      pass: false,
      reason: 'inconclusive',
      engineMoved: ['browser/x.js'],
    });
    expect(heldReport({ mutated: moved })).toMatchObject({
      pass: false,
      fields: { reason: 'inconclusive', control: 'inconclusive' },
      failure: { exitCode: ExitCode.INCONCLUSIVE },
    });
  });
});

describe('controlReport', () => {
  const green = result([dispatch([A], { kind: 'pass' })]);
  const red = result([dispatch([A], { kind: 'test-failures' })]);
  const control = (overrides: Partial<ControlResult>): ControlResult => ({
    outcome: 'caught',
    targets: ['browser/a.js'],
    baseline: green,
    mutated: red,
    ...overrides,
  });

  it('passes a caught control on the mutated run, with control=caught', () => {
    const report = controlReport(control({}));
    expect(report.pass).toBe(true);
    expect(report.fields).toMatchObject({ control: 'caught' });
    expect(report.fields['reason']).toBeUndefined();
    expect(report.lines).toContain('With the mutation:');
    expect(report.lines.at(-1)).toBe(
      'Negative control caught: the tests went red at every expected assertion.'
    );
    expect(report.document).toMatchObject({ verdict: 'pass', pass: true, control: 'caught' });
  });

  it('names the results document of a control that never ran its tests', () => {
    const full = controlReport(
      { outcome: 'inconclusive', why: 'no room', targets: [A] },
      {
        results: '/tmp/out.json',
      }
    );
    expect(full.fields).toMatchObject({ results: '/tmp/out.json', control: 'inconclusive' });
    expect(full.document).toMatchObject({ verdict: 'fail', pass: false });
  });

  it('fails a missed, wrong-red or baseline-red control with exit 5 and keeps 14 for a moved engine', () => {
    const missed = controlReport(control({ outcome: 'missed', mutated: green }));
    expect(missed.fields).toMatchObject({ reason: 'control-missed', control: 'missed' });
    expect(missed.failure).toMatchObject({
      code: 'control-missed',
      exitCode: ExitCode.BUILD_ERROR,
    });
    const why = 'expected "the guard holds"; the run was red at "the tile keeps its size"';
    const wrongRed = controlReport(
      control({
        outcome: 'wrong-red',
        why,
        mutated: red,
        seen: [{ test: 'browser/a.js', name: 'test_guard', message: 'raw SQL: expected 0 == 1' }],
      })
    );
    expect(wrongRed.pass).toBe(false);
    expect(wrongRed.fields).toMatchObject({
      reason: 'control-wrong-red',
      control: 'wrong-red',
      'control-red': 'test_guard',
      'control-red-msg': 'raw SQL: expected 0 == 1',
    });
    expect(wrongRed.failure).toMatchObject({
      code: 'control-wrong-red',
      exitCode: ExitCode.BUILD_ERROR,
      message: `The negative control went red, but not at every expected assertion of a run that ended: ${why}.`,
    });
    expect(wrongRed.lines.at(-1)).toBe(
      `Negative control FAILED, red at the wrong assertions: ${why}`
    );
    expect(wrongRed.document).toMatchObject({ verdict: 'fail', control: 'wrong-red', why });
    expect(JSON.stringify([wrongRed.fields, wrongRed.lines.at(-1)])).not.toContain('inconclusive');

    const baselineRed = controlReport({
      outcome: 'baseline-red',
      why: 'the tests were red without it',
      targets: ['browser/a.js'],
      baseline: red,
    });
    expect(baselineRed.fields).toMatchObject({
      reason: 'control-baseline-red',
      control: 'baseline-red',
    });
    expect(baselineRed.failure).toMatchObject({
      code: 'control-baseline-red',
      exitCode: ExitCode.BUILD_ERROR,
    });

    const moved = controlReport(
      control({ outcome: 'inconclusive', why: 'the engine changed', mutated: red })
    );
    expect(moved.fields).toMatchObject({ reason: 'inconclusive', control: 'inconclusive' });
    expect(moved.failure).toMatchObject({
      code: 'control-inconclusive',
      exitCode: ExitCode.INCONCLUSIVE,
    });
    expect(moved.lines.at(-1)).toBe('Negative control inconclusive: the engine changed');
  });
});

describe('refusals and the results document', () => {
  it('reads a refusal as preflight with its code, a lock timeout as itself', () => {
    const refusal = new FireForgeError('not-a-test', 'x is not a test', { hint: 'Name a test.' });
    expect(refusalVerdict(refusal)).toEqual({ reason: 'preflight', note: 'not-a-test' });
    expect(refusalVerdict(new FireForgeError('lock-timeout', 'held'))).toEqual({
      reason: 'lock-timeout',
    });
    expect(refusalVerdict(new Error('boom'))).toEqual({
      reason: 'preflight',
      note: 'unexpected-error',
    });
    expect(refusalLines(refusal)).toEqual([
      'Preflight refused:',
      'x is not a test',
      'Name a test.',
    ]);
    expect(refusalLines(new Error('boom'))).toEqual(['Preflight refused:', 'boom']);
  });

  it('writes the results document with its schema version', async () => {
    const path = join(dir(), 'results.json');
    await writeResults(path, runReport(result([dispatch([A], { kind: 'pass' })])).document);
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
      schemaVersion: 1,
      verdict: 'pass',
      pass: true,
      tree: 'abc',
    });
  });
});

describe('what a red run shows of its failures', () => {
  const red = (overrides: Partial<DispatchResult['files'][number]>): TestRunResult => {
    const base = dispatch([A], { kind: 'test-failures' });
    const [file] = base.files;
    return result([{ ...base, files: [{ ...(file as object), ...overrides } as never] }]);
  };
  const failure = (
    index: number,
    extra = ''
  ): DispatchResult['files'][number]['failures'][number] => ({
    assertion: `subtest ${index}${extra}`,
    status: 'FAIL',
    expected: 'PASS',
    message: `message ${index}${extra}`,
  });

  it('carries the failing assertions and their messages in the document and the lines', () => {
    const report = runReport(red({ failures: [failure(1), failure(2)] }));
    expect(report.lines).toContain(`  ${A}: FAIL (expected PASS) subtest 1 - message 1`);
    expect(report.document['files']).toMatchObject([
      {
        test: A,
        failures: [
          { assertion: 'subtest 1', message: 'message 1' },
          { assertion: 'subtest 2', message: 'message 2' },
        ],
      },
    ]);
  });

  it('bounds how many failures of a file, and how long each is, and says how many it left out', () => {
    const many = Array.from({ length: 25 }, (_, index) => failure(index, 'x'.repeat(2_000)));
    const report = runReport(red({ failures: many }));
    const [file] = report.document['files'] as Array<{
      failures: Array<{ assertion: string; message: string }>;
      failuresOmitted: number;
    }>;
    expect(file?.failures).toHaveLength(10);
    expect(file?.failuresOmitted).toBe(15);
    expect(file?.failures[0]?.message.length).toBeLessThan(500);
    expect(report.lines.filter((line) => line.startsWith(`  ${A}: FAIL`))).toHaveLength(10);
    expect(report.lines.join('\n')).toContain('15 more failure(s) not shown');
    expect(Math.max(...report.lines.map((line) => line.length))).toBeLessThan(1_000);
  });

  it('shows what the harness said when a file ended unexpectedly with no failing subtest', () => {
    const report = runReport(
      red({ status: 'TIMEOUT', expected: 'OK', message: 'Test timed out after 45000 ms' })
    );
    expect(report.lines).toContain(`  ${A}: TIMEOUT (expected OK) - Test timed out after 45000 ms`);
    expect(report.document['files']).toMatchObject([{ message: 'Test timed out after 45000 ms' }]);
  });

  it('carries the failure blocks read from the text when no raw log named a failure', () => {
    const blocks = ['TEST-UNEXPECTED-FAIL | b | boom\n  Got false, expected true'];
    const report = runReport(
      result([dispatch([A], { kind: 'test-failures', failureBlocks: blocks })])
    );
    expect(report.document['dispatches']).toMatchObject([{ verdict: { failureBlocks: blocks } }]);
  });

  it('exits INCONCLUSIVE on server-startup and prints the --unstarted hint when unstartedFile is present', () => {
    const startup = runReport(
      result(
        [
          dispatch([A], {
            kind: 'crash',
            signature: {
              reason: 'mochitest server did not start',
              line: 'SERVER_STARTUP_FAILURE',
              verdictReason: 'server-startup',
            },
          }),
        ],
        { reason: 'server-startup', unstartedFile: '/runs/unstarted.txt' }
      )
    );
    expect(startup.failure).toMatchObject({
      code: 'test-inconclusive',
      exitCode: ExitCode.INCONCLUSIVE,
    });
    expect(startup.document['unstartedFile']).toBe('/runs/unstarted.txt');
    expect(startup.lines.join('\n')).toContain("fireforge test --unstarted '/runs/unstarted.txt'");

    // heldReport also treats server-startup as inconclusive rather than not-held.
    const held = heldReport({
      mutated: result(
        [
          dispatch([A], {
            kind: 'crash',
            signature: {
              reason: 'mochitest server did not start',
              line: 'Timed out while waiting for server startup',
              verdictReason: 'server-startup',
            },
          }),
        ],
        { reason: 'server-startup' }
      ),
      restoreBuild: 'done',
    });
    expect(held.fields['control']).toBe('inconclusive');
    expect(held.failure?.exitCode).toBe(ExitCode.INCONCLUSIVE);
  });
});
