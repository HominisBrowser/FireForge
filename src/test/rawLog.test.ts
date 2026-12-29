// SPDX-License-Identifier: EUPL-1.2
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDir, writeTree } from '../testing/temp.js';
import { parseRawTestLog, readRawTestLog, sameTest } from './rawLog.js';

const dir = useTempDir();
const line = (record: Record<string, unknown>): string => JSON.stringify(record);

const LOG = [
  line({ action: 'suite_start', tests: {} }),
  line({ action: 'test_start', test: 'd/browser_a.js', time: 1000 }),
  line({ action: 'test_status', test: 'd/browser_a.js', subtest: 'ok', status: 'PASS' }),
  line({ action: 'test_end', test: 'd/browser_a.js', status: 'OK', time: 1250 }),
  line({ action: 'test_start', test: 'd/browser_b.js', time: 2000 }),
  line({
    action: 'test_status',
    test: 'd/browser_b.js',
    subtest: 'x',
    status: 'FAIL',
    expected: 'PASS',
  }),
  line({ action: 'test_end', test: 'd/browser_b.js', status: 'OK' }),
  line({ action: 'test_start', test: 'd/browser_c.js', time: 3000 }),
  line({ action: 'test_end', test: 'd/browser_c.js', status: 'TIMEOUT', expected: 'OK' }),
  line({ action: 'test_end', test: 'd/browser_s.js', status: 'SKIP' }),
  line({ action: 'test_start', test: 'd/browser_d.js' }),
  '{"action": "test_end", "test": "d/browser_d.js", "sta',
  'not json',
  '{',
  line({ action: 'test_end', status: 'OK' }),
  'null',
].join('\n');

describe('parseRawTestLog', () => {
  it('reads per-file outcomes, subtest failures, durations and unfinished files', () => {
    const parsed = parseRawTestLog(LOG);
    expect(parsed.results).toEqual([
      {
        test: 'd/browser_a.js',
        status: 'OK',
        expected: 'OK',
        unexpected: false,
        failures: [],
        durationMs: 250,
        endedAt: 1250,
      },
      {
        test: 'd/browser_b.js',
        status: 'OK',
        expected: 'OK',
        unexpected: true,
        failures: [{ assertion: 'x', status: 'FAIL', expected: 'PASS' }],
      },
      { test: 'd/browser_c.js', status: 'TIMEOUT', expected: 'OK', unexpected: true, failures: [] },
      { test: 'd/browser_s.js', status: 'SKIP', expected: 'SKIP', unexpected: false, failures: [] },
    ]);
    expect(parsed.started).toEqual([
      'd/browser_a.js',
      'd/browser_b.js',
      'd/browser_c.js',
      'd/browser_d.js',
    ]);
    expect(parsed.skipped).toEqual(['d/browser_s.js']);
    expect(parsed.unfinished).toEqual(['d/browser_d.js']);
    expect(parsed.suiteCompleted).toBe(false);
  });

  it('requires a real status mismatch and keeps the direction of an unexpected pass', () => {
    const parsed = parseRawTestLog(
      [
        line({ action: 'test_start', test: 'a.js' }),
        line({
          action: 'test_status',
          test: 'a.js',
          subtest: 'ordinary green',
          status: 'PASS',
          expected: 'PASS',
        }),
        line({
          action: 'test_status',
          test: 'a.js',
          subtest: 'unexpected pass',
          status: 'PASS',
          expected: 'FAIL',
        }),
        line({ action: 'test_end', test: 'a.js', status: 'OK' }),
      ].join('\n')
    );
    expect(parsed.results[0]?.failures).toEqual([
      { assertion: 'unexpected pass', status: 'PASS', expected: 'FAIL' },
    ]);
  });

  it('reads an error an xpcshell task threw as a red of the task announced last, and the throw that ends a failed assertion as none', () => {
    const head = (message: string, level = 'INFO', extra = {}): string =>
      line({ action: 'log', source: 'xpcshell/head.js', level, message, ...extra });
    const thrown = (file: string, extra = {}): string =>
      head(
        `Unexpected exception Error: waitUntil timed out: the row is gone at /e/_tests/${file}:40`,
        'ERROR',
        extra
      );
    const parsed = parseRawTestLog(
      [
        // One file, whose output the harness logs as it comes, with no test on its log records.
        line({ action: 'test_start', test: 'u/test_wait.js' }),
        head('u/test_wait.js | Starting setup '),
        head('u/test_wait.js | Starting test_the_row_is_purged'),
        thrown('u/test_wait.js'),
        line({ action: 'test_end', test: 'u/test_wait.js', status: 'FAIL', expected: 'PASS' }),
        // A failed assertion ends its task by throwing: that exception is no second red.
        line({ action: 'test_start', test: 'u/test_wire.js' }),
        head('u/test_wire.js | Starting test_wire'),
        line({
          action: 'test_status',
          test: 'u/test_wire.js',
          subtest: 'test_wire',
          status: 'FAIL',
          expected: 'PASS',
          message: '[test_wire : 42] the stream settled - false == true',
        }),
        head('Unexpected exception NS_ERROR_ABORT: ', 'ERROR'),
        line({ action: 'test_end', test: 'u/test_wire.js', status: 'FAIL', expected: 'PASS' }),
        // A file replayed after its end that threw before it announced a task is not the file announced last.
        line({ action: 'test_start', test: 'u/test_other.js' }),
        line({ action: 'test_start', test: 'u/test_top.js' }),
        head('u/test_other.js | Starting test_other'),
        thrown('u/test_top.js', { test: 'u/test_top.js' }),
        line({ action: 'test_end', test: 'u/test_other.js', status: 'PASS' }),
        line({ action: 'test_end', test: 'u/test_top.js', status: 'FAIL', expected: 'PASS' }),
      ].join('\n')
    );
    expect(parsed.results.map((result) => result.failures)).toEqual([
      [
        {
          assertion: 'test_the_row_is_purged',
          status: 'ERROR',
          expected: 'PASS',
          message: 'waitUntil timed out: the row is gone',
        },
      ],
      [expect.objectContaining({ assertion: 'test_wire', status: 'FAIL' })],
      [],
      [],
    ]);
  });

  it('puts an error thrown before any task was announced on no file that ended, nor on an earlier run of its own', () => {
    const head = (message: string, level = 'INFO'): string =>
      line({ action: 'log', source: 'xpcshell/head.js', level, message });
    const start = line({ action: 'test_start', test: 'u/test_a.js' });
    const thrown = head('Unexpected exception Error: no such module at /e/test.js:1', 'ERROR');
    const passed = [
      start,
      head('u/test_a.js | Starting test_a'),
      line({ action: 'test_end', test: 'u/test_a.js', status: 'PASS' }),
    ];
    for (const next of [line({ action: 'test_start', test: 'u/test_b.js' }), start]) {
      const { results, openFailures } = parseRawTestLog([...passed, next, thrown].join('\n'));
      expect(results).toMatchObject([{ unexpected: false, failures: [] }]);
      expect([...openFailures.values()]).toEqual([[]]);
    }
  });

  it("keeps an xpcshell red's assertion text beside its task label, and a mochitest's message whole", () => {
    const parsed = parseRawTestLog(
      [
        line({ action: 'test_start', test: 'u/test_wire.js' }),
        line({
          action: 'test_status',
          test: 'u/test_wire.js',
          subtest: 'test_wire_three_streams',
          status: 'FAIL',
          expected: 'PASS',
          message: '[test_wire_three_streams : 42] the stream settled - false == true',
        }),
        line({ action: 'test_end', test: 'u/test_wire.js', status: 'FAIL', expected: 'PASS' }),
        line({ action: 'test_start', test: 'b/browser_a.js' }),
        line({
          action: 'test_status',
          test: 'b/browser_a.js',
          subtest: 'the guard holds',
          status: 'FAIL',
          expected: 'PASS',
          message: 'Got false, expected true',
        }),
        line({ action: 'test_end', test: 'b/browser_a.js', status: 'OK' }),
      ].join('\n')
    );
    expect(parsed.results[0]?.failures).toEqual([
      {
        assertion: 'test_wire_three_streams',
        status: 'FAIL',
        expected: 'PASS',
        message: 'the stream settled - false == true',
      },
    ]);
    expect(parsed.results[1]?.failures).toEqual([
      {
        assertion: 'the guard holds',
        status: 'FAIL',
        expected: 'PASS',
        message: 'Got false, expected true',
      },
    ]);
  });

  it('keeps the assertion message of a browser test whose harness reports the task as subtest', () => {
    const parsed = parseRawTestLog(
      [
        line({ action: 'test_start', test: 'b/browser_a.js' }),
        line({
          action: 'test_status',
          test: 'b/browser_a.js',
          subtest: 'test_the_overlay_reaches_the_edges',
          status: 'FAIL',
          expected: 'PASS',
          message: 'the overlay reaches all three inner edges - Got 2, expected 3',
        }),
        line({ action: 'test_end', test: 'b/browser_a.js', status: 'FAIL', expected: 'PASS' }),
      ].join('\n')
    );
    expect(parsed.results[0]?.failures).toEqual([
      {
        assertion: 'test_the_overlay_reaches_the_edges',
        status: 'FAIL',
        expected: 'PASS',
        message: 'the overlay reaches all three inner edges - Got 2, expected 3',
      },
    ]);
  });

  it("gives a file the reds its harness replays after the file's end, each file its own", () => {
    const red = (test: string, subtest: string): string =>
      line({
        action: 'test_status',
        test,
        subtest,
        status: 'FAIL',
        expected: 'PASS',
        message: `[${subtest} : 7] ${subtest} holds - false == true`,
      });
    const parsed = parseRawTestLog(
      [
        line({ action: 'suite_start', tests: ['u/test_x.js', 'u/test_y.js'] }),
        line({ action: 'test_start', test: 'u/test_x.js' }),
        line({ action: 'test_start', test: 'u/test_y.js' }),
        line({ action: 'test_end', test: 'u/test_y.js', status: 'FAIL', expected: 'PASS' }),
        red('u/test_y.js', 'test_y_one'),
        line({ action: 'test_end', test: 'u/test_x.js', status: 'FAIL', expected: 'PASS' }),
        red('u/test_x.js', 'test_x_one'),
        line({ action: 'suite_end' }),
      ].join('\n')
    );
    expect(parsed.results.map((result) => [result.test, result.failures.length])).toEqual([
      ['u/test_y.js', 1],
      ['u/test_x.js', 1],
    ]);
    expect(parsed.results[0]?.failures[0]).toMatchObject({
      assertion: 'test_y_one',
      message: 'test_y_one holds - false == true',
    });
    expect(parsed.results[1]?.failures[0]?.assertion).toBe('test_x_one');
  });

  it('starts a fresh list of reds when a file starts again, and marks a file red by a late status', () => {
    const parsed = parseRawTestLog(
      [
        line({ action: 'test_start', test: 'a' }),
        line({ action: 'test_end', test: 'a', status: 'OK' }),
        line({ action: 'test_status', test: 'a', subtest: 's', status: 'FAIL', expected: 'PASS' }),
        line({ action: 'test_start', test: 'a' }),
        line({ action: 'test_end', test: 'a', status: 'OK' }),
      ].join('\n')
    );
    expect(parsed.results.map((result) => [result.unexpected, result.failures.length])).toEqual([
      [true, 1],
      [false, 0],
    ]);
  });

  it('reports a rerun that never ended as unfinished, and times each run from its own start', () => {
    const parsed = parseRawTestLog(
      [
        line({ action: 'test_start', test: 'a', time: 10 }),
        line({ action: 'test_end', test: 'a', status: 'OK', time: 20 }),
        line({ action: 'test_start', test: 'b', time: 30 }),
        line({ action: 'test_end', test: 'b', status: 'OK', time: 40 }),
        line({ action: 'test_start', test: 'b' }),
        line({ action: 'test_end', test: 'b', status: 'OK', time: 90 }),
        line({ action: 'test_start', test: 'a' }),
      ].join('\n')
    );
    expect(parsed.unfinished).toEqual(['a']);
    expect(parsed.results.map((result) => result.durationMs)).toEqual([10, 10, undefined]);
  });

  it('gives a file that runs beside itself the reds of both runs', () => {
    const red = (subtest: string): string =>
      line({ action: 'test_status', test: 'a', subtest, status: 'FAIL', expected: 'PASS' });
    // mozlog writes one start and one end for the two, and an error in place of each other one.
    const parsed = parseRawTestLog(
      [
        line({ action: 'test_start', test: 'a', time: 10 }),
        red('first'),
        line({
          action: 'log',
          level: 'ERROR',
          message: 'test_start for a logged while in progress.',
        }),
        red('second'),
        line({ action: 'test_end', test: 'a', status: 'OK', time: 50 }),
        line({
          action: 'log',
          level: 'ERROR',
          message: 'test_end for a logged while not in progress. Logged with data: {"test": "a"}',
        }),
      ].join('\n')
    );
    expect(parsed.results).toMatchObject([
      {
        unexpected: true,
        failures: [{ assertion: 'first' }, { assertion: 'second' }],
        durationMs: 40,
      },
    ]);
    expect(parsed.unfinished).toEqual([]);
    expect(parsed.fault).toBe('test_start for a logged while in progress.');
  });

  it('times each task of a browser file from the records the harness logs around it', () => {
    const at = (time: number, message: string): string =>
      line({ action: 'log', test: 'b/browser_a.js', time, message });
    const parsed = parseRawTestLog(
      [
        line({ action: 'test_start', test: 'b/browser_a.js', time: 1000 }),
        at(1010, 'Entering setup bound tripwire'),
        at(1012, 'Leaving setup bound tripwire'),
        at(1012, 'Entering test test_first'),
        at(1500, 'a note the test logged'),
        at(3512, 'Leaving test test_first'),
        // A task that timed out is never left: it ran to the file's end.
        at(3600, 'Entering test test_hangs'),
        line({ action: 'test_end', test: 'b/browser_a.js', status: 'TIMEOUT', time: 9600 }),
        line({ action: 'test_start', test: 'u/test_x.js', time: 1000 }),
        line({ action: 'log', test: 'u/test_x.js', time: 1100, message: 'Starting test_task' }),
        line({ action: 'test_end', test: 'u/test_x.js', status: 'PASS', time: 1400 }),
      ].join('\n')
    );
    expect(parsed.results[0]?.tasks).toEqual([
      { name: 'bound tripwire', ms: 2 },
      { name: 'test_first', ms: 2500 },
      { name: 'test_hangs', ms: 6000 },
    ]);
    // A harness that logs no task boundary gives nothing to time a task from.
    expect(parsed.results[1]).not.toHaveProperty('tasks');
  });

  it('names the tasks the browser harness skipped, and says when no test task of a file ran', () => {
    const file = (test: string, messages: readonly string[]): string[] => [
      line({ action: 'test_start', test, time: 1000 }),
      ...messages.map((message) => line({ action: 'log', test, time: 1100, message })),
      line({ action: 'test_end', test, status: 'PASS', time: 1400 }),
    ];
    const parsed = parseRawTestLog(
      [
        ...file('b/browser_none.js', [
          'Entering setup bound tripwire',
          'Leaving setup bound tripwire',
          'Skipping test test_needs_a_window',
          'Skipping test test_too because the following conditions were met: (headless)',
        ]),
        ...file('b/browser_some.js', [
          'Skipping test test_needs_a_window',
          'Entering test test_runs',
          'Leaving test test_runs',
        ]),
        ...file('b/browser_all.js', ['Entering test test_runs', 'Leaving test test_runs']),
      ].join('\n')
    );
    expect(parsed.results[0]).toMatchObject({
      skippedTasks: ['test_needs_a_window', 'test_too'],
      tasksAllSkipped: true,
    });
    expect(parsed.results[1]?.skippedTasks).toEqual(['test_needs_a_window']);
    expect(parsed.results[1]).not.toHaveProperty('tasksAllSkipped');
    expect(parsed.results[2]).not.toHaveProperty('skippedTasks');
  });

  it('names each process that leaked more than its threshold', () => {
    const total = (process: string, bytes: number | null, threshold: number): string =>
      line({ action: 'mozleak_total', process, bytes, threshold });
    const parsed = parseRawTestLog(
      [
        total('default', 4096, 0),
        total('tab', 900, 1000),
        total('gpu', 0, -1),
        // A process that wrote no total says nothing about a leak.
        total('socket', null, 0),
        total('tab', 1001, 1000),
      ].join('\n')
    );
    expect(parsed.leaks).toEqual([
      'default leaked 4096 bytes (threshold 0)',
      'tab leaked 1001 bytes (threshold 1000)',
    ]);
    expect(parseRawTestLog(LOG).leaks).toEqual([]);
  });
});

describe('sameTest', () => {
  const path = 'toolkit/x/test/unit/test_a.js';

  it.each([path, `/build/tree/${path}`, 'unit/test_a.js', `xpcshell.toml:${path}`])(
    'finds the path in the id %s',
    (id) => {
      expect(sameTest(id, path)).toBe(true);
    }
  );

  it.each([
    'toolkit/y/test/unit/test_a.js',
    `xpcshell.toml:toolkit/x/test/unit/test_aa.js`,
    'a.js',
  ])('does not find it in %s', (id) => {
    expect(sameTest(id, path)).toBe(false);
  });
});

describe('readRawTestLog', () => {
  it('parses a file and returns undefined for a missing one', async () => {
    await writeTree(dir(), { 'run.raw.jsonl': LOG });
    expect((await readRawTestLog(join(dir(), 'run.raw.jsonl')))?.results).toHaveLength(4);
    expect(await readRawTestLog(join(dir(), 'absent.jsonl'))).toBeUndefined();
  });

  it('fails on a log that is there and cannot be read, instead of reading it as absent', async () => {
    await mkdir(join(dir(), 'run.raw.jsonl'));
    await expect(readRawTestLog(join(dir(), 'run.raw.jsonl'))).rejects.toThrow();
  });
});

describe('a file that ends unexpectedly', () => {
  it('keeps the harness message of the file, and none from an expected end', () => {
    const log = parseRawTestLog(
      [
        { action: 'suite_start', tests: {} },
        { action: 'test_start', test: 'a' },
        { action: 'test_end', test: 'a', status: 'TIMEOUT', expected: 'OK', message: 'timed out' },
        { action: 'test_start', test: 'b' },
        { action: 'test_end', test: 'b', status: 'OK', message: 'fine' },
        { action: 'suite_end' },
      ]
        .map((record) => JSON.stringify(record))
        .join('\n')
    );
    expect(log.results[0]).toMatchObject({ test: 'a', unexpected: true, message: 'timed out' });
    expect(log.results[1]?.message).toBeUndefined();
  });
});

describe('whether a raw log shows a completed suite', () => {
  const record = (value: object): string => JSON.stringify(value);
  const START = record({ action: 'suite_start', tests: { default: ['d/browser_a.js'] } });
  const END = record({ action: 'suite_end' });
  const TEST = [
    record({ action: 'test_start', test: 'd/browser_a.js' }),
    record({ action: 'test_end', test: 'd/browser_a.js', status: 'OK' }),
  ];
  const completed = (...lines: string[]): boolean =>
    parseRawTestLog(lines.join('\n')).suiteCompleted;

  it('takes a suite that started and ended around its tests', () => {
    expect(completed(START, ...TEST, END)).toBe(true);
    expect(completed(START, ...TEST, END, START, ...TEST, END, '')).toBe(true);
  });

  it('does not take a log without suite markers', () => {
    expect(completed(...TEST)).toBe(false);
  });

  it('does not take a suite_end that comes before its suite_start', () => {
    expect(completed(END, ...TEST, START)).toBe(false);
    expect(completed(START, ...TEST, END, END, START)).toBe(false);
  });

  it('does not take a log with a line in the middle that is not a record', () => {
    expect(completed(START, TEST[0] ?? '', '{"action": "test_end", "te', END)).toBe(false);
    expect(completed(START, 'not a record', ...TEST, END)).toBe(false);
    expect(completed(START, '[1, 2]', ...TEST, END)).toBe(false);
  });

  it('does not hold a cut-off last line against a log that completed before it', () => {
    expect(completed(START, ...TEST, END, '{"action": "lo')).toBe(true);
    expect(completed(START, ...TEST, '{"action": "suite_e')).toBe(false);
  });
});
