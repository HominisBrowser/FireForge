// SPDX-License-Identifier: EUPL-1.2
/**
 * Whole test runs in a synthetic workspace whose stand-in `mach` plays the
 * harness: it prints scripted output, writes the raw log where `--log-raw`
 * says, and can leave a helper behind. A control's mutation edits the
 * script the stand-in follows, which is what a real mutation does to the
 * behaviour a test observes.
 */
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { build } from '../engine/build.js';
import type { Workspace } from '../engine/workspace.js';
import { captureWorktree } from '../git/capture.js';
import { exists } from '../kernel/fs.js';
import { acquireLock, readLockStatus } from '../kernel/lock.js';
import { isProcessAlive } from '../kernel/process/identity.js';
import { resetShutdown, runShutdown } from '../kernel/signals.js';
import { useMachSandbox } from '../testing/engine.js';
import { type MachScript, readMachLog, scriptMach } from '../testing/firefox.js';
import {
  calls,
  directScript,
  harnessScript,
  makeTestWorkspace,
  runRequest,
  TEST_PATHS,
  writeScriptMutation,
} from '../testing/harness.js';
import { countScans } from '../testing/scanner.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { runControl } from './control.js';
import { startTurn } from './host.js';
import { planTests } from './plan.js';
import { holdsPortsExclusively, runTests, type TestRunResult } from './run.js';
import { buildIdentity, isRecordedGreen, keepGreens, openRunDirectory } from './runDirectory.js';
import { controlReport, runReport } from './verdict.js';

const dir = useTempDir();
const printed = useMachSandbox();

const { browserDir: FORK, browserA: A, browserB: B, xpcshellX: X, xpcshellY: Y } = TEST_PATHS;
const SCRIPT = '.mach-state/script-mochitest.json';
const xpcshell = (files: readonly string[]): MachScript => harnessScript(files, {}, 'xpcshell');

/** Builds a workspace whose xpcshell harness can be started without mach, and is this `sh` script. */
async function directXpcshell(ws: Workspace, script: string): Promise<void> {
  const python = '_virtualenvs/common/bin/python3';
  await writeTree(ws.objDir, {
    [python]: `#!/bin/sh\n${script}`,
    '_tests/xpcshell/xpcshell.toml': '',
    [`_tests/xpcshell/${X}`]: '',
    'dist/bin/xpcshell': '',
  });
  await chmod(join(ws.objDir, python), 0o755);
  await writeTree(ws.engineDir, { 'testing/xpcshell/runxpcshelltests.py': '' });
  await build(ws);
}

describe('runTests', () => {
  it('passes a green browser-chrome file, judged from its raw log, and records the run', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const result = await runRequest(ws, { paths: [A] });
    expect(result).toMatchObject({ pass: true, reaped: 0 });
    expect(result.dispatches[0]?.files).toEqual([
      {
        test: A,
        run: 1,
        dispatch: 1,
        planned: true,
        started: true,
        finished: true,
        status: 'OK',
        expected: 'OK',
        unexpected: false,
        durationMs: 400,
        endedAt: 1400,
        failures: [],
      },
    ]);
    const [args] = await calls(ws, 'mochitest');
    expect(args?.[1]).toBe('--headless');
    expect(args?.some((arg) => arg.startsWith('--log-raw='))).toBe(true);
    expect(args?.at(-1)).toBe(A);
    const env = (await readMachLog(ws.engineDir)).at(-1)?.env ?? {};
    expect(env['FIREFORGE_TEST_ENGINE']).toBe(ws.engineDir);
    expect(env['FIREFORGE_TEST_RUN']).toMatch(/^\d{8}T\d{6}-/);
    expect(await readFile(result.log, 'utf8')).toContain(`TEST_START: ${A}`);
    const report = runReport(result, { results: '/r.json' });
    expect(report.fields).toMatchObject({ checks: 3, unexpected: 0, results: '/r.json' });
    expect(report.failure).toBeUndefined();
  });

  it('gives each browser file its own browser and reports a red with its assertion label', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', {
      byArg: {
        [A]: harnessScript([A]),
        [B]: harnessScript([B], { [B]: 'the tile keeps its size' }),
      },
    });
    const result = await runRequest(ws, { paths: [FORK] });
    expect(result).toMatchObject({ pass: false, reason: 'test-failures' });
    expect(result.dispatches.map((entry) => entry.verdict.kind)).toEqual(['pass', 'test-failures']);
    expect(result.dispatches[1]?.files[0]?.failures).toEqual([
      { assertion: 'the tile keeps its size', status: 'FAIL', expected: 'PASS' },
    ]);
    const report = runReport(result);
    expect(report.fields).toMatchObject({ reason: 'test-failures', shards: '1/2' });
    expect(report.failure).toMatchObject({ code: 'test-failure', exitCode: 5 });
    expect(report.lines.join('\n')).toContain(`${B}: FAIL (expected PASS) the tile keeps its size`);
  });

  it('runs browser files in one browser, or restarting between them, and fails a file that never started', async () => {
    const ws = await makeTestWorkspace(dir());
    const partial = harnessScript([A]);
    await scriptMach(ws.engineDir, 'mochitest', partial);
    const result = await runRequest(ws, { paths: [A, B], dispatch: 'one-browser' });
    expect(result.reason).toBe('test-failures');
    expect(result.dispatches[0]?.verdict.incomplete).toMatchObject({ firstUnstarted: B });
    expect(result.dispatches[0]?.files.find((file) => file.test === B)).toMatchObject({
      started: false,
      finished: false,
    });
    expect(runReport(result).fields).toMatchObject({ started: '1/2', 'first-unstarted': B });

    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A, B]));
    expect((await runRequest(ws, { paths: [FORK], dispatch: 'standalone' })).pass).toBe(true);
    // An invocation per file, each in the harness's standalone mode.
    const [first = [], last = []] = (await calls(ws, 'mochitest')).slice(-2);
    expect(first).toContain('--restart-between-tests');
    expect(last).toContain('--restart-between-tests');
    expect([first.at(-1), last.at(-1)]).toEqual([A, B]);
  });

  it('runs xpcshell files in one invocation with a temporary directory of their own', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'xpcshell-test', xpcshell([X, Y]));
    const upload = join(dir(), 'uploads', 'new');
    const result = await runRequest(ws, {
      paths: [TEST_PATHS.xpcshellDir],
      env: { SUITE_SETTING: 'on', MOZ_UPLOAD_DIR: upload },
    });
    expect(result.pass).toBe(true);
    // The upload directory the environment names is there before the harness starts.
    expect(await exists(upload)).toBe(true);
    const call = (await readMachLog(ws.engineDir)).at(-1);
    expect(call?.args.slice(-2)).toEqual([X, Y]);
    expect(call?.args).not.toContain('--headless');
    expect(call?.env['TMPDIR']).toContain('fireforge-xpcshell-');
    expect(call?.env['TEMP']).toBe(call?.env['TMPDIR']);
    expect(call?.env['TMP']).toBe(call?.env['TMPDIR']);
    expect(call?.env['MOZ_HEADLESS']).toBe('1');
    expect(call?.env['SUITE_SETTING']).toBe('on');
    // The directory belongs to the run: it is gone when the run is.
    expect(await exists(call?.env['TMPDIR'] ?? '')).toBe(false);

    // Explicit --env MOZ_HEADLESS overrides the default.
    const overridden = await runRequest(ws, {
      paths: [TEST_PATHS.xpcshellDir],
      env: { MOZ_HEADLESS: '0' },
    });
    expect(overridden.pass).toBe(true);
    expect((await readMachLog(ws.engineDir)).at(-1)?.env['MOZ_HEADLESS']).toBe('0');
  });

  it('gives two xpcshell runs at once temporary directories of their own, so the harness profiles do not meet', async () => {
    const hosts = [join(dir(), 'one'), join(dir(), 'two')];
    const spaces = await Promise.all(hosts.map((host) => makeTestWorkspace(host)));
    const gates = hosts.map((host) => join(host, 'go'));
    await Promise.all(
      spaces.map((ws, at) =>
        scriptMach(ws.engineDir, 'xpcshell-test', {
          ...xpcshell([X, Y]),
          waitFor: gates[at] ?? '',
        })
      )
    );
    const runs = spaces.map((ws) => runRequest(ws, { paths: [TEST_PATHS.xpcshellDir] }));
    const started = async (ws: Workspace): Promise<string> =>
      (await readMachLog(ws.engineDir)).find((call) => call.args[0] === 'xpcshell-test')?.env[
        'TMPDIR'
      ] ?? '';
    await waitUntil(
      async () => (await Promise.all(spaces.map(started))).every((path) => path !== ''),
      'both xpcshell harnesses to start'
    );
    // Both are at work now: neither directory can be the other's, and each exists while its run does.
    const [first = '', second = ''] = await Promise.all(spaces.map(started));
    expect(first).not.toBe(second);
    expect(await exists(first)).toBe(true);
    expect(await exists(second)).toBe(true);
    await Promise.all(gates.map((gate) => writeFile(gate, '')));
    expect((await Promise.all(runs)).map((result) => result.pass)).toEqual([true, true]);
    expect([await exists(first), await exists(second)]).toEqual([false, false]);
  });

  it('counts a file the harness skipped as skipped, and ends a run of only skipped files as no-tests', async () => {
    const ws = await makeTestWorkspace(dir());
    const skipping = (skipped: readonly string[]): MachScript => {
      const script = xpcshell([X, Y]);
      return {
        ...script,
        rawLog: (script.rawLog ?? []).map((entry) => {
          const record = entry as Record<string, unknown>;
          return record['action'] === 'test_end' && skipped.includes(String(record['test']))
            ? { ...record, status: 'SKIP', message: 'skip-if: headless' }
            : record;
        }),
      };
    };
    await scriptMach(ws.engineDir, 'xpcshell-test', skipping([X, Y]));
    const none = await runRequest(ws, { paths: [X, Y] });
    expect(none).toMatchObject({ pass: false, reason: 'no-tests' });
    expect(await isRecordedGreen(ws, none.plan)).toBe(false);
    const report = runReport(none);
    expect(report.fields).toMatchObject({ reason: 'no-tests', skipped: 2 });
    expect(report.document['summary']).toMatchObject({ files: 2, passed: 0, skipped: 2 });
    expect(report.failure).toMatchObject({ code: 'test-failure', exitCode: 5 });
    expect(report.lines.at(-1)).toBe(
      'No requested test ran: every requested file was skipped (a condition of the manifest ' +
        `holds for this run, or every test task was skipped), so none of their test tasks ran: ${X}, ${Y}`
    );

    await scriptMach(ws.engineDir, 'xpcshell-test', skipping([Y]));
    const some = await runRequest(ws, { paths: [X, Y] });
    expect(some.pass).toBe(true);
    const mixed = runReport(some);
    expect(mixed.fields).toMatchObject({ skipped: 1 });
    expect(mixed.document['summary']).toMatchObject({ files: 2, passed: 1, skipped: 1 });
    expect(mixed.lines.at(-1)).toContain('1 requested file(s) were skipped');
    // A pass beside a skipped file is no green to take for a control later.
    expect(await isRecordedGreen(ws, some.plan)).toBe(false);
  });

  it('reads a browser file whose test tasks were all skipped as skipped, and one with a task run as passed', async () => {
    const ws = await makeTestWorkspace(dir());
    const withTasks = (file: string, messages: readonly string[]): MachScript => {
      const script = harnessScript([file]);
      const [suiteStart, testStart, ...rest] = script.rawLog ?? [];
      const logged = messages.map((message) => ({
        action: 'log',
        test: file,
        time: 1100,
        message,
      }));
      return { ...script, rawLog: [suiteStart, testStart, ...logged, ...rest] };
    };
    const skip = 'Skipping test test_needs_a_window';
    await scriptMach(ws.engineDir, 'mochitest', {
      byArg: {
        [A]: withTasks(A, ['Entering setup bound tripwire', 'Leaving setup bound tripwire', skip]),
        [B]: withTasks(B, [skip, 'Entering test test_runs', 'Leaving test test_runs']),
      },
    });
    const none = await runRequest(ws, { paths: [A] });
    expect(none).toMatchObject({ pass: false, reason: 'no-tests' });
    expect(none.dispatches[0]?.files[0]).toMatchObject({
      status: 'OK',
      skipped: true,
      skippedTasks: ['test_needs_a_window'],
    });
    const report = runReport(none);
    expect(report.fields).toMatchObject({ reason: 'no-tests', skipped: 1, 'skipped-tasks': 1 });
    expect(report.failure).toMatchObject({ code: 'test-failure', exitCode: 5 });
    expect(report.lines.at(-1)).toContain(`none of their test tasks ran: ${A}`);

    const both = await runRequest(ws, { paths: [A, B] });
    expect(both.pass).toBe(true);
    expect(both.dispatches[1]?.files[0]).not.toHaveProperty('skipped');
    const mixed = runReport(both);
    expect(mixed.fields).toMatchObject({ skipped: 1, 'skipped-tasks': 2 });
    expect(mixed.document['summary']).toMatchObject({ passed: 1, skipped: 1, skippedTasks: 2 });
    expect(await isRecordedGreen(ws, both.plan)).toBe(false);
  });

  it('carries the time of each task of a file into its record and the results document', async () => {
    const ws = await makeTestWorkspace(dir());
    const script = harnessScript([A]);
    const [suiteStart, testStart, ...rest] = script.rawLog ?? [];
    const logged = (time: number, message: string): unknown => ({
      action: 'log',
      test: A,
      time,
      message,
    });
    await scriptMach(ws.engineDir, 'mochitest', {
      ...script,
      rawLog: [
        suiteStart,
        testStart,
        logged(1010, 'Entering test test_slow'),
        logged(1310, 'Leaving test test_slow'),
        ...rest,
      ],
    });
    const result = await runRequest(ws, { paths: [A] });
    const tasks = [{ name: 'test_slow', ms: 300 }];
    expect(result.dispatches[0]?.files[0]?.tasks).toEqual(tasks);
    expect(runReport(result).document['files']).toMatchObject([{ test: A, tasks }]);
  });

  // Ending the tree on the harness's line takes a process group, which Windows does not have.
  it.skipIf(process.platform === 'win32')(
    'ends the browser tree once the harness reports the application timed out, and reports the file as timed out',
    async () => {
      const ws = await makeTestWorkspace(dir());
      const started = harnessScript([A]);
      // The harness gives up on the first file and then spends its time failing to kill what is
      // left: the stand-in stays alive past the line, as a harness waiting on a hung child does.
      await scriptMach(ws.engineDir, 'mochitest', {
        stdout: [
          ' 0:00.24 SUITE_START: mochitest-browser - running 1 tests',
          ` 0:01.00 TEST_START: ${A}`,
          ' 6:11.00 TEST_END: TIMEOUT, expected PASS - application timed out after 370 seconds with no output',
          "Can't trigger Breakpad, just killing process",
        ],
        rawLog: [(started.rawLog ?? [])[0], (started.rawLog ?? [])[1]],
        sleep: 20,
      });
      const result = await runRequest(ws, { paths: [A], dispatch: 'one-browser' });
      const [dispatch] = result.dispatches;
      // 128 + SIGKILL: the stand-in did not come to its own end after 20 seconds.
      expect(dispatch?.exitCode).toBe(137);
      expect(result.pass).toBe(false);
      expect(dispatch?.files).toMatchObject([
        {
          test: A,
          started: true,
          finished: false,
          unexpected: true,
          status: 'TIMEOUT',
          timedOut: true,
          message: 'application timed out after 370 seconds with no output',
        },
      ]);
      expect(runReport(result).lines.join('\n')).toContain(
        `${A}: TIMEOUT (expected OK) - application timed out after 370 seconds with no output`
      );
    }
  );

  it.skipIf(process.platform === 'win32')(
    'blames a browser that stopped answering on the file that was running, not on one that timed out by itself',
    async () => {
      const ws = await makeTestWorkspace(dir());
      const said = 'application timed out after 370.0 seconds with no output';
      const start = (test: string): object => ({ action: 'test_start', test });
      const end = (test: string, message: string): object => ({
        action: 'test_end',
        test,
        status: 'TIMEOUT',
        expected: 'PASS',
        message,
      });
      // The harness runs B first, and writes the end of A before it prints it.
      await scriptMach(ws.engineDir, 'mochitest', {
        stdout: [
          ` 0:01.00 TEST_START: ${B}`,
          ` 0:46.00 TEST_END: TIMEOUT, expected PASS - Test timed out`,
          ` 0:46.10 TEST_START: ${A}`,
          ` 6:56.10 TEST_END: TIMEOUT, expected PASS - ${said}`,
        ],
        rawLog: [
          { action: 'suite_start', tests: {} },
          start(B),
          end(B, 'Test timed out'),
          start(A),
          end(A, said),
        ],
        sleep: 20,
      });
      const result = await runRequest(ws, { paths: [A, B], dispatch: 'one-browser' });
      const [dispatch] = result.dispatches;
      expect(dispatch?.exitCode).toBe(137);
      expect(dispatch?.verdict.kind).toBe('crash');
      const [a, b] = dispatch?.files ?? [];
      expect(a).toMatchObject({ test: A, finished: false, timedOut: true, status: 'TIMEOUT' });
      expect(b).toMatchObject({ test: B, finished: true, message: 'Test timed out' });
      expect(b?.timedOut).toBeUndefined();
    }
  );

  it('retries a recognized harness crash and reports it once the retries are spent', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'xpcshell-test', {
      stderr: [
        'Traceback (most recent call last):',
        "AttributeError: 'SystemResourceMonitor' object has no attribute 'poll_interval'",
      ],
      exit: 1,
    });
    const result = await runRequest(ws, { paths: [X] });
    expect(result).toMatchObject({ pass: false, reason: 'crash' });
    expect(result.dispatches[0]?.attempts).toBe(3);
    expect(await calls(ws, 'xpcshell-test')).toHaveLength(3);
    expect(runReport(result).lines.join('\n')).toContain('on all 3 attempt(s)');
  });

  it('runs a harness that crashed after a test started once, and reports the crash', async () => {
    const ws = await makeTestWorkspace(dir());
    const cut = harnessScript([X], {}, 'xpcshell');
    // The harness dies after the test ended: no suite_end, no summary, mach exits 0.
    await scriptMach(ws.engineDir, 'xpcshell-test', {
      stdout: (cut.stdout ?? []).slice(0, 3),
      rawLog: (cut.rawLog ?? []).slice(0, -1),
    });
    const result = await runRequest(ws, { paths: [X] });
    expect(result).toMatchObject({ pass: false, reason: 'crash' });
    expect(result.dispatches[0]?.attempts).toBe(1);
    expect(await calls(ws, 'xpcshell-test')).toHaveLength(1);
    expect(runReport(result).lines.join('\n')).toContain('after a test started');
  });

  it.skipIf(process.platform === 'win32').each([
    { exit: 1, script: 'echo "ImportError: No module named mozinfo"\nexit 1\n' },
    { exit: 0, script: 'exit 0\n' },
  ])(
    'runs a dispatch through mach when the direct launch of the harness ended before a test with exit $exit, and records no green of it',
    async ({ exit, script }) => {
      const ws = await makeTestWorkspace(dir());
      await directXpcshell(ws, script);
      await scriptMach(ws.engineDir, 'xpcshell-test', xpcshell([X]));
      const result = await runRequest(ws, { paths: [X] });
      expect(result).toMatchObject({ pass: true, dispatches: [{ attempts: 2 }] });
      expect(await calls(ws, 'xpcshell-test')).toHaveLength(1);
      expect(printed()).toContain(
        `The direct launch of the harness ended before any test started (exit ${exit}); running the dispatch through mach.`
      );
      // A control takes only the pass of a harness that ran at its first launch.
      const plan = await planTests(ws.engineDir, { paths: [X] });
      expect(await isRecordedGreen(ws, plan, await captureWorktree(ws.engineDir))).toBe(false);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'runs nothing in place of a direct launch that skipped every file, which its raw log alone may say',
    async () => {
      const ws = await makeTestWorkspace(dir());
      const rawLog = [
        { action: 'suite_start', tests: { default: [X] } },
        { action: 'test_start', test: X, time: 1000 },
        { action: 'test_end', test: X, status: 'SKIP', time: 1000 },
        { action: 'suite_end' },
      ];
      await directXpcshell(ws, directScript({ rawLog }, { says: join(dir(), 'says') }));
      const result = await runRequest(ws, { paths: [X] });
      expect(result).toMatchObject({ reason: 'no-tests', dispatches: [{ attempts: 1 }] });
      expect(await calls(ws, 'xpcshell-test')).toEqual([]);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'runs nothing in place of a direct launch an interrupt ended',
    async () => {
      const ws = await makeTestWorkspace(dir());
      const up = join(dir(), 'up');
      await directXpcshell(ws, `echo > "${up}"\nexec sleep 60\n`);
      const pending = runRequest(ws, { paths: [X] }).catch((error: unknown) => error);
      await waitUntil(() => exists(up), 'the harness to start');
      try {
        await runShutdown('SIGTERM');
        expect(await pending).toMatchObject({ code: 'interrupted' });
      } finally {
        resetShutdown();
      }
      expect(await calls(ws, 'xpcshell-test')).toEqual([]);
      expect(printed()).not.toContain('through mach');
    }
  );

  it('fails green tests beside a process that leaked more than it may', async () => {
    const ws = await makeTestWorkspace(dir());
    const green = harnessScript([A]);
    const total = { action: 'mozleak_total', process: 'tab', bytes: 4096, threshold: 0 };
    const log = green.rawLog ?? [];
    await scriptMach(ws.engineDir, 'mochitest', {
      ...green,
      rawLog: [...log.slice(0, -1), total, ...log.slice(-1)],
    });
    const result = await runRequest(ws, { paths: [A] });
    const report = runReport(result);
    expect(report).toMatchObject({ pass: false, fields: { reason: 'test-failures', leaks: 1 } });
    expect(report.lines.join('\n')).toContain('tab leaked 4096 bytes (threshold 0)');
  });

  it('gives a file two manifests list the red of either run', async () => {
    const ws = await makeTestWorkspace(dir());
    const [red, green] = [harnessScript([A], { [A]: 'boom' }), harnessScript([A])];
    const log = [...(green.rawLog ?? []).slice(0, -1), ...(red.rawLog ?? []).slice(1)];
    await scriptMach(ws.engineDir, 'mochitest', { ...red, rawLog: log });
    const result = await runRequest(ws, { paths: [A] });
    expect(result).toMatchObject({ pass: false, reason: 'test-failures' });
    expect(result.dispatches[0]?.files).toMatchObject([
      { test: A, unexpected: true, failures: [{ assertion: 'boom' }] },
    ]);
  });

  it('reads a hang before any test as a crash, and a run with no test start as no-tests', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'xpcshell-test', {
      stdout: [' 6:14.77 ERROR timed out after 370 seconds with no output', 'Passed: 0'],
      exit: 1,
    });
    expect((await runRequest(ws, { paths: [X] })).dispatches[0]?.verdict.signature?.reason).toBe(
      'no-output timeout before any test started'
    );
    await scriptMach(ws.engineDir, 'xpcshell-test', { stdout: ['Passed: 0'], exit: 0 });
    expect((await runRequest(ws, { paths: [X] })).reason).toBe('no-tests');
  });

  it('runs every repetition, and the validator after a clean run', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'xpcshell-test', xpcshell([X]));
    const repeated = await runRequest(ws, { paths: [X], repeat: 2 });
    expect(repeated.dispatches.map((entry) => entry.run)).toEqual([1, 2]);
    expect(runReport(repeated).fields).toMatchObject({ runs: '2/2' });
    const rejected = await runRequest(ws, {
      paths: [X],
      validate: {
        command: [
          process.execPath,
          '-e',
          'console.log("note seen\\nred   menu.png is blank"); process.exit(3)',
        ],
        cwd: ws.project.root,
      },
    });
    expect(rejected).toMatchObject({
      pass: false,
      reason: 'validate',
      validateExit: 3,
      validateFindings: ['red   menu.png is blank'],
    });
    const report = runReport(rejected);
    expect(report.document).toMatchObject({ validateFindings: ['red   menu.png is blank'] });
    expect(report.lines).toContain('  red   menu.png is blank');
    expect(report.lines.join('\n')).not.toContain('note seen');
    // A validator is told where the project and the engine it judges are.
    const told =
      'process.exit(process.env.FIREFORGE_ENGINE === process.argv[1] && process.env.FIREFORGE_PROJECT_ROOT === process.argv[2] ? 0 : 4)';
    const accepted = await runRequest(ws, {
      paths: [X],
      validate: {
        command: [process.execPath, '-e', told, ws.engineDir, ws.project.root],
        cwd: ws.project.root,
      },
    });
    expect(accepted).toMatchObject({ pass: true, validateExit: 0 });
    expect(accepted).not.toHaveProperty('validateFindings');
  });

  it('runs the validator inside the turn the caller gives it', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'xpcshell-test', xpcshell([X]));
    const events: string[] = [];
    const validating = async <T>(body: () => Promise<T>): Promise<T> => {
      events.push('turn starts');
      try {
        return await body();
      } finally {
        events.push('turn ends');
      }
    };
    const plan = await planTests(ws.engineDir, {
      paths: [X],
      validate: { command: [process.execPath, '-e', 'process.exit(0)'], cwd: ws.project.root },
    });
    await runTests(ws, plan, { validating });
    expect(events).toEqual(['turn starts', 'turn ends']);
  });

  it('discards a result when the engine changed under the harness', async () => {
    const ws = await makeTestWorkspace(dir());
    const target = join(ws.engineDir, 'browser/base/content/browser.js');
    await scriptMach(ws.engineDir, 'xpcshell-test', {
      ...xpcshell([X]),
      detach: [
        '/bin/sh',
        '-c',
        `echo 'export const browserTitle = "moved";' > '${target}'; touch .mach-state/moved`,
      ],
      waitFor: '.mach-state/moved',
    });
    const result = await runRequest(ws, { paths: [X] });
    expect(result).toMatchObject({
      pass: false,
      reason: 'inconclusive',
      engineMoved: ['browser/base/content/browser.js'],
    });
    expect(runReport(result).failure).toMatchObject({ code: 'test-inconclusive', exitCode: 14 });
  });

  it.runIf(process.platform === 'darwin')(
    'looks at the engine before and after its harness, and only after it when the caller has just looked',
    async () => {
      const ws = await makeTestWorkspace(dir());
      await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
      const tree = await captureWorktree(ws.engineDir);
      const scans = await countScans(dir());
      expect(await runRequest(ws, { paths: [A] })).toMatchObject({ pass: true, tree });
      expect(await scans()).toBe(2);
      const again = await runRequest(ws, { paths: [A] }, { knownEngineTree: tree });
      expect(again).toMatchObject({ pass: true, tree });
      expect(await scans()).toBe(1);
    }
  );

  it('records no green for an engine that belongs to no commit', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const plan = await planTests(ws.engineDir, { paths: [A] });
    expect((await runTests(ws, plan, { unrecorded: true })).pass).toBe(true);
    expect(await isRecordedGreen(ws, plan)).toBe(false);
    expect((await runTests(ws, plan)).pass).toBe(true);
    expect(await isRecordedGreen(ws, plan)).toBe(true);
  });

  it('keeps the greens of several plans on one engine, and forgets those of a test that was red there since', async () => {
    const ws = await makeTestWorkspace(dir());
    const green = (test: string): Promise<void> =>
      scriptMach(ws.engineDir, 'mochitest', harnessScript([test]));
    // The script lies in the engine: both plans run on the tree that holds the last one.
    await green(A);
    const planA = await planTests(ws.engineDir, { paths: [A] });
    const planX = await planTests(ws.engineDir, { paths: [X] });
    await scriptMach(ws.engineDir, 'xpcshell-test', harnessScript([X]));
    const tree = await captureWorktree(ws.engineDir);
    expect((await runTests(ws, planA)).pass).toBe(true);
    expect((await runTests(ws, planX)).pass).toBe(true);
    expect(await isRecordedGreen(ws, planA, tree)).toBe(true);
    expect(await isRecordedGreen(ws, planX, tree)).toBe(true);

    const red = { plan: planA, tree, dispatches: [], reason: 'test-failures' };
    await keepGreens([ws], { ...red, tree: 'another tree' });
    await keepGreens([ws], { ...red, reason: 'inconclusive' });
    await keepGreens([ws], { ...red, plan: { ...planA, profileFiles: ['/user.js'] } });
    expect(await isRecordedGreen(ws, planA, tree)).toBe(true);
    // The script is no part of the tree: the engine is the same, and its test is red now.
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A], { [A]: 'boom' }));
    expect((await runTests(ws, planA, { unrecorded: true })).pass).toBe(false);
    expect(await isRecordedGreen(ws, planA, tree)).toBe(true);
    expect((await runTests(ws, planA)).pass).toBe(false);
    expect(await isRecordedGreen(ws, planA, tree)).toBe(false);
    expect(await isRecordedGreen(ws, planX, tree)).toBe(true);

    // One of another kind of login session is no baseline here, and a red here says nothing of it.
    const state = await readFile(ws.paths.state, 'utf8');
    const elsewhere = state.replace(/"session": *"[^"]+"/, '"session": "elsewhere"');
    expect(elsewhere).not.toBe(state);
    await writeFile(ws.paths.state, elsewhere);
    expect(await isRecordedGreen(ws, planX, tree)).toBe(false);
    await keepGreens([ws], { ...red, plan: planX });
    expect(await readFile(ws.paths.state, 'utf8')).toContain('elsewhere');

    // The next engine holds none of them.
    await writeTree(ws.engineDir, { 'browser/base/content/browser.js': '// edited\n' });
    expect((await runTests(ws, planX, { build: true })).pass).toBe(true);
    expect(await isRecordedGreen(ws, planX, tree)).toBe(false);
    expect(await isRecordedGreen(ws, planX)).toBe(true);
  });

  it('forgets the greens of a red run in the workspace that helped with a part of it, too', async () => {
    const [ws, helper] = [
      await makeTestWorkspace(join(dir(), 'one')),
      await makeTestWorkspace(join(dir(), 'two')),
    ];
    const planB = await planTests(helper.engineDir, { paths: [B] });
    await scriptMach(helper.engineDir, 'mochitest', harnessScript([B]));
    expect((await runTests(helper, planB)).pass).toBe(true);
    expect(await isRecordedGreen(helper, planB)).toBe(true);

    const red = { ...harnessScript([A]), byArg: { [B]: harnessScript([B], { [B]: 'boom' }) } };
    for (const each of [ws, helper]) await scriptMach(each.engineDir, 'mochitest', red);
    const turns = [ws, helper];
    const split = await planTests(ws.engineDir, { paths: [A, B], browsers: 2 });
    const run = await runTests(ws, split, {
      build: true,
      browsers: {
        quarantine: () => undefined,
        acquire: () =>
          Promise.resolve({
            workspace: turns.shift() ?? helper,
            waited: false,
            release: () => undefined,
          }),
      },
    });
    expect(run).toMatchObject({ pass: false, reason: 'test-failures' });
    expect(run.helperChunks?.size).toBeGreaterThan(0);
    expect(await isRecordedGreen(helper, planB)).toBe(false);
  });

  it('records no green for an engine something came into while the run built', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    await scriptMach(ws.engineDir, 'build', {
      writes: { [join(ws.engineDir, 'browser/notes.md')]: 'no build holds words\n' },
    });
    await writeTree(ws.engineDir, { 'browser/base/content/browser.js': '// edited\n' });
    const plan = await planTests(ws.engineDir, { paths: [A] });
    const looked = await captureWorktree(ws.engineDir);
    const run = await runTests(ws, plan, { build: true, knownEngineTree: looked });
    expect(run).toMatchObject({ pass: true, built: 'ui' });
    expect(await isRecordedGreen(ws, plan)).toBe(false);
  });

  // Sessions, and finding the processes a run left behind, are POSIX.
  it.skipIf(process.platform === 'win32')(
    'terminates a helper the harness left in a session of its own',
    async () => {
      const ws = await makeTestWorkspace(dir());
      const pidFile = join(dir(), 'helper.pid');
      const helper = '_tests/xpcshell/moz-http2/moz-http2.js';
      await writeTree(ws.objDir, {
        [helper]:
          'require("node:fs").writeFileSync(process.argv[2], String(process.pid));\n' +
          'setInterval(() => {}, 1000);\n',
      });
      await scriptMach(ws.engineDir, 'xpcshell-test', {
        ...xpcshell([X]),
        detach: [process.execPath, join(ws.objDir, helper), pidFile],
        waitFor: pidFile,
      });
      const result = await runRequest(ws, { paths: [X] });
      expect(result.pass).toBe(true);
      expect(result.reaped).toBeGreaterThanOrEqual(1);
      expect(runReport(result).fields['orphans-reaped']).toBe(result.reaped);
      const pid = Number(await readFile(pidFile, 'utf8'));
      await waitUntil(() => !isProcessAlive(pid), 'the helper to end');
    }
  );

  it('puts every browser on a Marionette port leased for the run, and gives the lease back', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', {
      byArg: { [A]: harnessScript([A]), [B]: harnessScript([B]) },
    });
    const result = await runRequest(ws, { paths: [FORK] });
    expect(result.pass).toBe(true);
    const port = result.marionettePort ?? 0;
    expect(port).toBeGreaterThanOrEqual(28_300);
    for (const call of await calls(ws, 'mochitest')) {
      expect(call).toContain(`--setpref=marionette.port=${port}`);
      expect(call).toContain(`--marionette=127.0.0.1:${port}`);
    }
    const locks = ws.project.host.locks;
    expect((await readLockStatus(join(locks, `port-${port}`))).holders).toEqual([]);
    expect((await readLockStatus(join(locks, 'harness-start'))).holders).toEqual([]);
  });

  it('retries a browser that could not start on another port, and reads the run as inconclusive, not red', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', {
      stdout: [
        ' 0:02.10 GECKO(4242) | 1700000000000 Marionette DEBUG Could not bind to port 28300 (NS_ERROR_SOCKET_ADDRESS_IN_USE)',
        ' 6:12.00 ERROR TEST-UNEXPECTED-FAIL | automation.py | application timed out after 370.0 seconds with no output',
        'Passed: 0',
      ],
      exit: 1,
    });
    const result = await runRequest(ws, { paths: [A] });
    expect(result).toMatchObject({
      pass: false,
      reason: 'inconclusive',
      harnessStartup: { port: 28_300, attempts: 3 },
    });
    expect(result.harnessStartup?.line).toContain('Could not bind to port 28300');
    const ports = (await calls(ws, 'mochitest')).map(
      (call) => call.find((arg) => arg.startsWith('--marionette=')) ?? ''
    );
    expect(new Set(ports).size).toBe(3);
    const report = runReport(result);
    expect(report.fields).toMatchObject({
      reason: 'inconclusive',
      note: 'harness-startup',
      port: 28_300,
    });
    expect(report.failure).toMatchObject({ code: 'test-inconclusive', exitCode: 14 });
    expect(report.lines.join('\n')).toContain(
      'could not start for the harness on all 3 attempt(s)'
    );
    expect(report.document).toMatchObject({ harnessStartup: { port: 28_300 } });
  });

  it('starts no harness without its turn, and ends with lock-timeout once the wait is spent', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    // Another run on the host keeps the turn for longer than this run waits.
    const other = await acquireLock(join(ws.project.host.locks, 'harness-start'), {
      info: { command: 'test', checkout: '/elsewhere' },
    });
    const usual = startTurn.floorMs;
    startTurn.floorMs = 100;
    try {
      await expect(runRequest(ws, { paths: [A] }, { waitMs: 100 })).rejects.toMatchObject({
        code: 'lock-timeout',
        exitCode: 15,
      });
      // Nothing was started: mach never ran the harness.
      expect(await calls(ws, 'mochitest')).toEqual([]);
    } finally {
      startTurn.floorMs = usual;
      await other.release();
    }
  });

  it('keeps a real red when another dispatch could not start its browser or server, or ran no test', async () => {
    const ws = await makeTestWorkspace(dir());
    const beside = async (other: MachScript): Promise<TestRunResult> => {
      await scriptMach(ws.engineDir, 'mochitest', {
        byArg: { [A]: other, [B]: harnessScript([B], { [B]: 'the tile keeps its size' }) },
      });
      const result = await runRequest(ws, { paths: [FORK] });
      expect(result).toMatchObject({ pass: false, reason: 'test-failures' });
      const report = runReport(result);
      expect(report.fields).toMatchObject({ reason: 'test-failures' });
      expect(report.fields['note']).toBeUndefined();
      expect(report.failure).toMatchObject({ code: 'test-failure', exitCode: 5 });
      return result;
    };
    const started = await beside({
      stdout: ['Could not install Add-on: ERROR_FILE_ACCESS: undefined'],
      exit: 1,
    });
    expect(started.harnessStartup?.line).toContain('ERROR_FILE_ACCESS');
    const served = await beside({
      stdout: ['RuntimeError: could not start server on port 8888'],
      exit: 1,
    });
    expect(served.dispatches[0]?.verdict.signature?.verdictReason).toBe('server-startup');
    await beside(harnessScript([]));
  });

  it('generates the test backend for a planned test the object directory does not install yet', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'xpcshell-test', xpcshell([X, Y]));
    const entry = (path: string): string =>
      ['1', `xpcshell/./${path}`, join(ws.engineDir, path)].join('\x1f');
    await writeTree(ws.objDir, { '_build_manifests/install/_test_files': `5\n${entry(X)}\n` });
    expect((await runRequest(ws, { paths: [X] })).pass).toBe(true);
    expect(await calls(ws, 'build-backend')).toEqual([]);

    expect((await runRequest(ws, { paths: [X, Y] })).pass).toBe(true);
    expect(await calls(ws, 'build-backend')).toEqual([
      ['build-backend', '--backend', 'TestManifest'],
    ]);
    const order = (await readMachLog(ws.engineDir)).map((call) => call.args[0]);
    expect(order.lastIndexOf('build-backend')).toBeLessThan(order.lastIndexOf('xpcshell-test'));

    await writeTree(ws.engineDir, { '.mach-state/fail-build-backend': '' });
    await expect(runRequest(ws, { paths: [X, Y] })).rejects.toMatchObject({
      code: 'test-install-failed',
    });
  });

  it('hands profile files to mochitest, and runs a throttled harness', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const chrome = join(ws.project.root, 'profile', 'chrome');
    await writeTree(chrome, { 'userChrome.css': ':root {}\n' });
    const result = await runRequest(ws, {
      paths: [A],
      profileFiles: [chrome],
      ...(process.platform === 'win32' ? {} : { throttle: true }),
    });
    expect(result.pass).toBe(true);
    expect((await calls(ws, 'mochitest')).at(-1)).toContain(`--extra-profile-file=${chrome}`);
    // The files can change in place, so a green run with them stands for no later one.
    expect(await isRecordedGreen(ws, result.plan)).toBe(false);
    await expect(
      planTests(ws.engineDir, { paths: [X], profileFiles: [chrome] })
    ).rejects.toMatchObject({ code: 'invalid-argument' });
  });

  it('refuses a stale build with the command that repairs it, and builds first when asked', async () => {
    const ws = await makeTestWorkspace(dir());
    await writeFile(
      join(ws.engineDir, 'browser/base/content/browser.js'),
      'export const browserTitle = "edited";\n'
    );
    await scriptMach(ws.engineDir, 'xpcshell-test', xpcshell([X]));
    await expect(runRequest(ws, { paths: [X] })).rejects.toMatchObject({
      code: 'build-stale',
      hint: expect.stringContaining('fireforge build --ui') as string,
    });
    const builds = (await calls(ws, 'build')).length;
    const result = await runRequest(ws, { paths: [X] }, { build: true });
    expect(result).toMatchObject({ pass: true, built: 'ui' });
    expect(await calls(ws, 'build')).toHaveLength(builds + 1);
  });

  it('judges nothing when the engine was edited after its build was checked', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'xpcshell-test', xpcshell([X]));
    const edited = 'browser/base/content/browser.js';
    // Generating the test backend for a file no manifest entry names comes between the check and the harness.
    await writeTree(ws.objDir, { '_build_manifests/install/_test_files': '5\n' });
    await scriptMach(ws.engineDir, 'build-backend', {
      writes: { [join(ws.engineDir, edited)]: '// in the engine, and in no build\n' },
    });
    expect(await runRequest(ws, { paths: [X] })).toMatchObject({
      pass: false,
      reason: 'inconclusive',
      engineMoved: [edited],
    });
  });

  it('refuses an engine edited while the build it asked for ran', async () => {
    const ws = await makeTestWorkspace(dir());
    const [first, second] = ['browser/base/content/browser.js', 'browser/base/content/late.js'];
    await writeTree(ws.engineDir, { [first]: '// edited\n' });
    await scriptMach(ws.engineDir, 'build', {
      writes: { [join(ws.engineDir, second)]: '// written while mach build faster ran\n' },
    });
    await scriptMach(ws.engineDir, 'xpcshell-test', xpcshell([X]));
    await expect(runRequest(ws, { paths: [X] }, { build: true })).rejects.toMatchObject({
      code: 'build-stale',
      message: expect.stringMatching(
        new RegExp(`was edited while it was built: .*${second}`)
      ) as string,
    });
    expect(await calls(ws, 'xpcshell-test')).toEqual([]);

    // Taken back, the edit may still be in the build.
    await rm(join(ws.engineDir, second));
    await scriptMach(ws.engineDir, 'build', { exit: 0 });
    const again = await runRequest(ws, { paths: [X] }, { build: true });
    expect(again).toMatchObject({ pass: true, built: 'ui' });
  });

  it('takes no recorded green once a build did not end successfully', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'xpcshell-test', xpcshell([X]));
    const plan = await planTests(ws.engineDir, { paths: [X] });
    expect(await runTests(ws, plan)).toMatchObject({ pass: true });
    expect(await isRecordedGreen(ws, plan)).toBe(true);
    const identity = await buildIdentity(ws);
    // A build that failed leaves the tree as the last green saw it, and a workspace that is not to be trusted.
    await scriptMach(ws.engineDir, 'build', { exit: 2 });
    await expect(build(ws)).rejects.toMatchObject({ code: 'build-failed' });
    expect(await buildIdentity(ws)).not.toBe(identity);
    expect(await isRecordedGreen(ws, plan)).toBe(false);
    await expect(runTests(ws, plan)).rejects.toMatchObject({ code: 'build-stale' });
  });
});

describe('the logs of earlier runs', () => {
  const HOURS = 3_600_000;

  /** Makes run directories `ages` hours old, oldest name first, and returns their names. */
  async function seedRuns(ws: Workspace, ages: readonly number[]): Promise<string[]> {
    const root = join(ws.stateDir, 'test-runs');
    const names = ages.map((_, index) => `run-${String(index).padStart(2, '0')}`);
    for (const [index, name] of names.entries()) {
      await mkdir(join(root, name), { recursive: true });
      const at = new Date(Date.now() - (ages[index] ?? 0) * HOURS);
      await utimes(join(root, name), at, at);
    }
    return names;
  }

  const kept = async (ws: Workspace): Promise<string[]> =>
    (await readdir(join(ws.stateDir, 'test-runs'))).filter((name) => name.startsWith('run-'));

  it('keeps every run of the last day however many there are, and drops what is both old and past the count', async () => {
    const ws = await makeTestWorkspace(dir());
    await writeFile(
      join(ws.project.host.root, 'host.json'),
      JSON.stringify({ keepTestRuns: 3, keepRunsHours: 24 })
    );
    // Oldest first: two runs older than a day, then five inside it.
    const names = await seedRuns(ws, [60, 40, 20, 10, 5, 2, 1]);
    await openRunDirectory(ws);
    expect(await kept(ws)).toEqual(names.slice(2));
  });

  it('keeps the newest runs of the count when all are older than the age, and counts the new run among them', async () => {
    const ws = await makeTestWorkspace(dir());
    await writeFile(
      join(ws.project.host.root, 'host.json'),
      JSON.stringify({ keepTestRuns: 3, keepRunsHours: 24 })
    );
    const names = await seedRuns(ws, [90, 80, 70, 60, 50]);
    const { id } = await openRunDirectory(ws);
    expect(await kept(ws)).toEqual(names.slice(-2));
    expect(await readdir(join(ws.stateDir, 'test-runs'))).toContain(id);
  });

  it('keeps by count alone when the age is 0', async () => {
    const ws = await makeTestWorkspace(dir());
    await writeFile(
      join(ws.project.host.root, 'host.json'),
      JSON.stringify({ keepTestRuns: 2, keepRunsHours: 0 })
    );
    const names = await seedRuns(ws, [3, 2, 1]);
    await openRunDirectory(ws);
    expect(await kept(ws)).toEqual(names.slice(-1));
  });

  it('keeps the directory of a run another process is still at work on', async () => {
    const ws = await makeTestWorkspace(dir());
    await writeFile(
      join(ws.project.host.root, 'host.json'),
      JSON.stringify({ keepTestRuns: 1, keepRunsHours: 0 })
    );
    const ended = spawnSync(process.execPath, ['-e', '']).pid;
    const [live = '', over = ''] = [process.ppid, ended].map(
      (pid) => `20250101T000000-${pid}-0a1b2c3d`
    );
    const root = join(ws.stateDir, 'test-runs');
    const at = new Date(Date.now() - HOURS);
    for (const name of [live, over]) {
      await mkdir(join(root, name), { recursive: true });
      await utimes(join(root, name), at, at);
    }
    const { id } = await openRunDirectory(ws);
    expect((await readdir(root)).sort()).toEqual([live, id].sort());
  });

  it('defaults to a day and ten runs without a host file', async () => {
    const plain = await makeTestWorkspace(dir());
    const young = await seedRuns(
      plain,
      Array.from({ length: 14 }, (_, i) => 14 - i)
    );
    await openRunDirectory(plain);
    expect(await kept(plain)).toEqual(young);
  });
});

describe('holdsPortsExclusively', () => {
  it('is true for a browser run that needs the ports as they are, false for one that moves and for xpcshell', async () => {
    const moving = await makeTestWorkspace(dir());
    const browser = await planTests(moving.engineDir, { paths: [A] });
    const unit = await planTests(moving.engineDir, { paths: [X] });
    // The harness of the stand-in moves a busy port by itself, and the project allows it.
    expect(await holdsPortsExclusively(moving, browser)).toBe(false);
    expect(await holdsPortsExclusively(moving, unit)).toBe(false);
    // The harness cannot move away from a busy port.
    await writeFile(join(moving.engineDir, 'testing/mochitest/runtests.py'), 'nothing here\n');
    expect(await holdsPortsExclusively(moving, browser)).toBe(true);
    expect(await holdsPortsExclusively(moving, unit)).toBe(false);
    const fixed = await makeTestWorkspace(join(dir(), 'fixed'), {
      test: { mochitestPorts: 'fixed' },
    });
    expect(
      await holdsPortsExclusively(fixed, await planTests(fixed.engineDir, { paths: [A] }))
    ).toBe(true);
  });
});

describe('runControl', () => {
  it('catches a mutation red at the expected assertion, then restores the engine', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const original = await readFile(join(ws.engineDir, SCRIPT), 'utf8');
    const diff = join(dir(), 'control.diff');
    await writeScriptMutation(
      ws.engineDir,
      'mochitest',
      harnessScript([A], { [A]: 'the guard holds' }),
      diff
    );
    const plan = await planTests(ws.engineDir, { paths: [A] });

    const control = await runControl(ws, plan, { diff, expect: ['the guard holds'] });
    expect(control).toMatchObject({ outcome: 'caught', targets: [SCRIPT] });
    expect(control.baseline?.pass).toBe(true);
    expect(control.mutated?.reason).toBe('test-failures');
    expect(await readFile(join(ws.engineDir, SCRIPT), 'utf8')).toBe(original);

    // A diff taken from the checkout names the same engine file through its root.
    const fromCheckout = join(dir(), 'checkout.diff');
    await writeFile(
      fromCheckout,
      (await readFile(diff, 'utf8'))
        .replaceAll(` a/${SCRIPT}`, ` a/src/${SCRIPT}`)
        .replaceAll(` b/${SCRIPT}`, ` b/src/${SCRIPT}`)
    );
    expect(await readFile(fromCheckout, 'utf8')).toContain(`--- a/src/${SCRIPT}`);
    const mapped = await runControl(ws, plan, {
      diff: fromCheckout,
      expect: ['the guard holds'],
      roots: [{ directory: 'src', engine: '' }],
    });
    expect(mapped).toMatchObject({ outcome: 'caught', targets: [SCRIPT] });
    await expect(
      runControl(ws, plan, { diff: fromCheckout, expect: ['the guard holds'] })
    ).rejects.toMatchObject({ code: 'negative-control' });

    // The unmutated tests are recorded green on this engine state, so only the mutated run repeats.
    const before = (await calls(ws, 'mochitest')).length;
    const again = await runControl(ws, plan, { diff, expect: ['the guard holds'] });
    expect(again.baseline).toBeUndefined();
    expect(await calls(ws, 'mochitest')).toHaveLength(before + 1);

    // A green run under another environment says nothing about this one.
    const otherwise = await runControl(
      ws,
      { ...plan, env: { MOZ_EXAMPLE: '1' } },
      { diff, expect: ['the guard holds'] }
    );
    expect(otherwise.baseline?.pass).toBe(true);
    expect(await calls(ws, 'mochitest')).toHaveLength(before + 3);
  });

  it('fails as wrong-red for reds at other assertions, naming the expected and the seen', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const diff = join(dir(), 'control.diff');
    const mutated = harnessScript([A], { [A]: 'the guard holds' });
    await writeScriptMutation(ws.engineDir, 'mochitest', mutated, diff);
    const plan = await planTests(ws.engineDir, { paths: [A] });
    const wrong = await runControl(ws, plan, { diff, expect: ['the tile keeps its size'] });
    expect(wrong).toMatchObject({
      outcome: 'wrong-red',
      why: 'expected "the tile keeps its size"; the run was red at "the guard holds"',
    });
    expect(controlReport(wrong).failure).toMatchObject({ code: 'control-wrong-red', exitCode: 5 });
  });

  it('fails as baseline-red for tests already red without the mutation, and applies nothing', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A], { [A]: 'already broken' }));
    const diff = join(dir(), 'control.diff');
    const mutated = harnessScript([A], { [A]: 'the guard holds' });
    await writeScriptMutation(ws.engineDir, 'mochitest', mutated, diff);
    const plan = await planTests(ws.engineDir, { paths: [A] });
    const red = await runControl(ws, plan, { diff, expect: ['the guard holds'] });
    expect(red).toMatchObject({
      outcome: 'baseline-red',
      why: expect.stringContaining('not green without the mutation') as string,
    });
    expect(red.mutated).toBeUndefined();
  });

  const uiDiff = (from: string, to: string): string =>
    [
      'diff --git a/browser/base/content/browser.js b/browser/base/content/browser.js',
      '--- a/browser/base/content/browser.js',
      '+++ b/browser/base/content/browser.js',
      '@@ -1 +1 @@',
      `-export const browserTitle = "${from}";`,
      `+export const browserTitle = "${to}";`,
      '',
    ].join('\n');

  it('is inconclusive, not red, when a browser could not start with the mutation', async () => {
    const ws = await makeTestWorkspace(dir());
    const stuck: MachScript = {
      stdout: ['Marionette DEBUG Could not bind to port 28300 (NS_ERROR_SOCKET_ADDRESS_IN_USE)'],
      exit: 1,
    };
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const diff = join(dir(), 'control.diff');
    await writeScriptMutation(ws.engineDir, 'mochitest', stuck, diff);
    const plan = await planTests(ws.engineDir, { paths: [A] });
    const mutated = await runControl(ws, plan, { diff, expect: ['the guard holds'] });
    expect(mutated).toMatchObject({
      outcome: 'inconclusive',
      why: expect.stringMatching(/could not start for the harness .* with the mutation$/) as string,
    });
    expect(controlReport(mutated).failure).toMatchObject({
      code: 'control-inconclusive',
      exitCode: 14,
    });
  });

  it('is inconclusive when a browser could not start before the mutation, and applies nothing', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', {
      stdout: ['Marionette DEBUG Could not bind to port 28300 (NS_ERROR_SOCKET_ADDRESS_IN_USE)'],
      exit: 1,
    });
    const diff = join(dir(), 'control.diff');
    await writeScriptMutation(ws.engineDir, 'mochitest', harnessScript([A]), diff);
    const plan = await planTests(ws.engineDir, { paths: [A] });
    const baseline = await runControl(ws, plan, { diff, expect: ['the guard holds'] });
    expect(baseline).toMatchObject({
      outcome: 'inconclusive',
      why: expect.stringMatching(
        /could not start for the harness .* without the mutation$/
      ) as string,
    });
    expect(baseline.mutated).toBeUndefined();
  });

  it('reports a missed mutation, building what it needs and the restored engine after', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const diff = join(dir(), 'ui.diff');
    await writeFile(diff, uiDiff('baseline', 'mutated'));
    const builds = (await calls(ws, 'build')).length;
    const plan = await planTests(ws.engineDir, { paths: [A] });
    const control = await runControl(ws, plan, { diff, expect: ['x'] });
    expect(control).toMatchObject({ outcome: 'missed', restoreBuild: 'done' });
    expect(control.mutated?.built).toBe('ui');
    expect(await calls(ws, 'build')).toHaveLength(builds + 2);
    expect(await readFile(join(ws.engineDir, 'browser/base/content/browser.js'), 'utf8')).toBe(
      'export const browserTitle = "baseline";\n'
    );
  });

  it('names the engine its first run was built from, not the one the caller saw before', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    // Compiled: such a build may wait for the host's locks, and looks at the engine anew when it has them.
    const compiled = 'dom/base/Thing.cpp';
    const diff = join(dir(), 'control.diff');
    await writeScriptMutation(ws.engineDir, 'mochitest', harnessScript([A], { [A]: 'x' }), diff);
    const plan = await planTests(ws.engineDir, { paths: [A] });
    await writeTree(ws.engineDir, { [compiled]: 'int seen;\n' });
    const seen = await captureWorktree(ws.engineDir);
    await writeTree(ws.engineDir, { [compiled]: 'int writtenSince;\n' });
    const engine = await captureWorktree(ws.engineDir);
    const control = await runControl(
      ws,
      plan,
      { diff, expect: ['x'] },
      { build: true, knownEngineTree: seen }
    );
    expect(control).toMatchObject({
      outcome: 'caught',
      baseline: { pass: true, built: 'full', tree: engine },
      engine,
    });
  });

  it('restores the engine when the mutated run fails, and refuses a diff that does not apply', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const plan = await planTests(ws.engineDir, { paths: [A] });
    const diff = join(dir(), 'ui.diff');
    await writeFile(diff, uiDiff('nothing like this', 'x'));
    await expect(runControl(ws, plan, { diff, expect: ['x'] })).rejects.toMatchObject({
      code: 'negative-control',
    });

    await writeFile(diff, uiDiff('baseline', 'mutated'));
    await runTests(ws, plan);
    await writeTree(ws.engineDir, { '.mach-state/fail-build': '' });
    await expect(runControl(ws, plan, { diff, expect: ['x'] })).rejects.toMatchObject({
      code: 'build-failed',
    });
    expect(await readFile(join(ws.engineDir, 'browser/base/content/browser.js'), 'utf8')).toBe(
      'export const browserTitle = "baseline";\n'
    );
  });

  // Windows has no interrupt a process can handle before it exits.
  it.skipIf(process.platform === 'win32')(
    'restores the engine on an interrupt, before the process would exit',
    async () => {
      const ws = await makeTestWorkspace(dir());
      await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
      const original = await readFile(join(ws.engineDir, SCRIPT), 'utf8');
      const diff = join(dir(), 'control.diff');
      const hanging = { ...harnessScript([A], { [A]: 'the guard holds' }), sleep: 60 };
      await writeScriptMutation(ws.engineDir, 'mochitest', hanging, diff);
      const plan = await planTests(ws.engineDir, { paths: [A] });
      await runTests(ws, plan);
      const before = (await calls(ws, 'mochitest')).length;
      const pending = runControl(ws, plan, { diff, expect: ['the guard holds'] }).catch(
        (error: unknown) => error
      );
      await waitUntil(
        async () => (await calls(ws, 'mochitest')).length === before + 1,
        'the mutated run to start'
      );
      try {
        await runShutdown('SIGTERM');
        expect(await readFile(join(ws.engineDir, SCRIPT), 'utf8')).toBe(original);
      } finally {
        resetShutdown();
        await pending;
      }
    }
  );
});
