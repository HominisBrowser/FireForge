// SPDX-License-Identifier: EUPL-1.2
/**
 * Whole test runs in a synthetic workspace whose stand-in `mach` plays the
 * harness: it prints scripted output, writes the raw log where `--log-raw`
 * says, and can leave a helper behind. A control's mutation edits the
 * script the stand-in follows, which is what a real mutation does to the
 * behaviour a test observes.
 */
import { mkdir, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { build } from '../engine/build.js';
import type { Workspace } from '../engine/workspace.js';
import { exists } from '../kernel/fs.js';
import { acquireLock, readLockStatus } from '../kernel/lock.js';
import { isProcessAlive } from '../kernel/process/identity.js';
import { resetShutdown, runShutdown } from '../kernel/signals.js';
import { useMachSandbox } from '../testing/engine.js';
import { type MachScript, readMachLog, scriptMach } from '../testing/firefox.js';
import {
  harnessScript,
  makeTestWorkspace,
  TEST_PATHS,
  writeScriptMutation,
} from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { runControl } from './control.js';
import { startTurn } from './host.js';
import { planTests, type TestRequest } from './plan.js';
import {
  buildIdentity,
  holdsPortsExclusively,
  isRecordedGreen,
  runTests,
  type TestRunResult,
} from './run.js';
import { openRunDirectory } from './runDirectory.js';
import { controlReport, runReport } from './verdict.js';

const dir = useTempDir();
useMachSandbox();

const { browserDir: FORK, browserA: A, browserB: B, xpcshellX: X, xpcshellY: Y } = TEST_PATHS;
const SCRIPT = '.mach-state/script-mochitest.json';
const xpcshell = (files: readonly string[]): MachScript => harnessScript(files, {}, 'xpcshell');

async function runRequest(
  ws: Workspace,
  request: TestRequest,
  options = {}
): Promise<TestRunResult> {
  return runTests(ws, await planTests(ws.engineDir, request), options);
}

const calls = async (ws: Workspace, command: string): Promise<string[][]> =>
  (await readMachLog(ws.engineDir))
    .filter((call) => call.args[0] === command)
    .map((call) => call.args);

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
    expect(result.dispatches[0]?.verdict.incomplete).toMatchObject({
      firstUnstarted: B,
      startedSource: 'raw',
    });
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
  }, 120_000);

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
      'No requested test ran: the harness skipped every requested file (a condition of the manifest ' +
        `holds for this run, or every test task was skipped), so none of their test tasks ran: ${X}, ${Y}`
    );

    await scriptMach(ws.engineDir, 'xpcshell-test', skipping([Y]));
    const some = await runRequest(ws, { paths: [X, Y] });
    expect(some.pass).toBe(true);
    const mixed = runReport(some);
    expect(mixed.fields).toMatchObject({ skipped: 1 });
    expect(mixed.document['summary']).toMatchObject({ files: 2, passed: 1, skipped: 1 });
    expect(mixed.lines.at(-1)).toContain('The harness skipped 1 requested file(s)');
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
          ` 6:11.00 TEST-UNEXPECTED-TIMEOUT | ${A} | application timed out after 370 seconds with no output`,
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
    },
    30_000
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
        process.execPath,
        '-e',
        'require("node:fs").writeFileSync(process.argv[1], process.argv[2])',
        target,
        'export const browserTitle = "moved";\n',
      ],
      sleep: 0.5,
    });
    const result = await runRequest(ws, { paths: [X] });
    expect(result).toMatchObject({
      pass: false,
      reason: 'inconclusive',
      engineMoved: ['browser/base/content/browser.js'],
    });
    expect(runReport(result).failure).toMatchObject({ code: 'test-inconclusive', exitCode: 14 });
  });

  // Sessions, and finding the processes a run left behind, are POSIX.
  it.skipIf(process.platform === 'win32')(
    'terminates a helper the harness left in a session of its own',
    async () => {
      const ws = await makeTestWorkspace(dir());
      await writeTree(ws.objDir, {
        '_tests/xpcshell/moz-http2/moz-http2.js': 'setInterval(() => {}, 1000);\n',
      });
      const pidFile = join(dir(), 'helper.pid');
      const helper = join(ws.objDir, '_tests/xpcshell/moz-http2/moz-http2.js');
      await scriptMach(ws.engineDir, 'xpcshell-test', {
        ...xpcshell([X]),
        detach: ['/bin/sh', '-c', `echo $$ > '${pidFile}'; exec "${process.execPath}" '${helper}'`],
        sleep: 1,
      });
      const result = await runRequest(ws, { paths: [X] });
      expect(result.pass).toBe(true);
      expect(result.reaped).toBeGreaterThanOrEqual(1);
      expect(runReport(result).fields['orphans-reaped']).toBe(result.reaped);
      const pid = Number(await readFile(pidFile, 'utf8'));
      await vi.waitFor(() => {
        expect(isProcessAlive(pid)).toBe(false);
      });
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

  it('keeps a real red when another dispatch could not start its browser', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', {
      byArg: {
        [A]: { stdout: ['Could not install Add-on: ERROR_FILE_ACCESS: undefined'], exit: 1 },
        [B]: harnessScript([B], { [B]: 'the tile keeps its size' }),
      },
    });
    const result = await runRequest(ws, { paths: [FORK] });
    expect(result).toMatchObject({ pass: false, reason: 'test-failures' });
    expect(result.harnessStartup?.line).toContain('ERROR_FILE_ACCESS');
    expect(runReport(result).fields).toMatchObject({ reason: 'test-failures' });
    expect(runReport(result).fields['note']).toBeUndefined();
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

  it('takes no recorded green once a build did not end successfully', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'xpcshell-test', xpcshell([X]));
    const plan = await planTests(ws.engineDir, { paths: [X] });
    expect(await runTests(ws, plan)).toMatchObject({ pass: true });
    expect(await isRecordedGreen(ws, plan)).toBe(true);
    const identity = await buildIdentity(ws);
    // A build that failed leaves the tree as the last green saw it, and a workspace that is not to be trusted.
    await scriptMach(ws.engineDir, 'build', { exit: 2 });
    await expect(build(ws, { ui: true })).rejects.toMatchObject({ code: 'build-failed' });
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
      await vi.waitFor(
        async () => {
          expect(await calls(ws, 'mochitest')).toHaveLength(before + 1);
        },
        { timeout: 20_000, interval: 100 }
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
