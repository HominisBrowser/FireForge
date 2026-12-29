// SPDX-License-Identifier: EUPL-1.2
/**
 * The mozlog structured ("raw") log of one dispatch: one JSON object per line,
 * with `suite_start`, `test_start`, `test_status`, `test_end` and `suite_end`
 * actions naming each test by its manifest id. It is the record the harness's
 * own summary is computed from, so a dispatch that wrote one is judged by it
 * rather than by its human-readable text. `mach test`, `mach mochitest` and
 * `mach xpcshell-test` all write it for `--log-raw=<path>`.
 */
import { readTextIfExists } from '../kernel/fs.js';
import { isRecord, type JsonObject, parseJson } from '../kernel/json.js';
import { signalName } from '../kernel/signals.js';

/**
 * One red, as the harness labels it. `assertion` is mozlog's `subtest`: the
 * task (test function) the red belongs to for an xpcshell test and for a
 * browser test whose harness reports tasks, and the assertion's own message
 * for a harness that reports none. `message` is what the harness said beside
 * it: the assertion's text for an xpcshell red, the exception's message for
 * an error an xpcshell task threw, the assertion's message and its details
 * (`<message> - <details>`) for a browser test reported by task, and the
 * diagnostic otherwise.
 */
export interface AssertionFailure {
  assertion: string;
  status: string;
  expected: string;
  message?: string;
}

/** Longest text of a harness a result keeps, in characters. */
const TEXT_LIMIT = 400;

/** A text of a harness as a result keeps it: an assertion, a message or a line, cut where it is too long. */
export const clip = (text: string): string =>
  text.length <= TEXT_LIMIT ? text : `${text.slice(0, TEXT_LIMIT)}…`;

/** One task (an `add_task` or `add_setup` function) of a browser test file, and how long it ran. */
export interface TaskTime {
  /** The function's name as the harness logs it. */
  name: string;
  /** Milliseconds from the harness entering the task to its leaving it, or to the file's end for a task it never left. */
  ms: number;
}

/** One test file's outcome, from its `test_end` and unexpected `test_status` records. */
export interface RawTestResult {
  /** The id mozlog reports: an engine-relative path, or a harness pseudo-test such as `automation.py`. */
  test: string;
  /** `test_end` status: `OK`, `PASS`, `FAIL`, `ERROR`, `TIMEOUT`, `CRASH`, `SKIP`. */
  status: string;
  /** Expected status; equal to `status` when mozlog omitted it. */
  expected: string;
  /** The file ended unexpectedly or any subtest did. */
  unexpected: boolean;
  /** Subtests that reported an unexpected status, the unexpected passes included. */
  failures: AssertionFailure[];
  /** What the harness said when the file itself ended unexpectedly, such as a timeout's or a script error's text. */
  message?: string;
  /** Wall time between `test_start` and `test_end`, when both carried a time. */
  durationMs?: number;
  /** When the file ended, in milliseconds since the epoch, when its `test_end` carried a time. */
  endedAt?: number;
  /** The file's tasks in run order, when the harness logged where each began. */
  tasks?: TaskTime[];
  /** The test tasks the browser harness skipped (`add_task(...).skip()`), by name, in order. */
  skippedTasks?: string[];
  /** Test tasks were skipped and none ran: the file ran no test function. */
  tasksAllSkipped?: true;
}

/** Everything one raw log says about a dispatch. */
export interface RawTestLog {
  /** Files in `test_end` order. */
  results: RawTestResult[];
  /** Every `test_start` id, in order. */
  started: string[];
  /** Ids of files that ended `SKIP`. */
  skipped: string[];
  /** Started tests that never ended: a crash or a cut-off run. */
  unfinished: string[];
  /** The reds so far of the files in `unfinished`, by id. */
  openFailures: ReadonlyMap<string, readonly AssertionFailure[]>;
  /** A suite started, a `suite_end` closed every `suite_start` in order, and no line before the last was anything but a record. */
  suiteCompleted: boolean;
  /** The processes that leaked more than their threshold, each with how much; a debug build reports leaks. */
  leaks: string[];
  /** The first thing the harness counts in its exit status without a test to show for it. */
  fault: string | undefined;
  /** The signal the first browser that crashed died of. */
  appExit: string | undefined;
}

/** What xpcshell puts before the path of a test whose manifest says `dupe-manifest`: the manifest's name. */
const MANIFEST_PREFIX = /^[^/:]+\.(?:toml|ini):/;

/**
 * Whether a harness's test id names a planned path. Several ids can name one
 * file: xpcshell runs a file once per manifest that lists it.
 *
 * @param id - The id, as the harness logs it
 * @param path - The engine-relative path
 */
export function sameTest(id: string, path: string): boolean {
  const name = id.replace(MANIFEST_PREFIX, '');
  return name === path || name.endsWith(`/${path}`) || path.endsWith(`/${name}`);
}

/**
 * The leak a `mozleak_total` record reports: more bytes than its process may
 * leak. The harness counts it in neither its summary nor its exit status. A
 * record without bytes says that the process wrote no total.
 */
function leakOf(record: Record<string, unknown>): string | undefined {
  const { action, process, bytes, threshold } = record;
  if (action !== 'mozleak_total') return undefined;
  if (typeof bytes !== 'number' || typeof threshold !== 'number') return undefined;
  if (bytes <= 0 || bytes <= threshold) return undefined;
  return `${String(process)} leaked ${bytes} bytes (threshold ${threshold})`;
}

/** What a harness fails for beside its tests: an error it logged, or a browser that exited with a failure. */
function faultOf(record: Record<string, unknown>): string | undefined {
  const { action, level, message, process, exitcode } = record;
  if (action === 'log' && (level === 'ERROR' || level === 'CRITICAL')) {
    return String(message).split('\n', 1)[0];
  }
  return action === 'process_exit' && typeof exitcode === 'number' && exitcode !== 0
    ? `${String(process)} exited with ${exitcode}`
    : undefined;
}

/** The signal a record says the browser died of: the harness logs it as a negative exit code. */
function appExitOf({ action, process, exitcode }: Record<string, unknown>): string | undefined {
  if (action !== 'process_exit' || process !== 'Main app process') return undefined;
  return typeof exitcode === 'number' && exitcode < 0 ? signalName(-exitcode) : undefined;
}

/** mozlog's own rule: a status listed as a known intermittent is not unexpected. */
function isUnexpected(record: Record<string, unknown>): boolean {
  if (typeof record['expected'] !== 'string' || record['expected'] === record['status']) {
    return false;
  }
  const known = record['known_intermittent'];
  return !(Array.isArray(known) && known.includes(record['status']));
}

/**
 * The assertion text of an xpcshell red. xpcshell's head reports a failure as
 * `[<task> : <line>] <text>` with the task as its `subtest`; that prefix is
 * what tells its message apart from a mochitest's diagnostic.
 */
function xpcshellAssertionText(subtest: string, message: unknown): string | undefined {
  if (typeof message !== 'string') return undefined;
  const prefix = `[${subtest} : `;
  if (!message.startsWith(prefix)) return undefined;
  const text = /^\d+\] ([\s\S]+)$/.exec(message.slice(prefix.length))?.[1];
  return text === undefined || text.trim() === '' ? undefined : text;
}

/** What the harness said beside a red: an xpcshell assertion's text, else the record's message. */
function failureMessage(subtest: string, message: unknown): string | undefined {
  const text = xpcshellAssertionText(subtest, message);
  if (text !== undefined) return text;
  return typeof message === 'string' && message.trim() !== '' ? message : undefined;
}

/**
 * The JSON object a trimmed line holds, or undefined for any other line.
 *
 * @param line - One trimmed line
 */
export function parseRecord(line: string): JsonObject | undefined {
  if (!line.startsWith('{')) return undefined;
  try {
    const parsed = parseJson(line);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    // A line cut off mid-write, or text that only looks like a record, is not a record.
    return undefined;
  }
}

/** Follows the suite markers of a raw log, and whether it is whole. */
function suiteTracker(): {
  see(action: unknown): void;
  damaged(): void;
  completed(): boolean;
} {
  let started = 0;
  let open = 0;
  let sound = true;
  return {
    see(action) {
      if (action === 'suite_start') {
        started += 1;
        open += 1;
      } else if (action === 'suite_end') {
        if (open === 0) sound = false;
        else open -= 1;
      }
    },
    damaged() {
      sound = false;
    },
    completed: () => sound && started > 0 && open === 0,
  };
}

/** The `log` records the browser harness writes around a task: `Entering test <name>`, `Leaving setup <name>`. */
const TASK_BOUNDARY = /^(Entering|Leaving) (test|setup) (.*)$/;
/** The `log` record the browser harness writes for a test task it skips, with the condition behind the name when it has one. */
const TASK_SKIPPED = /^Skipping test (.*?)(?: because the following conditions were met: .*)?$/;

/** Times the tasks of each file, and names the skipped ones, from the records the browser harness writes about them. */
function taskTimer(): {
  see(test: string, record: Record<string, unknown>): void;
  /** The tasks of the file's run that ends at `time`, in run order; a task never left ends there. */
  end(
    test: string,
    time: unknown
  ): Pick<RawTestResult, 'tasks' | 'skippedTasks' | 'tasksAllSkipped'>;
} {
  const entered = new Map<string, { name: string; at: number }>();
  const timed = new Map<string, TaskTime[]>();
  const skips = new Map<string, string[]>();
  // Files a test task, not only a setup, was entered in.
  const ran = new Set<string>();
  const leave = (test: string, time: unknown): void => {
    const task = entered.get(test);
    entered.delete(test);
    if (task === undefined || typeof time !== 'number') return;
    timed.set(test, [...(timed.get(test) ?? []), { name: task.name, ms: time - task.at }]);
  };
  return {
    see(test, { message, time }) {
      const text = typeof message === 'string' ? message : '';
      const skipped = TASK_SKIPPED.exec(text)?.[1];
      if (skipped !== undefined) skips.set(test, [...(skips.get(test) ?? []), skipped]);
      const [, edge, kind, name = ''] = TASK_BOUNDARY.exec(text) ?? [];
      if (edge === 'Entering' && kind === 'test') ran.add(test);
      if (edge === undefined || typeof time !== 'number') return;
      if (edge === 'Leaving') {
        if (entered.get(test)?.name === name) leave(test, time);
        return;
      }
      leave(test, time);
      entered.set(test, { name, at: time });
    },
    end(test, time) {
      leave(test, time);
      const tasks = timed.get(test);
      const skippedTasks = skips.get(test);
      const idle = !ran.delete(test);
      timed.delete(test);
      skips.delete(test);
      return {
        ...(tasks === undefined ? {} : { tasks }),
        ...(skippedTasks === undefined ? {} : { skippedTasks }),
        ...(skippedTasks !== undefined && idle ? { tasksAllSkipped: true } : {}),
      };
    },
  };
}

/** xpcshell's head entering a task: `<file> | Starting <function>`, with `setup ` before the name of a setup. */
const XPCSHELL_TASK = /^(.+) \| Starting (?:setup )?(.*)$/;
/** xpcshell's head reporting an error a task threw: `Unexpected exception <name>: <message> at <file>:<line>`. */
const XPCSHELL_THROWN = /^(?:.* - )?Unexpected exception (?:[\w$]+: )?(.*?)(?: at \S*[/:]\S*)?$/s;

/**
 * Reads the `log` records of xpcshell's head. An error a task threw is
 * reported there and not as a test status, so it becomes a red of the task
 * the head announced last, with the exception's own message. A failed
 * assertion ends its task by throwing too: an exception in a file that
 * already holds a red is that red's end and none of its own. A start or an end
 * of the file ends what it announced, so a later throw is not put on it.
 */
function xpcshellThrows(
  redsOf: (test: string) => AssertionFailure[]
): (record: Record<string, unknown>) => void {
  let file: string | undefined;
  let task = '';
  return ({ action, source, level, message, test }) => {
    if ((action === 'test_start' || action === 'test_end') && test === file) file = undefined;
    if (action !== 'log' || source !== 'xpcshell/head.js' || typeof message !== 'string') return;
    const announced = XPCSHELL_TASK.exec(message);
    if (announced !== null) [, file, task = ''] = announced;
    const thrown = level === 'ERROR' ? XPCSHELL_THROWN.exec(message)?.[1] : undefined;
    if (thrown === undefined || file === undefined || (test ?? file) !== file) return;
    if (redsOf(file).length > 0) return;
    redsOf(file).push({
      assertion: task,
      status: 'ERROR',
      expected: 'PASS',
      ...(thrown === '' ? {} : { message: thrown }),
    });
  };
}

/**
 * Parses a raw log. Unknown actions and malformed lines are skipped, so a
 * log truncated by a crash still yields the files that finished.
 *
 * A file's tasks are timed from the `Entering` and `Leaving` records the
 * browser harness logs around each `add_task` and `add_setup` function, and
 * its skipped tasks are those the same harness logs as `Skipping test`. A
 * task with no such record cannot be timed and is left out. Only these
 * records are read, so an xpcshell file, a plain mochitest and a reftest
 * have neither tasks nor skipped tasks.
 *
 * A file's reds are its unexpected `test_status` records from its
 * `test_start` to the next start of the same file, wherever its `test_end`
 * falls among them: xpcshell buffers the output of a file that runs beside
 * others and replays it after the file's end. An error an xpcshell task
 * threw is a red of that task ({@link xpcshellThrows}).
 *
 * No two runs of one file are open at once: mozlog refuses the start of a
 * file that is still running and logs an error in its place.
 *
 * The suite counts as completed only when the log shows it: at least one
 * suite started, every `suite_end` closed a suite that was open, none is
 * left open, and no line before the last is something other than a record.
 * A last line cut off by a killed harness is not held against the log.
 *
 * @param text - The raw log's contents
 */
export function parseRawTestLog(text: string): RawTestLog {
  const results: RawTestResult[] = [];
  const started: string[] = [];
  // Tests whose latest start has no end yet, with the time that start carried.
  const open = new Map<string, unknown>();
  // The reds of each file's run in progress, or of its last run once that ended.
  const failures = new Map<string, AssertionFailure[]>();
  const redsOf = (test: string): AssertionFailure[] => {
    const known = failures.get(test);
    if (known !== undefined) return known;
    const fresh: AssertionFailure[] = [];
    failures.set(test, fresh);
    return fresh;
  };
  const leaks: string[] = [];
  let fault: string | undefined;
  let appExit: string | undefined;
  const suites = suiteTracker();
  const tasks = taskTimer();
  const thrown = xpcshellThrows(redsOf);
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  for (const [index, line] of lines.entries()) {
    const record: Record<string, unknown> | undefined = parseRecord(line);
    if (record === undefined) {
      if (index < lines.length - 1) suites.damaged();
      continue;
    }
    const action = record['action'];
    suites.see(action);
    const leak = leakOf(record);
    if (leak !== undefined) leaks.push(leak);
    fault ??= faultOf(record);
    appExit ??= appExitOf(record);
    thrown(record);
    const test = record['test'];
    const status = record['status'];
    if (typeof test !== 'string') continue;
    if (action === 'test_start') {
      started.push(test);
      open.set(test, record['time']);
      failures.set(test, []);
      tasks.end(test, undefined);
    } else if (action === 'log') {
      tasks.see(test, record);
    } else if (action === 'test_status' && typeof status === 'string' && isUnexpected(record)) {
      const subtest = typeof record['subtest'] === 'string' ? record['subtest'] : '';
      const message = failureMessage(subtest, record['message']);
      redsOf(test).push({
        assertion: subtest,
        status,
        expected: String(record['expected']),
        ...(message === undefined ? {} : { message }),
      });
    } else if (action === 'test_end' && typeof status === 'string') {
      const start = open.get(test);
      const end = record['time'];
      const ran = tasks.end(test, end);
      open.delete(test);
      results.push({
        test,
        status,
        expected: typeof record['expected'] === 'string' ? record['expected'] : status,
        unexpected: isUnexpected(record),
        // The same list keeps filling: xpcshell replays a failed file's statuses after its end.
        failures: redsOf(test),
        ...(isUnexpected(record) &&
        typeof record['message'] === 'string' &&
        record['message'] !== ''
          ? { message: record['message'] }
          : {}),
        ...(typeof end === 'number'
          ? { ...(typeof start === 'number' ? { durationMs: end - start } : {}), endedAt: end }
          : {}),
        ...ran,
      });
    }
  }
  for (const result of results) result.unexpected ||= result.failures.length > 0;
  return {
    results,
    started,
    skipped: results.filter((result) => result.status === 'SKIP').map((result) => result.test),
    unfinished: [...open.keys()],
    openFailures: new Map([...open.keys()].map((test) => [test, redsOf(test)])),
    suiteCompleted: suites.completed(),
    leaks,
    fault,
    appExit,
  };
}

/**
 * Reads and parses a raw log.
 *
 * @param path - The `--log-raw` destination
 * @returns Undefined when the harness never wrote it
 * @throws When the log exists and cannot be read: evidence that is there but
 *   unreadable is not the same as none
 */
export async function readRawTestLog(path: string): Promise<RawTestLog | undefined> {
  const text = await readTextIfExists(path);
  return text === undefined ? undefined : parseRawTestLog(text);
}
