// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import type { Workspace } from '../engine/workspace.js';
import {
  adoptBaselines,
  type ControlSession,
  controlSession,
  describeLabels,
  greenDispatches,
  greenFor,
  type GreenRun,
  judgeLabels,
  judgeMutated,
  labelRefusal,
  matchesLabel,
  unaccounted,
} from './control.js';
import { labelOverlap } from './controlDiff.js';
import type { TestPlan } from './plan.js';
import type { AssertionFailure } from './rawLog.js';
import type { TestRunResult } from './run.js';
import { controlReport } from './verdict.js';

const xpcshell: AssertionFailure = {
  assertion: 'test_wire_three_streams',
  status: 'FAIL',
  expected: 'PASS',
  message: 'the stream settled - false == true',
};
const mochitest: AssertionFailure = {
  assertion: 'the guard holds',
  status: 'FAIL',
  expected: 'PASS',
};

const browserTask: AssertionFailure = {
  assertion: 'test_the_overlay_reaches_the_edges',
  status: 'FAIL',
  expected: 'PASS',
  message: 'the overlay reaches all three inner edges - Got 2, expected 3',
};

/** A mutated run whose repetitions produced these reds. */
function run(...repetitions: AssertionFailure[][]): TestRunResult {
  return {
    plan: { repeat: repetitions.length },
    dispatches: repetitions.map((failures, index) => ({
      run: index + 1,
      files: [{ test: 'a/test_wire.js', failures }],
    })),
  } as unknown as TestRunResult;
}

describe('control labels', () => {
  it('matches an xpcshell red by its task, its whole assertion text, or that text before the details', () => {
    expect(matchesLabel(xpcshell, 'test_wire_three_streams')).toBe(true);
    expect(matchesLabel(xpcshell, 'the stream settled')).toBe(true);
    expect(matchesLabel(xpcshell, 'the stream settled - false == true')).toBe(true);
    expect(matchesLabel(xpcshell, 'the stream')).toBe(false);
    expect(matchesLabel(mochitest, 'the guard holds')).toBe(true);
    expect(matchesLabel(mochitest, 'the guard')).toBe(false);
  });

  it('matches a message by its first line when the details follow on the next ones', () => {
    const listed = { ...browserTask, message: 'every label fits its tile\n  menu: 12px over\n' };
    expect(matchesLabel(listed, 'every label fits its tile')).toBe(true);
    expect(matchesLabel(listed, 'every label')).toBe(false);
    expect(matchesLabel(listed, 'menu: 12px over')).toBe(false);
  });

  it('matches a browser red by its test function or by its assertion message', () => {
    expect(matchesLabel(browserTask, 'test_the_overlay_reaches_the_edges')).toBe(true);
    expect(matchesLabel(browserTask, 'the overlay reaches all three inner edges')).toBe(true);
    expect(
      matchesLabel(browserTask, 'the overlay reaches all three inner edges - Got 2, expected 3')
    ).toBe(true);
    expect(matchesLabel(browserTask, 'the overlay')).toBe(false);
    // A timed-out waitForCondition: its condition's message sits in the details of an uncaught exception.
    const timedOut = {
      ...browserTask,
      message:
        'Uncaught exception in test - the confirmation names the full address - timed out after 50 tries',
    };
    expect(matchesLabel(timedOut, 'the confirmation names the full address')).toBe(true);
    expect(matchesLabel(timedOut, 'Uncaught exception in test')).toBe(true);
    expect(matchesLabel(timedOut, 'the confirmation')).toBe(false);
    // Two assertions of one task: a label for each names both reds, a label for one leaves the other unnamed.
    const second = { ...browserTask, message: 'different pixels reach each edge' };
    expect(
      judgeLabels(
        ['the overlay reaches all three inner edges', 'different pixels reach each edge'],
        [browserTask, second]
      ).matched
    ).toBe(true);
    expect(
      judgeLabels(['the overlay reaches all three inner edges'], [browserTask, second])
    ).toMatchObject({ matched: true, unrelated: [second] });
  });

  it('names the reds of each file, and says why a later xpcshell label cannot go red', () => {
    const files = (suite: string): TestRunResult =>
      ({
        plan: { repeat: 1 },
        dispatches: [
          {
            run: 1,
            suite,
            files: [
              { test: 'u/test_x.js', failures: [xpcshell] },
              { test: 'u/test_y.js', failures: [{ ...xpcshell, assertion: 'test_other' }] },
            ],
          },
        ],
      }) as unknown as TestRunResult;
    expect(labelRefusal(['elsewhere'], files('xpcshell'))).toBe(
      'expected "elsewhere"; the run was red at ' +
        'u/test_x.js: "test_wire_three_streams" (assertion "the stream settled - false == true"); ' +
        'u/test_y.js: "test_other" (assertion "the stream settled - false == true")'
    );
    const stopped = labelRefusal(
      ['test_wire_three_streams', 'test_other', 'test_later'],
      files('xpcshell')
    );
    expect(stopped).toMatch(/An xpcshell file ends at its first failing assertion/);
    expect(stopped).toMatch(
      /name the later one as allowed \(--allow, or "allowed" of a declared control\)/
    );
    // Naming the later one as allowed is what the note asks for.
    expect(
      labelRefusal(['test_wire_three_streams', 'test_other'], files('xpcshell'), ['test_later'])
    ).toBeUndefined();
    expect(
      labelRefusal(['test_wire_three_streams', 'test_other', 'test_later'], files('mochitest'))
    ).not.toMatch(/xpcshell/);
    expect(describeLabels([{ ...browserTask, assertion: '' }])).toBe(
      'assertion "the overlay reaches all three inner edges - Got 2, expected 3"'
    );
  });

  it('needs every label met, and lists the reds no label names', () => {
    expect(judgeLabels(['the stream settled'], [xpcshell]).matched).toBe(true);
    expect(judgeLabels(['the stream settled'], [xpcshell, mochitest])).toMatchObject({
      matched: true,
      unrelated: [mochitest],
    });
    expect(judgeLabels(['elsewhere'], [xpcshell])).toMatchObject({
      matched: false,
      missing: ['elsewhere'],
    });
    expect(judgeLabels([], []).matched).toBe(false);
  });

  it('leaves a red an allowed label names out of the unrelated ones, and requires none of them', () => {
    // The second red is named by an allowed label: nothing is unrelated.
    expect(judgeLabels(['the stream settled'], [xpcshell, mochitest], ['the guard holds'])).toEqual(
      { matched: true, missing: [], unrelated: [] }
    );
    // An allowed label that did not go red changes nothing.
    expect(judgeLabels(['the stream settled'], [xpcshell], ['the guard holds']).matched).toBe(true);
    expect(labelRefusal(['the stream settled'], run([xpcshell]), ['test_later'])).toBeUndefined();
    // An expected label stays required, whatever is allowed.
    expect(judgeLabels(['the guard holds'], [xpcshell], ['the stream settled'])).toMatchObject({
      matched: false,
      missing: ['the guard holds'],
      unrelated: [],
    });
    // Allowed labels alone prove nothing.
    expect(judgeLabels([], [xpcshell], ['the stream settled']).matched).toBe(false);
    // A red no list names is reported and refuses nothing.
    expect(
      judgeLabels(['the stream settled'], [xpcshell, mochitest, browserTask], ['the guard holds'])
    ).toMatchObject({ matched: true, unrelated: [browserTask] });
    expect(
      labelRefusal(['the stream settled'], run([xpcshell, browserTask]), ['the guard holds'])
    ).toBeUndefined();
    expect(
      labelRefusal(['the stream closed'], run([xpcshell, browserTask]), ['the guard holds'])
    ).toBe(
      'expected "the stream closed" (allowed besides: "the guard holds"); the run was red at ' +
        '"test_wire_three_streams" (assertion "the stream settled - false == true"), ' +
        '"test_the_overlay_reaches_the_edges" (assertion "the overlay reaches all three inner edges - Got 2, expected 3")'
    );
    // With repetitions, each one needs every expected label; an allowed one may come and go.
    expect(
      labelRefusal(['the stream settled'], run([xpcshell, mochitest], [xpcshell]), [
        'the guard holds',
      ])
    ).toBeUndefined();
    expect(
      labelRefusal(['the stream settled'], run([xpcshell], [mochitest]), ['the guard holds'])
    ).toMatch(/in every repetition; repetition 2/);
  });

  it('supports trailing * prefix matching on allowed labels only, never on expected or bare *', () => {
    const tripwire: AssertionFailure = {
      assertion: 'test_palette_clean',
      status: 'FAIL',
      expected: 'PASS',
      message: 'no unprefixed token: --accent-1, --accent-2 - Got 2, expected 0',
    };
    const timedOut: AssertionFailure = {
      assertion: 'test_wait',
      status: 'FAIL',
      expected: 'PASS',
      message: 'Uncaught exception in test - Error: row 42 never settled - timed out',
    };
    // Trailing * prefix matches allowed assertion message, uncaught exception message, and assertion name.
    expect(
      judgeLabels(['the stream settled'], [xpcshell, tripwire], ['no unprefixed token:*'])
    ).toEqual({ matched: true, missing: [], unrelated: [] });
    expect(judgeLabels(['the stream settled'], [xpcshell, timedOut], ['Error: row *'])).toEqual({
      matched: true,
      missing: [],
      unrelated: [],
    });
    expect(judgeLabels(['the stream settled'], [xpcshell, tripwire], ['test_palette_*'])).toEqual({
      matched: true,
      missing: [],
      unrelated: [],
    });
    // Expected labels stay strictly exact: trailing * is literal, not a wildcard.
    expect(judgeLabels(['no unprefixed token:*'], [tripwire])).toMatchObject({
      matched: false,
      missing: ['no unprefixed token:*'],
      unrelated: [tripwire],
    });
    // Bare "*" or whitespace-only prefix "*" does not match arbitrary failures.
    expect(judgeLabels(['the stream settled'], [xpcshell, tripwire], ['*'])).toMatchObject({
      matched: true,
      unrelated: [tripwire],
    });
    expect(judgeLabels(['the stream settled'], [xpcshell, tripwire], ['  *'])).toMatchObject({
      matched: true,
      unrelated: [tripwire],
    });
  });

  it('refuses a label that is both expected and allowed', () => {
    expect(labelOverlap(['a', 'b'], ['c'])).toBeUndefined();
    expect(labelOverlap(['a', 'b'], [])).toBeUndefined();
    expect(labelOverlap(['a', 'b'], ['b', 'c', 'b'])).toBe(
      'A label is either expected or allowed, not both: "b".'
    );
  });

  it('names every label a red carried, so a refusal can be copied into --expect', () => {
    expect(describeLabels([xpcshell, mochitest])).toBe(
      '"test_wire_three_streams" (assertion "the stream settled - false == true"), "the guard holds"'
    );
    expect(describeLabels([])).toBe('no failing assertion');
    expect(labelRefusal(['the stream closed'], run([xpcshell]))).toBe(
      'expected "the stream closed"; the run was red at "test_wire_three_streams" (assertion "the stream settled - false == true")'
    );
  });

  it('holds each repetition to every label, and counts an unexpected pass for nobody', () => {
    const unexpectedPass = { ...xpcshell, status: 'PASS', expected: 'FAIL' };
    expect(labelRefusal(['the stream settled'], run([xpcshell], [unexpectedPass]))).toMatch(
      /repetition 2/
    );
    expect(labelRefusal(['the stream settled'], run([xpcshell]))).toBeUndefined();
  });
});

describe('what a mutated run holds beyond its failing assertions', () => {
  const failing = { test: 'a/browser_focus.js', started: true, finished: true, status: 'OK' };
  const mutatedRun = (files: Record<string, unknown>[], kind = 'test-failures'): TestRunResult =>
    ({
      plan: { repeat: 1 },
      dispatches: [{ run: 1, paths: ['a'], verdict: { kind }, files }],
    }) as unknown as TestRunResult;

  it('is nothing when every file ran to its end and each red file shows an assertion', () => {
    const run = mutatedRun([
      { ...failing, expected: 'OK', failures: [mochitest] },
      {
        test: 'a/browser_other.js',
        started: true,
        finished: true,
        status: 'OK',
        expected: 'OK',
        failures: [],
      },
      {
        test: 'a/test_x.js',
        started: true,
        finished: true,
        status: 'FAIL',
        expected: 'PASS',
        failures: [xpcshell],
      },
    ]);
    expect(unaccounted(['the guard holds'], run)).toBeUndefined();
  });

  it('names a file that crashed beside the expected red, so the control is not caught', () => {
    const run = mutatedRun([
      { ...failing, expected: 'OK', failures: [mochitest] },
      {
        test: 'a/browser_crash.js',
        started: true,
        finished: true,
        status: 'CRASH',
        expected: 'OK',
        failures: [],
      },
    ]);
    // The labels alone are met, also with an allowed label beside them: a crash is no red a label names.
    expect(labelRefusal(['the guard holds'], run)).toBeUndefined();
    expect(labelRefusal(['the guard holds'], run, ['a later red'])).toBeUndefined();
    expect(unaccounted(['the guard holds'], run)).toBe(
      'expected "the guard holds" to go red in a run that ends; besides its failing assertions the run had a/browser_crash.js ended CRASH'
    );
  });

  it('names a subtest that timed out beside the expected red of an ordinary file end', () => {
    const timeout = { assertion: 'the wait', status: 'TIMEOUT', expected: 'PASS' };
    const run = mutatedRun([{ ...failing, expected: 'OK', failures: [mochitest, timeout] }]);
    expect(unaccounted(['the guard holds'], run)).toBe(
      'expected "the guard holds" to go red in a run that ends; besides its failing assertions the run had a/browser_focus.js with "the wait" ending TIMEOUT'
    );
  });

  it('matches trailing * prefix allowed labels for file-level TIMEOUT endings without weakening CRASH checks', () => {
    const timedOut = mutatedRun([
      {
        test: 'a/test_hang.js',
        started: true,
        finished: true,
        status: 'TIMEOUT',
        expected: 'OK',
        message: 'Test timed out after 300s',
        failures: [xpcshell],
      },
    ]);
    expect(unaccounted(['the stream settled'], timedOut, ['Test timed out*'])).toBeUndefined();
    expect(unaccounted(['the stream settled'], timedOut, ['*'])).toMatch(/ended TIMEOUT/);
    const crashed = mutatedRun([
      {
        test: 'a/test_crash.js',
        started: true,
        finished: true,
        status: 'CRASH',
        expected: 'OK',
        message: 'Test timed out',
        failures: [xpcshell],
      },
    ]);
    expect(unaccounted(['the stream settled'], crashed, ['Test timed out*'])).toMatch(
      /ended CRASH/
    );
  });

  it('names a timeout, a file that never started or never finished, a red with no assertion, and a dispatch that was no test failure', () => {
    const run = mutatedRun([
      {
        test: 'a/t.js',
        started: true,
        finished: true,
        status: 'TIMEOUT',
        expected: 'OK',
        failures: [],
      },
      { test: 'a/n.js', started: false, finished: false, failures: [] },
      { test: 'a/u.js', started: true, finished: false, failures: [] },
      {
        test: 'a/e.js',
        started: true,
        finished: true,
        status: 'ERROR',
        expected: 'OK',
        failures: [],
        message: 'uncaught',
      },
    ]);
    expect(unaccounted(['x'], run)).toContain(
      'a/t.js ended TIMEOUT; a/n.js never started; a/u.js never finished; a/e.js ended ERROR with no failing assertion (uncaught)'
    );
    expect(unaccounted(['x'], mutatedRun([], 'crash'))).toContain('a ended as crash');
  });

  it('names the file whose browser stopped answering, not only that the dispatch crashed', () => {
    const hung = {
      test: 'a/browser_hang.js',
      started: true,
      finished: false,
      status: 'TIMEOUT',
      timedOut: true,
      failures: [],
    };
    expect(unaccounted(['x'], mutatedRun([hung], 'crash'))).toBe(
      'expected "x" to go red in a run that ends; besides its failing assertions the run had a/browser_hang.js timed out'
    );
  });

  it('takes an allowed label that is what the harness said of a file that timed out, and no such label for a crash', () => {
    const ended = (status: string, message: string): Record<string, unknown>[] => [
      {
        test: 'u/test_purge.js',
        started: true,
        finished: true,
        status,
        expected: 'PASS',
        failures: [xpcshell],
        message,
      },
    ];
    const timedOut = mutatedRun(ended('TIMEOUT', 'Test timed out'));
    expect(unaccounted(['x'], timedOut)).toContain('u/test_purge.js ended TIMEOUT');
    expect(unaccounted(['x'], timedOut, ['Test timed out'])).toBeUndefined();
    expect(
      unaccounted(['x'], mutatedRun(ended('CRASH', 'Test crashed')), ['Test crashed'])
    ).toContain('u/test_purge.js ended CRASH');
  });
});

describe('greenDispatches', () => {
  const A = 'browser/test/browser_a.js';
  const B = 'browser/test/browser_b.js';
  const file = (test: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    test,
    planned: true,
    started: true,
    finished: true,
    unexpected: false,
    failures: [],
    ...extra,
  });
  const ran = (
    path: string,
    repetition = 1,
    extra: Record<string, unknown> = {}
  ): Record<string, unknown> => ({
    run: repetition,
    suite: 'mochitest',
    paths: [path],
    exitCode: 0,
    attempts: 1,
    verdict: { kind: 'pass' },
    silentSegfault: false,
    files: [file(path)],
    ...extra,
  });
  const planned = (path: string): Record<string, unknown> => ({
    suite: 'mochitest',
    paths: [path],
    restart: false,
  });
  /** A passed run of A and B, one browser each, with `plan` and `rest` laid over it. */
  const lane = (
    dispatches: Record<string, unknown>[],
    plan: Record<string, unknown> = {},
    rest: Record<string, unknown> = {}
  ): TestRunResult =>
    ({
      pass: true,
      plan: { repeat: 1, headed: false, dispatches: [planned(A), planned(B)], ...plan },
      dispatches,
      ...rest,
    }) as unknown as TestRunResult;

  it('gives the invocations that passed with nothing unexpected; the window is recorded beside them, not in them', () => {
    expect(greenDispatches(lane([ran(A), ran(B)]))).toEqual([planned(A), planned(B)]);
    // What a headed run passed is told apart from a headless one where it is taken: see `greenFor`.
    expect(greenDispatches(lane([ran(A), ran(B)], { headed: true }))).toEqual([
      planned(A),
      planned(B),
    ]);
  });

  it.each([
    ['was retried after a harness failure', { attempts: 2 }],
    ['did not end as a pass', { verdict: { kind: 'test-failures' } }],
    ['exited non-zero', { exitCode: 1 }],
    ['died without a word', { silentSegfault: true }],
    ['holds an unexpected result', { files: [file(A, { unexpected: true })] }],
    ['holds a failed assertion', { files: [file(A, { failures: [mochitest] })] }],
    ['holds a file that never finished', { files: [file(A, { finished: false })] }],
    ['holds a file the harness skipped', { files: [file(A, { skipped: true })] }],
    ['holds no record of its file', { files: [] }],
    [
      'holds an unexpected result the harness wrote beside its file',
      { files: [file(A), file('automation.py', { planned: false, unexpected: true })] },
    ],
  ])('leaves out an invocation that %s', (_what, extra) => {
    expect(greenDispatches(lane([ran(A, 1, extra), ran(B)]))).toEqual([planned(B)]);
  });

  it('takes nothing from a run that was red, moved under the harness, or ran its tests another way', () => {
    const both = [ran(A), ran(B)];
    expect(greenDispatches(lane(both, {}, { pass: false }))).toEqual([]);
    expect(greenDispatches(lane(both, {}, { engineMoved: ['browser/base/x.js'] }))).toEqual([]);
    expect(greenDispatches(lane(both, { env: { SUITE_SETTING: 'on' } }))).toEqual([]);
    expect(greenDispatches(lane(both, { machArgs: ['--setpref=a=b'] }))).toEqual([]);
    expect(greenDispatches(lane(both, { uploadDir: '/tmp/upload' }))).toEqual([]);
    expect(greenDispatches(lane(both, { shuffle: 7 }))).toEqual([]);
    expect(greenDispatches(lane(both, { throttle: true }))).toEqual([]);
    expect(greenDispatches(lane(both, { profileFiles: ['/p/prefs.js'] }))).toEqual([]);
    expect(greenDispatches(lane(both, { coverageDir: '/tmp/cov' }))).toEqual([]);
  });

  it('takes a run whose environment and upload directory its lane declares neutral, and nothing else it sets', () => {
    const both = [ran(A), ran(B)];
    const set = { env: { GUARD: '/out/guard.json', SUITE_SETTING: 'on' }, uploadDir: '/out/up' };
    const neutral = { env: ['GUARD', 'SUITE_SETTING'], uploadDir: true };
    expect(greenDispatches(lane(both, set), neutral)).toEqual([planned(A), planned(B)]);
    // A name the declaration leaves out, an upload directory it does not name, and mach arguments in any case.
    expect(greenDispatches(lane(both, set), { ...neutral, env: ['GUARD'] })).toEqual([]);
    expect(greenDispatches(lane(both, set), { env: neutral.env })).toEqual([]);
    expect(greenDispatches(lane(both, { ...set, machArgs: ['--setpref=a=b'] }), neutral)).toEqual(
      []
    );
    // The chunks of a split run are held to the same: each has its own upload directory.
    const chunks = [
      { index: 1, tests: [], dispatches: [planned(A), planned(B)], uploadDir: '/c1' },
    ];
    expect(greenDispatches(lane(both, { chunks }))).toEqual([]);
    expect(greenDispatches(lane(both, { chunks }), { uploadDir: true })).toEqual([
      planned(A),
      planned(B),
    ]);
  });

  it('asks every repetition of a stress run to have passed', () => {
    const twice = { repeat: 2 };
    expect(greenDispatches(lane([ran(A, 1), ran(B, 1), ran(A, 2), ran(B, 2)], twice))).toHaveLength(
      2
    );
    expect(
      greenDispatches(
        lane([ran(A, 1), ran(B, 1), ran(A, 2, { verdict: { kind: 'crash' } }), ran(B, 2)], twice)
      )
    ).toEqual([planned(B)]);
    expect(greenDispatches(lane([ran(A, 1), ran(B, 1), ran(B, 2)], twice))).toEqual([planned(B)]);
  });
});

describe('greenFor', () => {
  const A = 'browser/test/browser_a.js';
  const B = 'browser/test/browser_b.js';
  const dispatch = (path: string): GreenRun['dispatches'][number] => ({
    suite: 'mochitest',
    paths: [path],
    restart: false,
  });
  const green = (extra: Partial<GreenRun> = {}): GreenRun => ({
    from: 'lane:a',
    engineDir: '/e',
    tree: 'tree-1',
    headed: false,
    build: 'built-1',
    dispatches: [dispatch(A)],
    ...extra,
  });
  const plan = (extra: Record<string, unknown> = {}): TestPlan =>
    ({ repeat: 1, headed: false, dispatches: [dispatch(A)], ...extra }) as unknown as TestPlan;
  const take = (run: GreenRun, wanted: TestPlan = plan()): string | undefined =>
    greenFor(wanted, [run], 'tree-1', 'built-1')?.from;

  it('takes a run of the same tree, build and window that passed every invocation of the plan', () => {
    expect(take(green())).toBe('lane:a');
    expect(take(green({ headed: true }), plan({ headed: true }))).toBe('lane:a');
    expect(take(green({ dispatches: [dispatch(A), dispatch(B)] }))).toBe('lane:a');
  });

  it('takes no headed run for a headless control and no headless run for a headed one', () => {
    expect(take(green({ headed: true }))).toBeUndefined();
    expect(take(green({ headed: false }), plan({ headed: true }))).toBeUndefined();
  });

  it('takes no run of another build or tree', () => {
    expect(take(green({ build: 'built-2' }))).toBeUndefined();
    expect(take(green({ tree: 'tree-2' }))).toBeUndefined();
  });

  it('takes no run that left out an invocation of the plan, or a plan that is repeated or runs another way', () => {
    expect(take(green({ dispatches: [dispatch(B)] }))).toBeUndefined();
    expect(take(green(), plan({ dispatches: [dispatch(A), dispatch(B)] }))).toBeUndefined();
    expect(take(green(), plan({ repeat: 2 }))).toBeUndefined();
    expect(take(green(), plan({ env: { SUITE_SETTING: 'on' } }))).toBeUndefined();
  });

  it('takes an invocation that ran the files of the plan among others only under the file rule', () => {
    const both = green({ dispatches: [{ suite: 'mochitest', paths: [B, A], restart: false }] });
    expect(take(both)).toBeUndefined();
    expect(greenFor(plan(), [both], 'tree-1', 'built-1', 'file')?.from).toBe('lane:a');
    // Still the same suite, the same restart mode, every file of the plan, and the same tree and build.
    const other: GreenRun['dispatches'][number] = {
      suite: 'xpcshell',
      paths: [A, B],
      restart: false,
    };
    expect(
      greenFor(plan(), [green({ dispatches: [other] })], 'tree-1', 'built-1', 'file')
    ).toBeUndefined();
    const restarting = green({
      dispatches: [{ suite: 'mochitest', paths: [A, B], restart: true }],
    });
    expect(greenFor(plan(), [restarting], 'tree-1', 'built-1', 'file')).toBeUndefined();
    const two = plan({
      dispatches: [{ suite: 'mochitest', paths: [A, 'browser/test/browser_c.js'], restart: false }],
    });
    expect(greenFor(two, [both], 'tree-1', 'built-1', 'file')).toBeUndefined();
    expect(greenFor(plan(), [both], 'tree-1', 'built-2', 'file')).toBeUndefined();
  });

  it('takes nothing under the run rule', () => {
    expect(greenFor(plan(), [green()], 'tree-1', 'built-1', 'run')).toBeUndefined();
  });
});

describe('adoptBaselines', () => {
  const A = 'browser/test/browser_a.js';
  const dispatch = (path: string): GreenRun['dispatches'][number] => ({
    suite: 'mochitest',
    paths: [path],
    restart: false,
  });
  const plan = (extra: Record<string, unknown> = {}): TestPlan =>
    ({
      repeat: 1,
      headed: false,
      dispatches: [dispatch(A)],
      tests: [{ path: A }],
      ...extra,
    }) as unknown as TestPlan;
  const workspaceOf = (
    engineDir: string,
    controlBaseline?: 'invocation' | 'file' | 'run'
  ): Workspace =>
    ({
      engineDir,
      project: {
        config: { gate: { ...(controlBaseline === undefined ? {} : { controlBaseline }) } },
      },
    }) as unknown as Workspace;
  const readySession = (engineTree = 'tree-1', buildId = 'built-1'): ControlSession => {
    const session = controlSession();
    session.engineTree = engineTree;
    session.buildFreshFor = engineTree;
    session.buildIdentity = buildId;
    return session;
  };
  const green = (extra: Partial<GreenRun> = {}): GreenRun => ({
    from: 'lane:a',
    engineDir: '/w1/engine',
    tree: 'tree-1',
    headed: false,
    build: 'built-w1',
    currentRun: true,
    dispatches: [dispatch(A)],
    ...extra,
  });

  it('adopts a matching-tree current-run lane from another workspace when crossWorkspace is true', async () => {
    const session = readySession('tree-1', 'built-w2');
    const p = plan();
    const adopted = await adoptBaselines(workspaceOf('/w2/engine'), session, [p], [green()], {
      crossWorkspace: true,
    });
    expect(adopted).toEqual([p]);
    expect([...session.green.values()]).toEqual([{ engine: 'tree-1', from: 'lane:a' }]);
  });

  it('rejects cross-workspace baselines when disabled, on tree or window mismatch, or on resumed/unbuilt runs', async () => {
    const p = plan();
    // Disabled by default:
    expect(await adoptBaselines(workspaceOf('/w2/engine'), readySession(), [p], [green()])).toEqual(
      []
    );
    // Tree mismatch:
    expect(
      await adoptBaselines(
        workspaceOf('/w2/engine'),
        readySession('tree-2', 'built-w2'),
        [p],
        [green()],
        { crossWorkspace: true }
      )
    ).toEqual([]);
    // Headed mismatch:
    expect(
      await adoptBaselines(
        workspaceOf('/w2/engine'),
        readySession('tree-1', 'built-w2'),
        [plan({ headed: true })],
        [green({ headed: false })],
        { crossWorkspace: true }
      )
    ).toEqual([]);
    // Resumed (currentRun: false / omitted):
    const omitted = green();
    delete omitted.currentRun;
    for (const candidate of [green({ currentRun: false }), omitted]) {
      expect(
        await adoptBaselines(
          workspaceOf('/w2/engine'),
          readySession('tree-1', 'built-w2'),
          [p],
          [candidate],
          { crossWorkspace: true }
        )
      ).toEqual([]);
    }
    // Interrupted or unbuilt build identity:
    for (const build of ['interrupted', 'unbuilt']) {
      expect(
        await adoptBaselines(
          workspaceOf('/w2/engine'),
          readySession('tree-1', 'built-w2'),
          [p],
          [green({ build })],
          { crossWorkspace: true }
        )
      ).toEqual([]);
    }
    // Same-workspace stale build is still rejected even when crossWorkspace is true:
    expect(
      await adoptBaselines(
        workspaceOf('/w1/engine'),
        readySession('tree-1', 'built-newer'),
        [p],
        [green({ engineDir: '/w1/engine', build: 'built-older', currentRun: true })],
        { crossWorkspace: true }
      )
    ).toEqual([]);
  });
});

describe('judgeMutated with expectCrash', () => {
  const base = { targets: ['a.js'], engine: 'tree', diff: 'hash', red: [], unexpected: [] };
  const mutated = (partial: Record<string, unknown>): TestRunResult =>
    ({
      pass: false,
      reason: 'crash',
      plan: { repeat: 1 },
      dispatches: [
        {
          run: 1,
          exitCode: 1,
          verdict: { kind: 'crash', failureLine: 'PROCESS-CRASH | t.js | application crashed' },
          silentSegfault: false,
          files: [],
        },
      ],
      ...partial,
    }) as unknown as TestRunResult;

  it('catches positive crash evidence: crash markers, signal exits, CRASH status, silent segfaults, and crash-message failure lines', () => {
    expect(
      judgeMutated({ expect: [], allow: [], expectCrash: true }, mutated({}), base)
    ).toMatchObject({ outcome: 'caught', expectCrash: true });

    expect(
      judgeMutated(
        { expect: [], allow: [], expectCrash: true },
        mutated({
          dispatches: [
            {
              run: 1,
              exitCode: 139,
              verdict: { kind: 'crash' },
              silentSegfault: false,
              files: [],
            },
          ],
        }),
        base
      )
    ).toMatchObject({ outcome: 'caught', expectCrash: true });

    expect(
      judgeMutated(
        { expect: [], allow: [], expectCrash: true },
        mutated({
          reason: 'test-failures',
          dispatches: [
            {
              run: 1,
              exitCode: 1,
              verdict: { kind: 'test-failures' },
              silentSegfault: false,
              files: [
                {
                  test: 't.js',
                  started: true,
                  finished: true,
                  unexpected: true,
                  status: 'CRASH',
                  failures: [],
                },
              ],
            },
          ],
        }),
        base
      )
    ).toMatchObject({ outcome: 'caught', expectCrash: true });

    expect(
      judgeMutated(
        { expect: [], allow: [], expectCrash: true },
        mutated({
          reason: 'test-failures',
          dispatches: [
            {
              run: 1,
              exitCode: 1,
              verdict: { kind: 'test-failures' },
              silentSegfault: false,
              files: [
                {
                  test: 't.js',
                  started: true,
                  finished: true,
                  unexpected: true,
                  status: 'FAIL',
                  message: 'xpcshell return code: -11',
                  failures: [
                    {
                      assertion: 't.js',
                      status: 'FAIL',
                      expected: 'PASS',
                      message: 'PROCESS-CRASH | t.js | SIGSEGV',
                    },
                  ],
                },
              ],
            },
          ],
        }),
        base
      )
    ).toMatchObject({ outcome: 'caught', expectCrash: true });

    expect(
      judgeMutated(
        { expect: [], allow: [], expectCrash: true },
        mutated({
          reason: 'test-failures',
          dispatches: [
            {
              run: 1,
              exitCode: 0,
              verdict: { kind: 'test-failures' },
              silentSegfault: true,
              files: [],
            },
          ],
        }),
        base
      )
    ).toMatchObject({ outcome: 'caught', expectCrash: true });
  });

  it('rejects passes, timeouts, harness glitches without crash evidence, unstarted files, and plain JS exceptions', () => {
    expect(
      judgeMutated({ expect: [], allow: [], expectCrash: true }, mutated({ pass: true }), base)
    ).toMatchObject({ outcome: 'missed' });

    for (const [label, partial, expectedWhy] of [
      [
        'bare reason=crash without crash evidence',
        {
          reason: 'crash',
          dispatches: [
            { run: 1, exitCode: 1, verdict: { kind: 'crash' }, silentSegfault: false, files: [] },
          ],
        },
        'without crash evidence',
      ],
      [
        'no-output timeout signature before any test started',
        {
          reason: 'crash',
          dispatches: [
            {
              run: 1,
              exitCode: 1,
              verdict: {
                kind: 'crash',
                signature: {
                  reason: 'no-output timeout before any test started',
                  line: 'application timed out after 370 seconds with no output',
                },
              },
              silentSegfault: false,
              files: [],
            },
          ],
        },
        'timed out instead of crashing',
      ],
      [
        'exit 0 without completed suite summary signature',
        {
          reason: 'crash',
          dispatches: [
            {
              run: 1,
              exitCode: 0,
              verdict: {
                kind: 'crash',
                signature: {
                  reason: 'the harness exited 0 without a completed suite summary',
                  line: 'exit 0',
                },
              },
              silentSegfault: false,
              files: [],
            },
          ],
        },
        'without crash evidence',
      ],
      [
        'assertion failure',
        {
          reason: 'test-failures',
          dispatches: [
            {
              run: 1,
              exitCode: 1,
              verdict: { kind: 'test-failures' },
              silentSegfault: false,
              files: [
                {
                  test: 't.js',
                  started: true,
                  finished: true,
                  unexpected: true,
                  failures: [mochitest],
                },
              ],
            },
          ],
        },
        'failed assertions instead of crashing',
      ],
      [
        'timedOut file',
        {
          reason: 'crash',
          dispatches: [
            {
              run: 1,
              exitCode: 15,
              verdict: { kind: 'crash' },
              silentSegfault: false,
              files: [
                {
                  test: 't.js',
                  started: true,
                  finished: false,
                  timedOut: true,
                  unexpected: true,
                  status: 'TIMEOUT',
                  failures: [],
                },
              ],
            },
          ],
        },
        'timed out instead of crashing',
      ],
      [
        'TIMEOUT status',
        {
          reason: 'test-failures',
          dispatches: [
            {
              run: 1,
              exitCode: 1,
              verdict: { kind: 'test-failures' },
              silentSegfault: false,
              files: [
                {
                  test: 't.js',
                  started: true,
                  finished: true,
                  unexpected: true,
                  status: 'TIMEOUT',
                  failures: [],
                },
              ],
            },
          ],
        },
        'timed out instead of crashing',
      ],
      [
        'plain JS exception without crash marker',
        {
          reason: 'test-failures',
          dispatches: [
            {
              run: 1,
              exitCode: 1,
              verdict: { kind: 'test-failures' },
              silentSegfault: false,
              files: [
                {
                  test: 't.js',
                  started: true,
                  finished: true,
                  unexpected: true,
                  status: 'FAIL',
                  message: 'ReferenceError: x is not defined',
                  failures: [],
                },
              ],
            },
          ],
        },
        'without crash evidence',
      ],
      [
        'never-started file',
        {
          reason: 'test-failures',
          dispatches: [
            {
              run: 1,
              exitCode: 1,
              verdict: { kind: 'test-failures' },
              silentSegfault: false,
              files: [
                {
                  test: 't.js',
                  started: false,
                  finished: false,
                  unexpected: true,
                  failures: [],
                },
              ],
            },
          ],
        },
        'did not start or finish',
      ],
      [
        'crash before any planned test starts even with crash signature',
        {
          reason: 'crash',
          dispatches: [
            {
              run: 1,
              exitCode: 139,
              verdict: { kind: 'crash' },
              silentSegfault: true,
              files: [
                {
                  test: 't.js',
                  planned: true,
                  started: false,
                  finished: false,
                  unexpected: true,
                  failures: [],
                },
                {
                  test: 'unplanned.js',
                  planned: false,
                  started: true,
                  finished: true,
                  unexpected: false,
                  failures: [],
                },
              ],
            },
          ],
        },
        'did not start or finish',
      ],
    ] as const) {
      const judged = judgeMutated(
        { expect: [], allow: [], expectCrash: true },
        mutated(partial),
        base
      );
      expect(judged, label).toMatchObject({
        outcome: 'wrong-red',
        expectCrash: true,
        why: expect.stringContaining(expectedWhy) as string,
      });
    }
  });

  it('uses crash-specific wording in controlReport when expectCrash is set', () => {
    const caught = controlReport({
      outcome: 'caught',
      expectCrash: true,
      targets: ['a.js'],
    });
    expect(caught.lines.at(-1)).toBe(
      'Negative control caught: the mutated run crashed as expected.'
    );
    const wrongRed = controlReport({
      outcome: 'wrong-red',
      expectCrash: true,
      targets: ['a.js'],
      why: 'the mutated run timed out instead of crashing',
    });
    expect(wrongRed.lines.at(-1)).toContain('did not crash as expected');
    expect(wrongRed.failure?.message).toContain(
      'The negative control went red without crashing as expected'
    );
    expect(wrongRed.failure?.hint).toContain('--expect-crash');
  });
});
