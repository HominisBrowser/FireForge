// SPDX-License-Identifier: EUPL-1.2
import type { NetworkInterfaceInfo } from 'node:os';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { resetShutdown, runShutdown } from '../kernel/signals.js';
import {
  decide,
  displayAwake,
  type Disturbance,
  hasNetwork,
  hostBack,
  hostNotes,
  type HostReaders,
  parseIdleSeconds,
  readDisplayAwake,
  readInputIdle,
  renderDisturbed,
  sharedReading,
  watchHost,
  type WatchSources,
} from './hostWatch.js';

const address = (value: string, internal = false): NetworkInterfaceInfo => {
  const base = { address: value, netmask: '', mac: '', internal, cidr: null };
  return value.includes(':')
    ? { ...base, family: 'IPv6', scopeid: 0 }
    : { ...base, family: 'IPv4' };
};

describe('hasNetwork', () => {
  it('needs an address beyond link-local on an interface that is no loopback or tunnel', () => {
    expect(hasNetwork({ en0: [address('192.168.1.20')] })).toBe(true);
    expect(hasNetwork({ en0: [address('2001:db8::1')] })).toBe(true);
    expect(hasNetwork({ lo0: [address('127.0.0.1', true)] })).toBe(false);
    expect(hasNetwork({ en0: [address('169.254.10.2'), address('fe80::1')] })).toBe(false);
    // A VPN's address outlasts the link under it.
    expect(hasNetwork({ utun4: [address('100.64.0.3')], awdl0: [address('fe80::2')] })).toBe(false);
    expect(hasNetwork({})).toBe(false);
  });
});

/** A host whose clock, network and display a test moves by hand. */
function fakeHost(online = true): {
  sources: WatchSources;
  advance: (ms: number) => void;
  network: (up: boolean) => void;
  display: (awake: boolean | undefined) => void;
  /** The host's last input came this many milliseconds ago, or never when undefined. */
  inputAgo: (ms: number | undefined) => void;
  inputReads: () => number;
  woken: () => number;
} {
  let now = 1_000_000;
  let up = online;
  let awake: boolean | undefined = true;
  let woken = 0;
  let lastInput: number | undefined;
  let inputReads = 0;
  return {
    sources: {
      now: () => now,
      idle: () => {
        inputReads += 1;
        return Promise.resolve(lastInput === undefined ? undefined : (now - lastInput) / 1000);
      },
      inputMs: 4_000,
      online: () => up,
      display: () => Promise.resolve(awake),
      wake: () => {
        woken += 1;
        awake = true;
      },
      tickMs: 2_000,
      displayMs: 10_000,
    },
    advance: (ms) => {
      now += ms;
    },
    network: (next) => {
      up = next;
    },
    display: (next) => {
      awake = next;
    },
    inputAgo: (ms) => {
      lastInput = ms === undefined ? undefined : now - ms;
    },
    inputReads: () => inputReads,
    woken: () => woken,
  };
}

describe('watchHost', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Lets the watch tick `times` times, the clock moving with the timer. */
  const tick = async (host: ReturnType<typeof fakeHost>, times = 1): Promise<void> => {
    for (let count = 0; count < times; count += 1) {
      host.advance(2_000);
      await vi.advanceTimersByTimeAsync(2_000);
    }
  };

  it('sees nothing on a host that keeps running with its network and its display', async () => {
    vi.useFakeTimers();
    const host = fakeHost();
    const watch = watchHost(true, host.sources);
    await tick(host, 30);
    expect(await watch.stop(true)).toEqual([]);
  });

  it('reads no display for an entry without a window, and waits for none', async () => {
    vi.useFakeTimers();
    const host = fakeHost();
    let displayCalls = 0;
    const sources: WatchSources = {
      ...host.sources,
      display: () => {
        displayCalls += 1;
        return Promise.resolve(false);
      },
    };
    const watch = watchHost(false, sources);
    await tick(host, 10);
    expect(await watch.stop(true)).toEqual([]);
    expect(displayCalls).toBe(0);
    expect(await hostBack(false, 0, sources)).toBe(true);
    expect(displayCalls).toBe(0);
  });

  describe('input', () => {
    it('reads no input unless the entry has a window', async () => {
      vi.useFakeTimers();
      const host = fakeHost();
      host.inputAgo(1_000);
      const watch = watchHost(false, host.sources);
      await tick(host, 10);
      expect(await watch.stop(true)).toEqual([]);
      expect(host.inputReads()).toBe(0);
      expect(watch.leastIdle?.()).toBeUndefined();
    });

    it('notes input that came after the watch began, and when the last one came', async () => {
      vi.useFakeTimers();
      const host = fakeHost();
      // The last input was a minute before the run.
      host.inputAgo(60_000);
      const watch = watchHost(true, host.sources);
      await tick(host, 5);
      // A key press 2 s before the next reading, 12 s in.
      host.advance(2_000);
      host.inputAgo(2_000);
      await vi.advanceTimersByTimeAsync(2_000);
      await tick(host, 2);
      const seen = await watch.stop();
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ kind: 'input' });
      expect(seen[0]?.after).toBeGreaterThanOrEqual(8);
      expect(seen[0]?.after).toBeLessThanOrEqual(12);
      expect(watch.leastIdle?.()).toBeLessThan(8);
    });

    it('notes the least idle time though the input was before the run, and no disturbance for it', async () => {
      vi.useFakeTimers();
      const host = fakeHost();
      host.inputAgo(30_000);
      const watch = watchHost(true, host.sources);
      await tick(host, 10);
      expect(await watch.stop()).toEqual([]);
      // The first reading, at the start: 30 s idle; later ones only more.
      expect(watch.leastIdle?.()).toBe(30);
    });

    it('says nothing on a host that does not report input', async () => {
      vi.useFakeTimers();
      const host = fakeHost();
      host.inputAgo(undefined);
      const watch = watchHost(true, host.sources);
      await tick(host, 10);
      expect(await watch.stop()).toEqual([]);
      expect(watch.leastIdle?.()).toBeUndefined();
    });

    it('is rendered beside the other disturbances', () => {
      expect(renderDisturbed([{ kind: 'input', after: 75, seconds: 0 }])).toBe(
        'input reached the host 1m 15s in'
      );
      expect(renderDisturbed([{ kind: 'input', after: 75, seconds: 40 }])).toBe(
        'input reached the host 1m 15s in and went on for 40s'
      );
    });
  });

  it('reads a tick that comes much too late as a suspension', async () => {
    vi.useFakeTimers();
    const host = fakeHost();
    const watch = watchHost(true, host.sources);
    await tick(host, 5);
    // The process did not run for twelve minutes: the clock moved, no timer fired.
    host.advance(12 * 60_000);
    await tick(host);
    expect(await watch.stop()).toEqual([{ kind: 'suspended', after: 10, seconds: 722 }]);
  });

  it('does not read a late tick on a loaded host as a suspension', async () => {
    vi.useFakeTimers();
    const host = fakeHost();
    const watch = watchHost(true, host.sources);
    host.advance(20_000);
    await tick(host);
    expect(await watch.stop()).toEqual([]);
  });

  it('records when the network went away and how long it stayed away', async () => {
    vi.useFakeTimers();
    const host = fakeHost();
    const watch = watchHost(true, host.sources);
    await tick(host, 5);
    host.network(false);
    await tick(host, 10);
    host.network(true);
    await tick(host, 2);
    expect(await watch.stop()).toEqual([{ kind: 'network-lost', after: 12, seconds: 20 }]);
  });

  it('leaves the length open for a network still away at the end', async () => {
    vi.useFakeTimers();
    const host = fakeHost();
    const watch = watchHost(true, host.sources);
    await tick(host, 3);
    host.network(false);
    await tick(host, 3);
    expect(await watch.stop()).toEqual([{ kind: 'network-lost', after: 8 }]);
  });

  it('does not count a network that was never there', async () => {
    vi.useFakeTimers();
    const host = fakeHost(false);
    const watch = watchHost(true, host.sources);
    await tick(host, 10);
    expect(await watch.stop()).toEqual([]);
  });

  it('records when no display was awake, read every ten seconds, and how long that lasted', async () => {
    vi.useFakeTimers();
    const host = fakeHost();
    const watch = watchHost(true, host.sources);
    await tick(host, 6);
    host.display(false);
    await tick(host, 10);
    host.display(true);
    await tick(host, 6);
    expect(await watch.stop()).toEqual([{ kind: 'display-asleep', after: 20, seconds: 20 }]);
  });

  it('reads the display once more at the end only for a run the host could explain', async () => {
    vi.useFakeTimers();
    const host = fakeHost();
    const quick = watchHost(true, host.sources);
    await tick(host);
    host.display(false);
    host.advance(1_000);
    expect(await quick.stop()).toEqual([]);

    host.display(true);
    const thorough = watchHost(true, host.sources);
    await tick(host);
    host.display(false);
    host.advance(1_000);
    expect(await thorough.stop(true)).toEqual([{ kind: 'display-asleep', after: 3 }]);
  });

  it.each([
    { case: 'due at the end', after: 10_000, order: ['display', 'input'] },
    { case: 'not due yet', after: 1_000, order: ['input', 'display'] },
  ])(
    'reads the display and the input once at the end on a host that takes its time, $case',
    async ({ after, order }) => {
      vi.useFakeTimers();
      const host = fakeHost();
      let read: string[] = [];
      const slow: WatchSources = {
        ...host.sources,
        display: async () => {
          read.push('display');
          await Promise.resolve();
          host.advance(300);
          // A person comes back while the display is read.
          host.inputAgo(0);
          return true;
        },
        idle: async () => {
          read.push('input');
          const idle = await host.sources.idle?.();
          host.advance(50);
          return idle;
        },
      };
      host.inputAgo(60_000);
      const watch = watchHost(true, slow);
      await vi.advanceTimersByTimeAsync(0);
      host.inputAgo(60_000);
      read = [];
      host.advance(after);
      expect(await watch.stop(true)).toEqual([]);
      expect(read).toEqual(order);
    }
  );

  it('lets two watches at once share one reading of the display, and gives each entry the loss once', async () => {
    vi.useFakeTimers();
    const host = fakeHost();
    let readings = 0;
    let finish: ((awake: boolean | undefined) => void) | undefined;
    const read = sharedReading(() => {
      readings += 1;
      return new Promise<boolean | undefined>((resolve) => {
        finish = resolve;
      });
    });
    const sources = { ...host.sources, display: read };
    // Both ask while the first reading is still under way: one program start serves both.
    const first = watchHost(true, sources);
    const second = watchHost(true, sources);
    expect(readings).toBe(1);
    finish?.(true);
    await tick(host, 5);
    expect(readings).toBe(2);
    finish?.(false);
    await tick(host, 5);
    expect(readings).toBe(3);
    finish?.(true);
    const lost = [{ kind: 'display-asleep', after: 10, seconds: 10 }];
    expect(await first.stop()).toEqual(lost);
    expect(await second.stop()).toEqual(lost);
    // A reading that ended is not kept: the next one asks the host again.
    expect(readings).toBe(3);
    void read();
    expect(readings).toBe(4);
  });

  it('does not count a display that slept from the start, or one the host cannot read', async () => {
    vi.useFakeTimers();
    const asleep = fakeHost();
    asleep.display(false);
    const first = watchHost(true, asleep.sources);
    await tick(asleep, 12);
    expect(await first.stop(true)).toEqual([]);

    const unknown = fakeHost();
    const second = watchHost(true, unknown.sources);
    await tick(unknown, 6);
    unknown.display(undefined);
    await tick(unknown, 12);
    expect(await second.stop(true)).toEqual([]);
  });

  it('keeps a bounded number of disturbances', async () => {
    vi.useFakeTimers();
    const host = fakeHost();
    const watch = watchHost(true, host.sources);
    for (let count = 0; count < 12; count += 1) {
      host.network(false);
      await tick(host);
      host.network(true);
      await tick(host);
    }
    expect(await watch.stop()).toHaveLength(8);
  });
});

describe('hostBack', () => {
  it('answers at once for a host that is ready, and gives up at the limit', async () => {
    const ready = fakeHost(true);
    expect(await hostBack(true, 0, ready.sources)).toBe(true);
    const offline = fakeHost(false);
    expect(await hostBack(true, 0, offline.sources)).toBe(false);
    const dark = fakeHost(true);
    dark.display(false);
    expect(await hostBack(true, 0, dark.sources)).toBe(false);
    expect(dark.woken()).toBe(0);
    const unknown = fakeHost(true);
    unknown.display(undefined);
    expect(await hostBack(true, 0, unknown.sources)).toBe(true);
  });

  it('wakes a sleeping display once and goes on when it is awake', async () => {
    const dark = fakeHost(true);
    dark.display(false);
    expect(await hostBack(true, 5_000, { ...dark.sources, tickMs: 1 })).toBe(true);
    expect(dark.woken()).toBe(1);
  });
});

describe('renderDisturbed', () => {
  it('says what the host did and when', () => {
    expect(
      renderDisturbed([
        { kind: 'suspended', after: 1500, seconds: 723 },
        { kind: 'network-lost', after: 1510, seconds: 40 },
        { kind: 'network-lost', after: 1600 },
        { kind: 'display-asleep', after: 1700, seconds: 125 },
        { kind: 'display-asleep', after: 1900 },
      ])
    ).toBe(
      'the host did not run for 12m 3s, 25m 0s in, and the network went away 25m 10s in for 40s, and the network went away 26m 40s in and stayed away, and no display was awake 28m 20s in for 2m 5s, and no display was awake 31m 40s in and none woke'
    );
  });
});

describe('decide', () => {
  afterEach(resetShutdown);

  const LOST: Disturbance[] = [{ kind: 'network-lost', after: 5, seconds: 9 }];

  /** A host whose successive runs saw `seen`, and whose network is back or not. */
  const readers = (seen: Disturbance[][], back = true): HostReaders => ({
    headed: false,
    watch: () => ({ stop: () => Promise.resolve(seen.shift() ?? []) }),
    back: () => Promise.resolve(back),
  });

  /** Work whose successive runs come out as `results`. */
  const work = (results: boolean[]): { run: () => Promise<boolean>; runs: () => number } => {
    let runs = 0;
    return {
      run: () => Promise.resolve(results[runs++] ?? true),
      runs: () => runs,
    };
  };
  const red = (pass: boolean): boolean => !pass;

  it('runs a red once more when input fell inside an entry with a window, and keeps the least idle time', async () => {
    const INPUT: Disturbance[] = [{ kind: 'input', after: 3, seconds: 0 }];
    const watches = [INPUT, []];
    const idles = [2.5, 40];
    const headed: HostReaders = {
      headed: true,
      watch: () => ({
        stop: () => Promise.resolve(watches.shift() ?? []),
        leastIdle: () => idles.shift(),
      }),
      back: () => Promise.resolve(true),
    };
    const twice = work([false, true]);
    expect(await decide('lane:a', twice.run, red, undefined, headed)).toEqual({
      result: true,
      first: { result: false, disturbed: INPUT },
      idle: 2.5,
    });
    expect(twice.runs()).toBe(2);
  });

  it('keeps the least idle time of a red nobody disturbed, so the note can say no one was there', async () => {
    const once = work([false]);
    const quiet: HostReaders = {
      headed: true,
      watch: () => ({ stop: () => Promise.resolve([]), leastIdle: () => 480 }),
      back: () => Promise.resolve(true),
    };
    expect(await decide('lane:a', once.run, red, undefined, quiet)).toEqual({
      result: false,
      idle: 480,
    });
    expect(once.runs()).toBe(1);
  });

  it('never runs a pass again, whatever the host did', async () => {
    const once = work([true]);
    expect(await decide('lane:a', once.run, red, undefined, readers([LOST]))).toEqual({
      result: true,
    });
    expect(once.runs()).toBe(1);
  });

  it('never excuses a red on a quiet host', async () => {
    const once = work([false]);
    expect(await decide('lane:a', once.run, red, undefined, readers([[]]))).toEqual({
      result: false,
    });
    expect(once.runs()).toBe(1);
  });

  it('runs a red on a disturbed host once more, and a pass then stands', async () => {
    const twice = work([false, true]);
    const between = vi.fn(() => Promise.resolve());
    expect(await decide('lane:a', twice.run, red, between, readers([LOST, []]))).toEqual({
      result: true,
      first: { result: false, disturbed: LOST },
    });
    expect(twice.runs()).toBe(2);
    expect(between).toHaveBeenCalledTimes(1);
  });

  it('reads a second red on a quiet host as the commit being red', async () => {
    const twice = work([false, false]);
    expect(await decide('lane:a', twice.run, red, undefined, readers([LOST, []]))).toEqual({
      result: false,
      first: { result: false, disturbed: LOST },
    });
  });

  it('reads a second red on a host disturbed again as no judgement, and runs no third time', async () => {
    const twice = work([false, false, true]);
    const again: Disturbance[] = [{ kind: 'suspended', after: 2, seconds: 90 }];
    const decided = await decide('lane:a', twice.run, red, undefined, readers([LOST, again]));
    expect(decided).toEqual({
      result: false,
      first: { result: false, disturbed: LOST },
      disturbed: again,
    });
    expect(twice.runs()).toBe(2);
    expect(hostNotes(decided, String, 'disturbed/lane-a')).toEqual({
      rerun: { detail: 'false', disturbed: LOST, artifacts: 'disturbed/lane-a' },
      disturbed: again,
      blocked: 'host',
      hint: 'Run it again on a host that stays awake and online.',
    });
  });

  describe('with a red that says when its failing test files ended', () => {
    // The network went away 5m 42s and 7m 42s into the run.
    const LATE: Disturbance[] = [
      { kind: 'network-lost', after: 342, seconds: 32 },
      { kind: 'network-lost', after: 462, seconds: 4 },
    ];
    /** A red whose failing file ended `seconds` into a run that starts now. */
    const failedAfter =
      (seconds: number) =>
      (pass: boolean): boolean | { what: string; endedAt: number } =>
        pass || { what: 'browser_a.js', endedAt: Date.now() + seconds * 1000 };

    it('lets the red stand when the host was disturbed only after they had ended', async () => {
      const once = work([false, true]);
      const decided = await decide('lane:a', once.run, failedAfter(56), undefined, readers([LATE]));
      const why =
        'the host was disturbed only after the failing tests had ended: browser_a.js ended 56s in, and the network went away 5m 42s in for 32s, and the network went away 7m 42s in for 4s';
      expect(decided).toEqual({ result: false, notExcused: why });
      expect(once.runs()).toBe(1);
      expect(hostNotes(decided, String)).toEqual({ notExcused: why });
    });

    it('runs it again when a failing file was running while the host was disturbed', async () => {
      const twice = work([false, true]);
      const decided = await decide(
        'lane:a',
        twice.run,
        failedAfter(350),
        undefined,
        readers([LATE])
      );
      expect(decided).toEqual({
        result: true,
        first: { result: false, disturbed: LATE, ended: 'browser_a.js ended 5m 50s in' },
      });
      expect(twice.runs()).toBe(2);
      expect(hostNotes(decided, () => 'reason=failed').rerun?.detail).toBe(
        'reason=failed; browser_a.js ended 5m 50s in'
      );
    });

    it('runs it again when a failing file began after the disturbance was over: what the host did can outlast it', async () => {
      const twice = work([false, true]);
      await decide('lane:a', twice.run, failedAfter(900), undefined, readers([LATE]));
      expect(twice.runs()).toBe(2);
    });

    it('reads a second red the host disturbed only after its failing files ended as the commit being red', async () => {
      const twice = work([false, false]);
      const mixed = (pass: boolean): boolean | { what: string; endedAt: number } =>
        twice.runs() === 1 ? failedAfter(350)(pass) : failedAfter(56)(pass);
      const decided = await decide('lane:a', twice.run, mixed, undefined, readers([LATE, LATE]));
      expect(decided.disturbed).toBeUndefined();
      expect(decided.first?.disturbed).toEqual(LATE);
    });
  });

  it('does not run again while the network stays away', async () => {
    const once = work([false, true]);
    expect(await decide('lane:a', once.run, red, undefined, readers([LOST], false))).toEqual({
      result: false,
      disturbed: LOST,
    });
    expect(once.runs()).toBe(1);
  });

  it('gives the first result to what runs between the two runs', async () => {
    const twice = work([false, true]);
    const between = vi.fn<(first: boolean) => Promise<void>>(() => Promise.resolve());
    await decide('lane:a', twice.run, red, between, readers([LOST, []]));
    expect(between).toHaveBeenCalledWith(false);
  });

  it('reads what a signal ended as an interrupt, not as a result, and runs nothing again', async () => {
    const stop = vi.fn(() => Promise.resolve(LOST));
    const host: HostReaders = {
      headed: false,
      watch: () => ({ stop }),
      back: () => Promise.resolve(true),
    };
    const once = work([false, true]);
    const killed = (): Promise<boolean> => {
      void runShutdown('SIGTERM');
      return once.run();
    };
    await expect(decide('lane:a', killed, red, undefined, host)).rejects.toMatchObject({
      code: 'interrupted',
      exitCode: ExitCode.TERMINATED,
    });
    expect(once.runs()).toBe(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('does not run again when the signal comes while it waits for the host', async () => {
    const once = work([false, true]);
    const host: HostReaders = {
      headed: false,
      watch: () => ({ stop: () => Promise.resolve(LOST) }),
      back: (limitMs) => {
        if (limitMs === undefined) void runShutdown('SIGTERM');
        return Promise.resolve(false);
      },
    };
    await expect(decide('lane:a', once.run, red, undefined, host)).rejects.toMatchObject({
      code: 'interrupted',
    });
    expect(once.runs()).toBe(1);
  });

  it('stops the watch and passes on what the work throws', async () => {
    const stop = vi.fn(() => Promise.resolve([]));
    await expect(
      decide('lane:a', () => Promise.reject(new Error('interrupted')), red, undefined, {
        headed: false,
        watch: () => ({ stop }),
        back: () => Promise.resolve(true),
      })
    ).rejects.toThrow('interrupted');
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

const rootDomain = (lid: 'Yes' | 'No', capabilities = 15): string =>
  [
    '+-o IOPMrootDomain  <class IOPMrootDomain>',
    '    {',
    `      "System Capabilities" = ${capabilities}`,
    `      "AppleClamshellState" = ${lid}`,
    '    }',
  ].join('\n');

const display = (name: string, rows: readonly string[]): string =>
  [`        ${name}:`, ...rows.map((row) => `          ${row}`)].join('\n');

const profile = (...displays: string[]): string =>
  ['Graphics/Displays:', '', '    Apple M4 Max:', '', '      Displays:', ...displays, ''].join(
    '\n'
  );

const BUILT_IN = ['Main Display: Yes', 'Online: Yes', 'Connection Type: Internal'];
const EXTERNAL = ['Resolution: 3840 x 2160', 'Online: Yes', 'Connection Type: Thunderbolt'];

describe('displayAwake', () => {
  it('reads an online display that does not sleep as awake', () => {
    expect(displayAwake(rootDomain('No'), profile(display('Color LCD', BUILT_IN)))).toBe(true);
  });

  it('reads a sleeping display, and graphics that are off, as no display awake', () => {
    const asleep = profile(display('Color LCD', [...BUILT_IN, 'Display Asleep: Yes']));
    expect(displayAwake(rootDomain('No'), asleep)).toBe(false);
    expect(displayAwake(rootDomain('No', 13), profile(display('Color LCD', BUILT_IN)))).toBe(false);
  });

  it('takes a closed lid as taking out the built-in panel only', () => {
    const builtIn = display('Color LCD', BUILT_IN);
    expect(displayAwake(rootDomain('Yes'), profile(builtIn))).toBe(false);
    expect(displayAwake(rootDomain('Yes'), profile(builtIn, display('Studio', EXTERNAL)))).toBe(
      true
    );
    expect(
      displayAwake(
        rootDomain('Yes'),
        profile(builtIn, display('Studio', [...EXTERNAL, 'Display Asleep: Yes']))
      )
    ).toBe(false);
  });

  it('gives no answer when nothing readable says either way', () => {
    expect(displayAwake(undefined, undefined)).toBeUndefined();
    expect(displayAwake(rootDomain('No'), undefined)).toBeUndefined();
    // No online display that this reader recognises: a host without one, or a profile it cannot read.
    expect(displayAwake(rootDomain('No'), profile())).toBeUndefined();
    expect(displayAwake(rootDomain('Yes'), profile())).toBeUndefined();
    expect(displayAwake(rootDomain('Yes'), 'unrecognised output')).toBeUndefined();
    expect(displayAwake(undefined, profile(display('Color LCD', BUILT_IN)))).toBe(true);
  });
});

describe('readDisplayAwake', () => {
  it('gives no answer off macOS', async () => {
    expect(await readDisplayAwake('linux')).toBeUndefined();
    expect(await readDisplayAwake('win32')).toBeUndefined();
  });
});

const listing = (...idle: number[]): string =>
  [
    '+-o Root  <class IORegistryEntry, id 0x100000100, retain 28>',
    ...idle.flatMap((value, index) => [
      `  +-o IOHIDSystem  <class IOHIDSystem, id 0x10000${index}>`,
      '    {',
      '      "HIDParameters" = {"HIDClickTime"=500000000}',
      `      "HIDIdleTime" = ${value}`,
      '    }',
    ]),
  ].join('\n');

describe('parseIdleSeconds', () => {
  it('reads the nanoseconds since the last input as seconds', () => {
    expect(parseIdleSeconds(listing(2_500_000_000))).toBe(2.5);
    expect(parseIdleSeconds(listing(0))).toBe(0);
  });

  it('takes the least of several systems, the one a person used last', () => {
    expect(parseIdleSeconds(listing(90_000_000_000, 4_000_000_000))).toBe(4);
  });

  it('says nothing for a listing without the key', () => {
    expect(parseIdleSeconds('')).toBeUndefined();
    expect(parseIdleSeconds('"HIDIdleTime" = <unreadable>')).toBeUndefined();
  });
});

describe('readInputIdle', () => {
  it('gives no reading where the host has no source for it', async () => {
    expect(await readInputIdle('linux')).toBeUndefined();
    expect(await readInputIdle('win32')).toBeUndefined();
  });
});
