// SPDX-License-Identifier: EUPL-1.2
/**
 * The host's browser slots under whole test runs. Two workspaces of one host
 * stand for two commands; the stand-in `mach` plays harnesses that stay at
 * work until the test lets them go, so what is at work at one moment is read
 * from the lock and the mach logs, never from elapsed time.
 */
import { AsyncResource } from 'node:async_hooks';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { holdBrowserSlot, readHostLocks, withQuiet } from '../engine/hostLocks.js';
import type { Workspace } from '../engine/workspace.js';
import { tallyingWaits } from '../kernel/lock.js';
import { useMachSandbox } from '../testing/engine.js';
import { readMachLog, scriptMach } from '../testing/firefox.js';
import { makeTestWorkspace, TEST_PATHS } from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { planTests, type TestRequest } from './plan.js';
import { type RunOptions, runTests, type TestRunResult } from './run.js';

const dir = useTempDir();
useMachSandbox();

const { browserDir: FORK, browserA: A } = TEST_PATHS;
const GO = '.mach-state/go';

/** Where a test starts work that belongs to no quiet run: the context this file was loaded in. */
const outsideAnyRun = new AsyncResource('test');
const runOutside = <T>(work: () => T): T => outsideAnyRun.runInAsyncScope(work);

/** Two built workspaces on one host, as two checkouts have them, and the host's browser budget. */
async function twoWorkspaces(browserSlots?: number): Promise<[Workspace, Workspace]> {
  const one = await makeTestWorkspace(join(dir(), 'one'));
  const other = await makeTestWorkspace(join(dir(), 'two'));
  const two = { ...other, project: { ...other.project, host: one.project.host } };
  if (browserSlots !== undefined) {
    await writeTree(one.project.host.root, { 'host.json': JSON.stringify({ browserSlots }) });
  }
  return [one, two];
}

async function runRequest(
  ws: Workspace,
  request: TestRequest,
  options: RunOptions = {}
): Promise<TestRunResult> {
  return runTests(ws, await planTests(ws.engineDir, request), options);
}

const harnesses = async (ws: Workspace): Promise<number> =>
  (await readMachLog(ws.engineDir)).filter((call) => call.args[0] === 'mochitest').length;

const letGo = (ws: Workspace): Promise<void> => writeTree(ws.engineDir, { [GO]: '' });

describe('the browser slots of a host under test runs', () => {
  it('hold the browser of a second command back while the first has as many at work as the host allows', async () => {
    const [one, two] = await twoWorkspaces(2);
    await scriptMach(one.engineDir, 'mochitest', { harness: { together: 2 }, waitFor: GO });
    await scriptMach(two.engineDir, 'mochitest', { harness: {} });
    const first = runRequest(one, { paths: [FORK], browsers: 2 });
    await vi.waitFor(
      async () => {
        expect(await harnesses(one)).toBe(2);
      },
      { timeout: 30_000 }
    );
    const second = runRequest(two, { paths: [A] });
    // The second command either waits for a slot or has started a third browser.
    await vi.waitFor(
      async () => {
        const { browsers } = await readHostLocks(one.project.host);
        expect(browsers.waiting + (await harnesses(two))).toBeGreaterThan(0);
      },
      { timeout: 30_000 }
    );
    expect(await harnesses(two)).toBe(0);
    expect((await readHostLocks(one.project.host)).browsers).toMatchObject({
      slots: 2,
      waiting: 1,
      holders: [
        { mode: 'shared', info: { command: 'test', checkout: one.project.root } },
        { mode: 'shared', info: { command: 'test', checkout: one.project.root } },
      ],
    });
    await letGo(one);
    expect((await first).pass).toBe(true);
    expect((await second).pass).toBe(true);
    expect(await harnesses(two)).toBe(1);
    expect((await readHostLocks(one.project.host)).browsers.holders).toEqual([]);
  });

  it('are not taken on a host that sets no budget: the second command starts beside the first', async () => {
    const [one, two] = await twoWorkspaces();
    await scriptMach(one.engineDir, 'mochitest', { harness: { together: 2 }, waitFor: GO });
    await scriptMach(two.engineDir, 'mochitest', { harness: {} });
    const first = runRequest(one, { paths: [FORK], browsers: 2 });
    await vi.waitFor(
      async () => {
        expect(await harnesses(one)).toBe(2);
      },
      { timeout: 30_000 }
    );
    expect((await runRequest(two, { paths: [A] })).pass).toBe(true);
    expect((await readHostLocks(one.project.host)).browsers.holders).toEqual([]);
    await letGo(one);
    expect((await first).pass).toBe(true);
  });

  it('are all held by a quiet run: its own browsers run up to browserSlots, and another command`s browser does not', async () => {
    const [one, two] = await twoWorkspaces(2);
    await scriptMach(one.engineDir, 'mochitest', { harness: { together: 2 } });
    await scriptMach(two.engineDir, 'mochitest', { harness: {} });
    let beside: unknown;
    const quiet = await withQuiet(
      one.project.host,
      { mode: 'exclusive', waitMs: 0, info: { command: 'gate', entry: 'lane:calm' } },
      async () => {
        // Two browsers at once on a host of two slots: the quiet run uses both while locking out other commands.
        const result = await runRequest(one, { paths: [FORK], browsers: 2 }, { waitMs: 0 });
        beside = await runOutside(() =>
          runRequest(two, { paths: [A] }, { waitMs: 0 }).catch((error: unknown) => error)
        );
        return result;
      }
    );
    expect(quiet.pass).toBe(true);
    expect(beside).toMatchObject({
      code: 'lock-timeout',
      message: expect.stringContaining('the browser slots lock') as string,
    });
    expect(await harnesses(two)).toBe(0);
  });

  it('count as waited by a run of several browsers only the time none of them had a slot', async () => {
    const [one] = await twoWorkspaces(2);
    await scriptMach(one.engineDir, 'mochitest', { harness: { together: 2 } });
    const taken = [
      await holdBrowserSlot(one.project.host, { waitMs: 0 }),
      await holdBrowserSlot(one.project.host, { waitMs: 0 }),
    ];
    const started = Date.now();
    const run = tallyingWaits(() => runRequest(one, { paths: [FORK], browsers: 2 }));
    await vi.waitFor(
      async () => {
        expect((await readHostLocks(one.project.host)).browsers.waiting).toBeGreaterThan(0);
      },
      { timeout: 30_000 }
    );
    const inLine = Date.now() - started;
    for (const slot of taken) await slot.release();
    const { value, waitedMs } = await run;
    expect(value.pass).toBe(true);
    // Both chunks stood in line together: that is one wait of the run, not two.
    expect(waitedMs).toBeGreaterThan(0);
    expect(waitedMs).toBeLessThanOrEqual(Date.now() - started);
    expect(inLine).toBeGreaterThanOrEqual(0);
  });

  it('are asked for before the display: a headed run that waits for a slot leaves the display to others', async () => {
    const [one] = await twoWorkspaces(1);
    await scriptMach(one.engineDir, 'mochitest', { harness: {} });
    const taken = await holdBrowserSlot(one.project.host, { waitMs: 0 });
    const headed = runRequest(one, { paths: [A], headed: true });
    await vi.waitFor(
      async () => {
        const { browsers, display } = await readHostLocks(one.project.host);
        expect(browsers.waiting + display.holders.length).toBeGreaterThan(0);
      },
      { timeout: 30_000 }
    );
    expect((await readHostLocks(one.project.host)).display.holders).toEqual([]);
    expect(await harnesses(one)).toBe(0);
    await taken.release();
    expect((await headed).pass).toBe(true);
  });
});
