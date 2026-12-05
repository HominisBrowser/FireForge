// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { fullerGtestLog, judgeGtest, parseGtestOutput } from './gtestLog.js';

const record = (action: string, fields: Record<string, unknown> = {}): string =>
  JSON.stringify({ action, ...fields });

const CLEAN_EXIT = { exitCode: 0, timedOut: false };

/** The structured log of two tests, the second failing one check. */
const STRUCTURED = [
  record('suite_start', { source: 'gtest', name: 'gtest', tests: {} }),
  record('group_start', { name: 'Layers' }),
  record('test_start', { test: 'Layers.Clip' }),
  record('test_end', { test: 'Layers.Clip', status: 'PASS' }),
  record('test_start', { test: 'Layers.Radius' }),
  record('test_status', {
    test: 'Layers.Radius',
    subtest: '',
    status: 'FAIL',
    expected: 'PASS',
    message: 'Expected equality of these values:\n  radius\n    Which is: 13\n  14',
    stack: 'gfx/tests/gtest/TestLayers.cpp:42',
  }),
  record('test_end', { test: 'Layers.Radius', status: 'FAIL', expected: 'PASS' }),
  record('group_end', { name: 'Layers' }),
  record('suite_end', { source: 'gtest' }),
].join('\n');

describe('parseGtestOutput', () => {
  it('reads the structured records of the pinned printer', () => {
    const log = parseGtestOutput(STRUCTURED);
    expect(log).toMatchObject({ programEnded: true });
    expect(log.cases).toEqual([
      { test: 'Layers.Clip', finished: true, status: 'PASS', unexpected: false, failures: [] },
      {
        test: 'Layers.Radius',
        finished: true,
        status: 'FAIL',
        unexpected: true,
        failures: [
          {
            message: 'Expected equality of these values:\n  radius\n    Which is: 13\n  14',
            stack: 'gfx/tests/gtest/TestLayers.cpp:42',
          },
        ],
      },
    ]);
  });

  it('reads a test that skipped itself, which the printer ends as FAIL with nothing expected', () => {
    const log = parseGtestOutput(
      [
        record('suite_start'),
        record('test_start', { test: 'Gfx.FAILED' }),
        record('test_end', { test: 'Gfx.FAILED', status: 'FAIL' }),
        record('suite_end'),
      ].join('\n')
    );
    expect(log.cases).toEqual([
      { test: 'Gfx.FAILED', finished: true, status: 'SKIP', unexpected: false, failures: [] },
    ]);
    expect(judgeGtest(log, CLEAN_EXIT)).toEqual({});
  });

  it('ignores a record cut off mid-write and text that is no record', () => {
    const log = parseGtestOutput(
      [
        record('suite_start'),
        record('test_start', { test: 'A.One' }),
        '{ not json',
        'Setting up crash reporting',
        '{"action":"test_end","test":"A.One","sta',
      ].join('\n')
    );
    expect(log.cases).toEqual([
      { test: 'A.One', finished: false, unexpected: false, failures: [] },
    ]);
    expect(log.programEnded).toBe(false);
  });

  it('reads the records as mach prints them, colours included', () => {
    const log = parseGtestOutput(
      [
        ' 0:00.51 SUITE_START: gtest - running 0 tests',
        ' 0:00.52 \u001b[33mTEST_START\u001b[0m: Layers.Clip',
        ' 0:00.53 TEST_END: PASS',
        ' 0:00.54 TEST_START: Layers.Radius',
        ' 0:00.60 TEST_END: Test FAIL, expected PASS. Subtests passed 0/1. Unexpected 1',
        '  FAIL - Expected equality of these values:',
        ' 0:00.61 TEST_START: Gfx.FAILED',
        ' 0:00.62 TEST_END: FAIL',
        ' 0:00.70 SUITE_END',
      ].join('\n')
    );
    expect(log.programEnded).toBe(true);
    expect(log.cases.map((entry) => [entry.test, entry.status, entry.unexpected])).toEqual([
      ['Layers.Clip', 'PASS', false],
      ['Layers.Radius', 'FAIL', true],
      ['Gfx.FAILED', 'SKIP', false],
    ]);
  });

  it("reads the printer's older lines", () => {
    const log = parseGtestOutput(
      [
        'TEST-INFO | GTest unit test starting',
        'TEST-START | Layers.Clip',
        'TEST-PASS | Layers.Clip | test completed (time: 3ms)',
        'TEST-START | Layers.Radius',
        'TEST-UNEXPECTED-FAIL | Layers.Radius | Value of: radius @ gfx/tests/gtest/TestLayers.cpp:42',
        'TEST-UNEXPECTED-FAIL | Layers.Radius | test completed (time: 12ms)',
        'TEST-UNEXPECTED-FAIL | GTest unit test: failed',
        'Passed: 1',
        'Failed: 1',
      ].join('\n')
    );
    expect(log).toMatchObject({ programEnded: true });
    expect(log.cases).toEqual([
      {
        test: 'Layers.Clip',
        finished: true,
        status: 'PASS',
        unexpected: false,
        durationMs: 3,
        failures: [],
      },
      {
        test: 'Layers.Radius',
        finished: true,
        status: 'FAIL',
        unexpected: true,
        durationMs: 12,
        failures: [{ message: 'Value of: radius', stack: 'gfx/tests/gtest/TestLayers.cpp:42' }],
      },
    ]);
  });

  it("reads googletest's own lines and does not take its summary for test ends", () => {
    const log = parseGtestOutput(
      [
        '[==========] Running 3 tests from 2 test suites.',
        '[----------] 2 tests from Layers',
        '[ RUN      ] Layers.Clip',
        '[       OK ] Layers.Clip (3 ms)',
        '[ RUN      ] Layers.Radius',
        'gfx/tests/gtest/TestLayers.cpp:42: Failure',
        'Expected equality of these values:',
        '  radius',
        '    Which is: 13',
        '[  FAILED  ] Layers.Radius (12 ms)',
        '[ RUN      ] Gfx.FAILED',
        '[  SKIPPED ] Gfx.FAILED (0 ms)',
        '[==========] 3 tests from 2 test suites ran. (15 ms total)',
        '[  PASSED  ] 1 test.',
        '[  SKIPPED ] 1 test, listed below:',
        '[  SKIPPED ] Gfx.FAILED',
        '[  FAILED  ] 1 test, listed below:',
        '[  FAILED  ] Layers.Radius',
      ].join('\n')
    );
    expect(log.programEnded).toBe(true);
    expect(log.cases).toEqual([
      {
        test: 'Layers.Clip',
        finished: true,
        status: 'PASS',
        unexpected: false,
        durationMs: 3,
        failures: [],
      },
      {
        test: 'Layers.Radius',
        finished: true,
        status: 'FAIL',
        unexpected: true,
        durationMs: 12,
        failures: [
          {
            message: 'Expected equality of these values:\nradius\nWhich is: 13',
            stack: 'gfx/tests/gtest/TestLayers.cpp:42',
          },
        ],
      },
      {
        test: 'Gfx.FAILED',
        finished: true,
        status: 'SKIP',
        unexpected: false,
        durationMs: 0,
        failures: [],
      },
    ]);
  });

  it('keeps the runs of a test that ran more than once apart', () => {
    const once = [
      record('test_start', { test: 'A.One' }),
      record('test_end', { test: 'A.One', status: 'PASS' }),
    ];
    const log = parseGtestOutput([record('suite_start'), ...once, ...once].join('\n'));
    expect(log.cases).toHaveLength(2);
    expect(log.cases.every((entry) => entry.finished)).toBe(true);
  });
});

describe('a failed check', () => {
  const FAILED_THEN_PASS = [
    record('suite_start'),
    record('test_start', { test: 'Layers.Radius' }),
    record('test_status', {
      test: 'Layers.Radius',
      subtest: '',
      status: 'FAIL',
      expected: 'PASS',
      message: 'Value of: radius',
      stack: 'gfx/tests/gtest/TestLayers.cpp:42',
    }),
    record('test_end', { test: 'Layers.Radius', status: 'PASS' }),
    record('suite_end'),
  ].join('\n');

  it('fails its test whatever the end record says, and the run with it at exit 0', () => {
    const log = parseGtestOutput(FAILED_THEN_PASS);
    expect(log.cases).toMatchObject([
      { test: 'Layers.Radius', finished: true, status: 'FAIL', unexpected: true },
    ]);
    expect(log.cases[0]?.failures).toHaveLength(1);
    expect(judgeGtest(log, CLEAN_EXIT)).toEqual({ reason: 'test-failures' });
  });

  it("fails a test googletest's own lines end as OK after a Failure line", () => {
    const log = parseGtestOutput(
      [
        '[==========] Running 1 test from 1 test suite.',
        '[ RUN      ] Layers.Radius',
        'gfx/tests/gtest/TestLayers.cpp:42: Failure',
        'Value of: radius',
        '[       OK ] Layers.Radius (3 ms)',
        '[==========] 1 test from 1 test suite ran. (3 ms total)',
      ].join('\n')
    );
    expect(log.cases).toMatchObject([{ status: 'FAIL', unexpected: true }]);
    expect(judgeGtest(log, CLEAN_EXIT)).toEqual({ reason: 'test-failures' });
  });

  it('seen in only one of the two readings of a process still makes the run red', () => {
    const green = [
      record('suite_start'),
      record('test_start', { test: 'Layers.Clip' }),
      record('test_end', { test: 'Layers.Clip', status: 'PASS' }),
      record('test_start', { test: 'Layers.Radius' }),
      record('test_end', { test: 'Layers.Radius', status: 'PASS' }),
      record('suite_end'),
    ].join('\n');
    // The file is the fuller reading and green; the output holds the failed check.
    const fromFile = fullerGtestLog(parseGtestOutput(green), parseGtestOutput(FAILED_THEN_PASS));
    expect(fromFile.source).toBe('log');
    expect(fromFile.log.cases).toMatchObject([
      { test: 'Layers.Clip', status: 'PASS', unexpected: false },
      { test: 'Layers.Radius', status: 'FAIL', unexpected: true },
    ]);
    expect(fromFile.log.cases[1]?.failures).toHaveLength(1);
    expect(judgeGtest(fromFile.log, CLEAN_EXIT)).toEqual({ reason: 'test-failures' });
    // The other way round, and a failed test the fuller reading does not hold at all.
    const fromOutput = fullerGtestLog(
      parseGtestOutput(FAILED_THEN_PASS.replaceAll('Layers.Radius', 'Layers.Other')),
      parseGtestOutput(green)
    );
    expect(fromOutput.source).toBe('output');
    expect(fromOutput.log.cases.map((entry) => [entry.test, entry.unexpected])).toEqual([
      ['Layers.Clip', false],
      ['Layers.Radius', false],
      ['Layers.Other', true],
    ]);
    expect(judgeGtest(fromOutput.log, CLEAN_EXIT)).toEqual({ reason: 'test-failures' });
  });
});

describe('fullerGtestLog', () => {
  it('prefers the structured log, and the output when it knows more', () => {
    const whole = parseGtestOutput(STRUCTURED);
    const cut = parseGtestOutput(STRUCTURED.split('\n').slice(0, 3).join('\n'));
    expect(fullerGtestLog(whole, whole).source).toBe('log');
    expect(fullerGtestLog(cut, whole)).toEqual({ log: whole, source: 'output' });
    expect(fullerGtestLog(undefined, cut)).toEqual({ log: cut, source: 'output' });
  });
});

describe('judgeGtest', () => {
  const lines = STRUCTURED.split('\n');
  const passing = [...lines.slice(0, 4), lines.at(-1) ?? ''].join('\n');

  it('passes a run whose every test ended green and whose program ended', () => {
    expect(judgeGtest(parseGtestOutput(passing), CLEAN_EXIT)).toEqual({});
  });

  it('reads a failed test as test failures, whatever the exit code', () => {
    const log = parseGtestOutput(STRUCTURED);
    expect(judgeGtest(log, CLEAN_EXIT)).toEqual({ reason: 'test-failures' });
    expect(judgeGtest(log, { exitCode: 1, timedOut: false })).toEqual({ reason: 'test-failures' });
  });

  it('reads a test that started and never ended as a crash naming it', () => {
    const log = parseGtestOutput(lines.slice(0, 5).join('\n'));
    expect(judgeGtest(log, { exitCode: 139, timedOut: false })).toEqual({
      reason: 'crash',
      note: 'died-in-test',
      unfinished: 'Layers.Radius',
    });
    // An exit code of 0 does not make it a pass.
    expect(judgeGtest(log, CLEAN_EXIT).reason).toBe('crash');
  });

  it('reads a deadline as a crash, naming the test in flight', () => {
    const log = parseGtestOutput(lines.slice(0, 5).join('\n'));
    expect(judgeGtest(log, { exitCode: 143, timedOut: true })).toEqual({
      reason: 'crash',
      note: 'timeout',
      unfinished: 'Layers.Radius',
    });
  });

  it('reads a program that never ended after its last test as a crash', () => {
    const log = parseGtestOutput(lines.slice(0, 4).join('\n'));
    expect(judgeGtest(log, CLEAN_EXIT)).toEqual({ reason: 'crash', note: 'never-ended' });
  });

  it('reads a green run that exits non-zero as a crash', () => {
    expect(judgeGtest(parseGtestOutput(passing), { exitCode: 1, timedOut: false })).toEqual({
      reason: 'crash',
      note: 'exit-after-tests',
    });
  });

  it('reads a filter that selected nothing as no tests, and a process that never got there as a crash', () => {
    const empty = parseGtestOutput([record('suite_start'), record('suite_end')].join('\n'));
    expect(judgeGtest(empty, CLEAN_EXIT)).toEqual({ reason: 'no-tests' });
    expect(judgeGtest(parseGtestOutput('gtest complete'), CLEAN_EXIT)).toEqual({
      reason: 'no-tests',
    });
    expect(
      judgeGtest(parseGtestOutput('Could not build xul-gtest'), { exitCode: 2, timedOut: false })
    ).toEqual({ reason: 'crash', note: 'never-started' });
  });
});
