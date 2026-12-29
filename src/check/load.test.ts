// SPDX-License-Identifier: EUPL-1.2
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadReader, parseBusiest } from './hostLoad.js';
import { attributeLoad, type LoadSources, renderLoad, watchPeakLoad } from './load.js';

const row = (
  pid: number,
  ppid: number,
  pcpu: string,
  comm: string
): { pid: number; ppid: number; pcpu: string; comm: string } => ({ pid, ppid, pcpu, comm });

const LISTING = [
  row(1, 0, '0.1', '/sbin/launchd'),
  row(100, 1, '2.0', '/Applications/Some App/Contents/MacOS/Some App'),
  row(200, 1, '1.5', 'node'),
  row(201, 200, '99.0', '/usr/bin/python3'),
  row(202, 201, '80.0', 'clang'),
  row(300, 1, '55.5', '/usr/bin/clang++'),
  row(310, 300, '10.0', 'ld'),
  row(400, 1, '0.0', 'idle'),
];

describe('parseBusiest', () => {
  it('names the busiest process outside the command own tree', () => {
    // 200 is the command: its children (201, 202) are its own work.
    expect(parseBusiest(LISTING, 200)).toEqual({ pid: 300, name: 'clang++', cpu: 55.5 });
  });

  it('keeps a name with spaces and drops the directory', () => {
    expect(parseBusiest(LISTING.slice(1, 2), 5)).toEqual({ pid: 100, name: 'Some App', cpu: 2 });
  });

  it('reports nothing when no other process uses the CPU', () => {
    expect(parseBusiest(LISTING.slice(7), 5)).toBeUndefined();
    expect(parseBusiest([], 5)).toBeUndefined();
  });
});

describe('attributeLoad', () => {
  const sources = (load: number, calls: { busiest: number }): LoadSources => ({
    sample: () => ({ load, cpus: 10 }),
    busiest: () => {
      calls.busiest += 1;
      return Promise.resolve({ pid: 4242, name: 'clang', cpu: 310 });
    },
  });

  it('names the busiest process only when the load was above the CPU count', async () => {
    const calls = { busiest: 0 };
    const quiet = await attributeLoad({ load: 1.234, cpus: 10 }, sources(2.5, calls));
    expect(quiet).toEqual({ cpus: 10, start: 1.23, end: 2.5 });
    expect(calls.busiest).toBe(0);

    const hot = await attributeLoad({ load: 45.1, cpus: 10 }, sources(3, calls));
    expect(hot).toEqual({
      cpus: 10,
      start: 45.1,
      end: 3,
      busiest: { pid: 4242, name: 'clang', cpu: 310 },
    });
    expect(calls.busiest).toBe(1);
  });

  it('names the other FireForge commands at work whatever the load, and survives not learning them', async () => {
    const calls = { busiest: 0 };
    const others = [{ pid: 4711, command: 'test', checkout: '/work/other', workspace: 'w2' }];
    const beside = await attributeLoad(
      { load: 1, cpus: 10 },
      { ...sources(2, calls), others: () => Promise.resolve(others) }
    );
    expect(beside).toEqual({ cpus: 10, start: 1, end: 2, others });
    expect(calls.busiest).toBe(0);
    const unknown = await attributeLoad(
      { load: 1, cpus: 10 },
      { ...sources(2, calls), others: () => Promise.reject(new Error('no')) }
    );
    expect(unknown).toEqual({ cpus: 10, start: 1, end: 2 });
  });

  it('carries the speed reading with its limit, and survives not reading it', async () => {
    const calls = { busiest: 0 };
    const slow = await attributeLoad(
      { load: 1, cpus: 10 },
      { ...sources(2, calls), speed: () => Promise.resolve({ callMs: 180, limitMs: 75 }) }
    );
    expect(slow).toEqual({ cpus: 10, start: 1, end: 2, callMs: 180, limitMs: 75 });
    const none = await attributeLoad(
      { load: 1, cpus: 10 },
      { ...sources(2, calls), speed: () => Promise.reject(new Error('no')) }
    );
    expect(none).toEqual({ cpus: 10, start: 1, end: 2 });
  });

  it('says nothing where there is no load average and nothing else is known', async () => {
    const calls = { busiest: 0 };
    expect(await attributeLoad(undefined, sources(50, calls))).toBeUndefined();
    expect(
      await attributeLoad(
        { load: 1, cpus: 10 },
        { sample: () => undefined, busiest: () => Promise.resolve(undefined) }
      )
    ).toBeUndefined();
    expect(
      await attributeLoad(
        { load: 1, cpus: 10 },
        {
          sample: () => {
            throw new Error('no');
          },
          busiest: () => Promise.resolve(undefined),
        }
      )
    ).toBeUndefined();
  });

  it('takes the speed reading and the other commands without a load average', async () => {
    const others = [{ pid: 4711, command: 'test' }];
    const speed = (): Promise<{ callMs: number; limitMs: number }> =>
      Promise.resolve({ callMs: 180, limitMs: 75 });
    const noAverage = {
      sample: () => undefined,
      busiest: () => Promise.reject(new Error('never asked')),
      others: () => Promise.resolve(others),
      speed,
    };
    const note = await attributeLoad(undefined, noAverage);
    expect(note).toEqual({ others, callMs: 180, limitMs: 75 });
    expect(await attributeLoad({ load: 1, cpus: 10 }, noAverage)).toEqual(note);
    expect(
      await attributeLoad(
        { load: 1, cpus: 10 },
        {
          ...noAverage,
          sample: () => {
            throw new Error('no');
          },
        }
      )
    ).toEqual(note);
    expect(renderLoad({ callMs: 180, limitMs: 75 })).toBe(
      'host slow: a git call takes 180 ms (limit 75)'
    );
    expect(renderLoad({ callMs: 9, limitMs: 75 })).toBe('');
  });

  it('reads as a note with the load against the CPU count', () => {
    expect(renderLoad({ cpus: 10, start: 2, end: 3 })).toBe(
      'host load 2 at the start, 3 at the end, on 10 CPUs'
    );
    expect(
      renderLoad({ cpus: 10, start: 45, end: 3, busiest: { pid: 4242, name: 'clang', cpu: 310 } })
    ).toBe(
      'host load 45 at the start, 3 at the end, on 10 CPUs (above the CPU count); ' +
        'busiest process outside this command: clang (PID 4242, 310% CPU)'
    );
    expect(renderLoad({ cpus: 10, start: 2, peak: 14.5, peakAt: 90, end: 3 })).toBe(
      'host load 2 at the start, peak 14.5 at 90s, 3 at the end, on 10 CPUs (above the CPU count)'
    );
  });

  it('captures a mid-entry peak above start and end and triggers busiest lookup', async () => {
    let busiestCalled = false;
    const note = await attributeLoad(
      { load: 2, cpus: 8 },
      {
        sample: () => ({ load: 3, cpus: 8 }),
        busiest: () => {
          busiestCalled = true;
          return Promise.resolve({ pid: 99, name: 'vitest', cpu: 250 });
        },
      },
      { load: 12.4, at: 45 }
    );
    expect(busiestCalled).toBe(true);
    expect(note).toEqual({
      cpus: 8,
      start: 2,
      end: 3,
      peak: 12.4,
      peakAt: 45,
      busiest: { pid: 99, name: 'vitest', cpu: 250 },
    });
  });
});

describe('watchPeakLoad', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('samples peak mid-entry load, survives throwing samplers, and stops cleanly', () => {
    vi.useFakeTimers();
    const startedAt = 1_000;
    const readings: Array<{ load: number; cpus: number } | 'throw' | undefined> = [
      { load: 4.5, cpus: 8 },
      'throw',
      { load: 14.2, cpus: 8 },
      { load: 6.1, cpus: 8 },
    ];
    let index = 0;
    const times = [16_000, 31_000, 46_000, 61_000];
    const watcher = watchPeakLoad(startedAt, {
      intervalMs: 10,
      sample: () => {
        const next = readings[index];
        index += 1;
        if (next === 'throw') throw new Error('sampler failed');
        return next;
      },
      now: () => times[Math.min(index - 1, times.length - 1)] ?? startedAt,
    });
    vi.advanceTimersByTime(60);
    const peak = watcher.stop();
    vi.advanceTimersByTime(30);
    expect(index).toBe(6);
    expect(peak).toEqual({ load: 14.2, at: 45 });
  });
});

describe('renderLoad on a slow host', () => {
  it('says a git call is slow only when it is above the limit', () => {
    expect(renderLoad({ cpus: 10, start: 2, end: 3, callMs: 180, limitMs: 75 })).toBe(
      'host load 2 at the start, 3 at the end, on 10 CPUs; host slow: a git call takes 180 ms (limit 75)'
    );
    expect(renderLoad({ cpus: 10, start: 2, end: 3, callMs: 75, limitMs: 75 })).toBe(
      'host load 2 at the start, 3 at the end, on 10 CPUs'
    );
  });
});

/** The host's own reader, taken before the setup puts one with a fixed answer in its place. */
const host = { ...loadReader };

describe('the host samples', () => {
  it('answer or stay silent, and never throw', async () => {
    const sample = host.sample();
    if (process.platform === 'win32') expect(sample).toBeUndefined();
    else expect(sample?.cpus).toBeGreaterThanOrEqual(1);
    const busiest = await host.busiest();
    expect(busiest === undefined || busiest.pid !== process.pid).toBe(true);
  });
});
