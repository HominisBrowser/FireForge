// SPDX-License-Identifier: EUPL-1.2
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Workspace } from '../engine/workspace.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { configureLog, info, type LogConfig, passthrough } from '../kernel/log.js';
import { resetShutdown, runShutdown } from '../kernel/signals.js';
import type { Project } from '../project/project.js';
import { useTempDir } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import type { Declared } from './gateEntries.js';
import { type QueueRun, runQueue } from './gateQueue.js';
import type { GateEntry } from './record.js';

/** How the build of a spare workspace stands against its engine. */
interface Staleness {
  state: string;
  needs?: string;
  why?: string;
}

const state = vi.hoisted(() => {
  const staleness: Staleness = { state: 'fresh' };
  return {
    /** The spare workspaces that are free, in the order they are leased. */
    free: ['w2'],
    /** How many times a spare was asked for. */
    asked: 0,
    /** How long each ask for a spare would wait in the line, in milliseconds. */
    waits: [] as number[],
    staleness,
    built: [] as string[],
    /** What reading the build of a spare throws, when set. */
    probeError: undefined as Error | undefined,
    /** When set, delays the first spare lease until resolved, firing `onWait` first. */
    delayedSpare: undefined as
      { name: string; release: Promise<void>; failWith?: Error } | undefined,
  };
});

vi.mock('../engine/staleness.js', () => ({
  buildStaleness: () =>
    state.probeError === undefined
      ? Promise.resolve(state.staleness)
      : Promise.reject(state.probeError),
}));

vi.mock('../engine/build.js', () => ({
  ensureBuilt: (workspace: { name: string }) => {
    state.built.push(workspace.name);
    return Promise.resolve();
  },
}));

vi.mock('../mode/workspace.js', () => ({
  withSpareWorkspace: async (
    _project: unknown,
    options: {
      except: string[];
      waitMs?: number;
      before?: () => Promise<void>;
      prepared?: (workspace: unknown) => Promise<void>;
      onWait?: () => void;
      signal?: AbortSignal;
    },
    body: (workspace: unknown) => Promise<unknown>
  ) => {
    state.asked += 1;
    state.waits.push(options.waitMs ?? 0);
    if (state.delayedSpare !== undefined && !options.except.includes(state.delayedSpare.name)) {
      const delayed = state.delayedSpare;
      state.delayedSpare = undefined;
      options.onWait?.();
      await delayed.release;
      if (delayed.failWith !== undefined) throw delayed.failWith;
      if (options.signal?.aborted === true) return { taken: false };
      return { taken: true, result: await body({ name: delayed.name }) };
    }
    const name = state.free.find((candidate) => !options.except.includes(candidate));
    if (name === undefined) return { taken: false };
    const workspace = { name };
    try {
      await options.before?.();
      await options.prepared?.(workspace);
    } catch (error: unknown) {
      return { taken: false, name, why: (error as Error).message };
    }
    return { taken: true, result: await body(workspace) };
  },
}));

const workspace = (name: string): Workspace => ({ name }) as unknown as Workspace;
const project = (gate: Record<string, unknown>, mode = 'source'): Project =>
  ({ mode, config: { gate } }) as unknown as Project;
const lane = (id: string): Declared => ({ id: `lane:${id}` }) as unknown as Declared;
/** An entry that takes that many browsers of its workspace, or runs alone in it. */
const packed = (id: string, browsers: number | undefined): Declared =>
  ({
    id,
    ...(browsers === undefined ? {} : { browsers: () => Promise.resolve(browsers) }),
  }) as unknown as Declared;
const entry = (id: string, status: GateEntry['status'] = 'pass'): GateEntry => ({
  id,
  status,
  detail: '',
  durationMs: 0,
});
const interrupt = (): FireForgeError =>
  new FireForgeError('interrupted', 'Interrupted.', { exitCode: ExitCode.TERMINATED });

/** A promise a test settles by hand. */
function held(): { until: Promise<void>; end: () => void } {
  let end = (): void => undefined;
  const until = new Promise<void>((resolve) => {
    end = resolve;
  });
  return { until, end };
}

const dir = useTempDir();
let logged: string[] = [];
let previous: LogConfig = {};

beforeEach(() => {
  state.free = ['w2'];
  state.asked = 0;
  state.waits = [];
  state.staleness = { state: 'fresh' };
  state.built = [];
  state.probeError = undefined;
  logged = [];
  previous = configureLog({ write: (text) => logged.push(text.trimEnd()) });
});

afterEach(() => {
  configureLog(previous);
  resetShutdown();
});

const options = (
  gate: Record<string, unknown>,
  run: QueueRun['run'],
  more: Partial<QueueRun> = {}
): QueueRun => ({
  project: project(gate),
  workspace: workspace('w1'),
  waitMs: undefined,
  hasRoom: () => Promise.resolve(true),
  reference: 'tree',
  engineTree: () => Promise.resolve('tree'),
  run,
  keptAt: (queued) => join(dir(), queued.id.replace(':', '-'), 'printed.log'),
  ...more,
});

describe('runQueue', () => {
  it('lets each workspace take the next entry of one queue when it is free, in the order declared', async () => {
    const first = held();
    const started: string[] = [];
    const running = new Set<string>();
    let together = 0;
    const done = await runQueue(
      ['a', 'b', 'c', 'd'].map(lane),
      options({ laneWorkers: 2 }, async (queued, where) => {
        started.push(`${queued.id} in ${where.name}`);
        running.add(queued.id);
        together = Math.max(together, running.size);
        // The first entry is slow: the other workspace works through the rest of the queue meanwhile.
        if (queued.id === 'lane:a') await first.until;
        if (queued.id === 'lane:d') first.end();
        running.delete(queued.id);
        return entry(queued.id);
      })
    );
    expect(started).toEqual(['lane:a in w1', 'lane:b in w2', 'lane:c in w2', 'lane:d in w2']);
    expect(together).toBe(2);
    expect([...done.keys()].sort()).toEqual(['lane:a', 'lane:b', 'lane:c', 'lane:d']);
    expect(logged).toContain(
      'Gate: 4 entries run in 2 workspaces at once ("w1", "w2"), each taking the next when it is free; the output of each is printed whole when it ends.'
    );
  });

  it('fills the browsers of a workspace with the entries that fit, and empties it for one that runs alone', async () => {
    // What each entry may have at work: "q" runs alone, as a headed or quiet lane does.
    const browsers: Record<string, number | undefined> = { a: 2, b: 2, c: 1, q: undefined, d: 1 };
    const entries = Object.entries(browsers).map(([id, most]) => packed(`lane:${id}`, most));
    const gates = Object.fromEntries(entries.map((queued) => [queued.id, held()]));
    const running = new Set<string>();
    const started: string[][] = [];
    let most = 0;
    const queue = runQueue(
      entries,
      options({ browsers: 4 }, async (queued, where) => {
        expect(where.name).toBe('w1');
        running.add(queued.id);
        started.push([...running].sort());
        const taken = [...running]
          .map((id) => browsers[id.slice('lane:'.length)] ?? 4)
          .reduce((sum, count) => sum + count, 0);
        most = Math.max(most, taken);
        await gates[queued.id]?.until;
        running.delete(queued.id);
        return entry(queued.id);
      })
    );
    const until = (count: number): Promise<void> =>
      waitUntil(() => started.length >= count, `${count} entries at work`);
    // Two lanes of two browsers fill the four; the one-browser lane behind them does not fit.
    await until(2);
    gates['lane:a']?.end();
    // Two browsers are free, and "c" would fit: the workspace is emptying for "q", which stands before it.
    await Promise.resolve();
    expect(started).toHaveLength(2);
    gates['lane:b']?.end();
    await until(3);
    gates['lane:q']?.end();
    await until(5);
    gates['lane:c']?.end();
    gates['lane:d']?.end();
    const done = await queue;
    expect(started).toEqual([
      ['lane:a'],
      ['lane:a', 'lane:b'],
      ['lane:q'],
      ['lane:c'],
      ['lane:c', 'lane:d'],
    ]);
    expect(most).toBe(4);
    expect([...done.keys()].sort()).toEqual(entries.map((queued) => queued.id).sort());
    expect(logged).toContain(
      'Gate: 5 entries run in workspace "w1", up to 4 browsers at work in each, each taking the next when it is free; the output of each is printed whole when it ends.'
    );
  });

  it('lets an idle workspace take the entry another one is emptying for, and ends every entry at work before it throws', async () => {
    const entries = [
      packed('lane:a', 1),
      packed('lane:b', 1),
      packed('lane:q', undefined),
      packed('lane:c', 1),
    ];
    const gates = Object.fromEntries(entries.map((queued) => [queued.id, held()]));
    const started: string[] = [];
    const ended: string[] = [];
    const queue = runQueue(
      entries,
      options({ laneWorkers: 2, browsers: 2 }, async (queued, where) => {
        started.push(`${queued.id} in ${where.name}`);
        await gates[queued.id]?.until;
        ended.push(queued.id);
        if (queued.id === 'lane:q') throw interrupt();
        return entry(queued.id);
      })
    );
    const until = (count: number): Promise<void> =>
      waitUntil(() => started.length >= count, `${count} entries at work`);
    // "a" and "b" fill the first workspace, which then empties for "q"; the second is idle and takes it.
    await until(3);
    expect(started).toEqual(['lane:a in w1', 'lane:b in w1', 'lane:q in w2']);
    gates['lane:a']?.end();
    // The first workspace no longer waits for "q": the next entry that fits starts beside "b".
    await until(4);
    expect(started[3]).toBe('lane:c in w1');
    gates['lane:q']?.end();
    gates['lane:b']?.end();
    gates['lane:c']?.end();
    await expect(queue).rejects.toMatchObject({ code: 'interrupted' });
    expect(ended.sort()).toEqual(['lane:a', 'lane:b', 'lane:c', 'lane:q']);
  });

  it('hands the entries to several workspaces longest first by their last recorded time, and to one in the order declared', async () => {
    // "b" and "e" have no recorded time: they keep their declared places after the timed ones.
    const durations = new Map([
      ['lane:a', 1_000],
      ['lane:c', 9_000],
      ['lane:d', 4_000],
    ]);
    const lanes = ['a', 'b', 'c', 'd', 'e'].map(lane);
    const order = async (free: string[]): Promise<string[]> => {
      state.free = free;
      const started: string[] = [];
      const first = held();
      const done = await runQueue(
        lanes,
        options(
          { laneWorkers: 2 },
          async (queued) => {
            started.push(queued.id);
            // The first entry holds its workspace, so the other takes the rest of the queue in its order.
            if (started.length === 1 && free.length > 0) await first.until;
            if (started.length === lanes.length) first.end();
            return entry(queued.id);
          },
          { durations }
        )
      );
      expect([...done.keys()].sort()).toEqual(lanes.map((queued) => queued.id));
      return started;
    };
    expect(await order(['w2'])).toEqual(['lane:c', 'lane:d', 'lane:a', 'lane:b', 'lane:e']);
    expect(await order([])).toEqual(['lane:a', 'lane:b', 'lane:c', 'lane:d', 'lane:e']);
  });

  it.each([
    ['no second workspace is free', { laneWorkers: 2 }, [] as string[], 1],
    ['gate.laneWorkers is 1', { laneWorkers: 1 }, ['w2'], 0],
    ['gate.laneWorkers is not set', {}, ['w2'], 0],
  ])(
    'runs the entries in turn in the workspace of the gate when %s',
    async (_when, gate, free, asked) => {
      state.free = free;
      const running = new Set<string>();
      const ran: string[] = [];
      await runQueue(
        ['a', 'b', 'c'].map(lane),
        options(gate, async (queued, where) => {
          expect(running.size).toBe(0);
          running.add(queued.id);
          info(`output of ${queued.id}`);
          // Nothing is held back while one workspace works: the line is out before the entry ends.
          expect(logged).toContain(`output of ${queued.id}`);
          await Promise.resolve();
          running.delete(queued.id);
          ran.push(`${queued.id} in ${where.name}`);
          return entry(queued.id);
        })
      );
      expect(ran).toEqual(['lane:a in w1', 'lane:b in w1', 'lane:c in w1']);
      expect(state.asked).toBe(asked);
      expect(logged.join('\n')).not.toContain('at once');
    }
  );

  it('ends only once every entry has ended in every workspace', async () => {
    const slow = held();
    const ended: string[] = [];
    const run = runQueue(
      ['a', 'b'].map(lane),
      options({ laneWorkers: 2 }, async (queued) => {
        if (queued.id === 'lane:b') await slow.until;
        ended.push(queued.id);
        return entry(queued.id);
      })
    );
    const settled = run.then(() => 'ended');
    await waitUntil(() => ended.length > 0, 'the end of the first lane');
    // The workspace of the gate has nothing left to take; what follows the lanes must still wait.
    await new Promise((resolve) => setImmediate(resolve));
    expect(await Promise.race([settled, Promise.resolve('at work')])).toBe('at work');
    slow.end();
    expect(await settled).toBe('ended');
    expect(ended).toEqual(['lane:a', 'lane:b']);
  });

  it('asks for no more workspaces than there are entries', async () => {
    state.free = ['w2', 'w3', 'w4'];
    const where = new Set<string>();
    const all = held();
    let begun = 0;
    await runQueue(
      ['a', 'b'].map(lane),
      options({ laneWorkers: 4 }, async (queued, ws) => {
        where.add(ws.name);
        begun += 1;
        if (begun === 2) all.end();
        await all.until;
        return entry(queued.id);
      })
    );
    expect([...where].sort()).toEqual(['w1', 'w2']);
  });

  it('waits in the line for a further spare after one was left out, when it waits for its workers', async () => {
    state.free = ['w2', 'w3'];
    const where = new Set<string>();
    await runQueue(
      ['a', 'b', 'c'].map(lane),
      options(
        { laneWorkers: 3 },
        (queued, ws) => {
          where.add(ws.name);
          return Promise.resolve(entry(queued.id));
        },
        {
          spareWaitMs: 60_000,
          engineTree: (ws: Workspace) => Promise.resolve(ws.name === 'w2' ? 'edited' : 'tree'),
        }
      )
    );
    expect(logged).toContain(
      'Gate: workspace "w2" runs no lanes of this gate: its engine holds files that are not the gate\'s own.'
    );
    // Asked for w2, which was left out, then for w3 and once more: each ask may wait in the line.
    expect(state.waits).toHaveLength(3);
    for (const wait of state.waits) expect(wait).toBeGreaterThan(0);
    expect(where.has('w3')).toBe(true);
  });

  it.each([
    [
      'would take a full build',
      (): void => {
        state.staleness = { state: 'stale', needs: 'full', why: 'a compiled source changed' };
      },
      {},
      'Gate: workspace "w2" runs no lanes of this gate: its build would compile sources first (a compiled source changed).',
    ],
    [
      'has a volume short of space',
      (): void => undefined,
      { hasRoom: (ws: Workspace) => Promise.resolve(ws.name === 'w1') },
      'Gate: workspace "w2" runs no lanes of this gate: its volume has too little free space.',
    ],
    [
      'was prepared while the checkout was on another commit',
      (): void => undefined,
      {
        guard: {
          before: () => Promise.resolve(),
          after: () => Promise.reject(new FireForgeError('gate-tree-moved', 'The checkout moved.')),
        },
      },
      'Gate: workspace "w2" runs no lanes of this gate: The checkout moved.',
    ],
    [
      "holds engine files that are not the gate's own",
      (): void => undefined,
      { engineTree: (ws: Workspace) => Promise.resolve(ws.name === 'w1' ? 'tree' : 'edited') },
      'Gate: workspace "w2" runs no lanes of this gate: its engine holds files that are not the gate\'s own.',
    ],
    [
      'could not be asked whether its build is current',
      (): void => {
        state.probeError = new Error('the workspace is gone\nat somewhere');
      },
      {},
      'Gate: workspace "w2" runs no lanes of this gate: it could not be checked (the workspace is gone).',
    ],
    [
      'could not be asked for its engine tree',
      (): void => undefined,
      { engineTree: () => Promise.reject(new Error('git failed')) },
      'Gate: workspace "w2" runs no lanes of this gate: it could not be checked (git failed).',
    ],
    [
      'was about to be prepared from a checkout that moved',
      (): void => undefined,
      {
        guard: {
          before: () =>
            Promise.reject(new FireForgeError('gate-tree-moved', 'The checkout moved.')),
          after: () => Promise.resolve(),
        },
      },
      'Gate: workspace "w2" runs no lanes of this gate: The checkout moved.',
    ],
  ])(
    'runs nothing in a spare workspace that %s, and every entry in its own',
    async (_what, set, more, line) => {
      set();
      const ran: string[] = [];
      const done = await runQueue(
        ['a', 'b'].map(lane),
        options(
          { laneWorkers: 2 },
          (queued, where) => {
            ran.push(`${queued.id} in ${where.name}`);
            return Promise.resolve(entry(queued.id));
          },
          more
        )
      );
      expect(ran).toEqual(['lane:a in w1', 'lane:b in w1']);
      // Leaving a workspace out is one line, and no entry is red for it.
      expect(logged.filter((text) => text.includes('runs no lanes'))).toEqual([line]);
      expect([...done.values()].map((each) => each.status)).toEqual(['pass', 'pass']);
      expect(state.built).toEqual([]);
    }
  );

  it('gives a spare workspace a UI build when that catches up, before any entry runs', async () => {
    state.staleness = { state: 'stale', needs: 'ui', why: 'a front-end file changed' };
    const built: string[][] = [];
    await runQueue(
      ['a', 'b'].map(lane),
      options({ laneWorkers: 2 }, (queued) => {
        built.push([...state.built]);
        return Promise.resolve(entry(queued.id));
      })
    );
    expect(built).toEqual([['w2'], ['w2']]);
    expect(logged).toContain('Gate: workspace "w2" gets a UI build before it runs lanes.');
  });

  it('runs the entries in turn where the gate builds in full, and says why', async () => {
    const ran: string[] = [];
    await runQueue(
      ['a', 'b'].map(lane),
      options({ laneWorkers: 2, build: 'full' }, (queued, where) => {
        ran.push(where.name);
        return Promise.resolve(entry(queued.id));
      })
    );
    expect(ran).toEqual(['w1', 'w1']);
    expect(state.asked).toBe(0);
    expect(logged).toContain(
      'Gate: the lanes run in turn in the workspace of the gate: gate.build is "full", and a further workspace is not given a full build.'
    );
  });

  it('goes on with the other entries after a red one, and gives every result', async () => {
    const both = held();
    let begun = 0;
    const done = await runQueue(
      ['a', 'b', 'c'].map(lane),
      options({ laneWorkers: 2 }, async (queued) => {
        begun += 1;
        if (begun === 2) both.end();
        await both.until;
        return entry(queued.id, queued.id === 'lane:a' ? 'fail' : 'pass');
      })
    );
    expect([...done.values()].map((each) => `${each.id} ${each.status}`).sort()).toEqual([
      'lane:a fail',
      'lane:b pass',
      'lane:c pass',
    ]);
  });

  it('takes no further entry after an interrupt, and ends once every entry at work has ended', async () => {
    const other = held();
    const started: string[] = [];
    let ended = false;
    let thrown = false;
    const run = runQueue(
      ['a', 'b', 'c', 'd'].map(lane),
      options({ laneWorkers: 2 }, async (queued) => {
        started.push(queued.id);
        if (queued.id === 'lane:a') {
          // Both are at work when the interrupt ends the first.
          await waitUntil(() => started.includes('lane:b'), 'the second lane');
          thrown = true;
          throw interrupt();
        }
        await other.until;
        ended = true;
        return entry(queued.id);
      })
    );
    const settled = run.then(
      () => 'ran',
      (error: unknown) => error
    );
    await waitUntil(() => thrown, 'the interrupt');
    // The interrupt has reached the queue once the work queued behind the throw has run.
    await new Promise((resolve) => setImmediate(resolve));
    // The gate does not end while the other workspace still works.
    expect(await Promise.race([settled, Promise.resolve('at work')])).toBe('at work');
    other.end();
    expect(await settled).toMatchObject({ exitCode: ExitCode.TERMINATED });
    expect(ended).toBe(true);
    expect(started).toEqual(['lane:a', 'lane:b']);
  });

  it('takes no entry once a signal arrived, though no sibling has recorded the interrupt yet', async () => {
    const other = held();
    const started: string[] = [];
    let signalled = false;
    const run = runQueue(
      ['a', 'b', 'c'].map(lane),
      options({ laneWorkers: 2 }, async (queued) => {
        started.push(queued.id);
        if (queued.id === 'lane:a') {
          // The signal arrives while the first lane is saved; the lane itself ends as a result.
          await waitUntil(() => started.includes('lane:b'), 'the second lane');
          void runShutdown('SIGINT');
          signalled = true;
          return entry(queued.id);
        }
        await other.until;
        return entry(queued.id);
      })
    );
    const settled = run.then(
      () => 'ran',
      (error: unknown) => error
    );
    await waitUntil(() => signalled, 'the signal');
    other.end();
    expect(await settled).toMatchObject({ exitCode: ExitCode.TERMINATED });
    expect(started).toEqual(['lane:a', 'lane:b']);
  });

  it('prints the output of each entry whole while two workspaces work, in the order the entries ended', async () => {
    const slow = held();
    await runQueue(
      ['a', 'b'].map(lane),
      options({ laneWorkers: 2 }, async (queued) => {
        info(`${queued.id} starts`);
        if (queued.id === 'lane:a') await slow.until;
        passthrough(`harness output of ${queued.id}`);
        info(`${queued.id} ends`);
        if (queued.id === 'lane:b') slow.end();
        return entry(queued.id);
      })
    );
    expect(logged.slice(1)).toEqual([
      // Said at once, so a person sees what is at work and where.
      'Gate: lane:a runs in workspace "w1".',
      'Gate: lane:b runs in workspace "w2".',
      'lane:b starts',
      'harness output of lane:b',
      'lane:b ends',
      'lane:a starts',
      'harness output of lane:a',
      'lane:a ends',
    ]);
  });

  it('holds no more harness output than the limit, and then shows what the gate wrote and where the output is', async () => {
    const line = 'x'.repeat(1023);
    await runQueue(
      ['a', 'b'].map(lane),
      options({ laneWorkers: 2 }, (queued) => {
        info(`Gate: ${queued.id}`);
        // The first lane prints more than is held for one entry; the second stays below.
        for (let count = 0; count < (queued.id === 'lane:a' ? 600 : 3); count += 1) {
          passthrough(line);
        }
        info(`summary of ${queued.id}`);
        return Promise.resolve(entry(queued.id));
      })
    );
    const block = (id: string): string[] =>
      logged.slice(logged.indexOf(`Gate: ${id}`), logged.indexOf(`summary of ${id}`) + 2);
    expect(block('lane:a')).toEqual([
      'Gate: lane:a',
      'summary of lane:a',
      `Gate: lane:a printed 600 line(s) of output, more than are held while entries run side by side; they are in ${join(dir(), 'lane-a', 'printed.log')}.`,
    ]);
    // Every line the entry printed is on disk, and the entry that stayed below the limit left no file.
    expect(await readFile(join(dir(), 'lane-a', 'printed.log'), 'utf8')).toBe(
      (line + '\n').repeat(600)
    );
    await expect(readFile(join(dir(), 'lane-b', 'printed.log'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(block('lane:b').slice(0, 5)).toEqual([
      'Gate: lane:b',
      line,
      line,
      line,
      'summary of lane:b',
    ]);
  });

  it('runs non-quiet entries in a first wave before quiet entries even when quiet entries took longer', async () => {
    const quietLong = { id: 'lane:quiet-long', quiet: true } as unknown as Declared;
    const fastNonQuiet = { id: 'lane:non-quiet' } as unknown as Declared;
    const quietShort = { id: 'lane:quiet-short', quiet: true } as unknown as Declared;
    const events: string[] = [];
    const gate = held();
    const running = runQueue(
      [quietLong, fastNonQuiet, quietShort],
      options(
        { laneWorkers: 2 },
        async (queued) => {
          events.push(`start:${queued.id}`);
          if (queued.id === 'lane:non-quiet') await gate.until;
          events.push(`end:${queued.id}`);
          return entry(queued.id);
        },
        {
          durations: new Map([
            ['lane:quiet-long', 60_000],
            ['lane:non-quiet', 5_000],
            ['lane:quiet-short', 30_000],
          ]),
        }
      )
    );
    await waitUntil(() => events.length > 0, 'the first lane');
    gate.end();
    await running;
    expect(events.slice(0, 2)).toEqual(['start:lane:non-quiet', 'end:lane:non-quiet']);
    expect(events.indexOf('start:lane:quiet-long')).toBeGreaterThan(
      events.indexOf('end:lane:non-quiet')
    );
    expect(events.indexOf('start:lane:quiet-short')).toBeGreaterThan(
      events.indexOf('end:lane:non-quiet')
    );
  });

  it('waits for the other place of the gate before its first quiet entry, and prints each entry whole beside it', async () => {
    const other = held();
    const order: string[] = [];
    const run: QueueRun['run'] = (queued, where) => {
      order.push(queued.id);
      info(`${queued.id} says`);
      return Promise.resolve({ ...entry(queued.id), detail: where.name });
    };
    const beforeQuiet = vi.fn(async () => {
      order.push('asked');
      await other.until;
    });
    const calm = { ...lane('calm'), quiet: true };
    const queue = runQueue([calm, lane('a')], options({}, run, { beforeQuiet }));
    await waitUntil(() => order.includes('asked'), 'the queue to ask');
    expect(order).toEqual(['lane:a', 'asked']);
    other.end();
    await queue;
    expect(order).toEqual(['lane:a', 'asked', 'lane:calm']);
    expect(logged).toEqual([
      'Gate: lane:a runs in workspace "w1".',
      'lane:a says',
      'Gate: lane:calm runs in workspace "w1".',
      'lane:calm says',
    ]);

    // Without a quiet entry there is nothing to wait for.
    beforeQuiet.mockClear();
    await runQueue([lane('a')], options({}, run, { beforeQuiet }));
    expect(beforeQuiet).not.toHaveBeenCalled();
  });

  it('orders non-quiet entries before quiet entries in a single workspace and skips wave 2 on interrupt', async () => {
    const quietFirst = { id: 'lane:quiet', quiet: true } as unknown as Declared;
    const nonQuiet = { id: 'lane:regular' } as unknown as Declared;
    const order: string[] = [];
    state.free = [];
    await runQueue(
      [quietFirst, nonQuiet],
      options({}, (queued) => {
        order.push(queued.id);
        return Promise.resolve(entry(queued.id));
      })
    );
    expect(order).toEqual(['lane:regular', 'lane:quiet']);

    // Interrupt during Wave 1 must stop before Wave 2 starts.
    const started: string[] = [];
    await expect(
      runQueue(
        [quietFirst, nonQuiet],
        options({}, (queued) => {
          started.push(queued.id);
          return Promise.reject(interrupt());
        })
      )
    ).rejects.toMatchObject({ exitCode: ExitCode.TERMINATED });
    expect(started).toEqual(['lane:regular']);
  });

  it('starts the gate own workspace immediately under --wait-workers when spares are busy and lets a late spare join', async () => {
    state.free = [];
    const spareGate = held();
    const firstLane = held();
    state.delayedSpare = { name: 'w2', release: spareGate.until };
    const where: Record<string, string> = {};
    const running = runQueue(
      ['a', 'b'].map(lane),
      options(
        { laneWorkers: 2 },
        async (queued, ws) => {
          where[queued.id] = ws.name;
          if (queued.id === 'lane:a') await firstLane.until;
          return entry(queued.id);
        },
        { spareWaitMs: 60_000 }
      )
    );
    // Own workspace w1 starts lane:a right away without waiting for w2 to free up.
    await waitUntil(() => where['lane:a'] === 'w1', 'the first lane');
    // Now w2 frees up mid-queue and joins to take lane:b!
    spareGate.end();
    await waitUntil(() => where['lane:b'] === 'w2', 'the late spare');
    firstLane.end();
    await running;
    expect(where).toEqual({ 'lane:a': 'w1', 'lane:b': 'w2' });
  });

  it('waits for the already-started body to settle before propagating an error from the background spare wait', async () => {
    state.free = [];
    const spareGate = held();
    const firstLane = held();
    state.delayedSpare = { name: 'w2', release: spareGate.until, failWith: interrupt() };
    let bodySettled = false;
    let laneStarted = false;
    const running = runQueue(
      ['a', 'b'].map(lane),
      options(
        { laneWorkers: 2 },
        async (queued) => {
          laneStarted = true;
          if (queued.id === 'lane:a') await firstLane.until;
          bodySettled = true;
          return entry(queued.id);
        },
        { spareWaitMs: 60_000 }
      )
    );
    const outcome = running.then(
      () => 'ok',
      (error: unknown) => error
    );
    await waitUntil(() => laneStarted, 'the first lane');
    // Trigger the spare wait interrupt while lane:a is still running in w1.
    spareGate.end();
    await new Promise((resolve) => setImmediate(resolve));
    expect(await Promise.race([outcome, Promise.resolve('still-running')])).toBe('still-running');
    expect(bodySettled).toBe(false);
    // Once lane:a finishes, withSpares finishes cleanly and rethrows the interrupt.
    firstLane.end();
    expect(await outcome).toMatchObject({ exitCode: ExitCode.TERMINATED });
    expect(bodySettled).toBe(true);
  });

  it('lets an idle spare workspace steal chunks of a multi-browser lane and requests spares for a single spread lane', async () => {
    state.free = ['w2'];
    const spreadLane: Declared = {
      ...packed('lane:captures', 2),
      spreadBrowsers: 4,
    };
    const chunkGates = [held(), held(), held(), held()];
    const chunkWorkspaces: string[] = [];
    const done = await runQueue(
      [spreadLane],
      options({ laneWorkers: 2, browsers: 2 }, async (queued, _where, chunkPool) => {
        expect(chunkPool?.maxWorkspaces).toBe(2);
        await Promise.all(
          chunkGates.map(async (gate, idx) => {
            const lease = await chunkPool?.acquire();
            expect(lease).toBeDefined();
            chunkWorkspaces[idx] = lease?.workspace.name ?? '';
            if (chunkWorkspaces.filter(Boolean).length === 4) {
              for (const g of chunkGates) g.end();
            }
            await gate.until;
            lease?.release();
          })
        );
        return entry(queued.id);
      })
    );
    expect(done.get('lane:captures')?.status).toBe('pass');
    expect(chunkWorkspaces.filter((name) => name === 'w1')).toHaveLength(2);
    expect(chunkWorkspaces.filter((name) => name === 'w2')).toHaveLength(2);
  });

  it('lets a workspace with a free browser steal chunks of the entry it was emptying for', async () => {
    const spread: Declared = { ...packed('lane:s', 2), spreadBrowsers: 3 };
    const gates = Object.fromEntries(['x', 'b', 'q', 's'].map((id) => [`lane:${id}`, held()]));
    gates['lane:q']?.end();
    const started: string[] = [];
    const chunks: string[] = [];
    const queue = runQueue(
      [packed('lane:x', 2), packed('lane:b', 1), packed('lane:q', 2), spread],
      options({ laneWorkers: 2, browsers: 2 }, async (queued, where, chunkPool) => {
        started.push(`${queued.id} in ${where.name}`);
        const gate = gates[queued.id];
        if (queued.id !== 'lane:s') await gate?.until;
        else {
          await Promise.all(
            [0, 1, 2].map(async () => {
              const lease = await chunkPool?.acquire();
              chunks.push(lease?.workspace.name ?? '');
              await gate?.until;
              lease?.release();
            })
          );
        }
        return entry(queued.id);
      })
    );
    await waitUntil(() => started.length >= 2, 'both lanes');
    expect(started).toEqual(['lane:x in w1', 'lane:b in w2']);
    // The second workspace empties for "s", which the first one takes after "q"; "b" still runs beside its free browser.
    gates['lane:x']?.end();
    await waitUntil(() => chunks.length >= 3, 'the chunks');
    expect(chunks.sort()).toEqual(['w1', 'w1', 'w2']);
    gates['lane:s']?.end();
    gates['lane:b']?.end();
    expect((await queue).size).toBe(4);
  });

  it('caps concurrent chunk leases across workspaces at the browser slots of the host without deadlocking', async () => {
    state.free = ['w2'];
    const spreadLane: Declared = {
      ...packed('lane:captures', 2),
      spreadBrowsers: 4,
    };
    let active = 0;
    let peak = 0;
    const completed: number[] = [];
    const done = await runQueue(
      [spreadLane],
      options(
        { laneWorkers: 2, browsers: 2 },
        async (queued, _where, chunkPool) => {
          await Promise.all(
            [0, 1, 2, 3].map(async (idx) => {
              const lease = await chunkPool?.acquire();
              expect(lease).toBeDefined();
              active += 1;
              peak = Math.max(peak, active);
              await new Promise((resolve) => setTimeout(resolve, 15));
              active -= 1;
              completed.push(idx);
              lease?.release();
            })
          );
          return entry(queued.id);
        },
        { browserSlots: 3 }
      )
    );
    expect(done.get('lane:captures')?.status).toBe('pass');
    expect(peak).toBe(3);
    expect(completed.sort()).toEqual([0, 1, 2, 3]);
  });

  it('does not lease a spare workspace when the browser slots of the host fit inside one workspace', async () => {
    state.free = ['w2'];
    const spreadLane: Declared = {
      ...packed('lane:captures', 2),
      spreadBrowsers: 4,
    };
    let sawPool = false;
    const done = await runQueue(
      [spreadLane],
      options(
        { laneWorkers: 2, browsers: 2 },
        (queued, _where, chunkPool) => {
          sawPool = chunkPool !== undefined;
          return Promise.resolve(entry(queued.id));
        },
        { browserSlots: 2 }
      )
    );
    expect(done.get('lane:captures')?.status).toBe('pass');
    expect(sawPool).toBe(false);
    expect(state.asked).toBe(0);
  });

  it('isolates chunk pools sharing one owner workspace so one pool cannot hijack another pools waiters', async () => {
    state.free = ['w2'];
    const lanes: Declared[] = [
      { ...packed('lane:a', 2), spreadBrowsers: 2 },
      { ...packed('lane:b', 2), spreadBrowsers: 3 },
      { ...packed('lane:c', 2), spreadBrowsers: 2 },
    ];
    const perWs = new Map<string, number>();
    const peakPerWs = new Map<string, number>();
    const done = await runQueue(
      lanes,
      options(
        { laneWorkers: 2, browsers: 4 },
        async (queued, _where, chunkPool) => {
          const chunks = queued.id === 'lane:b' ? [0, 1, 2] : [0, 1];
          await Promise.all(
            chunks.map(async () => {
              const lease = await chunkPool?.acquire();
              expect(lease).toBeDefined();
              const name = lease?.workspace.name ?? '';
              const next = (perWs.get(name) ?? 0) + 1;
              perWs.set(name, next);
              peakPerWs.set(name, Math.max(peakPerWs.get(name) ?? 0, next));
              await new Promise((resolve) => setTimeout(resolve, queued.id === 'lane:a' ? 5 : 25));
              perWs.set(name, (perWs.get(name) ?? 1) - 1);
              lease?.release();
            })
          );
          return entry(queued.id);
        },
        { browserSlots: 4 }
      )
    );
    expect(done.get('lane:a')?.status).toBe('pass');
    expect(done.get('lane:b')?.status).toBe('pass');
    expect(done.get('lane:c')?.status).toBe('pass');
    for (const peak of peakPerWs.values()) expect(peak).toBeLessThanOrEqual(4);
  });

  it('caps chunkPool.maxWorkspaces by options.maxSpares during feedback runs', async () => {
    state.free = ['w2', 'w3', 'w4'];
    const spreadLane: Declared = {
      ...packed('lane:captures', 2),
      spreadBrowsers: 8,
    };
    let seenMax = 0;
    const done = await runQueue(
      [spreadLane],
      options(
        { laneWorkers: 4, browsers: 2 },
        (queued, _where, chunkPool) => {
          seenMax = chunkPool?.maxWorkspaces ?? 0;
          return Promise.resolve(entry(queued.id));
        },
        { maxSpares: 1 }
      )
    );
    expect(done.get('lane:captures')?.status).toBe('pass');
    expect(seenMax).toBe(2);
  });

  it('drains waiting chunks across multiple concurrent spread lanes when the host has few browser slots', async () => {
    state.free = ['w2'];
    const lanes: Declared[] = [
      { ...packed('lane:a', 2), spreadBrowsers: 2 },
      { ...packed('lane:b', 2), spreadBrowsers: 2 },
    ];
    let active = 0;
    let peak = 0;
    const done = await runQueue(
      lanes,
      options(
        { laneWorkers: 2, browsers: 2 },
        async (queued, _where, chunkPool) => {
          await Promise.all(
            [0, 1].map(async () => {
              const lease = await chunkPool?.acquire();
              expect(lease).toBeDefined();
              active += 1;
              peak = Math.max(peak, active);
              await new Promise((resolve) => setTimeout(resolve, 15));
              active -= 1;
              lease?.release();
            })
          );
          return entry(queued.id);
        },
        { browserSlots: 2 }
      )
    );
    expect(done.get('lane:a')?.status).toBe('pass');
    expect(done.get('lane:b')?.status).toBe('pass');
    expect(peak).toBe(2);
  });
});
