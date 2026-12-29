// SPDX-License-Identifier: EUPL-1.2
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withQuiet } from '../engine/hostLocks.js';
import { ExitCode } from '../kernel/errors.js';
import { acquireLock } from '../kernel/lock.js';
import { configureLog, type LogConfig } from '../kernel/log.js';
import { sleep } from '../kernel/time.js';
import { hostPaths, type Project } from '../project/project.js';
import { useTempDir } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import type { Head } from './gateHead.js';
import { type GateRef, withGateTurn } from './gateTurn.js';
import {
  landingAtWork,
  waitForHostCapacity,
  waitForQuietLanes,
  waitForRunningTests,
} from './hostBackpressure.js';
import { DEEP_REF, VERIFIED_REF } from './record.js';

const dir = useTempDir();

async function projectWithHostConfig(hostConfig: Record<string, unknown>): Promise<Project> {
  const home = join(dir(), 'home');
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'host.json'), JSON.stringify(hostConfig));
  return {
    root: dir(),
    host: hostPaths({ FIREFORGE_HOME: home }),
    checkout: {},
  } as unknown as Project;
}

let lines: string[] = [];
let previous: LogConfig;
beforeEach(() => {
  lines = [];
  previous = configureLog({ write: (text) => lines.push(text) });
});
afterEach(() => {
  configureLog(previous);
});

/** The project as a clone with its own git directory holds it, on the same host. */
async function clone(name: string, hostConfig: Record<string, unknown>): Promise<Project> {
  return {
    ...(await projectWithHostConfig(hostConfig)),
    root: join(dir(), name),
    checkout: { commonDir: join(dir(), name, 'git') },
  } as unknown as Project;
}

/** What `look` finds as another process of the host, one no gate started. */
async function asAnother<T>(look: () => Promise<T>): Promise<T> {
  const { pid } = process;
  const pretended = vi.spyOn(process, 'pid', 'get').mockReturnValue(pid + 1);
  vi.stubEnv('FIREFORGE_ACTIVE_GATE_PID', '');
  try {
    return await look();
  } finally {
    pretended.mockRestore();
    vi.unstubAllEnvs();
  }
}

const HEAD = { commit: 'a'.repeat(40) } as unknown as Head;

describe('waitForHostCapacity', () => {
  it('waits until a landing gate finishes when yieldToGate is true, and for none without it', async () => {
    const gating = await clone('main', { yieldToGate: true });
    const testing = await clone('other', { yieldToGate: true });
    const wait = (): Promise<void> =>
      asAnother(() => waitForHostCapacity(testing, { label: 'test run', pollMs: 15 }));
    let waiting: Promise<void> | undefined;
    await withGateTurn(gating, HEAD, [VERIFIED_REF], { env: {} }, async () => {
      let through = false;
      waiting = wait().then(() => {
        through = true;
      });
      await waitUntil(() => lines.length > 0, 'the wait to say what it waits for');
      expect(through).toBe(false);
    });
    await waiting;
    expect(lines.join('')).toContain('waiting for an active landing gate');
    expect(lines.join('')).not.toContain('load average');
    lines = [];
    await clone('other', {});
    await withGateTurn(gating, HEAD, [VERIFIED_REF], { env: {} }, wait);
    expect(lines).toEqual([]);
  });

  it('waits for host load to drop below maxLoadFactor * cpus, then proceeds', async () => {
    const project = await projectWithHostConfig({ maxLoadFactor: 1.5 });
    const samples = [
      { load: 20, cpus: 8 },
      { load: 16, cpus: 8 },
      { load: 10, cpus: 8 },
    ];
    let index = 0;
    await waitForHostCapacity(project, {
      label: 'test run',
      waitMs: 5_000,
      pollMs: 15,
      load: () => samples[Math.min(index++, samples.length - 1)],
    });
    expect(index).toBe(3);
    expect(lines.join('')).toContain('load average 20.0 exceeds 1.5x 8 CPUs');
    expect(lines.join('')).not.toContain('landing gate');
  });

  it('goes ahead after a minute on a host whose load stays high', async () => {
    const project = await projectWithHostConfig({ maxLoadFactor: 1.0 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const run = { started: false };
      const waiting = waitForHostCapacity(project, {
        label: 'test run',
        load: () => ({ load: 24, cpus: 8 }),
      }).then(() => {
        run.started = true;
      });
      while (!run.started) {
        await vi.advanceTimersByTimeAsync(1_000);
        await new Promise((resolve) => setImmediate(resolve));
      }
      await waiting;
    } finally {
      vi.useRealTimers();
    }
    expect(lines.join('')).toContain(
      'load average 24.0 stayed above 1x 8 CPUs after 60s; proceeding with test run'
    );
    expect(lines.join('')).not.toContain('cleared');
  });
});

describe('waitForRunningTests', () => {
  /** A test run that works from a copy of a workspace, until it is released. */
  const testRun = ({ host }: Project): ReturnType<typeof acquireLock> =>
    mkdir(join(host.copies, '1'), { recursive: true }).then(() =>
      acquireLock(join(host.locks, 'copy-1'), {
        groups: false,
        info: { checkout: '/work/other', command: 'test', workspace: 'w2' },
      })
    );

  it('lets the tests at work finish, names them, and then goes ahead', async () => {
    const project = await projectWithHostConfig({ yieldToGate: true });
    const run = await testRun(project);
    const waiting = asAnother(() => waitForRunningTests(project, { pollMs: 10 }));
    await waitUntil(() => lines.length > 0, 'the wait to name the tests');
    await run.release();
    await waiting;
    expect(lines.join('')).toContain(`test from /work/other in w2 (copy) (PID ${process.pid})`);
    expect(lines.join('')).toContain('The tests at work have finished');
  });

  it('goes ahead beside tests that outlast the wait, and never waits without yieldToGate', async () => {
    const project = await projectWithHostConfig({ yieldToGate: true });
    const run = await testRun(project);
    const wait = (): Promise<void> =>
      asAnother(() => waitForRunningTests(project, { waitMs: 30, pollMs: 10 }));
    await wait();
    expect(lines.join('')).toContain('going ahead beside tests still at work');
    lines = [];
    await projectWithHostConfig({});
    await wait();
    expect(lines).toEqual([]);
    await run.release();
  });
});

describe('landingAtWork', () => {
  /** What `from` sees while this process gates in the clone `main`, holding the turns of `refs`. */
  async function seenElsewhere(
    yieldToGate: boolean,
    refs: readonly GateRef[],
    from = 'main'
  ): Promise<boolean> {
    const gating = await clone('main', { yieldToGate });
    const looking = await clone(from, { yieldToGate });
    return withGateTurn(gating, HEAD, refs, { env: {} }, () =>
      asAnother(() => landingAtWork(looking))
    );
  }

  it('sees a gate that holds the turn of the verified ref, and no deep run', async () => {
    expect(await seenElsewhere(true, [VERIFIED_REF])).toBe(true);
    expect(await seenElsewhere(true, [VERIFIED_REF, DEEP_REF])).toBe(true);
    expect(await seenElsewhere(true, [DEEP_REF])).toBe(false);
  });

  it('sees a landing gate of another clone on the host, and none once it has ended', async () => {
    expect(await seenElsewhere(true, [VERIFIED_REF], 'other')).toBe(true);
    expect(await seenElsewhere(true, [DEEP_REF], 'other')).toBe(false);
    const looking = await clone('other', { yieldToGate: true });
    expect(await asAnother(() => landingAtWork(looking))).toBe(false);
  });

  it('counts neither the gate itself nor the one its command runs in', async () => {
    const gating = await clone('main', { yieldToGate: true });
    await withGateTurn(gating, HEAD, [VERIFIED_REF], { env: {} }, async () => {
      expect(await landingAtWork(gating)).toBe(false);
      const { pid } = process;
      const pretended = vi.spyOn(process, 'pid', 'get').mockReturnValue(pid + 1);
      try {
        expect(await landingAtWork(gating)).toBe(false);
      } finally {
        pretended.mockRestore();
      }
    });
  });

  it('gives way to no gate from a command that another gate started', async () => {
    const other = await clone('other', { yieldToGate: true });
    const mine = await clone('main', { yieldToGate: true });
    await withGateTurn(other, HEAD, [VERIFIED_REF], { env: {} }, () =>
      asAnother(async () => {
        expect(await landingAtWork(mine)).toBe(true);
        // The gate it belongs to may hold the workspace the other one waits for.
        vi.stubEnv('FIREFORGE_ACTIVE_GATE_PID', String(process.ppid));
        expect(await landingAtWork(mine)).toBe(false);
      })
    );
  });

  it('counts a gate only once it has every turn it takes', async () => {
    const waiting = await clone('main', { yieldToGate: true });
    const elsewhere = await clone('other', { yieldToGate: true });
    await withGateTurn(waiting, HEAD, [DEEP_REF], { env: {} }, async () => {
      const second = withGateTurn(
        waiting,
        HEAD,
        [VERIFIED_REF, DEEP_REF],
        { env: {}, waitMs: 300 },
        () => Promise.resolve()
      );
      const ended = expect(second).rejects.toMatchObject({ code: 'lock-timeout' });
      await sleep(150);
      expect(await asAnother(() => landingAtWork(elsewhere))).toBe(false);
      expect(await asAnother(() => landingAtWork(waiting))).toBe(false);
      await ended;
    });
  });

  it('never gives way without yieldToGate', async () => {
    expect(await seenElsewhere(false, [VERIFIED_REF])).toBe(false);
  });
});

describe('a wait for a landing gate', () => {
  it('names the gate it waits for, and says again where that gate is', async () => {
    const gating = await clone('main', { yieldToGate: true });
    const testing = await clone('other', { yieldToGate: true });
    await withGateTurn(gating, HEAD, [VERIFIED_REF], { env: {} }, () =>
      asAnother(() =>
        expect(
          waitForHostCapacity(testing, { label: 'test run', waitMs: 600, pollMs: 10, repeatMs: 40 })
        ).rejects.toMatchObject({ code: 'lock-timeout', exitCode: ExitCode.LOCK_TIMEOUT })
      )
    );
    const said = lines.filter((line) => line.includes('waiting for an active landing gate'));
    expect(said.length).toBeGreaterThan(1);
    expect(said[0]).toContain(join(dir(), 'main'));
    expect(said[0]).toContain(`commit ${'a'.repeat(12)}, PID ${process.pid}`);
  });

  it('holds a check back only while the quiet lanes of that gate run', async () => {
    const gating = await clone('main', { yieldToGate: true });
    const checking = await clone('other', { yieldToGate: true });
    const check = (): Promise<void> =>
      asAnother(() => waitForQuietLanes(checking, { label: 'the check', waitMs: 0 }));
    const quiet = <T>(body: () => Promise<T>): Promise<T> =>
      withQuiet(gating.host, { info: { command: 'gate' } }, body);

    await withGateTurn(gating, HEAD, [VERIFIED_REF], { env: {} }, async () => {
      await check();
      await quiet(() =>
        expect(check()).rejects.toMatchObject({
          code: 'lock-timeout',
          exitCode: ExitCode.LOCK_TIMEOUT,
        })
      );
      await check();
      // The check of the gate itself runs beside its own quiet lanes.
      await quiet(() => waitForQuietLanes(gating, { label: 'the check', waitMs: 0 }));
    });
    // A feedback run and a deep run hold the lock for quiet lanes too, and nobody waits for those.
    await quiet(check);
    await withGateTurn(gating, HEAD, [DEEP_REF], { env: {} }, () => quiet(check));
  });

  it('holds no check back without yieldToGate', async () => {
    const gating = await clone('main', {});
    await withGateTurn(gating, HEAD, [VERIFIED_REF], { env: {} }, () =>
      withQuiet(gating.host, {}, () =>
        asAnother(() => waitForQuietLanes(gating, { label: 'the check', waitMs: 0 }))
      )
    );
  });
});
