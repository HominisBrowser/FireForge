// SPDX-License-Identifier: EUPL-1.2
/**
 * What a gtest process says about its tests, and what that comes to.
 *
 * Gecko replaces googletest's printer with its own, and which one depends on
 * the Firefox version, so a record is recognized in any of four spellings:
 *
 * - mozlog records, one JSON object per line (`test_start`, `test_status`,
 *   `test_end`, `suite_start`, `suite_end`), which the process also writes
 *   to the file `MOZ_GTEST_LOG_PATH` names;
 * - the same records as mach prints them (`TEST_START: Suite.Name`,
 *   `TEST_END: PASS`);
 * - the older `TEST-START | Suite.Name` and `TEST-PASS | Suite.Name | test
 *   completed (time: 3ms)` lines;
 * - googletest's own `[ RUN      ]`, `[       OK ]` and `[  FAILED  ]`.
 *
 * A test is one googletest case, named `Suite.Name`. The verdict comes from
 * the records, never from the exit code alone: every test that started must
 * have ended, the program must have ended after its last test, and a run
 * that started no test proved nothing.
 */
import { splitLines } from '../kernel/text.js';
import { parseRecord } from './rawLog.js';

/** One failed check of a test. */
export interface GtestFailure {
  /** What the check said. */
  message: string;
  /** Where it is, as `file:line`. */
  stack?: string;
}

/** One test, from its start to its end. */
export interface GtestCase {
  /** `Suite.Name`. */
  test: string;
  /** It ended. A test that started and never ended took the process with it. */
  finished: boolean;
  /** `SKIP` is a test that skipped itself. */
  status?: 'PASS' | 'FAIL' | 'SKIP';
  /** It failed. */
  unexpected: boolean;
  durationMs?: number;
  failures: GtestFailure[];
}

/** Everything one process said. */
export interface GtestLog {
  /** The test program announced its end, after its last test. */
  programEnded: boolean;
  /** The tests in the order they started. */
  cases: GtestCase[];
}

/** Lines kept of one failure's message in googletest's own format. */
const MESSAGE_LINES = 10;

// eslint-disable-next-line no-control-regex -- the escape character is what a colour code starts with
const COLOUR = /\u001b\[[0-9;]*m/g;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/** Reads records line by line into a {@link GtestLog}. */
class Reader {
  readonly log: GtestLog = { programEnded: false, cases: [] };
  /** The test in flight. */
  private open: GtestCase | undefined;
  /** A googletest failure whose message lines are still arriving. */
  private collecting: { failure: GtestFailure; lines: number } | undefined;
  /** The line being read opened {@link collecting}. */
  private opened = false;

  private start(test: string): void {
    this.open = { test, finished: false, unexpected: false, failures: [] };
    this.log.cases.push(this.open);
    // A test after the program's end marker means that marker was another program's.
    this.log.programEnded = false;
  }

  /** The test a record names: the one in flight, else the last of that name, else a new one. */
  private named(test: string | undefined): GtestCase {
    if (this.open !== undefined && (test === undefined || this.open.test === test)) {
      return this.open;
    }
    const known = test === undefined ? undefined : this.log.cases.findLast((c) => c.test === test);
    if (known !== undefined && !known.finished) return known;
    this.start(test ?? '(unnamed)');
    return this.named(test);
  }

  private end(
    test: string | undefined,
    status: NonNullable<GtestCase['status']>,
    durationMs?: number
  ): void {
    const found = this.named(test);
    found.finished = true;
    // A failed check stands whatever the end record says: ending a test clears no evidence.
    const failed = status === 'FAIL' || found.unexpected || found.failures.length > 0;
    found.status = failed ? 'FAIL' : status;
    found.unexpected = failed;
    if (durationMs !== undefined) found.durationMs = durationMs;
    if (this.open === found) this.open = undefined;
  }

  private fail(test: string | undefined, failure: GtestFailure): void {
    const found = this.named(test);
    found.failures.push(failure);
    found.unexpected = true;
  }

  /** A mozlog record. */
  private record(record: Record<string, unknown>): boolean {
    const test = text(record['test']);
    switch (record['action']) {
      case 'suite_start':
        return true;
      case 'suite_end':
        this.log.programEnded = true;
        return true;
      case 'test_start':
        if (test !== undefined) this.start(test);
        return true;
      case 'test_status': {
        const [status, expected] = [text(record['status']), text(record['expected'])];
        if (expected !== undefined && expected !== status) {
          const stack = text(record['stack']);
          this.fail(test, {
            message: text(record['message']) ?? '',
            ...(stack === undefined || stack === '' ? {} : { stack }),
          });
        }
        return true;
      }
      case 'test_end': {
        const [status, expected] = [text(record['status']), text(record['expected'])];
        // The printer ends a test that skipped itself as FAIL with nothing else expected.
        const passed = status === 'PASS' || status === 'OK';
        const failed = !passed && expected !== undefined && expected !== status;
        this.end(test, passed ? 'PASS' : failed ? 'FAIL' : 'SKIP');
        return true;
      }
      default:
        return typeof record['action'] === 'string';
    }
  }

  /** The records as mach prints them. */
  private machLine(line: string): boolean {
    if (/(?:^|\s)SUITE_START:/.test(line)) return true;
    if (/(?:^|\s)SUITE_END(?:\s|$)/.test(line)) {
      this.log.programEnded = true;
      return true;
    }
    const started = /(?:^|\s)TEST_START: (\S+)\s*$/.exec(line)?.[1];
    if (started !== undefined) {
      this.start(started);
      return true;
    }
    const ended = /(?:^|\s)TEST_END: (.*)$/.exec(line)?.[1];
    if (ended === undefined || this.open === undefined) return false;
    const status = /^(?:Test )?([A-Z]+)/.exec(ended)?.[1];
    const failed = /, expected [A-Z]+/.test(ended) || /Unexpected [1-9]/.test(ended);
    this.end(undefined, failed ? 'FAIL' : status === 'PASS' || status === 'OK' ? 'PASS' : 'SKIP');
    return true;
  }

  /** The printer's older lines. */
  private mozillaLine(line: string): boolean {
    if (/TEST-INFO \| GTest unit test starting/.test(line)) return true;
    if (/TEST-(?:PASS|UNEXPECTED-FAIL) \| GTest unit test: (?:passed|failed)/.test(line)) {
      this.log.programEnded = true;
      return true;
    }
    const started = /TEST-START \| (\S+)\s*$/.exec(line)?.[1];
    if (started !== undefined) {
      this.start(started);
      return true;
    }
    const result = /TEST-(PASS|UNEXPECTED-FAIL|SKIP|KNOWN-FAIL) \| (\S+) \| (.*)$/.exec(line);
    if (result === null) return false;
    const [, kind = '', test = '', rest = ''] = result;
    const completed = /^test completed(?: \(time: (\d+)ms\))?/.exec(rest);
    if (completed !== null) {
      this.end(
        test,
        kind === 'PASS' ? 'PASS' : kind === 'UNEXPECTED-FAIL' ? 'FAIL' : 'SKIP',
        completed[1] === undefined ? undefined : Number(completed[1])
      );
    } else if (kind === 'UNEXPECTED-FAIL') {
      const at = /^(.*) @ (\S+:\d+)$/s.exec(rest);
      this.fail(
        test,
        at === null ? { message: rest } : { message: at[1] ?? '', stack: at[2] ?? '' }
      );
    }
    return true;
  }

  /** googletest's own lines. */
  private stockLine(line: string): boolean {
    if (/^\[={10}\] Running \d+ tests?/.test(line)) return true;
    if (/^\[={10}\] \d+ tests? from .* ran\./.test(line)) {
      this.log.programEnded = true;
      return true;
    }
    const started = /^\[ RUN {6}\] (\S+)/.exec(line)?.[1];
    if (started !== undefined) {
      this.start(started);
      return true;
    }
    // The summary lists the failed and skipped tests once more, without a time: those are not ends.
    const ended = /^\[ {2}( {5}OK|FAILED |SKIPPED) \] ([^\s,]+).*\((\d+) ms\)\s*$/.exec(line);
    if (ended !== null && this.open?.test === ended[2]) {
      const token = ended[1]?.trim();
      this.end(
        ended[2],
        token === 'OK' ? 'PASS' : token === 'FAILED' ? 'FAIL' : 'SKIP',
        Number(ended[3])
      );
      return true;
    }
    const failure = /^(\S+:\d+): Failure\s*$/.exec(line)?.[1];
    if (failure !== undefined && this.open !== undefined) {
      const entry: GtestFailure = { message: '', stack: failure };
      this.open.failures.push(entry);
      this.open.unexpected = true;
      this.collecting = { failure: entry, lines: 0 };
      this.opened = true;
      return true;
    }
    return /^\[[ =-]{10}\]|^\[ {2}(?:PASSED|FAILED|SKIPPED) {1,2}\]/.test(line);
  }

  line(raw: string): void {
    const line = raw.replace(COLOUR, '').trimEnd();
    const trimmed = line.trimStart();
    const parsed = parseRecord(trimmed);
    if (parsed !== undefined && this.record(parsed)) {
      this.collecting = undefined;
      return;
    }
    if (this.machLine(line) || this.mozillaLine(line) || this.stockLine(trimmed)) {
      // Any other record ends the message of the failure before it.
      if (!this.opened) this.collecting = undefined;
      this.opened = false;
      return;
    }
    const collecting = this.collecting;
    if (collecting === undefined || trimmed === '' || collecting.lines >= MESSAGE_LINES) return;
    collecting.lines += 1;
    collecting.failure.message += `${collecting.failure.message === '' ? '' : '\n'}${trimmed}`;
  }
}

/**
 * Reads what a gtest process wrote: its structured log, or its output as
 * mach passed it on.
 *
 * @param output - The text, one record or line per line
 */
export function parseGtestOutput(output: string): GtestLog {
  const reader = new Reader();
  for (const line of splitLines(output)) reader.line(line);
  return reader.log;
}

/** The failed tests of a reading, each with which run of its name it was. */
function failedCases(log: GtestLog): { entry: GtestCase; nth: number }[] {
  const seen = new Map<string, number>();
  const failed: { entry: GtestCase; nth: number }[] = [];
  for (const entry of log.cases) {
    const nth = seen.get(entry.test) ?? 0;
    seen.set(entry.test, nth + 1);
    if (entry.unexpected || entry.failures.length > 0) failed.push({ entry, nth });
  }
  return failed;
}

/**
 * A reading with the failures another reading of the same process saw added
 * to it: the matching run of the test is failed, and a failed test the
 * reading does not hold at all is appended.
 */
function withFailuresOf(log: GtestLog, other: GtestLog): GtestLog {
  const failed = failedCases(other);
  if (failed.length === 0) return log;
  const cases = log.cases.map((entry) => ({ ...entry, failures: [...entry.failures] }));
  for (const { entry, nth } of failed) {
    const mine = cases.filter((candidate) => candidate.test === entry.test)[nth];
    if (mine === undefined) {
      cases.push({ ...entry, unexpected: true, failures: [...entry.failures] });
      continue;
    }
    mine.unexpected = true;
    if (mine.finished) mine.status = 'FAIL';
    if (mine.failures.length === 0) mine.failures.push(...entry.failures);
  }
  return { ...log, cases };
}

/**
 * Whichever of two readings of one process knows more: a process that died
 * loses the end of whatever it had buffered, and not the same amount in its
 * log file as on its output. The fuller reading decides what ran and what
 * ended; it never decides that a test passed, so a failure only the other
 * reading holds is carried into it.
 *
 * @param file - From the structured log file, when the process wrote one
 * @param stream - From the process's output
 */
export function fullerGtestLog(
  file: GtestLog | undefined,
  stream: GtestLog
): { log: GtestLog; source: 'log' | 'output' } {
  const weight = (log: GtestLog): number =>
    log.cases.length +
    log.cases.filter((entry) => entry.finished).length +
    (log.programEnded ? 1 : 0);
  if (file === undefined) return { log: stream, source: 'output' };
  return weight(file) >= weight(stream)
    ? { log: withFailuresOf(file, stream), source: 'log' }
    : { log: withFailuresOf(stream, file), source: 'output' };
}

/** Why a gtest process is not a pass. */
export type GtestReason = 'crash' | 'no-tests' | 'test-failures';

/** What one gtest process came to. */
export interface GtestVerdict {
  /** Absent for a pass. */
  reason?: GtestReason;
  /**
   * What a crash was: the deadline passed (`timeout`), the process died
   * before googletest started (`never-started`), inside a test
   * (`died-in-test`), between its last test and its end (`never-ended`), or
   * it ended every test and still exited non-zero (`exit-after-tests`).
   */
  note?: 'timeout' | 'never-started' | 'died-in-test' | 'never-ended' | 'exit-after-tests';
  /** The test that started and never ended. */
  unfinished?: string;
}

/**
 * Judges one gtest process from its records and how it exited.
 *
 * @param log - From {@link parseGtestOutput}
 * @param exit - How the process ended
 */
export function judgeGtest(
  log: GtestLog,
  exit: { exitCode: number; timedOut: boolean }
): GtestVerdict {
  const unfinished = log.cases.find((entry) => !entry.finished)?.test;
  const inFlight = unfinished === undefined ? {} : { unfinished };
  if (exit.timedOut) return { reason: 'crash', note: 'timeout', ...inFlight };
  if (unfinished !== undefined) return { reason: 'crash', note: 'died-in-test', unfinished };
  if (log.cases.length === 0) {
    return exit.exitCode !== 0 && !log.programEnded
      ? { reason: 'crash', note: 'never-started' }
      : { reason: 'no-tests' };
  }
  if (!log.programEnded) return { reason: 'crash', note: 'never-ended' };
  if (log.cases.some((entry) => entry.unexpected)) return { reason: 'test-failures' };
  if (exit.exitCode !== 0) return { reason: 'crash', note: 'exit-after-tests' };
  return {};
}
