// SPDX-License-Identifier: EUPL-1.2
/**
 * The classifier as input/output tables: the structured logs a dispatch can
 * leave, beside captured shapes of real harness output.
 */
import { describe, expect, it } from 'vitest';

import {
  collectFailureBlocks,
  detectCrashSignature,
  type DispatchEvidence,
  extractSummaryCounts,
  findCrashMarkerLine,
  type HarnessVerdict,
  isSilentSegfault,
  judgeDispatch,
  parseApplicationTimeout,
  showsHarnessUp,
} from './classify.js';
import { parseRawTestLog, type RawTestLog } from './rawLog.js';

const A = 'browser/x/test/browser_a.js';
const B = 'browser/x/test/browser_b.js';
const C = 'browser/y/test/browser_c.js';

const OPEN = { action: 'suite_start', tests: {} };
const CLOSE = { action: 'suite_end' };
const SEGFAULT = { action: 'process_exit', process: 'Main app process', exitcode: -11 };
const started = (test: string): object => ({ action: 'test_start', test });
const ended = (test: string, status = 'OK', expected = status): object => ({
  action: 'test_end',
  test,
  status,
  expected,
});
const ran = (test: string, status = 'OK', expected = status): object[] => [
  started(test),
  ended(test, status, expected),
];
const red = (test: string): object => ({
  action: 'test_status',
  test,
  subtest: 'boom',
  status: 'FAIL',
  expected: 'PASS',
});
const rawOf = (...records: object[]): RawTestLog =>
  parseRawTestLog(records.map((record) => JSON.stringify(record)).join('\n'));
/** The log of a suite in which every file passed. */
const green = (...files: string[]): RawTestLog =>
  rawOf(OPEN, ...files.flatMap((file) => ran(file)), CLOSE);

const judged = (
  output: string,
  paths: readonly string[],
  raw: RawTestLog | undefined,
  { exitCode = 0, ...evidence }: Omit<DispatchEvidence, 'raw'> & { exitCode?: number } = {}
): HarnessVerdict => judgeDispatch(exitCode, output, paths, { raw, ...evidence });

/** What mach's formatter prints for a browser run of one passing file. */
const BROWSER_RUN = [
  ' 0:00.24 SUITE_START: mochitest-browser - running 1 tests',
  ` 0:02.43 TEST_START: ${A}`,
  ' 0:02.84 TEST_END: Test PASS. Subtests passed 7/8. Unexpected 0',
  ' 0:53.27 INFO TEST-START | Shutdown',
  ' 0:53.27 INFO Passed:  1178',
  ' 0:53.27 INFO Failed:  0',
  ' 0:53.27 INFO Todo:    2',
  ' 0:53.58 SUITE_END',
  'Overall Summary',
  'Ran 1216 checks (1178 subtests, 38 tests)',
  'Expected results: 1216',
  'Unexpected results: 0',
  'OK',
].join('\n');

const FAILURE = ` 0:09.44 INFO TEST-UNEXPECTED-FAIL | ${A} | Assertion failed`;
const FAILING_RUN = [` 0:05.12 INFO TEST-START | ${A}`, FAILURE, ' 0:10.01 INFO Failed: 1'].join(
  '\n'
);

/** mach's resource monitor raising, at the start or after the last suite. */
const MONITOR_TRACEBACK = [
  'Traceback (most recent call last):',
  '  File "/x/mozsystemmonitor/resourcemonitor.py", line 460, in stop',
  '    duration = self.stop_time - self.start_time',
  "AttributeError: 'SystemResourceMonitor' object has no attribute 'stop_time'",
].join('\n');
const MIG_TRACEBACK = [
  'Traceback (most recent call last):',
  '  File "psutil/_psosx.py", line 351, in virtual_memory',
  'host_statistics64(HOST_VM_INFO64) syscall failed: (ipc/mig) array not large enough',
].join('\n');
const READ_BYTES_TRACEBACK = [
  'Traceback (most recent call last):',
  '  File "mozbuild/controller/building.py", line 526, in log_resource_usage',
  "AttributeError: 'NoneType' object has no attribute 'read_bytes'",
].join('\n');
const TELEMETRY_TRACEBACK = [
  'Traceback (most recent call last):',
  '  File "mach/telemetry.py", line 661, in submit_telemetry',
  'ConnectionError: telemetry submission failed (offline)',
].join('\n');

const HANG_WITH_SUMMARY = [
  ' 0:04.20 INFO Application command: firefox -marionette',
  ' 6:14.77 ERROR Application ran for longer than allowed: timed out after 370 seconds with no output',
  ' 6:14.90 INFO Passed: 0',
  ' 6:14.90 INFO Failed: 0',
].join('\n');

const SHUTDOWN_LINE = ` 0:51.40 ERROR TEST-UNEXPECTED-FAIL | ${A} | Application shut down (without crashing) in the middle of a test!`;
const POST_GREEN_SHUTDOWN = [
  ` 0:05.12 INFO TEST-START | ${A}`,
  ' 0:50.20 INFO must wait for focus',
  SHUTDOWN_LINE,
].join('\n');

describe('detectCrashSignature', () => {
  it.each([
    ['the resource monitor raising', MONITOR_TRACEBACK, 'startup traceback', 'stop_time'],
    ['a psutil syscall raising', MIG_TRACEBACK, 'startup traceback', 'host_statistics64'],
    ['mach reporting no resources', READ_BYTES_TRACEBACK, 'startup traceback', 'read_bytes'],
    ['a hang before any test', HANG_WITH_SUMMARY, 'no-output timeout', 'timed out'],
    ['a shutdown after the tests', POST_GREEN_SHUTDOWN, 'shutdown re-entry', 'shut down'],
  ])('recognizes %s', (_name, output, reason, evidence) => {
    const signature = detectCrashSignature(output);
    expect(signature?.reason).toContain(reason);
    expect(signature?.line).toContain(evidence);
  });

  it.each([
    ['a green run', BROWSER_RUN],
    ['a real failure', FAILING_RUN],
    ['a real failure beside a monitor traceback', `${FAILING_RUN}\n${MONITOR_TRACEBACK}`],
    ['a shutdown beside a real failure', `${POST_GREEN_SHUTDOWN}\n${FAILURE}`],
    ['a traceback mach caught', `${BROWSER_RUN}\n${TELEMETRY_TRACEBACK}`],
    ['a monitor warning', 'UserWarning: psutil failed to run: host_statistics64 syscall failed'],
  ])('does not call %s a crash', (_name, output) => {
    expect(detectCrashSignature(output)).toBeUndefined();
  });

  it('reads a configured failure pattern before any test as a crash', () => {
    const output = 'BrandBrowserUnavailableError: the window never opened\nPassed: 0';
    const failurePatterns = [/BrandBrowserUnavailableError/];
    expect(detectCrashSignature(output, { failurePatterns })).toMatchObject({
      line: 'BrandBrowserUnavailableError: the window never opened',
    });
    expect(detectCrashSignature(output)).toBeUndefined();
    expect(detectCrashSignature(`${BROWSER_RUN}\n${output}`, { failurePatterns })).toBeUndefined();
  });
});

describe('parseApplicationTimeout', () => {
  it.each([
    [
      'the end of the running test',
      ' 6:12.00 TEST_END: Test TIMEOUT. Subtests passed 3/3. Unexpected 0 - application timed out after 370 seconds with no output',
      370,
    ],
    [
      'the end of a test under an instance prefix',
      '[job 2]  6:12.00 TEST_END: TIMEOUT, expected PASS - application timed out after 90.5 seconds with no output',
      90.5,
    ],
    [
      'a line of its own for a file that was red',
      `TIMEOUT ${A} - application timed out after 370 seconds with no output`,
      370,
    ],
    [
      'the rest of the last red',
      `FAIL the menu opens - Got false, expected trueTIMEOUT ${A} - application timed out after 370 seconds with no output`,
      370,
    ],
    [
      'a reftest error',
      ' 5:31.02 ERROR file:///x/layout/a.html == file:///x/layout/b.html | application timed out after 330 seconds with no output',
      330,
    ],
  ])('reads the harness giving up in %s', (_name, output, seconds) => {
    expect(parseApplicationTimeout(output)).toBe(seconds);
  });

  it.each([
    'GECKO(1234) | the request timed out after 5 seconds with no output',
    `GECKO(1234) | TIMEOUT ${A} - application timed out after 370 seconds with no output`,
    ` 0:05.00 GECKO(1234) TIMEOUT ${A} - application timed out after 370 seconds with no output`,
    `console.log: TIMEOUT ${A} - application timed out after 370 seconds with no output`,
    'console.log: application timed out after 370 seconds with no output',
    'TEST-PASS | a | it timed out after nothing',
  ])('reads nothing in %j', (output) => {
    expect(parseApplicationTimeout(output)).toBeUndefined();
  });
});

describe('showsHarnessUp', () => {
  it('is up once a test started or was skipped, not when a test says so', () => {
    expect(showsHarnessUp(' 0:00.50 INFO runtests.py | Application pid: 4242')).toBe(false);
    expect(showsHarnessUp(` 0:01.00 INFO TEST-START | ${A}`)).toBe(true);
    expect(showsHarnessUp(` 0:01.00 TEST_START: ${A}`)).toBe(true);
    expect(showsHarnessUp(` 0:01.00 INFO TEST-SKIP | ${A}`)).toBe(true);
    expect(showsHarnessUp(`console.log: TEST_START: ${A}`)).toBe(false);
    expect(showsHarnessUp(' 0:53.27 INFO TEST-START | Shutdown')).toBe(false);
  });
});

describe('extractSummaryCounts', () => {
  it('reads checks and unexpected; the last summary wins; absent keys stay absent', () => {
    expect(extractSummaryCounts(BROWSER_RUN)).toEqual({ checks: 1216, unexpected: 0 });
    const two = ['Ran 4 checks', 'Unexpected results: 2', 'Ran 16 checks', 'Unexpected results: 0'];
    expect(extractSummaryCounts(two.join('\n'))).toEqual({ checks: 16, unexpected: 0 });
    expect(extractSummaryCounts(FAILING_RUN)).toEqual({});
  });
});

describe('a pass needs a complete, green structured log', () => {
  it('passes a run whose log holds every requested file, whatever the text kept', () => {
    expect(judged(BROWSER_RUN, [A], green(A))).toEqual({
      kind: 'pass',
      checks: 1216,
      unexpected: 0,
    });
    const raw = rawOf(OPEN, ...ran(A), ...ran(B, 'SKIP'), CLOSE);
    expect(judged('', [A, B], raw).kind).toBe('pass');
  });

  it.each([
    'toolkit/content/tests/widgets/test_widget.xhtml',
    'browser/base/content/test/browser_page.mjs',
  ])('matches %s as a file', (path) => {
    expect(judged('', [path], green(path)).kind).toBe('pass');
  });

  it('never passes a run without one, however green its text is', () => {
    expect(judged(BROWSER_RUN, [A], undefined)).toMatchObject({
      kind: 'crash',
      signature: { reason: 'the harness left no structured log' },
    });
    expect(judged(FAILING_RUN, [A], undefined, { exitCode: 1 })).toMatchObject({
      kind: 'crash',
      failureLine: FAILURE.trim(),
    });
  });

  it.each([
    [
      'b started and never ended',
      [A, B],
      [OPEN, ...ran(A), started(B), CLOSE],
      { unfinished: [B] },
    ],
    ['another file ran', [A], [OPEN, ...ran(B), CLOSE], { firstUnstarted: A }],
    [
      'a file of the same name in another directory ran',
      [A],
      [OPEN, ...ran('browser/y/test/browser_a.js'), CLOSE],
      { firstUnstarted: A },
    ],
  ])('fails when %s, whatever the text says', (_name, paths, records, incomplete) => {
    expect(judged(BROWSER_RUN, paths, rawOf(...records))).toMatchObject({
      kind: 'test-failures',
      incomplete,
    });
  });

  it.each([
    ['a status failed', [OPEN, started(A), red(A), ended(A), CLOSE]],
    ['the file ended unexpectedly', [OPEN, ...ran(A, 'TIMEOUT', 'PASS'), CLOSE]],
  ])('counts the red files when %s under a green summary', (_name, records) => {
    expect(judged(BROWSER_RUN, [A], rawOf(...records))).toMatchObject({
      kind: 'test-failures',
      unexpected: 1,
    });
  });

  it('does not count a known intermittent as unexpected', () => {
    const raw = rawOf(
      OPEN,
      started(A),
      { ...red(A), known_intermittent: ['FAIL'] },
      ended(A),
      CLOSE
    );
    expect(judged('', [A], raw).kind).toBe('pass');
  });

  it('reads a log whose last suite never ended as a crash, with the failure it saw', () => {
    const reason = 'the raw log has no completed suite';
    expect(judged(BROWSER_RUN, [A], rawOf(OPEN, ...ran(A)))).toMatchObject({
      kind: 'crash',
      signature: { reason },
    });
    expect(
      judged(FAILING_RUN, [A], rawOf(OPEN, started(A), red(A), ended(A)), { exitCode: 1 })
    ).toMatchObject({ kind: 'crash', signature: { reason }, failureLine: FAILURE.trim() });
  });

  it('gives no-tests when nothing ran', () => {
    expect(judged(' 0:10.01 INFO Passed: 0', [A], undefined).kind).toBe('no-tests');
    expect(judged(BROWSER_RUN, [A], rawOf(OPEN, CLOSE)).kind).toBe('no-tests');
    expect(judged('', [A], rawOf(OPEN, CLOSE)).kind).toBe('no-tests');
  });

  it('counts a skipped file as neither started nor missing, and lists every file that did not start', () => {
    const verdict = judged('', [A, B, C], rawOf(OPEN, ...ran(A, 'SKIP'), CLOSE), { exitCode: 1 });
    expect(verdict.incomplete).toMatchObject({
      started: 0,
      skipped: 1,
      requested: 3,
      firstUnstarted: B,
      unstarted: [B, C],
    });
  });

  it('finds a file xpcshell names by its manifest, and holds it missing when it is', () => {
    const unit = 'toolkit/x/test/unit/test_a.js';
    const other = 'toolkit/x/test/unit/test_b.js';
    const raw = green(`xpcshell.toml:${unit}`, `xpcshell-remote.toml:${unit}`);
    expect(judged('', [unit], raw).kind).toBe('pass');
    expect(judged('', [unit, other], raw)).toMatchObject({
      kind: 'test-failures',
      incomplete: { started: 1, requested: 2, unstarted: [other] },
    });
  });

  it('holds a requested reftest list against the tests of its directory', () => {
    const list = 'layout/reftests/a/reftest.list';
    const id = 'layout/reftests/a/x.html == layout/reftests/a/x-ref.html';
    expect(judged('', [list], green(id)).kind).toBe('pass');
    expect(judged('', [list], green('layout/reftests/b/x.html == y.html'))).toMatchObject({
      kind: 'test-failures',
      incomplete: { firstUnstarted: list },
    });
  });
});

describe('the exit status beside a green log', () => {
  const tail = (text: string): string => `${BROWSER_RUN}\n${text}`;
  /** The report of mach on the exception that ended it. */
  const raised = (traceback: string): string =>
    `Error running mach:\n\n    mach mochitest ${A}\n\nThe details of the failure are as follows:\n\n${traceback}\n`;

  it.each([
    ['the monitor raising', raised(MONITOR_TRACEBACK)],
    ['mach reporting no resources', raised(READ_BYTES_TRACEBACK)],
    [
      'the monitor after a caught telemetry failure',
      `${TELEMETRY_TRACEBACK}\n${raised(MONITOR_TRACEBACK)}`,
    ],
  ])('passes a mach run whose exit is owned by %s after the last suite', (_name, noise) => {
    expect(judged(tail(noise), [A], green(A), { exitCode: 1 })).toEqual({
      kind: 'pass',
      note: 'exit-noise-ignored',
      checks: 1216,
      unexpected: 0,
    });
  });

  it.each([
    ['nothing explains it', BROWSER_RUN, 'no test in its structured log accounts for that'],
    [
      'the monitor ended mach before the suite',
      `${raised(MONITOR_TRACEBACK)}${BROWSER_RUN}`,
      'exited 1',
    ],
    [
      'the log caught what the monitor raised',
      tail(`mozlog.structuredlog: Failure calling log handler:\n${MONITOR_TRACEBACK}`),
      'exited 1',
    ],
    ['the monitor raised without mach around it', tail(MONITOR_TRACEBACK), 'exited 1'],
    ['the monitor only warned', tail('UserWarning: psutil failed to run'), 'exited 1'],
    ['mach only caught a telemetry failure', tail(TELEMETRY_TRACEBACK), 'exited 1'],
    [
      'another exception was raised too',
      tail(
        raised(
          `${MONITOR_TRACEBACK}\nTraceback (most recent call last):\n  File "x.py"\nKeyError: 'foo'`
        )
      ),
      "KeyError: 'foo'",
    ],
  ])('fails a mach run when %s', (_name, output, evidence) => {
    const verdict = judged(output, [A], green(A), { exitCode: 1 });
    expect(verdict.kind).toBe('test-failures');
    expect(verdict.incomplete?.exitEvidence).toContain(evidence);
  });

  it.each([
    [
      'an error it logged',
      { action: 'log', level: 'ERROR', message: 'the folder holds a file\n  at x' },
      'there was: the folder holds a file',
    ],
    [
      'a browser that exited with a failure',
      { action: 'process_exit', process: 'Main app process', exitcode: 1 },
      'Main app process exited with 1',
    ],
  ])('holds the harness to %s, also when the monitor ended mach', (_name, record, evidence) => {
    const raw = rawOf(OPEN, ...ran(A), record, CLOSE);
    for (const output of [BROWSER_RUN, tail(raised(MONITOR_TRACEBACK))]) {
      const verdict = judged(output, [A], raw, { exitCode: 1 });
      expect(verdict.kind).toBe('test-failures');
      expect(verdict.incomplete?.exitEvidence).toMatch(new RegExp(`${evidence}$`));
    }
    // The harness that exits 0 has not counted it.
    expect(judged(BROWSER_RUN, [A], raw).kind).toBe('pass');
  });

  it.each([137, 139, -9, 9, 15])('reads exit %i as a kill, whatever noise there is', (exitCode) => {
    const verdict = judged(tail(raised(MONITOR_TRACEBACK)), [A], green(A), { exitCode });
    expect(verdict.kind).toBe('test-failures');
    expect(verdict.incomplete?.exitEvidence).toContain('signal');
  });
});

describe('a mochitest run whose files were all skipped', () => {
  /** What `runtests.py` prints at its end: it exits 1 when nothing passed and nothing was a todo. */
  const summary = (passed = 0, failed = 0): string =>
    [
      ' 0:00.58 TEST_START: browser/x/test/browser_a.js',
      ' 0:00.58 TEST_END: SKIP (skip-if: !standalone)',
      'Browser Chrome Test Summary',
      `\tPassed: ${passed}`,
      `\tFailed: ${failed}`,
      '\tTodo: 0',
      '*** End BrowserChrome Test Results ***',
      ' 0:00.58 SUITE_END',
      'Ran 2 checks (2 tests)',
      'Unexpected results: 0',
      'OK',
    ].join('\n');
  const PLAIN = '1 INFO Passed:  0\n2 INFO Failed:  0\n3 INFO Todo:    0\n';
  const skipped = (...more: object[]): RawTestLog =>
    rawOf(OPEN, ...ran(A, 'SKIP'), ...ran(B, 'SKIP'), ...more, CLOSE);

  it('accounts for its exit 1, and says nothing of noise', () => {
    for (const output of [summary(), PLAIN]) {
      const verdict = judged(output, [A, B], skipped(), { exitCode: 1 });
      expect(verdict.kind).toBe('pass');
      expect(verdict).not.toHaveProperty('note');
      expect(verdict).not.toHaveProperty('incomplete');
    }
  });

  const ERROR = { action: 'log', level: 'ERROR', message: 'no room' };
  it.each([
    ['another exit', summary(), skipped(), 2],
    ['a file that ran', summary(), rawOf(OPEN, ...ran(A), ...ran(B, 'SKIP'), CLOSE), 1],
    ['a file it does not know of', summary(), rawOf(OPEN, ...ran(A, 'SKIP'), CLOSE), 1],
    ['an error it logged', summary(), skipped(ERROR), 1],
    ['a summary that counts something', summary(1), skipped(), 1],
    ['no summary of a mochitest', 'Ran 2 checks (2 tests)\n', skipped(), 1],
    [
      'an exception that ended mach',
      `${summary()}\nError running mach:\n\nTraceback (most recent call last):\n  File "x.py"\nKeyError: 'foo'\n`,
      skipped(),
      1,
    ],
  ])('stays red with %s', (_name, output, raw, exitCode) => {
    expect(judged(output, [A, B], raw, { exitCode }).kind).toBe('test-failures');
  });
});

describe('what the text holds beside a green log', () => {
  it.each([
    `PROCESS-CRASH | ${A} | application crashed [@ mozalloc_abort]`,
    'Main app process: killed by SIGSEGV',
    'mozcrash INFO | Saved minidump as /tmp/x.dmp',
    'Crash dump filename: owned.dmp',
    'Thread 0 (crashed)',
  ])('fails on the crash marker %j', (marker) => {
    expect(findCrashMarkerLine(marker)).toBe(marker);
    const verdict = judged(`${BROWSER_RUN}\n${marker}`, [A], green(A));
    expect(verdict).toMatchObject({ kind: 'test-failures', incomplete: { crashLine: marker } });
  });

  it('names the signal and the files a crash cut off', () => {
    const output = `${BROWSER_RUN}\nMain app process: killed by SIGSEGV`;
    const raw = rawOf(OPEN, ...ran(A), started(B), SEGFAULT, CLOSE);
    expect(judged(output, [A, B, C], raw, { exitCode: 1 })).toMatchObject({
      kind: 'test-failures',
      incomplete: { appExit: 'SIGSEGV', unfinished: [B], unstarted: [C] },
    });
  });

  it('fails on a browser that died of a signal by the structured log, though the harness exited 0', () => {
    expect(judged(BROWSER_RUN, [A], rawOf(OPEN, ...ran(A), SEGFAULT, CLOSE))).toMatchObject({
      kind: 'test-failures',
      incomplete: { appExit: 'SIGSEGV', crashLine: 'Main app process: killed by SIGSEGV' },
    });
  });

  it('takes the death of the browser for no fault of the harness when mach raised beside it', () => {
    const raw = rawOf(OPEN, ...ran(A), SEGFAULT, CLOSE);
    const verdict = judged(`${BROWSER_RUN}\n${MONITOR_TRACEBACK}`, [A], raw, { exitCode: 1 });
    expect(verdict).toMatchObject({ kind: 'test-failures', incomplete: { appExit: 'SIGSEGV' } });
    expect(verdict.signature).toBeUndefined();
  });

  it.each([
    ['a failure line of the harness', FAILURE],
    ['a summary that counted a red', 'Unexpected results: 1\nUnexpected results: 0'],
    ['a shutdown in the middle of a test', SHUTDOWN_LINE],
  ])('fails on %s', (_name, evidence) => {
    expect(judged(`${BROWSER_RUN}\n${evidence}`, [A], green(A)).kind).toBe('test-failures');
  });

  it.each([
    'console.log: TEST-UNEXPECTED-FAIL is the string under test',
    'console.log: Assertion failure: this is a string a test logs',
    'console.log: Unexpected results: 3',
    'GECKO(123) | ###!!! ASSERTION: fake',
    'TEST-KNOWN-FAIL | test_a.js | known to fail on macOS',
    'If an assertion below times out, this is why: the guard is armed.',
  ])('passes when a test printed %j', (text) => {
    const output = BROWSER_RUN.replace(' 0:02.84', `${text}\n 0:02.84`);
    expect(judged(output, [A], green(A))).toEqual({ kind: 'pass', checks: 1216, unexpected: 0 });
  });

  it('fails on a leak the harness only wrote to its structured log', () => {
    const total = { action: 'mozleak_total', process: 'default', bytes: 4096, threshold: 0 };
    const raw = rawOf(OPEN, ...ran(A), total, CLOSE);
    expect(judged(BROWSER_RUN, [A], raw)).toMatchObject({
      kind: 'test-failures',
      unexpected: 1,
      incomplete: { leaks: ['default leaked 4096 bytes (threshold 0)'] },
    });
  });
});

describe('collectFailureBlocks', () => {
  const CHROME_FAILURE = [
    ` 0:05.12 INFO TEST-START | ${A}`,
    ` 0:09.44 INFO TEST-UNEXPECTED-FAIL | ${A} | Assert.equal - got false, expected true`,
    'Got false',
    'Expected true',
    'Stack trace:',
    '    chrome://mochikit/content/browser-test.js:test_ok:1370',
    ` 0:09.50 INFO TEST-UNEXPECTED-FAIL | ${A} | Tile order mismatch`,
    'Got ["b","a"]',
    'Expected ["a","b"]',
    ' 0:10.01 INFO Unexpected results: 1',
  ].join('\n');

  it('keeps each unexpected line with its assertion context', () => {
    const blocks = collectFailureBlocks(CHROME_FAILURE);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toContain('Assert.equal - got false, expected true');
    expect(blocks[0]).toContain('Got false');
    expect(blocks[0]).toContain('Stack trace:');
    expect(blocks[1]).toContain('Expected ["a","b"]');
    const raw = rawOf(OPEN, started(A), red(A), ended(A), CLOSE);
    expect(judged(CHROME_FAILURE, [A], raw, { exitCode: 1 }).failureBlocks).toEqual(blocks);
  });

  it('caps the blocks, leaves out the shutdown artifact, and stops at a non-context line', () => {
    const many = Array.from(
      { length: 7 },
      (_, i) => ` 0:09.${i} INFO TEST-UNEXPECTED-FAIL | browser_x.js | failure ${i}`
    ).join('\n');
    const capped = collectFailureBlocks(many, 5);
    expect(capped).toHaveLength(6);
    expect(capped[5]).toBe('…(+2 more TEST-UNEXPECTED lines not shown)');
    expect(collectFailureBlocks(SHUTDOWN_LINE)).toHaveLength(0);
    const stopped = collectFailureBlocks(`${FAILURE}\nGot 1\n 0:10.01 INFO TEST-OK | ${B}`);
    expect(stopped[0]).not.toContain('TEST-OK');
  });
});

describe('silent SIGSEGV', () => {
  it('recognizes a harness that died of SIGSEGV printing nothing, in both exit shapes', () => {
    expect(isSilentSegfault(-11, '')).toBe(true);
    expect(isSilentSegfault(139, '   \n  ')).toBe(true);
  });

  it('does not claim a run that printed evidence, or another signal', () => {
    expect(isSilentSegfault(-11, `${FAILING_RUN}\nMain app process: killed by SIGSEGV`)).toBe(
      false
    );
    expect(isSilentSegfault(1, '')).toBe(false);
    expect(isSilentSegfault(-9, '')).toBe(false);
  });
});

describe('a browser that could not start', () => {
  const TIMEOUT =
    ' 6:12.00 ERROR TEST-UNEXPECTED-FAIL | automation.py | application timed out after 370.0 seconds with no output';
  const PORT_TAKEN =
    '1700000000000 Marionette DEBUG Could not bind to port 28300 (NS_ERROR_SOCKET_ADDRESS_IN_USE)';
  /** What the harness records when it gives up on a browser that ran no test. */
  const nothing = rawOf(OPEN, ended('automation.py', 'TIMEOUT', 'PASS'), CLOSE);

  it.each([
    ['its Marionette port was taken', PORT_TAKEN],
    [
      'Marionette did not start',
      'JavaScript error: , line 0: Marionette server failed to start: Could not bind to port 2828',
    ],
    [
      'the browser the harness reached could not read its add-on',
      'Automation Error: Could not install Add-on: ERROR_FILE_ACCESS: undefined',
    ],
  ])('reads a run where %s as harness-startup, ahead of the timeout', (_name, evidence) => {
    const output = [evidence, TIMEOUT, 'Passed: 0'].join('\n');
    expect(judged(output, [A], nothing, { exitCode: 1 })).toMatchObject({
      kind: 'crash',
      signature: { verdictReason: 'harness-startup', line: evidence },
    });
  });

  it('reads a browser that hung before its first test as harness-startup, with the lines before it', () => {
    const output = [
      'Falling back to port 8889 (server)',
      ' 0:04.22 INFO runtests.py | Waiting for browser...',
      ' 6:14.22 TEST_END: TIMEOUT, expected PASS - application timed out after 370 seconds with no output',
    ].join('\n');
    expect(judged(output, [A], nothing, { exitCode: 1 })).toMatchObject({
      kind: 'crash',
      signature: {
        reason: 'no-output timeout before any test started',
        verdictReason: 'harness-startup',
        harnessLines: [
          'Falling back to port 8889 (server)',
          '0:04.22 INFO runtests.py | Waiting for browser...',
        ],
      },
    });
    const bare = judged('timed out after 370 seconds with no output', [A], nothing);
    expect(bare.kind).toBe('crash');
    expect(bare.signature?.harnessLines).toBeUndefined();
    expect(bare.signature?.verdictReason).toBeUndefined();
  });

  it('judges a run by its structured log when that holds a started test the output does not', () => {
    const output = `${PORT_TAKEN}\n${FAILURE}`;
    const raw = rawOf(OPEN, started(A), red(A), ended(A), CLOSE);
    const verdict = judged(output, [A], raw, { exitCode: 1 });
    expect(verdict.kind).toBe('test-failures');
    expect(verdict.signature).toBeUndefined();
  });
});

describe('server-startup failures', () => {
  const SERVER_TIMEOUT =
    ' 0:46.12 ERROR TEST-UNEXPECTED-FAIL | runtests.py | Timed out while waiting for server startup.';
  const SERVER_STARTUP = [
    ' 0:01.10 INFO runtests.py | Server pid: 4242',
    '!!! could not start server on port 8888: [Exception... "Component returned failure code"]',
    SERVER_TIMEOUT,
  ].join('\n');
  const REFUSED = ' 0:05.50 INFO ssltunnel | could not open connection to the real server';
  const start = (test: string): string => ` 0:05.10 INFO TEST-START | ${test}`;
  const timedOut = (test: string): string =>
    ` 0:50.00 INFO TEST-UNEXPECTED-FAIL | ${test} | Test timed out`;
  const reds = (...files: string[]): RawTestLog =>
    rawOf(OPEN, ...files.flatMap((file) => [started(file), red(file), ended(file)]), CLOSE);

  it('reads a server that never came up as infrastructure, not no-tests', () => {
    // What the harness records under its own name is no test that ran.
    const own = rawOf(OPEN, ended('automation.py', 'ERROR', 'PASS'), CLOSE);
    for (const raw of [undefined, rawOf(OPEN, CLOSE), own]) {
      expect(judged(SERVER_STARTUP, [A], raw, { exitCode: 1 })).toMatchObject({
        kind: 'crash',
        signature: {
          verdictReason: 'server-startup',
          line: expect.stringContaining('could not start server on port 8888') as string,
        },
      });
    }
    expect(judged(SERVER_TIMEOUT, [A], undefined, { exitCode: 1 }).signature?.verdictReason).toBe(
      'server-startup'
    );
  });

  it('leaves a run whose tests started afterwards to the regular chain', () => {
    const output = `${SERVER_STARTUP}\n${start(A)}`;
    const verdict = judged(output, [A], reds(A), { exitCode: 1 });
    expect(verdict.kind).toBe('test-failures');
  });

  it('reads a server that failed for a later manifest as server-startup', () => {
    const output = `${BROWSER_RUN}\n 0:58.00 ERROR runtests.py | Timed out while waiting for server startup.`;
    expect(judged(output, [A, C], green(A), { exitCode: 1 })).toMatchObject({
      kind: 'crash',
      signature: { verdictReason: 'server-startup' },
    });
  });

  it('keeps the red of a file from before the server of a later manifest failed', () => {
    // The harness exits at once: it neither ends its suite nor prints a summary.
    const raw = rawOf(OPEN, started(A), red(A), ended(A));
    for (const boom of [' 0:05.48 FAIL boom', FAILURE]) {
      const output = [` 0:02.43 TEST_START: ${A}`, boom, SERVER_TIMEOUT].join('\n');
      expect(judged(output, [A, C], raw, { exitCode: 1 })).toMatchObject({
        kind: 'test-failures',
        unexpected: 1,
        signature: { verdictReason: 'server-startup' },
        incomplete: { firstUnstarted: C },
      });
    }
  });

  it('reads an ssltunnel refusal inside a test that timed out as server-startup', () => {
    const output = [start(A), REFUSED, timedOut(A)].join('\n');
    expect(judged(output, [A], reds(A), { exitCode: 1 })).toMatchObject({
      kind: 'crash',
      signature: { verdictReason: 'server-startup' },
    });
  });

  it.each([
    ['in another file', [start(A), REFUSED, start(B), timedOut(B)]],
    ['after the timeout', [start(A), timedOut(A), REFUSED]],
    [
      'before a failed wait of the test itself',
      [
        start(A),
        REFUSED,
        ` 0:20.00 INFO TEST-UNEXPECTED-FAIL | ${A} | Uncaught exception - waitForCondition timed out after 50 tries.`,
      ],
    ],
  ])('keeps the red beside an ssltunnel refusal %s', (_name, output) => {
    const verdict = judged(output.join('\n'), [A, B], reds(A, B), { exitCode: 1 });
    expect(verdict.kind).toBe('test-failures');
  });
});
