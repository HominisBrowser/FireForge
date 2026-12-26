// SPDX-License-Identifier: EUPL-1.2
/**
 * What one harness dispatch proves. An exit code, or a grep for a summary,
 * cannot tell a test result from the harness failing around it:
 *
 *  - mach's system resource monitor (mozsystemmonitor over psutil) can raise
 *    at startup on a host that refuses its readings, before any test;
 *  - a browser that hangs after startup dies at the no-output timeout and
 *    still prints a `Passed: 0` summary;
 *  - a green run stalls on "must wait for focus" during teardown and records
 *    "Application shut down (without crashing) in the middle of a test!" as
 *    its only failure;
 *  - a browser that crashes at the second of eight files leaves a summary
 *    reading `Passed: 2 / Failed: 0`, and a browser that quits cleanly
 *    mid-suite lets mach exit 0;
 *  - a run whose tests all passed can exit non-zero, because the harness
 *    counts the errors it logs or mach's resource monitor ended mach after it.
 *
 * So only the structured log the dispatch wrote says which tests ran and how
 * they ended, and a pass needs one that is complete, green and holds every
 * requested file. The console text can only take a pass away: it holds what
 * that log does not, the crash of the browser and the failures of the harness
 * around the tests, and the lines a person reads about a failure.
 */
import { type RawTestLog, sameTest } from './rawLog.js';

/** Counts from the harness's embedded summary. An absent key means it printed none, never zero. */
export interface SummaryCounts {
  /** `Ran N checks`. */
  checks?: number;
  /** `Unexpected results: N`. */
  unexpected?: number;
}

/** A recognized failure of the harness rather than of a test, with its evidence line. */
export interface CrashSignature {
  /** What was recognized, in words. */
  reason: string;
  /** The output line the recognition rests on. */
  line: string;
  /**
   * `server-startup` when a mochitest server never came up, `harness-startup`
   * when the browser could not start for the harness; otherwise the verdict
   * reads `crash`.
   */
  verdictReason?: 'server-startup' | 'harness-startup';
  /** The harness's port and browser-wait lines before a startup timeout. */
  harnessLines?: string[];
}

/** What stands against a run besides the reds of its tests. */
export interface IncompleteRun {
  /** Requested files that produced a start marker (excluding manifest-skipped files). */
  started: number;
  /** Requested files that the harness skipped under manifest conditions (when > 0). */
  skipped?: number;
  /** Requested files the run could account for. */
  requested: number;
  /** First requested file, in dispatch order, that never started, or a requested test list nothing ran under. */
  firstUnstarted?: string;
  /** All requested files, in dispatch order, that never started or got skipped. */
  unstarted?: string[];
  /** The harness's "shut down in the middle of a test" line. */
  shutdownLine?: string;
  /** Tests that started and never ended. */
  unfinished?: string[];
  /** A browser crash marker. */
  crashLine?: string;
  /** The signal the browser died of. */
  appExit?: string;
  /** The processes that leaked more than the harness allows, each with how much. */
  leaks?: string[];
  /** Why a non-zero exit stands beside a structured log with no red in it. */
  exitEvidence?: string;
}

/** What a dispatch proves. */
export type HarnessKind = 'pass' | 'test-failures' | 'crash' | 'no-tests';

/** The verdict on one dispatch. */
export interface HarnessVerdict extends SummaryCounts {
  kind: HarnessKind;
  /** What failed besides the tests: always for `crash`, and for reds a later server failure cut short. */
  signature?: CrashSignature;
  /** The first concrete failure line. */
  failureLine?: string;
  /** The first unexpected lines, each with the assertion context under it. */
  failureBlocks?: string[];
  /** A short classification of how the verdict was reached, for the verdict line. */
  note?: string;
  /** What besides the reds of its tests stands against the run. */
  incomplete?: IncompleteRun;
}

// ---------------------------------------------------------------------------
// Markers. Each reads only at the position the harness writes it, so a test
// that logs a marker-shaped line changes nothing.
// ---------------------------------------------------------------------------

/**
 * What may precede a marker on a line the harness wrote: an instance label
 * (`[job 2] `), mozlog's elapsed time, a mochitest line counter, a log level
 * and xpcshell's `INFO | `. A test's own output reaches the log behind
 * `console.log:`, `GECKO(n)` or similar, so a marker it prints never sits here.
 */
const HARNESS_LINE_PREFIX = String.raw`^[ \t]*(?:\[[^\]\n]*\][ \t]+)?(?:\d+:\d+(?:\.\d+)?[ \t]+)*(?:\d+[ \t]+)?(?:(?:INFO|WARNING|ERROR|CRITICAL|DEBUG)[ \t]+){0,2}(?:\|[ \t]+)?`;

const harnessLine = (body: string, flags = 'm'): RegExp =>
  new RegExp(`${HARNESS_LINE_PREFIX}${body}`, flags);

/** A start marker that names a test; mochitest's `TEST-START | Shutdown` announces its own teardown. */
const TEST_START = harnessLine(String.raw`TEST[-_]START\b(?![:| \t]*Shutdown[ \t]*$)`);
const TEST_SKIP = harnessLine(String.raw`TEST[-_]SKIP(?:PED)?\b`);
const SUITE_END = harnessLine(String.raw`SUITE_END\b`, 'gm');
const NONZERO_UNEXPECTED = harnessLine(String.raw`Unexpected results:[ \t]*0*[1-9]`);
const NONZERO_FAILED = harnessLine(
  String.raw`(?:Passed:[ \t]*\d+[ \t]*/[ \t]*)?Failed:[ \t]*0*[1-9]\d*[ \t]*$`
);

const lines = (text: string): string[] => text.split(/\r?\n/);

function findLine(output: string, patterns: readonly RegExp[]): string | undefined {
  for (const line of lines(output)) {
    if (patterns.some((pattern) => pattern.test(line))) return line.trim();
  }
  return undefined;
}

/**
 * Whether a line is the harness starting or skipping a test: from the first
 * such line on, it is up.
 *
 * @param line - One output line
 */
export const showsHarnessUp = (line: string): boolean =>
  TEST_START.test(line) || TEST_SKIP.test(line);

function lastCount(output: string, pattern: RegExp): number | undefined {
  let last: number | undefined;
  for (const match of output.matchAll(pattern)) {
    if (match[1] !== undefined) last = Number.parseInt(match[1], 10);
  }
  return last;
}

/**
 * The counts of the embedded summary. The last occurrence of each wins: a
 * multi-suite run prints one summary per suite.
 *
 * @param output - Captured harness output
 */
export function extractSummaryCounts(output: string): SummaryCounts {
  const checks = lastCount(output, harnessLine(String.raw`Ran (\d+) checks?\b`, 'gm'));
  const unexpected = lastCount(
    output,
    harnessLine(String.raw`Unexpected results:[ \t]*(\d+)\b`, 'gm')
  );
  return {
    ...(checks === undefined ? {} : { checks }),
    ...(unexpected === undefined ? {} : { unexpected }),
  };
}

// ---------------------------------------------------------------------------
// mach's resource monitor.
// ---------------------------------------------------------------------------

/**
 * Upstream mozsystemmonitor and psutil failing to read host statistics
 * (macOS's `host_statistics64` among them). They come from mach's resource
 * monitoring, never from a test, so they explain a harness failure.
 */
const MONITOR_TRACEBACK = [
  /AttributeError:.*SystemResourceMonitor/,
  /'SystemResourceMonitor' object has no attribute/,
  /host_statistics64/,
  /HOST_VM_INFO64/,
  /\(ipc\/mig\) array not large enough/,
  /psutil\.[A-Za-z]*Error/,
  // mach's resource report at exit, when the monitor collected nothing.
  /AttributeError: 'NoneType' object has no attribute 'read_bytes'/,
];

/** A traceback mach caught and printed while submitting telemetry never aborts a run. */
const BENIGN_TRACEBACK = /telemetry|glean/i;

/**
 * The tracebacks of the output, each from its first frame to its exception
 * line, without those mach caught.
 */
function tracebacks(output: string): string[] {
  return output
    .split(/Traceback \(most recent call last\)/)
    .slice(1)
    .map((part) => {
      const rest = lines(part);
      const end = rest.findIndex(
        (line, index) => index > 0 && line.trim() !== '' && !/^\s/.test(line)
      );
      return (end < 0 ? rest : rest.slice(0, end + 1)).join('\n');
    })
    .filter((block) => !BENIGN_TRACEBACK.test(block));
}

/** The line of a traceback that says mach's resource monitor raised it. */
const monitorLine = (block: string): string | undefined => findLine(block, MONITOR_TRACEBACK);

/**
 * How mach reports the exception that ended it, with exit 1 in place of the
 * harness's own status. An exception mach or its log caught has a traceback
 * without it, and leaves that status as it was. A harness started without mach
 * never prints it.
 */
const MACH_RAISED = /^Error running mach:/m;

/** The tracebacks of what ended mach after the last suite had ended. */
function raisedAfterSuites(output: string): string[] {
  const suiteEnd = [...output.matchAll(SUITE_END)].at(-1)?.index;
  const rest = suiteEnd === undefined ? '' : output.slice(suiteEnd);
  const report = rest.search(MACH_RAISED);
  return report < 0 ? [] : tracebacks(rest.slice(report));
}

/**
 * Why a non-zero exit beside a green log stands against the run, or undefined
 * when it was mach's resource monitor that ended mach and the log holds
 * nothing else the harness fails for.
 */
function unexplainedExit(exitCode: number, output: string, raw: RawTestLog): string | undefined {
  if (exitCode === 0) return undefined;
  if (isSignalExit(exitCode)) return `the harness died on a signal (exit ${exitCode})`;
  const raised = raisedAfterSuites(output);
  const other = raised.find((block) => monitorLine(block) === undefined);
  if (raised.length > 0 && other === undefined && raw.fault === undefined) return undefined;
  const cause = raw.fault ?? (other === undefined ? undefined : lines(other).at(-1)?.trim());
  return (
    `the harness exited ${exitCode}, and no test in its structured log accounts for that` +
    (cause === undefined ? '' : `; beside the tests there was: ${cause}`)
  );
}

// ---------------------------------------------------------------------------
// Failure and crash evidence.
// ---------------------------------------------------------------------------

const NO_OUTPUT_TIMEOUT = /timed out after \d+(?:\.\d+)? seconds with no output/i;
const FOCUS_STALL = /must wait for focus/i;
/**
 * The harness giving up on a browser that stopped answering, in the forms it
 * prints: mochitest ends the running test with it, on the line of that end or,
 * when the file had gone red before, on one of its own that can follow the
 * last red without a break; reftest logs an error. A line that opens with a
 * time and is none of these holds what the browser printed.
 */
const APPLICATION_TIMEOUT = new RegExp(
  String.raw`(?:${HARNESS_LINE_PREFIX}TEST_END: .* -|^[ \t]*\d+:\d+\.\d+[ \t]+ERROR .* \||^(?![ \t]*\d+:\d+\.\d+[ \t]|console\.|GECKO\().*TIMEOUT \S+ -)` +
    String.raw` application timed out after (\d+(?:\.\d+)?) seconds with no output[ \t]*$`
);

/**
 * Whether a line is the harness reporting that the application timed out,
 * which it follows with kills that a hung browser can make take a quarter of
 * an hour.
 *
 * @param line - One output line
 * @returns The seconds it waited, or undefined for any other line
 */
export function parseApplicationTimeout(line: string): number | undefined {
  const seconds = APPLICATION_TIMEOUT.exec(line)?.[1];
  return seconds === undefined ? undefined : Number(seconds);
}
const SHUTDOWN_REENTRY = /Application shut down \(without crashing\) in the middle of a test/i;

/** Lines mozcrash and the harness print when the browser itself died. */
const CRASH_MARKERS = [
  /Main app process: killed by SIG\w+/,
  /\bPROCESS-CRASH\b/,
  /mozcrash.*minidump/i,
  /Crash dump filename/i,
  /Thread \d+ \(crashed\)/,
];

const UNEXPECTED_LINES = /^.*\bTEST-UNEXPECTED-[A-Z-]+\b.*$/gm;
/** A harness `FAIL` token; `TEST-KNOWN-FAIL` is an expected failure and prose is not a token. */
const FAIL_LINES = /^.*\bTEST-(?!KNOWN-FAIL\b)[A-Z-]*FAIL\b.*$/gm;
/** The three shapes Gecko prints for an assertion failure; the English word does not count. */
const ASSERTION_LINES = /^.*(?:Assertion failure:|MOZ_ASSERT\(|###!!! ASSERTION).*$/gm;
const UNEXPECTED_MARKER = /\bTEST-UNEXPECTED-[A-Z-]+\b/;
/** Lines the harnesses print under an unexpected line: Got/Expected, Assert text, diffs, stacks. */
const FAILURE_CONTEXT =
  /^(?:\s*(?:Got\b|Expected\b|Actual\b|Assert\w*\b|Stack trace:|[-+]\s)|\s{2,}\S)/;
const FAILURE_CONTEXT_LIMIT = 6;

/** Harness lines that say what a run waited on or which ports it held. */
const STARTUP_CONTEXT = /\bport \d{2,5}\b|Waiting for browser|Marionette/i;

/** A mochitest server that never came up: the httpd's bind failure, and the wait for it. */
const SERVER_STARTUP_FAILURE = [
  /could not start server on port \d+/,
  /Timed out while waiting for server startup/,
];

/** ssltunnel refused to connect to the run's own httpd server mid-suite. */
const SSLTUNNEL_REFUSED = [/could not open connection to the real server/i];

/** Harness-level test timeout line (never an in-test waitForCondition/tries assertion). */
const HARNESS_TIMEOUT_FAILURE = /\bTEST-UNEXPECTED-TIMEOUT\b|\|\s*Test timed out\b/i;

/**
 * Whether every concrete failure in the dispatch is a harness-level timeout
 * preceded by an ssltunnel connection refusal inside the same test's window
 * (between its `TEST-START` and its timeout). Returns the refusal line, or
 * undefined if any failure is unrelated or occurred without a preceding refusal.
 */
function ssltunnelRefusalDuringTimeout(output: string): string | undefined {
  let refusalInTest: string | undefined;
  let matchedRefusal: string | undefined;
  let sawFailure = false;
  for (const line of lines(output)) {
    if (TEST_START.test(line)) {
      refusalInTest = undefined;
      continue;
    }
    if (SSLTUNNEL_REFUSED.some((pattern) => pattern.test(line))) {
      refusalInTest = line.trim();
      continue;
    }
    const isFailure =
      !SHUTDOWN_REENTRY.test(line) &&
      (UNEXPECTED_MARKER.test(line) ||
        /\bTEST-(?!KNOWN-FAIL\b)[A-Z-]*FAIL\b/.test(line) ||
        /(?:Assertion failure:|MOZ_ASSERT\(|###!!! ASSERTION)/.test(line));
    if (!isFailure) continue;
    sawFailure = true;
    const isHarnessTimeout =
      HARNESS_TIMEOUT_FAILURE.test(line) && !/waitForCondition|after \d+ tries/i.test(line);
    if (!isHarnessTimeout || refusalInTest === undefined) return undefined;
    matchedRefusal ??= refusalInTest;
  }
  return sawFailure ? matchedRefusal : undefined;
}

/** Harness-owned pseudo-test failure lines (never a product test assertion). */
const HARNESS_OWN_FAILURE = /\|\s*(?:runtests\.py|automation\.py)\s*\|/;

/** Whether a server startup error occurred after the last test started (e.g. manifest #2 in a multi-manifest run). */
function trailingServerStartup(output: string): string | undefined {
  let lastStart = -1;
  let serverLine: string | undefined;
  let serverIndex = -1;
  const all = lines(output);
  for (let i = 0; i < all.length; i += 1) {
    const line = all[i] ?? '';
    if (TEST_START.test(line)) lastStart = i;
    if (SERVER_STARTUP_FAILURE.some((pattern) => pattern.test(line))) {
      serverLine = line.trim();
      serverIndex = i;
    }
  }
  return serverIndex > lastStart ? serverLine : undefined;
}

/**
 * A browser that could not start for the harness: its control port was
 * taken, or the harness's add-on could not be read by the browser the
 * harness reached. Either says who else used the host, not how a test went.
 */
const BROWSER_STARTUP_FAILURE = [
  /Could not bind to port \d+/,
  /Marionette server failed to start/,
  /Could not install Add-on: ERROR_FILE_ACCESS/,
];

/** The name the harness reports its own failures under, which is no test. */
const HARNESS_PSEUDO_TEST = /(?:^|[\\/])automation\.py$/;

/**
 * Whether any test started or ended, by the structured log or a start marker
 * in the output: a failure after that is never one before any test. What the
 * harness reports under its own name is no test.
 *
 * @param output - Captured harness output
 * @param raw - The dispatch's raw log
 */
export function testsStarted(output: string, raw: RawTestLog | undefined): boolean {
  return (
    [...(raw?.started ?? []), ...(raw?.results ?? []).map((entry) => entry.test)].some(
      (name) => !HARNESS_PSEUDO_TEST.test(name)
    ) || TEST_START.test(output)
  );
}

/** The reason of the signature a browser that could not start leaves. */
const BROWSER_STARTUP_REASON = 'the browser could not start for the harness (harness-startup)';
/** The reason of the signature a mochitest server startup or ssltunnel refusal leaves. */
const SERVER_STARTUP_REASON = 'mochitest server failed to start (server-startup)';
const SSLTUNNEL_REASON = 'ssltunnel could not connect to the test server (server-startup)';

/**
 * The first crash-marker line, or undefined when the run shows no crash.
 *
 * @param output - Captured harness output
 */
export function findCrashMarkerLine(output: string): string | undefined {
  return findLine(output, CRASH_MARKERS);
}

/** A failure line the harness wrote itself, not a test's console output. */
const HARNESS_FAILURE_LINE = harnessLine(
  String.raw`TEST-(?:UNEXPECTED-[A-Z-]+|(?!KNOWN-FAIL\b)[A-Z-]*FAIL)\b`
);

/**
 * Whether a complete structured log reports every test passed: a suite
 * closed, at least one test recorded, none unfinished, none unexpected, no
 * browser that died of a signal and no process that leaked.
 *
 * @param raw - The dispatch's raw log
 */
function rawLogIsGreen(raw: RawTestLog | undefined): boolean {
  return (
    raw !== undefined &&
    raw.suiteCompleted &&
    raw.results.length > 0 &&
    raw.unfinished.length === 0 &&
    raw.leaks.length === 0 &&
    raw.appExit === undefined &&
    !raw.results.some((result) => result.unexpected)
  );
}

/**
 * The lines of the output that read as a failure. With `harnessOnly`, only
 * lines the harness wrote at a line start count, so what a passing test
 * printed to the console does not.
 */
function realFailureLines(output: string, harnessOnly = false): string[] {
  const matches = harnessOnly
    ? lines(output).filter((line) => HARNESS_FAILURE_LINE.test(line))
    : [
        ...(output.match(UNEXPECTED_LINES) ?? []),
        ...(output.match(FAIL_LINES) ?? []),
        ...(output.match(ASSERTION_LINES) ?? []),
      ];
  const summary = lines(output).find((line) => NONZERO_UNEXPECTED.test(line));
  if (summary !== undefined) matches.push(summary);
  return [...new Set(matches.map((line) => line.trim()))].filter(
    (line) => !SHUTDOWN_REENTRY.test(line)
  );
}

/**
 * The first `limit` unexpected lines, each with its assertion context, and a
 * final note when more were left out.
 *
 * @param output - Captured harness output
 * @param limit - How many blocks to keep
 */
export function collectFailureBlocks(output: string, limit = 5): string[] {
  const all = lines(output);
  const blocks: string[] = [];
  let skipped = 0;
  for (let index = 0; index < all.length; index += 1) {
    const line = all[index] ?? '';
    if (!UNEXPECTED_MARKER.test(line) || SHUTDOWN_REENTRY.test(line)) continue;
    if (blocks.length >= limit) {
      skipped += 1;
      continue;
    }
    const block = [line.trim()];
    for (let next = index + 1; next < all.length && block.length <= FAILURE_CONTEXT_LIMIT; next++) {
      const candidate = all[next] ?? '';
      if (UNEXPECTED_MARKER.test(candidate) || !FAILURE_CONTEXT.test(candidate)) break;
      block.push(candidate.trimEnd());
    }
    blocks.push(block.join('\n'));
  }
  if (skipped > 0) {
    blocks.push(`…(+${skipped} more TEST-UNEXPECTED line${skipped === 1 ? '' : 's'} not shown)`);
  }
  return blocks;
}

/** What the signature rules read. */
interface Evidence {
  output: string;
  ranTests: boolean;
  realFailures: string[];
  /** The structured log is complete and green, so nothing in the output kept the harness from its tests. */
  green: boolean;
  failurePatterns: readonly RegExp[];
}

/** One recognized harness failure: when it can apply, and its evidence line. */
interface SignatureRule {
  reason: string;
  applies: (evidence: Evidence) => boolean;
  line: (evidence: Evidence) => string | undefined;
}

/**
 * The recognized harness failures, in the order they are tried. A browser
 * that crashed is never one of them, whether the output or the structured log
 * says so: that is a test result, and the classifier reports it with the
 * files it cut off.
 */
const SIGNATURE_RULES: readonly SignatureRule[] = [
  {
    // Only a run with no test failure: a failing run's traceback may be the test's own.
    reason: 'harness startup traceback (resource monitor/psutil)',
    applies: (e) => !e.green && e.realFailures.length === 0,
    line: (e) =>
      tracebacks(e.output)
        .map(monitorLine)
        .find((line) => line !== undefined),
  },
  {
    // Before the timeout it ends in: that is only how the harness gave up waiting.
    reason: BROWSER_STARTUP_REASON,
    applies: (e) => !e.ranTests,
    line: (e) => findLine(e.output, BROWSER_STARTUP_FAILURE),
  },
  {
    // Multi-manifest server restart failure: earlier manifests ran cleanly, then the next manifest's httpd failed to bind.
    reason: SERVER_STARTUP_REASON,
    applies: (e) => {
      const concrete = e.realFailures.filter((failure) => !NONZERO_UNEXPECTED.test(failure));
      return (
        e.ranTests &&
        concrete.every((failure) => HARNESS_OWN_FAILURE.test(failure)) &&
        trailingServerStartup(e.output) !== undefined
      );
    },
    line: (e) => trailingServerStartup(e.output),
  },
  {
    // ssltunnel refused to connect to the run's httpd inside the failing test's window before a harness-level timeout.
    reason: SSLTUNNEL_REASON,
    applies: (e) => e.ranTests && ssltunnelRefusalDuringTimeout(e.output) !== undefined,
    line: (e) => ssltunnelRefusalDuringTimeout(e.output),
  },
  {
    // A trailing `Passed: 0` summary is part of this shape.
    reason: 'no-output timeout before any test started',
    applies: (e) => !e.ranTests,
    line: (e) => findLine(e.output, [NO_OUTPUT_TIMEOUT]),
  },
  {
    reason: 'a configured harness failure pattern matched before any test started',
    applies: (e) => !e.ranTests && e.failurePatterns.length > 0,
    line: (e) => findLine(e.output, e.failurePatterns),
  },
  {
    // Every unexpected line is the shutdown artifact, on a run that stalled on focus.
    reason: 'post-green shutdown re-entry during harness teardown',
    applies: (e) => e.ranTests && e.realFailures.length === 0 && FOCUS_STALL.test(e.output),
    line: (e) => findLine(e.output, [SHUTDOWN_REENTRY]),
  },
];

/** The evidence a dispatch has besides its captured text. */
export interface DispatchEvidence {
  /** The dispatch's raw log, when it wrote one. */
  raw?: RawTestLog | undefined;
  /** Lines that mean the browser never came up (`test.harnessFailurePatterns`). */
  failurePatterns?: readonly RegExp[];
}

/**
 * The recognized harness failure in captured output, or undefined for
 * anything that reads as a test result.
 *
 * @param output - Captured harness output
 * @param dispatch - The raw log and the configured failure patterns
 */
export function detectCrashSignature(
  output: string,
  { raw, failurePatterns = [] }: DispatchEvidence = {}
): CrashSignature | undefined {
  if (raw?.appExit !== undefined || findCrashMarkerLine(output) !== undefined) return undefined;
  const evidence: Evidence = {
    output,
    ranTests: testsStarted(output, raw),
    realFailures: realFailureLines(output),
    green: rawLogIsGreen(raw),
    failurePatterns,
  };
  for (const rule of SIGNATURE_RULES) {
    if (!rule.applies(evidence)) continue;
    const line = rule.line(evidence);
    if (line === undefined) continue;
    const signature: CrashSignature = { reason: rule.reason, line };
    if (rule.reason === BROWSER_STARTUP_REASON) signature.verdictReason = 'harness-startup';
    if (rule.reason === SERVER_STARTUP_REASON || rule.reason === SSLTUNNEL_REASON) {
      signature.verdictReason = 'server-startup';
    }
    if (rule.reason.startsWith('no-output timeout')) {
      const startup = lines(output)
        .filter((candidate) => STARTUP_CONTEXT.test(candidate))
        .map((candidate) => candidate.trim());
      const context = startup.slice(0, 5);
      if (context.length > 0) signature.harnessLines = context;
      // A 370s hang stuck at "Waiting for browser..." before any test starts is a browser startup stall.
      if (startup.some((candidate) => /Waiting for browser/i.test(candidate))) {
        signature.verdictReason = 'harness-startup';
      }
    }
    return signature;
  }
  return undefined;
}

/** Exit values meaning the harness was killed: `128 + n`, a negated signal, a relayed SIGKILL or SIGTERM. */
const isSignalExit = (exitCode: number): boolean =>
  exitCode < 0 || exitCode > 128 || exitCode === 9 || exitCode === 15;

const SIGSEGV_EXITS = new Set([-11, 139]);

/**
 * Whether a harness died on SIGSEGV without producing any evidence: no
 * started test, no failure line, no crash marker. A module loader that
 * faults on an unregistered `.sys.mjs` leaves exactly this.
 *
 * @param exitCode - The harness exit status
 * @param output - Its output
 */
export function isSilentSegfault(exitCode: number, output: string): boolean {
  return (
    SIGSEGV_EXITS.has(exitCode) &&
    !TEST_START.test(output) &&
    realFailureLines(output).length === 0 &&
    findCrashMarkerLine(output) === undefined
  );
}

// ---------------------------------------------------------------------------
// The verdict.
// ---------------------------------------------------------------------------

/** A requested reftest list, which names no test file of its own. */
const TEST_LIST = /\.list$/;

/** The requested paths some id names; an id that fits two of them counts for neither. */
function namedBy(ids: readonly string[], requested: readonly string[]): Set<string> {
  return new Set(
    ids.flatMap((id) => {
      const named = requested.filter((path) => sameTest(id, path));
      return named.length === 1 ? named : [];
    })
  );
}

/** Which requested files the raw log started, and the first of the requested lists it ran nothing beside. */
function countStarts(
  raw: RawTestLog,
  requested: readonly string[]
): Pick<IncompleteRun, 'started' | 'skipped' | 'requested' | 'firstUnstarted' | 'unstarted'> {
  const files = requested.filter((path) => !TEST_LIST.test(path));
  const skipped = namedBy(raw.skipped, files);
  const started = namedBy(raw.started, files);
  const unstarted = files.filter((path) => !started.has(path) && !skipped.has(path));
  const firstUnstarted =
    unstarted[0] ??
    requested.find((path) => {
      const dir = path.slice(0, path.lastIndexOf('/') + 1);
      return (
        TEST_LIST.test(path) &&
        !raw.results.some(({ test }) => test.startsWith(dir) || test.includes(`/${dir}`))
      );
    });
  return {
    started: [...started].filter((path) => !skipped.has(path)).length,
    ...(skipped.size === 0 ? {} : { skipped: skipped.size }),
    requested: files.length,
    ...(firstUnstarted === undefined ? {} : { firstUnstarted }),
    ...(unstarted.length === 0 ? {} : { unstarted }),
  };
}

/** What besides red tests stands against a dispatch that wrote a raw log, or undefined when nothing does. */
function gatherIncomplete(
  exitCode: number,
  output: string,
  requested: readonly string[],
  raw: RawTestLog
): IncompleteRun | undefined {
  const { started, requested: files, skipped, ...missing } = countStarts(raw, requested);
  const against: Omit<IncompleteRun, 'started' | 'skipped' | 'requested'> = { ...missing };
  const shutdownLine = findLine(output, [SHUTDOWN_REENTRY]);
  if (shutdownLine !== undefined) against.shutdownLine = shutdownLine;
  if (raw.unfinished.length > 0) against.unfinished = raw.unfinished;
  const { appExit } = raw;
  const crashLine =
    findCrashMarkerLine(output) ??
    (appExit === undefined ? undefined : `Main app process: killed by ${appExit}`);
  if (crashLine !== undefined) against.crashLine = crashLine;
  if (appExit !== undefined) against.appExit = appExit;
  if (raw.leaks.length > 0) against.leaks = raw.leaks;
  // A red test accounts for the exit by itself.
  const exitEvidence = rawLogIsGreen(raw) ? unexplainedExit(exitCode, output, raw) : undefined;
  if (exitEvidence !== undefined) against.exitEvidence = exitEvidence;
  if (Object.keys(against).length === 0) return undefined;
  return { started, ...(skipped === undefined ? {} : { skipped }), requested: files, ...against };
}

/** No test ran: a mochitest server that never came up is infrastructure, anything else `no-tests`. */
function nothingRan(output: string): Pick<HarnessVerdict, 'kind' | 'signature'> {
  const line = findLine(output, SERVER_STARTUP_FAILURE);
  if (line === undefined) return { kind: 'no-tests' };
  return {
    kind: 'crash',
    signature: { reason: SERVER_STARTUP_REASON, line, verdictReason: 'server-startup' },
  };
}

/** The evidence a failing verdict carries. */
function failureKeys(output: string, failureLine: string | undefined): Partial<HarnessVerdict> {
  const blocks = collectFailureBlocks(output);
  return {
    ...(failureLine === undefined ? {} : { failureLine }),
    ...(blocks.length > 0 ? { failureBlocks: blocks } : {}),
  };
}

/** How many results and leaks went against the expectation, by the summary or, where it has fewer, the raw log. */
function unexpectedOf(counts: SummaryCounts, raw: RawTestLog): number {
  const red = raw.results.filter((result) => result.unexpected).length;
  return Math.max(counts.unexpected ?? 0, red) + raw.leaks.length;
}

/** A recognized harness failure: a crash, unless a file went red before the server of a later manifest failed. */
function harnessFailed(
  signature: CrashSignature,
  output: string,
  failureLine: string | undefined,
  counts: SummaryCounts,
  raw: RawTestLog | undefined
): HarnessVerdict {
  const red =
    signature.reason === SERVER_STARTUP_REASON &&
    raw !== undefined &&
    raw.results.some((result) => result.unexpected);
  if (!red) return { kind: 'crash', signature, ...counts };
  const unexpected = unexpectedOf(counts, raw);
  const failure = failureKeys(output, failureLine);
  return { kind: 'test-failures', signature, ...counts, ...failure, unexpected };
}

/**
 * Judges a finished dispatch, in this order:
 *
 *  1. A recognized harness failure is a crash, whatever the exit code. Only the
 *     server of a later manifest, which failed after a file had gone red, takes
 *     nothing back: those reds are `test-failures`.
 *  2. When no test started or ended, a server that failed to start is a crash
 *     (`server-startup`), anything else `no-tests`.
 *  3. A dispatch without a structured log, or with one whose last suite never
 *     ended, is a crash, with the failures the output shows.
 *  4. A log that recorded no test is `no-tests`, unless something failed.
 *  5. A pass is a green log that holds every requested file, with no failure,
 *     crash or shutdown in the output and an exit status of 0, or one that
 *     mach's resource monitor accounts for.
 *  6. Anything else is `test-failures`.
 *
 * Every failing verdict of a dispatch with a structured log names what besides
 * its red tests stands against it.
 *
 * @param exitCode - The harness exit status
 * @param output - Its output, both streams in arrival order
 * @param requested - The dispatched test files and reftest lists
 * @param evidence - See {@link DispatchEvidence}
 */
export function judgeDispatch(
  exitCode: number,
  output: string,
  requested: readonly string[],
  evidence: DispatchEvidence = {}
): HarnessVerdict {
  const { raw } = evidence;
  const counts = extractSummaryCounts(output);
  // Beside a clean exit a green log has the final word on the tests: what one
  // printed to the console is no failure, only what the harness wrote is.
  const green = rawLogIsGreen(raw);
  const failureLine =
    realFailureLines(output, exitCode === 0 && green)[0] ??
    findCrashMarkerLine(output) ??
    findLine(output, [NONZERO_FAILED]);
  const incomplete =
    raw === undefined ? undefined : gatherIncomplete(exitCode, output, requested, raw);
  const besides = incomplete === undefined ? {} : { incomplete };

  const signature = detectCrashSignature(output, evidence);
  if (signature !== undefined) {
    return { ...harnessFailed(signature, output, failureLine, counts, raw), ...besides };
  }
  if (!testsStarted(output, raw) && (raw?.results.length ?? 0) === 0) {
    return { ...nothingRan(output), ...counts, ...besides };
  }
  const failure = { ...counts, ...failureKeys(output, failureLine), ...besides };
  if (raw === undefined) {
    return {
      kind: 'crash',
      signature: { reason: 'the harness left no structured log', line: 'no --log-raw file' },
      ...failure,
    };
  }
  if (!raw.suiteCompleted) {
    const cut = {
      reason: 'the raw log has no completed suite',
      line: 'no suite_end for the last suite_start',
    };
    return { kind: 'crash', signature: cut, ...failure };
  }
  if (raw.results.length === 0 && raw.unfinished.length === 0 && failureLine === undefined) {
    return { kind: 'no-tests', ...counts, ...besides };
  }
  if (green && failureLine === undefined && incomplete === undefined) {
    return {
      kind: 'pass',
      ...counts,
      ...(exitCode === 0 ? {} : { note: 'exit-noise-ignored' }),
    };
  }
  const unexpected = unexpectedOf(counts, raw);
  return { kind: 'test-failures', ...failure, ...(unexpected > 0 ? { unexpected } : {}) };
}
