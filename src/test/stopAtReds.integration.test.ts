// SPDX-License-Identifier: EUPL-1.2
/**
 * A control that ends its mutated run at the last expected red: what is
 * caught there, what still runs to its end, and what is left behind.
 */
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Workspace } from '../engine/workspace.js';
import { isProcessAlive } from '../kernel/process/identity.js';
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
import { type ControlRequest, type ControlResult, runControl } from './control.js';
import { planTests } from './plan.js';
import { redsShown } from './stopAtReds.js';
import { controlReport } from './verdict.js';

const dir = useTempDir();
useMachSandbox();

const { browserA: A, browserB: B } = TEST_PATHS;
/** How long the mutated harness goes on after its last record: far longer than a test may take. */
const HANGS_S = 100;

const start = { action: 'test_start', test: A, time: 1000 };
const red = (subtest: string, message: string): Record<string, unknown> => ({
  action: 'test_status',
  test: A,
  subtest,
  message,
  status: 'FAIL',
  expected: 'PASS',
});

/** A harness that logs `records` of a file it never ends, and then does nothing for `sleep` seconds. */
const cutOff = (records: readonly unknown[], sleep: number): MachScript => ({
  stdout: [` 0:01.00 TEST_START: ${A}`],
  rawLog: [{ action: 'suite_start', tests: { default: [A] } }, start, ...records],
  sleep,
  exit: 1,
});

/** Runs a control whose mutation turns a green harness into `mutated`. */
async function control(
  ws: Workspace,
  mutated: MachScript,
  request: Pick<ControlRequest, 'expect'>,
  paths: readonly string[] = [A]
): Promise<ControlResult> {
  await scriptMach(ws.engineDir, 'mochitest', harnessScript(paths));
  const diff = join(dir(), 'control.diff');
  await writeScriptMutation(ws.engineDir, 'mochitest', mutated, diff);
  return runControl(ws, await planTests(ws.engineDir, { paths }), { diff, ...request });
}

describe('a control that stops at its expected reds', () => {
  it('is caught once every label went red, and does not wait for a file that hangs after them', async () => {
    const ws = await makeTestWorkspace(dir());
    const began = Date.now();
    const result = await control(
      ws,
      cutOff(
        [red('test_first', 'the row is kept'), red('test_second', 'the row is drawn')],
        HANGS_S
      ),
      { expect: ['the row is kept', 'test_second'] }
    );
    expect(Date.now() - began).toBeLessThan((HANGS_S * 1000) / 2);
    expect(result).toMatchObject({ outcome: 'caught', stopped: true });
    expect(result.seen).toEqual([
      { test: A, name: 'test_first', message: 'the row is kept' },
      { test: A, name: 'test_second', message: 'the row is drawn' },
    ]);
    expect(result.mutated).toMatchObject({ pass: false, reason: 'test-failures' });
    expect(result.mutated?.dispatches[0]?.attempts).toBe(1);
    const report = controlReport(result);
    expect(report.document).toMatchObject({ control: 'caught', stopped: true });
    expect(report.lines.join('\n')).toContain('judged at the last expected red');
    // Only the mutated run was given a way to stop: both harnesses ran, once each.
    const runs = (await readMachLog(ws.engineDir)).filter((call) => call.args[0] === 'mochitest');
    expect(runs).toHaveLength(2);
  });

  // Sessions, and finding the processes a run left behind, are POSIX.
  it.skipIf(process.platform === 'win32')(
    'ends the helpers of the harness it stopped, and counts none as left over',
    async () => {
      const ws = await makeTestWorkspace(dir());
      const pidFile = join(dir(), 'helper.pid');
      const helper = '_tests/xpcshell/moz-http2/moz-http2.js';
      await writeTree(ws.objDir, {
        [helper]:
          'require("node:fs").writeFileSync(process.argv[2], String(process.pid));\n' +
          'setInterval(() => {}, 1000);\n',
      });
      const mutated = {
        ...cutOff([red('test_first', 'the row is kept')], HANGS_S),
        // Its parent is gone at once, so only the run's marker tells whose it is.
        detach: [
          'sh',
          '-c',
          '"$@" >/dev/null 2>&1 &',
          'sh',
          process.execPath,
          join(ws.objDir, helper),
          pidFile,
        ],
        waitFor: pidFile,
      };
      const result = await control(ws, mutated, { expect: ['the row is kept'] });
      expect(result).toMatchObject({ outcome: 'caught', stopped: true, mutated: { reaped: 0 } });
      const pid = Number(await readFile(pidFile, 'utf8'));
      await waitUntil(() => !isProcessAlive(pid), 'the helper to end');
    }
  );

  it('runs on while a label is still green, and is not caught by the others', async () => {
    const ws = await makeTestWorkspace(dir());
    const mutated = harnessScript([A], { [A]: 'the row is kept' });
    const result = await control(
      ws,
      { ...mutated, sleep: 1 },
      { expect: ['the row is kept', 'the row is drawn'] }
    );
    expect(result).toMatchObject({ outcome: 'wrong-red' });
    expect(result.stopped).toBeUndefined();
  });

  it('is missed, as ever, when nothing goes red', async () => {
    const ws = await makeTestWorkspace(dir());
    const result = await control(
      ws,
      { ...harnessScript([A]), stderr: ['mutated'] },
      { expect: ['the row is kept'] }
    );
    expect(result).toMatchObject({ outcome: 'missed' });
  });

  it('does not take an unexpected pass for the red a label names', async () => {
    const ws = await makeTestWorkspace(dir());
    const pass = { ...red('test_first', 'the row is kept'), status: 'PASS', expected: 'FAIL' };
    const result = await control(ws, cutOff([pass], 1), {
      expect: ['the row is kept'],
    });
    expect(result.outcome).toBe('wrong-red');
    expect(result.stopped).toBeUndefined();
  });

  it('is caught as well when the browser dies right after the red, before the next look', async () => {
    const ws = await makeTestWorkspace(dir());
    const result = await control(ws, cutOff([red('test_first', 'the row is kept')], 0), {
      expect: ['the row is kept'],
    });
    expect(result).toMatchObject({ outcome: 'caught', stopped: true });
  });

  it('is not caught when the browser dies before every label went red', async () => {
    const ws = await makeTestWorkspace(dir());
    const result = await control(ws, cutOff([red('test_first', 'the row is kept')], 0), {
      expect: ['the row is kept', 'the row is drawn'],
    });
    expect(result.outcome).toBe('wrong-red');
    expect(result.stopped).toBeUndefined();
  });

  it('runs an invocation of several files to its end', () => {
    const several = { suite: 'mochitest' as const, restart: false, paths: [A, B] };
    expect(redsShown(() => true, several, join(dir(), 'raw'))).toBeUndefined();
    const xpcshell = { suite: 'xpcshell' as const, restart: false, paths: [TEST_PATHS.xpcshellX] };
    expect(redsShown(() => true, xpcshell, join(dir(), 'raw'))).toBeUndefined();
  });
});

describe('redsShown', () => {
  it('reads a red whose line was half written when it last looked', async () => {
    const log = join(dir(), 'raw.jsonl');
    const asked: number[] = [];
    const shown = redsShown(
      (reds) => {
        asked.push(reds.length);
        return reds.length === 2;
      },
      { suite: 'mochitest', restart: false, paths: [A] },
      log
    );
    expect(await shown?.()).toBe(false);
    await writeFile(log, `${JSON.stringify(start)}\n`);
    expect(await shown?.()).toBe(false);
    const line = JSON.stringify(red('test_first', 'one'));
    await appendFile(log, line.slice(0, -5));
    expect(await shown?.()).toBe(false);
    await appendFile(log, `${line.slice(-5)}\n`);
    expect(await shown?.()).toBe(false);
    // A log that did not grow, and one that grew by no red, are not asked about.
    expect(await shown?.()).toBe(false);
    await appendFile(log, `${JSON.stringify({ action: 'log', test: A, message: 'x' })}\n`);
    expect(await shown?.()).toBe(false);
    await appendFile(log, `${JSON.stringify(red('test_second', 'two'))}\n`);
    expect(await shown?.()).toBe(true);
    // A yes stays one while the log does not grow, without another look.
    expect(await shown?.()).toBe(true);
    expect(asked.filter((count) => count > 0)).toEqual([1, 2]);
    // A file that ended after all was not stopped at its reds.
    await appendFile(log, `${JSON.stringify({ action: 'test_end', test: A, status: 'FAIL' })}\n`);
    expect(await shown?.()).toBe(false);
  });
});
