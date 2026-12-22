// SPDX-License-Identifier: EUPL-1.2
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Workspace } from '../engine/workspace.js';
import { ExitCode } from '../kernel/errors.js';
import { acquireLock } from '../kernel/lock.js';
import { configureLog, type LogConfig, passthrough } from '../kernel/log.js';
import { resetShutdown, runShutdown } from '../kernel/signals.js';
import type { Project } from '../project/project.js';
import { useTempDir } from '../testing/temp.js';
import type { CheckReport } from './check.js';
import type { Declared, Judged, RunContext } from './gateEntries.js';
import { buildAndRun, checkAndRun, decidedCheck } from './gateRun.js';
import type { GateEntry, RunRecorder } from './record.js';

const state = vi.hoisted(() => ({
  /** The engine tree of each workspace, by its engine directory. */
  trees: new Map<string, string>(),
  /** A path fragment whose removal fails. */
  removeFails: undefined as string | undefined,
  /** Whether the queue gives back no result at all. */
  dropQueued: false,
  /** Whether a red entry runs once more, as on a disturbed host. */
  retry: false,
  /** Why no spare is free, when none is. */
  busy: undefined as string | undefined,
  /** How long each lease of a spare was asked to wait, in milliseconds. */
  spareWaits: [] as (number | undefined)[],
  /** What the check of a gate does. */
  check: undefined as (() => Promise<unknown>) | undefined,
}));

vi.mock('./check.js', async (original) => ({
  ...(await original<typeof import('./check.js')>()),
  runCheck: () => state.check?.() ?? Promise.reject(new Error('no check was expected')),
}));

vi.mock('../engine/build.js', async (original) => ({
  ...(await original<typeof import('../engine/build.js')>()),
  build: () => Promise.resolve({ kind: 'full' }),
  ensureBuilt: () => Promise.resolve(undefined),
}));

vi.mock('../engine/hostLocks.js', async (original) => ({
  ...(await original<typeof import('../engine/hostLocks.js')>()),
  readHostConfig: () => Promise.resolve({ minFreeGb: 0 }),
}));

vi.mock('../engine/staleness.js', async (original) => ({
  ...(await original<typeof import('../engine/staleness.js')>()),
  buildStaleness: () => Promise.resolve({ state: 'fresh' }),
}));

vi.mock('../git/capture.js', async (original) => ({
  ...(await original<typeof import('../git/capture.js')>()),
  captureWorktree: (engineDir: string) => Promise.resolve(state.trees.get(engineDir) ?? 'tree'),
}));

vi.mock('../mode/workspace.js', async (original) => ({
  ...(await original<typeof import('../mode/workspace.js')>()),
  deployComponents: () => Promise.resolve(),
  withSpareWorkspace: async (
    _project: unknown,
    options: { except: string[]; waitMs?: number },
    body: (workspace: unknown) => Promise<unknown>
  ) => {
    state.spareWaits.push(options.waitMs);
    if (state.busy !== undefined) return { taken: false, why: state.busy };
    if (options.except.includes('w2')) return { taken: false };
    return { taken: true, result: await body(workspaceOf('w2')) };
  },
}));

vi.mock('../kernel/fs.js', async (original) => {
  const actual = await original<typeof import('../kernel/fs.js')>();
  return {
    ...actual,
    remove: (path: string) =>
      state.removeFails !== undefined && path.replaceAll('\\', '/').includes(state.removeFails)
        ? Promise.reject(new Error(`cannot remove ${path}`))
        : actual.remove(path),
  };
});

vi.mock('./disk.js', () => ({ diskLow: () => Promise.resolve(undefined) }));
vi.mock('./hostLoad.js', () => ({ sampleLoad: () => undefined }));
vi.mock('./load.js', () => ({
  attributeLoad: () => Promise.resolve(undefined),
  hostLoad: () => ({}),
  renderLoad: () => '',
  watchPeakLoad: () => ({ current: () => undefined, stop: () => undefined }),
}));
vi.mock('./hostWatch.js', async (original) => ({
  ...(await original<typeof import('./hostWatch.js')>()),
  decide: async (
    _id: string,
    work: () => Promise<unknown>,
    red: (ran: unknown) => boolean,
    between?: (ran: unknown) => Promise<void>
  ) => {
    const first = await work();
    if (!state.retry || !red(first)) return { result: first };
    await between?.(first);
    return { result: await work() };
  },
  hostNotes: () => ({}),
}));
vi.mock('./gateQueue.js', async (original) => {
  const actual = await original<typeof import('./gateQueue.js')>();
  return {
    runQueue: (...args: Parameters<typeof actual.runQueue>) =>
      state.dropQueued ? Promise.resolve(new Map<string, GateEntry>()) : actual.runQueue(...args),
  };
});

const dir = useTempDir();

const project = {
  mode: 'source',
  root: '/project',
  checkout: { commonDir: undefined },
  host: { root: '/host', locks: '/host/locks' },
  config: { gate: { laneWorkers: 2 } },
} as unknown as Project;

function workspaceOf(name: string): Workspace {
  return { name, engineDir: `/engine/${name}`, project } as unknown as Workspace;
}

/** What a lane run in a workspace reports: the engine tree its run recorded. */
const judged = (tree: string | undefined): Judged => ({
  pass: true,
  detail: '',
  ...(tree === undefined ? {} : { tree }),
});

const lane = (id: string, run: (context: RunContext) => Promise<Judged>): Declared => ({
  id: `lane:${id}`,
  deep: false,
  run,
});

/** Runs `entries` as a full gate does, in `w1`, with `w2` free. */
const gate = (
  entries: readonly Declared[],
  more: { recorder?: RunRecorder; laneWorkers?: number; waitWorkers?: boolean } = {}
): Promise<GateEntry[]> => {
  const config = { gate: { laneWorkers: more.laneWorkers ?? 2 } };
  const where = { ...project, config } as Project;
  return buildAndRun(
    where,
    entries,
    {
      workspace: { ...workspaceOf('w1'), project: where },
      waitMs: undefined,
      source: 'feedback',
      ...(more.waitWorkers === undefined ? {} : { waitWorkers: more.waitWorkers }),
      ...(more.recorder === undefined ? {} : { recorder: more.recorder }),
    },
    dir()
  );
};

const result = (entries: GateEntry[], id: string): GateEntry | undefined =>
  entries.find((entry) => entry.id === id);

/** A promise a test settles by hand. */
function held(): { until: Promise<void>; end: () => void } {
  let end = (): void => undefined;
  const until = new Promise<void>((resolve) => {
    end = resolve;
  });
  return { until, end };
}

let previous: LogConfig = {};
beforeEach(() => {
  state.trees = new Map([
    ['/engine/w1', 'tree'],
    ['/engine/w2', 'tree'],
  ]);
  state.removeFails = undefined;
  state.dropQueued = false;
  state.retry = false;
  state.busy = undefined;
  state.spareWaits = [];
  state.check = undefined;
  previous = configureLog({ write: () => undefined });
});
afterEach(() => {
  configureLog(previous);
  resetShutdown();
});

describe('buildAndRun and what an entry waits for', () => {
  it('records the wait for a lock beside the time the entry ran', async () => {
    const lock = join(dir(), 'quiet');
    const holder = await acquireLock(lock);
    setTimeout(() => void holder.release(), 600);
    const entries = await gate(
      [
        lane('a', async () => {
          await (await acquireLock(lock, { waitMs: 30_000 })).release();
          return judged('tree');
        }),
        lane('b', () => Promise.resolve(judged('tree'))),
      ],
      { laneWorkers: 1 }
    );
    const waited = result(entries, 'lane:a');
    expect(waited?.waitedMs).toBeGreaterThanOrEqual(500);
    expect(waited?.durationMs).toBeLessThan(waited?.waitedMs ?? 0);
    expect(result(entries, 'lane:b')).not.toHaveProperty('waitedMs');
  });

  it('says in how many workspaces the lanes run and why, and waits for the further ones only when asked', async () => {
    state.busy = 'Could not take a free workspace: "w2" by test (PID 7).';
    const lines: string[] = [];
    configureLog({ write: (text) => lines.push(text) });
    const lanes = ['a', 'b'].map((id) => lane(id, () => Promise.resolve(judged('tree'))));
    await gate(lanes);
    expect(lines.join('')).toContain(
      'Gate: the lanes run in 1 of the 2 workspaces they could run in (gate.laneWorkers). Could not take a free workspace: "w2" by test (PID 7).'
    );
    expect(state.spareWaits).toEqual([0]);
    state.spareWaits = [];
    await gate(lanes, { waitWorkers: true });
    expect(state.spareWaits).toHaveLength(1);
    expect(state.spareWaits[0]).toBeGreaterThan(60_000);
  });
});

describe('buildAndRun in several workspaces', () => {
  it("runs nothing in a spare whose engine is not the gate's own after its build", async () => {
    state.trees.set('/engine/w2', 'edited');
    const where: string[] = [];
    const entries = await gate(
      ['a', 'b'].map((id) =>
        lane(id, (context) => {
          where.push(context.workspace.name);
          return Promise.resolve(judged('tree'));
        })
      )
    );
    expect(where).toEqual(['w1', 'w1']);
    expect(entries.map((entry) => `${entry.id} ${entry.status}`)).toEqual([
      'build pass',
      'lane:a pass',
      'lane:b pass',
    ]);
  });

  it("counts a pass in a spare only when the run tested the gate's own engine tree", async () => {
    const references = new Map<string, string | undefined>();
    const entries = await gate([
      lane('a', (context) => {
        references.set(context.workspace.name, context.reference);
        return Promise.resolve(judged('tree'));
      }),
      lane('b', (context) => {
        references.set(context.workspace.name, context.reference);
        // The spare's engine changed after it was prepared: the run recorded another tree.
        return Promise.resolve(judged(context.workspace.name === 'w2' ? 'changed' : 'tree'));
      }),
    ]);
    // An entry in a spare is told the gate's own engine tree; one in the gate's own workspace is not.
    expect([...references]).toEqual(
      expect.arrayContaining([
        ['w1', undefined],
        ['w2', 'tree'],
      ])
    );
    expect(result(entries, 'lane:a')).toMatchObject({ status: 'pass' });
    expect(result(entries, 'lane:b')).toMatchObject({ status: 'fail', blocked: 'inconclusive' });
    expect(result(entries, 'lane:b')?.detail).toContain('workspace "w2"');
  });

  it('gives no pass to a run in a spare that recorded no tree, nor to a red one that tested another', async () => {
    const entries = await gate([
      lane('a', () => Promise.resolve(judged('tree'))),
      lane('b', () => Promise.resolve(judged(undefined))),
    ]);
    expect(result(entries, 'lane:b')).toMatchObject({ status: 'fail', blocked: 'inconclusive' });
    const red = await gate([
      lane('a', () => Promise.resolve(judged('tree'))),
      lane('b', () => Promise.resolve({ pass: false, detail: 'red', tree: 'changed' })),
    ]);
    expect(result(red, 'lane:b')).toMatchObject({ status: 'fail', blocked: 'inconclusive' });
  });

  it("takes the run of a lane in the gate's own workspace as it stands", async () => {
    const entries = await gate([lane('a', () => Promise.resolve(judged('another')))], {
      laneWorkers: 1,
    });
    expect(result(entries, 'lane:a')).toMatchObject({ status: 'pass' });
  });

  /** Two lanes that take a turn from the gate, the one that gets it first holding it until released. */
  async function inTurn(which: 'validator' | 'ports'): Promise<string[]> {
    const first = held();
    const events: string[] = [];
    let begun = 0;
    const taking = (id: string): Declared =>
      lane(id, async (context) => {
        await context.turns[which](async () => {
          events.push(`start ${id}`);
          begun += 1;
          if (begun === 1) await first.until;
          events.push(`end ${id}`);
        });
        return judged('tree');
      });
    const running = gate([taking('a'), taking('b')]);
    await vi.waitFor(() => {
      expect(events).toHaveLength(1);
    });
    // The other lane has asked for the turn too, and waits for it.
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toHaveLength(1);
    first.end();
    await running;
    return events;
  }

  it.each([
    ['the validators of two lanes at once', 'validator'],
    ['the entries that need the host ports as they are', 'ports'],
  ] as const)('runs %s one after another, never together', async (_what, which) => {
    const events = await inTurn(which);
    const [one = '', other = ''] = [events[0]?.slice(6), events[2]?.slice(6)];
    expect(one).not.toBe(other);
    expect(events).toEqual([`start ${one}`, `end ${one}`, `start ${other}`, `end ${other}`]);
  });

  it('keeps what an entry that ran twice printed past the limit in one file', async () => {
    state.retry = true;
    const line = 'x'.repeat(1023);
    let runs = 0;
    const loud = lane('a', () => {
      runs += 1;
      for (let count = 0; count < 600; count += 1) passthrough(`${runs} ${line}`);
      return Promise.resolve(runs === 1 ? { pass: false, detail: 'red' } : judged('tree'));
    });
    const entries = await gate([loud, lane('b', () => Promise.resolve(judged('tree')))]);
    expect(result(entries, 'lane:a')).toMatchObject({ status: 'pass' });
    const kept = (await readFile(join(dir(), 'lane-a.printed.log'), 'utf8')).split('\n');
    expect(kept.filter((each) => each.startsWith('1 '))).toHaveLength(600);
    expect(kept.filter((each) => each.startsWith('2 '))).toHaveLength(600);
  });

  it("makes the failure to clear the output of one entry that entry's result, and runs the next", async () => {
    state.removeFails = 'disturbed/lane-a';
    const ran: string[] = [];
    const entries = await gate(
      ['a', 'b'].map((id) =>
        lane(id, () => {
          ran.push(id);
          return Promise.resolve(judged('tree'));
        })
      ),
      { laneWorkers: 1 }
    );
    expect(ran).toEqual(['b']);
    expect(result(entries, 'lane:a')).toMatchObject({ status: 'fail' });
    expect(result(entries, 'lane:a')?.detail).toContain('cannot remove');
    expect(result(entries, 'lane:b')).toMatchObject({ status: 'pass' });
  });

  it('is an error, not a pass, when an entry the gate owed has no result', async () => {
    state.dropQueued = true;
    await expect(gate([lane('a', () => Promise.resolve(judged('tree')))])).rejects.toMatchObject({
      code: 'internal',
      message: expect.stringContaining('lane:a') as string,
    });
  });

  it('starts no entry once a signal arrived while the entry was being set up', async () => {
    const ran = vi.fn(() => Promise.resolve(judged('tree')));
    const interrupted: string[] = [];
    const recorder = {
      begin: (id: string) => {
        if (id === 'lane:a') void runShutdown('SIGINT');
        return Promise.resolve();
      },
      complete: () => Promise.resolve(),
      interrupted: (id: string) => {
        interrupted.push(id);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    } as unknown as RunRecorder;
    await expect(gate([lane('a', ran)], { recorder, laneWorkers: 1 })).rejects.toMatchObject({
      exitCode: ExitCode.TERMINATED,
    });
    expect(ran).not.toHaveBeenCalled();
    expect(interrupted).toEqual(['lane:a']);
  });
});

describe('buildAndRun once the run has halted', () => {
  it('gives the entries after a build that was not started the reason it was not, not a failed build', async () => {
    const ran = vi.fn(() => Promise.resolve(judged('tree')));
    const why = 'refs/fireforge/verified moved to 0123456789ab while this gate ran';
    const recorder = {
      begin: () => Promise.resolve(),
      complete: () => Promise.resolve(),
      interrupted: () => Promise.resolve(),
      close: () => Promise.resolve(),
      halted: () => Promise.resolve(why),
    } as unknown as RunRecorder;
    const entries = await gate([lane('a', ran), lane('b', ran)], { recorder });
    expect(ran).not.toHaveBeenCalled();
    expect(entries.map(({ id, status, detail }) => ({ id, status, detail }))).toEqual(
      ['build', 'lane:a', 'lane:b'].map((id) => ({
        id,
        status: 'skipped',
        detail: `not started: ${why}`,
      }))
    );
  });
});

describe('the entry of the check', () => {
  const report = (
    failed: string[],
    inconclusive: string[]
  ): Parameters<typeof decidedCheck>[0] => ({
    result: { pass: false, failed, inconclusive, steps: [], durationMs: 1 },
  });

  it('is blocked, not red, when no step failed and some could not judge', () => {
    expect(decidedCheck(report([], ['tooling']), 0)).toMatchObject({
      status: 'fail',
      blocked: 'inconclusive',
      detail: 'inconclusive: tooling',
    });
    const red = decidedCheck(report(['lint'], ['tooling']), 0);
    expect(red).toMatchObject({ status: 'fail', detail: 'failed: lint' });
    expect(red.blocked).toBeUndefined();
  });
});

describe('checkAndRun: the check beside the build and the entries', () => {
  const green: CheckReport = { pass: true, failed: [], inconclusive: [], steps: [], durationMs: 1 };
  const red: CheckReport = { ...green, pass: false, failed: ['lint'] };

  /** The entries a run began and ended, in order. */
  function recording(): { recorder: RunRecorder; seen: string[] } {
    const seen: string[] = [];
    const recorder: RunRecorder = {
      begin: (id) => {
        seen.push(`begin ${id}`);
        return Promise.resolve();
      },
      complete: (entry) => {
        seen.push(`end ${entry.id}`);
        return Promise.resolve();
      },
      interrupted: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    return { recorder, seen };
  }

  /** Runs `entries` with the gate's check, in `w1` alone. */
  const run = (
    entries: readonly Declared[],
    recorder: RunRecorder,
    more: Partial<Pick<RunContext, 'source'>> = {}
  ): ReturnType<typeof checkAndRun> => {
    const where = {
      ...project,
      config: { gate: { laneWorkers: 1, controlWorkers: 1 } },
    } as Project;
    return checkAndRun(
      where,
      entries,
      {
        workspace: { ...workspaceOf('w1'), project: where },
        waitMs: undefined,
        source: 'feedback',
        recorder,
        ...more,
      },
      dir()
    );
  };

  const entry = (id: string, started: string[], more: Partial<Declared> = {}): Declared => ({
    id,
    deep: false,
    run: () => {
      started.push(id);
      return Promise.resolve(judged('tree'));
    },
    ...more,
  });

  it('has the build and a lane at work while the check is, and reports the check first', async () => {
    const check = held();
    state.check = async () => {
      await check.until;
      return green;
    };
    const { recorder, seen } = recording();
    const started: string[] = [];
    const running = run([entry('lane:a', started)], recorder);
    // The build and the lane ran to their end while the check had not: it ends only when the test lets it.
    await vi.waitFor(() => {
      expect(seen).toEqual([
        'begin check',
        'begin build',
        'end build',
        'begin lane:a',
        'end lane:a',
      ]);
    });
    check.end();
    const ran = await running;
    expect(ran.checked).toMatchObject({ id: 'check', status: 'pass' });
    expect(ran.entries.map((ended) => [ended.id, ended.status])).toEqual([
      ['build', 'pass'],
      ['lane:a', 'pass'],
    ]);
    expect(seen.at(-1)).toBe('end check');
  });

  it('holds a control and a quiet entry until the check has ended, and no other entry', async () => {
    const check = held();
    state.check = async () => {
      await check.until;
      return green;
    };
    const lines: string[] = [];
    configureLog({ write: (text) => lines.push(text) });
    const { recorder, seen } = recording();
    const started: string[] = [];
    const running = run(
      [
        entry('lane:a', started),
        entry('lane:calm', started, { quiet: true }),
        entry('control:c', started),
      ],
      recorder
    );
    await vi.waitFor(() => {
      expect(lines.join('')).toContain('Gate: lane:calm held until the check has ended.');
    });
    expect(started).toEqual(['lane:a']);
    expect(seen).not.toContain('begin lane:calm');
    check.end();
    await running;
    expect(started).toEqual(['lane:a', 'lane:calm', 'control:c']);
    // The check had ended before the quiet entry and the control began.
    expect(seen.indexOf('end check')).toBeLessThan(seen.indexOf('begin lane:calm'));
    expect(seen.indexOf('end check')).toBeLessThan(seen.indexOf('begin control:c'));
    expect(lines.join('')).not.toContain('the controls held until');
  });

  it('holds the controls until the check has ended when the lanes end first', async () => {
    const check = held();
    state.check = async () => {
      await check.until;
      return green;
    };
    const lines: string[] = [];
    configureLog({ write: (text) => lines.push(text) });
    const { recorder, seen } = recording();
    const started: string[] = [];
    const running = run([entry('lane:a', started), entry('control:c', started)], recorder);
    await vi.waitFor(() => {
      expect(lines.join('')).toContain('Gate: the controls held until the check has ended.');
    });
    expect(started).toEqual(['lane:a']);
    expect(seen).toContain('end lane:a');
    check.end();
    await running;
    expect(started).toEqual(['lane:a', 'control:c']);
    expect(seen.indexOf('end check')).toBeLessThan(seen.indexOf('begin control:c'));
  });

  it('runs every lane under a red check, and starts no control of a gate', async () => {
    state.check = () => Promise.resolve(red);
    const started: string[] = [];
    const ran = await run(
      [entry('lane:a', started), entry('control:c', started), entry('run:smoke', started)],
      recording().recorder,
      { source: 'gate' }
    );
    expect(ran.checked).toMatchObject({ id: 'check', status: 'fail', detail: 'failed: lint' });
    expect(ran.check).toMatchObject({ pass: false });
    expect(ran.entries.map((ended) => [ended.id, ended.status])).toEqual([
      ['build', 'pass'],
      ['lane:a', 'pass'],
      ['control:c', 'skipped'],
      ['run:smoke', 'pass'],
    ]);
    expect(result(ran.entries, 'control:c')?.detail).toBe('not started: check is red');
    expect(started).toEqual(['lane:a', 'run:smoke']);
  });

  it('starts no control of a gate after a red lane, and names every red one', async () => {
    const fails = (more: Partial<Judged> = {}): Partial<Declared> => ({
      run: () => Promise.resolve({ pass: false, detail: 'red', tree: 'tree', ...more }),
    });
    state.check = () => Promise.resolve(green);
    const lines: string[] = [];
    configureLog({ write: (text) => lines.push(text) });
    const started: string[] = [];
    const entries = [
      entry('lane:a', started, fails()),
      entry('lane:b', started),
      entry('lane:c', started, fails()),
      entry('control:c', started),
    ];
    const ran = await run(entries, recording().recorder, { source: 'gate' });
    expect(result(ran.entries, 'control:c')).toMatchObject({
      status: 'skipped',
      detail: 'not started: lane:a, lane:c are red',
    });
    expect(lines.join('')).toContain('Gate: the controls are not started: lane:a, lane:c are red.');
    expect(started).toEqual(['lane:b']);

    // An entry that could not judge the commit does not stop them.
    started.length = 0;
    const blocked = entry('lane:a', started, fails({ blocked: 'inconclusive' }));
    await run([blocked, entry('control:c', started)], recording().recorder, { source: 'gate' });
    expect(started).toEqual(['control:c']);
    // A feedback run does what it was asked to do.
    started.length = 0;
    await run(entries, recording().recorder);
    expect(started).toEqual(['lane:b', 'control:c']);
  });

  it('starts no control of a gate whose check threw', async () => {
    state.check = () => Promise.reject(new Error('the check could not run'));
    const started: string[] = [];
    await expect(
      run([entry('lane:a', started), entry('control:c', started)], recording().recorder, {
        source: 'gate',
      })
    ).rejects.toThrow('the check could not run');
    expect(started).toEqual(['lane:a']);
  });

  it('throws what the check threw only once the entries at work have ended', async () => {
    const lane = held();
    state.check = () => Promise.reject(new Error('the check could not run'));
    const { recorder, seen } = recording();
    const started: string[] = [];
    const running = run(
      [
        entry('lane:a', started, {
          run: async () => {
            started.push('lane:a');
            await lane.until;
            return judged('tree');
          },
        }),
      ],
      recorder
    );
    let thrown: unknown;
    void running.catch((error: unknown) => {
      thrown = error;
    });
    await vi.waitFor(() => {
      expect(started).toEqual(['lane:a']);
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(thrown).toBeUndefined();
    lane.end();
    await expect(running).rejects.toThrow('the check could not run');
    expect(seen).toContain('end lane:a');
  });
});
