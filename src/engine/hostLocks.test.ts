// SPDX-License-Identifier: EUPL-1.2
import { AsyncResource } from 'node:async_hooks';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { acquireLock, tallyingWaits } from '../kernel/lock.js';
import { configureLog, type LogConfig } from '../kernel/log.js';
import { sleep } from '../kernel/time.js';
import { hostPaths } from '../project/project.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import {
  holdBrowserSlot,
  readHostConfig,
  readHostLocks,
  withBuildSlot,
  withDisplay,
  withHostAwake,
  withQuiet,
} from './hostLocks.js';

const dir = useTempDir();
const host = (): ReturnType<typeof hostPaths> => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });

/** Where a test starts work that belongs to no quiet run: the context this file was loaded in. */
const outsideAnyRun = new AsyncResource('test');
const runOutside = <T>(work: () => T): T => outsideAnyRun.runInAsyncScope(work);

/** Runs `second` while `first` is being held, and reports how `second` ended. */
async function overlap(
  hold: (body: () => Promise<unknown>) => Promise<unknown>,
  second: () => Promise<unknown>
): Promise<unknown> {
  let outcome: unknown;
  await hold(async () => {
    outcome = await second().then(
      () => 'ran',
      (error: unknown) => error
    );
  });
  return outcome;
}

describe('the host configuration', () => {
  it('defaults to one build slot, no secrets directory, and a host held awake', async () => {
    expect(await readHostConfig(host())).toEqual({
      buildSlots: 1,
      keepAwake: true,
      staticWorkspaces: 2,
      minFreeGb: 10,
      slowCallMs: 75,
      keepRunsHours: 24,
      keepTestRuns: 10,
      keepGateRuns: 5,
      yieldToGate: false,
    });
  });

  it('reads host.json and refuses one that does not match its schema', async () => {
    await writeTree(join(dir(), 'home'), {
      'host.json': JSON.stringify({
        buildSlots: 3,
        releaseSecrets: '/secrets',
        staticWorkspaces: 0,
        maxWorkspaces: 4,
        minFreeGb: 2.5,
        slowCallMs: 120,
        keepRunsHours: 0,
        keepTestRuns: 4,
      }),
    });
    expect(await readHostConfig(host())).toEqual({
      buildSlots: 3,
      releaseSecrets: '/secrets',
      keepAwake: true,
      staticWorkspaces: 0,
      maxWorkspaces: 4,
      minFreeGb: 2.5,
      slowCallMs: 120,
      keepRunsHours: 0,
      keepTestRuns: 4,
      keepGateRuns: 5,
      yieldToGate: false,
    });
    await writeTree(join(dir(), 'home'), { 'host.json': JSON.stringify({ maxWorkspaces: 0 }) });
    await expect(readHostConfig(host())).rejects.toMatchObject({ code: 'host-config-invalid' });
    await writeTree(join(dir(), 'home'), { 'host.json': JSON.stringify({ slowCallMs: 7.5 }) });
    await expect(readHostConfig(host())).rejects.toMatchObject({ code: 'host-config-invalid' });
    await writeTree(join(dir(), 'home'), { 'host.json': JSON.stringify({ slowCallMs: 0 }) });
    expect(await readHostConfig(host())).toMatchObject({ slowCallMs: 0 });
    await writeTree(join(dir(), 'home'), { 'host.json': JSON.stringify({ keepTestRuns: 0 }) });
    await expect(readHostConfig(host())).rejects.toMatchObject({ code: 'host-config-invalid' });
    await writeTree(join(dir(), 'home'), { 'host.json': JSON.stringify({ buildSlots: 0 }) });
    await expect(readHostConfig(host())).rejects.toMatchObject({
      code: 'host-config-invalid',
      exitCode: ExitCode.CONFIG_ERROR,
    });
    await writeTree(join(dir(), 'home'), { 'host.json': JSON.stringify({ browserSlots: 4 }) });
    expect(await readHostConfig(host())).toMatchObject({ browserSlots: 4 });
    await writeTree(join(dir(), 'home'), { 'host.json': JSON.stringify({ browserSlots: 0 }) });
    await expect(readHostConfig(host())).rejects.toMatchObject({ code: 'host-config-invalid' });
    await writeTree(join(dir(), 'home'), {
      'host.json': JSON.stringify({ releaseSecrets: 'relative/dir' }),
    });
    await expect(readHostConfig(host())).rejects.toMatchObject({ code: 'host-config-invalid' });
  });
});

describe('a host.json another FireForge version also reads', () => {
  const logged: string[] = [];
  let previous: LogConfig = {};
  beforeEach(() => {
    logged.length = 0;
    previous = configureLog({ write: (text) => logged.push(text) });
  });
  afterEach(() => {
    configureLog(previous);
  });

  it('ignores a key this version does not know, names it once, and still judges the keys it knows', async () => {
    await writeTree(join(dir(), 'home'), {
      'host.json': JSON.stringify({ buildSlots: 2, gateSlots: 1, poolRoot: '/elsewhere' }),
    });
    expect(await readHostConfig(host())).toEqual({
      buildSlots: 2,
      keepAwake: true,
      staticWorkspaces: 2,
      minFreeGb: 10,
      slowCallMs: 75,
      keepRunsHours: 24,
      keepTestRuns: 10,
      keepGateRuns: 5,
      yieldToGate: false,
    });
    expect(await readHostConfig(host())).toMatchObject({ buildSlots: 2 });
    const warnings = logged.filter((line) => line.includes('does not know'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"gateSlots", "poolRoot"');

    await writeTree(join(dir(), 'home'), {
      'host.json': JSON.stringify({ buildSlots: 0, gateSlots: 1 }),
    });
    await expect(readHostConfig(host())).rejects.toMatchObject({
      code: 'host-config-invalid',
      exitCode: ExitCode.CONFIG_ERROR,
    });
  });
});

describe('holding the host awake', () => {
  it('runs the work and gives its result, held or not', async () => {
    expect(await withHostAwake(host(), () => Promise.resolve('done'))).toBe('done');
    await writeTree(join(dir(), 'home'), { 'host.json': JSON.stringify({ keepAwake: false }) });
    expect(await readHostConfig(host())).toMatchObject({ keepAwake: false });
    expect(await withHostAwake(host(), () => Promise.resolve('done'))).toBe('done');
    await expect(withHostAwake(host(), () => Promise.reject(new Error('red')))).rejects.toThrow(
      'red'
    );
  });
});

describe('the build slots', () => {
  it('let one compile run at a time by default and name the lock when the wait expires', async () => {
    const outcome = await overlap(
      (body) => withBuildSlot(host(), 0, body),
      () => withBuildSlot(host(), 0, () => Promise.resolve())
    );
    expect(outcome).toMatchObject({
      code: 'lock-timeout',
      exitCode: ExitCode.LOCK_TIMEOUT,
      message: expect.stringContaining('the build lock') as string,
    });
  });

  it('let as many run as host.json allows', async () => {
    await writeTree(join(dir(), 'home'), { 'host.json': JSON.stringify({ buildSlots: 2 }) });
    const second = (): Promise<unknown> => withBuildSlot(host(), 0, () => Promise.resolve());
    expect(await overlap((body) => withBuildSlot(host(), 0, body), second)).toBe('ran');
    const third = await overlap(
      (body) => withBuildSlot(host(), 0, () => withBuildSlot(host(), 0, body)),
      second
    );
    expect(third).toMatchObject({ code: 'lock-timeout' });
  });
});

describe('the browser slots', () => {
  const budget = (browserSlots: number): Promise<void> =>
    writeTree(join(dir(), 'home'), { 'host.json': JSON.stringify({ browserSlots }) });
  const slot = (): ReturnType<typeof holdBrowserSlot> =>
    holdBrowserSlot(host(), { waitMs: 0, info: { command: 'test' } });
  const refused = (): Promise<unknown> =>
    slot().then(
      (held) => held.release().then(() => 'ran'),
      (error: unknown) => error
    );
  const quietRun = (body: () => Promise<unknown> = () => Promise.resolve()): Promise<unknown> =>
    withQuiet(host(), { mode: 'exclusive', waitMs: 0, info: { command: 'gate' } }, body);

  it('are no lock at all on a host that sets no budget', async () => {
    const held = await Promise.all([slot(), slot(), slot()]);
    expect(await readHostLocks(host())).toMatchObject({ browsers: { holders: [] } });
    expect((await readHostLocks(host())).browsers.slots).toBeUndefined();
    await quietRun(async () => {
      expect((await readHostLocks(host())).browsers.holders).toEqual([]);
      expect(await runOutside(refused)).toBe('ran');
    });
    for (const hold of held) await hold.release();
  });

  it('let as many browsers be at work as host.json allows, and name the lock to the one too many', async () => {
    await budget(2);
    const first = await slot();
    const second = await slot();
    expect(await readHostLocks(host())).toMatchObject({
      browsers: {
        slots: 2,
        holders: [
          { pid: process.pid, mode: 'shared', info: { command: 'test' } },
          { pid: process.pid, mode: 'shared' },
        ],
      },
    });
    expect(await refused()).toMatchObject({
      code: 'lock-timeout',
      exitCode: ExitCode.LOCK_TIMEOUT,
      message: expect.stringContaining('the browser slots lock') as string,
    });
    await first.release();
    expect(await refused()).toBe('ran');
    await second.release();
    expect((await readHostLocks(host())).browsers.holders).toEqual([]);
  });

  it('are given to the browsers of one command that ask in the same instant without waiting', async () => {
    await budget(3);
    const held = await Promise.all([slot(), slot(), slot()]);
    expect((await readHostLocks(host())).browsers.holders).toHaveLength(3);
    for (const hold of held) await hold.release();
  });

  it('count the wait of a browser that stood behind another of its command, as the lock counts the wait of that one', async () => {
    await budget(2);
    const held = [await slot(), await slot()];
    const inLine = (): Promise<{ waitedMs: number }> =>
      tallyingWaits(async () => {
        const got = await holdBrowserSlot(host(), { waitMs: 60_000 });
        await got.release();
      });
    const both = Promise.all([inLine(), inLine()]);
    await waitUntil(
      async () => (await readHostLocks(host())).browsers.waiting > 0,
      'a browser in line for a slot'
    );
    for (const hold of held) await hold.release();
    const [first, second] = await both;
    expect(first.waitedMs).toBeGreaterThan(0);
    expect(second.waitedMs).toBeGreaterThan(0);
    // A browser that asks when slots are free waited for nothing.
    expect((await inLine()).waitedMs).toBe(0);
  });

  it('are all taken by a quiet run: it waits for the browsers at work, and no other browser starts beside it', async () => {
    await budget(3);
    const atWork = await slot();
    // A browser is at work: the quiet run does not start, and leaves the quiet lock free again.
    expect(await quietRun().catch((error: unknown) => error)).toMatchObject({
      code: 'lock-timeout',
      message: expect.stringContaining('the browser slots lock') as string,
    });
    expect((await readHostLocks(host())).quiet.holders).toEqual([]);
    await atWork.release();
    let seen: unknown;
    let beside: unknown;
    const outcome = await overlap(quietRun, async () => {
      seen = (await readHostLocks(host())).browsers;
      beside = await runOutside(refused);
    });
    expect(outcome).toBe('ran');
    expect(seen).toMatchObject({
      holders: [{ pid: process.pid, mode: 'exclusive', info: { command: 'gate' } }],
    });
    expect(beside).toMatchObject({ code: 'lock-timeout' });
    expect((await readHostLocks(host())).browsers.holders).toEqual([]);
    expect(await refused()).toBe('ran');
  });

  it('caps browsers inside a quiet run at host.browserSlots in FIFO order without timing out', async () => {
    await budget(2);
    const order: string[] = [];
    const inside = async (name: string): Promise<void> => {
      const held = await slot();
      order.push(name);
      await held.release();
    };
    await quietRun(async () => {
      const first = await slot();
      const second = await slot();
      let thirdAcquired = false;
      // A third slot beyond browserSlots=2 queues inside the quiet hold (even with waitMs=0) until a sibling releases.
      const thirdPending = holdBrowserSlot(host(), { waitMs: 0 }).then((held) => {
        thirdAcquired = true;
        return held;
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(thirdAcquired).toBe(false);
      await first.release();
      const third = await thirdPending;
      expect(thirdAcquired).toBe(true);
      await second.release();
      await third.release();
    });
    await Promise.all([quietRun(() => inside('one')), quietRun(() => inside('two'))]);
    expect(order.sort()).toEqual(['one', 'two']);
    expect((await readHostLocks(host())).browsers.holders).toEqual([]);
  });

  it('give a callback that outlives its quiet run no pass', async () => {
    await budget(1);
    let later: (() => Promise<unknown>) | undefined;
    await quietRun(() => {
      later = AsyncResource.bind(refused);
      return Promise.resolve();
    });
    const outcome = await overlap(quietRun, async () => {
      expect(await later?.()).toMatchObject({ code: 'lock-timeout' });
    });
    expect(outcome).toBe('ran');
  });
});

describe('the display', () => {
  it('belongs to one command at a time, and is free again afterwards', async () => {
    const second = (): Promise<unknown> => withDisplay(host(), 0, () => Promise.resolve());
    expect(await overlap((body) => withDisplay(host(), 0, body), second)).toMatchObject({
      code: 'lock-timeout',
      message: expect.stringContaining('the display lock') as string,
    });
    expect(await second().then(() => 'ran')).toBe('ran');
  });
});

describe('the quiet lock', () => {
  const compile = (body: () => Promise<unknown> = () => Promise.resolve()): Promise<unknown> =>
    withQuiet(host(), { mode: 'shared', waitMs: 0, info: { command: 'build' } }, body);
  const quietRun = (body: () => Promise<unknown> = () => Promise.resolve()): Promise<unknown> =>
    withQuiet(host(), { mode: 'exclusive', waitMs: 0, info: { command: 'gate' } }, body);

  it('lets compiles overlap each other, and keeps a quiet run and a compile apart', async () => {
    expect(await overlap(compile, compile)).toBe('ran');
    expect(await overlap(compile, quietRun)).toMatchObject({
      code: 'lock-timeout',
      exitCode: ExitCode.LOCK_TIMEOUT,
      message: expect.stringContaining('the quiet host lock') as string,
    });
    // Refused together, two quiet runs leave nothing held: the next one takes the lock anew.
    expect(await overlap(compile, () => Promise.all([quietRun(), quietRun()]))).toMatchObject({
      code: 'lock-timeout',
    });
    expect(await quietRun().then(() => 'ran')).toBe('ran');
  });

  it('lets two quiet runs of one command run at once, and holds a compile back until the last of them ends', async () => {
    const order: string[] = [];
    const held = (name: string): { run: Promise<unknown>; end: () => void } => {
      let end = (): void => undefined;
      const until = new Promise<void>((resolve) => {
        end = resolve;
      });
      const run = quietRun(async () => {
        order.push(`${name} starts`);
        await until;
        order.push(`${name} ends`);
      });
      return { run, end };
    };
    const started = (name: string): Promise<void> =>
      waitUntil(() => Promise.resolve(order.includes(`${name} starts`)), `quiet run ${name}`);
    const first = held('first');
    await started('first');
    // The second does not wait at all: it shares the hold of the first.
    const second = held('second');
    await started('second');
    const compiled = withQuiet(
      host(),
      { mode: 'shared', waitMs: 60_000, info: { command: 'build' } },
      () => {
        order.push('compile');
        return Promise.resolve();
      }
    );
    await waitUntil(
      async () => (await readHostLocks(host())).quiet.waiting === 1,
      'the compile to wait for the quiet lock'
    );
    first.end();
    await first.run;
    // One quiet run is left, so the lock is still held alone and a compile is still refused.
    expect((await readHostLocks(host())).quiet.holders).toMatchObject([
      { pid: process.pid, mode: 'exclusive' },
    ]);
    expect(await compile().catch((error: unknown) => error)).toMatchObject({
      code: 'lock-timeout',
    });
    second.end();
    await second.run;
    await compiled;
    expect(order).toEqual([
      'first starts',
      'second starts',
      'first ends',
      'second ends',
      'compile',
    ]);
    expect((await readHostLocks(host())).quiet.holders).toEqual([]);
  });

  it('counts the wait of every quiet run that shares a hold: the one that asked for the lock and the one that joined', async () => {
    const stranger = await acquireLock(join(host().locks, 'quiet'));
    const run = (): Promise<{ waitedMs: number }> =>
      tallyingWaits(() =>
        withQuiet(host(), { mode: 'exclusive', waitMs: 60_000 }, () => Promise.resolve())
      );
    const both = Promise.all([run(), run()]);
    await waitUntil(
      async () => (await readHostLocks(host())).quiet.waiting === 1,
      'the quiet runs to wait for the lock'
    );
    await sleep(300);
    await stranger.release();
    for (const { waitedMs } of await both) expect(waitedMs).toBeGreaterThanOrEqual(300);
  });

  it('lets a quiet run start a compile of its own and no other compile of its command, and shows who holds the lock', async () => {
    let seen: unknown;
    let beside: unknown;
    // A compile started from outside the quiet run, by the same process: it is no part of that run.
    const outside = (): Promise<unknown> => compile().catch((error: unknown) => error);
    const outcome = await overlap(quietRun, async () => {
      seen = (await readHostLocks(host())).quiet;
      await compile();
      beside = await runOutside(outside);
    });
    expect(outcome).toBe('ran');
    expect(beside).toMatchObject({ code: 'lock-timeout' });
    expect(seen).toMatchObject({
      holders: [{ pid: process.pid, mode: 'exclusive', info: { command: 'gate' } }],
    });
    expect((await readHostLocks(host())).quiet.holders).toEqual([]);
  });

  /** A promise a test settles by hand. */
  const latch = (): { until: Promise<void>; end: () => void } => {
    let end = (): void => undefined;
    const until = new Promise<void>((resolve) => {
      end = resolve;
    });
    return { until, end };
  };

  it('lets a compile of a quiet run pass the hold only while that run is the only one sharing it', async () => {
    const bIn = latch();
    const compiled = latch();
    let alone: unknown;
    let crowded: unknown;
    let b: Promise<unknown> | undefined;
    await quietRun(async () => {
      alone = await compile().then(
        () => 'ran',
        (error: unknown) => error
      );
      // A second quiet run of the process joins the hold.
      b = quietRun(async () => {
        bIn.end();
        await compiled.until;
      });
      await bIn.until;
      crowded = await compile().then(
        () => 'ran',
        (error: unknown) => error
      );
      compiled.end();
    });
    await b;
    expect(alone).toBe('ran');
    // Two quiet runs share the hold: the compile waits for it like a stranger's, and is refused without a wait.
    expect(crowded).toMatchObject({ code: 'lock-timeout' });
  });

  it('lets no quiet run join the hold while a compile that passed it runs, and holds the lock until it ends', async () => {
    const events: string[] = [];
    const compiling = latch();
    let later: Promise<unknown> | undefined;
    await quietRun(async () => {
      const running = compile(async () => {
        events.push('compile starts');
        await compiling.until;
        events.push('compile ends');
      });
      // It may have to wait behind the hold once the first run has ended.
      later = withQuiet(host(), { mode: 'exclusive', waitMs: 60_000 }, () => {
        events.push('second run starts');
        return Promise.resolve();
      });
      // A turn of the event loop settles everything that needs no I/O: the second run would have joined by now.
      await new Promise((resolve) => setImmediate(resolve));
      expect(events).toEqual(['compile starts']);
      compiling.end();
      await running;
    });
    await later;
    expect(events).toEqual(['compile starts', 'compile ends', 'second run starts']);
    expect((await readHostLocks(host())).quiet.holders).toEqual([]);
  });

  it('does not let the hold go before a compile that passed it has ended', async () => {
    const compiling = latch();
    const events: string[] = [];
    let running: Promise<unknown> | undefined;
    const outer = quietRun(() => {
      // The run does not wait for its compile: the compile outlives the body.
      running = compile(async () => {
        events.push('compile starts');
        await compiling.until;
        events.push('compile ends');
      });
      return Promise.resolve();
    });
    await waitUntil(() => Promise.resolve(events.includes('compile starts')), 'the compile');
    // The body has ended, and the lock is still held for the compile.
    expect((await readHostLocks(host())).quiet.holders).toMatchObject([{ mode: 'exclusive' }]);
    compiling.end();
    await Promise.all([outer, running]);
    expect((await readHostLocks(host())).quiet.holders).toEqual([]);
  });

  it('gives a callback that outlives its hold no pass', async () => {
    let later: (() => Promise<unknown>) | undefined;
    await quietRun(() => {
      later = AsyncResource.bind(() => compile());
      return Promise.resolve();
    });
    // Another quiet run holds the lock now; the callback of the hold that ended is a stranger to it.
    const outcome = await overlap(quietRun, async () => {
      expect(await (later?.() ?? Promise.resolve()).catch((error: unknown) => error)).toMatchObject(
        { code: 'lock-timeout' }
      );
    });
    expect(outcome).toBe('ran');
  });

  it('gives a compile for another lock path no pass', async () => {
    const other = hostPaths({ FIREFORGE_HOME: join(dir(), 'other-home') });
    const foreign = await acquireLock(join(other.locks, 'quiet'), { mode: 'exclusive' });
    try {
      const outcome = await overlap(quietRun, () =>
        withQuiet(other, { mode: 'shared', waitMs: 0 }, () => Promise.resolve())
      );
      expect(outcome).toMatchObject({ code: 'lock-timeout' });
    } finally {
      await foreign.release();
    }
  });
});
