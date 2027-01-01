// SPDX-License-Identifier: EUPL-1.2
import { AsyncLocalStorage } from 'node:async_hooks';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Workspace } from '../engine/workspace.js';
import { resetShutdown, runShutdown } from '../kernel/signals.js';
import { shuffled } from './plan.js';
import { type LineJob, ownLine, type UnitBrowsers, UnitLine } from './unitLine.js';

const workspace = (name: string): Workspace => ({ name }) as unknown as Workspace;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  vi.useRealTimers();
  resetShutdown();
});

/** What was at work at every moment at which something began or ended. */
interface Moment {
  /** Browsers by run. */
  runs: Record<string, number>;
  /** Browsers by workspace. */
  places: Record<string, number>;
  /** Runs that judge what they wrote. */
  judging: string[];
  /** Runs alone in a workspace, as `<run> in <workspace>`. */
  alone: string[];
}

/** Plays runs over units of a given length on a clock that only jumps, and notes every moment. */
function player(): {
  moments: Moment[];
  order: string[];
  lane: (id: string, most: number, units: readonly number[], judgeMs?: number) => LineJob;
  alone: (id: string, ms: number) => LineJob;
  /** Plays the line to its end and gives how long it took. */
  play: (line: UnitLine, jobs: readonly LineJob[]) => Promise<number>;
} {
  vi.useFakeTimers();
  const now: Moment = { runs: {}, places: {}, judging: [], alone: [] };
  const moments: Moment[] = [];
  const order: string[] = [];
  const note = (): void => void moments.push(structuredClone(now));
  const change = (id: string, place: string, by: number): void => {
    now.runs[id] = (now.runs[id] ?? 0) + by;
    now.places[place] = (now.places[place] ?? 0) + by;
    note();
  };
  return {
    moments,
    order,
    lane: (id, most, units, judgeMs = 0) => ({
      most,
      weight: Math.max(...units),
      run: async (_where, browsers) => {
        await Promise.all(
          units.map(async (ms, unit) => {
            const lease = await browsers?.acquire({ weight: ms, home: units.length === 1 });
            if (lease === undefined) throw new Error('a run that shares gets browsers');
            order.push(`${id}${unit + 1} in ${lease.workspace.name}`);
            change(id, lease.workspace.name, 1);
            await sleep(ms);
            change(id, lease.workspace.name, -1);
            lease.release();
          })
        );
        now.judging.push(id);
        note();
        await sleep(judgeMs);
        now.judging.splice(now.judging.indexOf(id), 1);
      },
    }),
    alone: (id, ms) => ({
      most: undefined,
      weight: ms,
      run: async (where, browsers) => {
        expect(browsers).toBeUndefined();
        order.push(`${id} in ${where.name}`);
        now.alone.push(`${id} in ${where.name}`);
        note();
        await sleep(ms);
        now.alone.splice(now.alone.indexOf(`${id} in ${where.name}`), 1);
      },
    }),
    play: async (line, jobs) => {
      const from = Date.now();
      let to = from;
      const ended = line.runAll(jobs).finally(() => {
        to = Date.now();
      });
      ended.catch(() => undefined);
      await vi.runAllTimersAsync();
      await ended;
      return to - from;
    },
  };
}

const lineOf = (browsers: number, names = ['w1'], mostAtWork?: number): UnitLine => {
  const line = new UnitLine(mostAtWork);
  for (const name of names) line.addWorkspace(workspace(name), browsers);
  return line;
};

describe('the line for browsers', () => {
  it('gives each free browser the longest unit that waits, of any run', async () => {
    const { lane, order, play } = player();
    const took = await play(lineOf(2), [lane('a', 2, [50, 10, 40]), lane('b', 2, [30, 45])]);
    expect(order).toEqual(['a1 in w1', 'b2 in w1', 'a3 in w1', 'b1 in w1', 'a2 in w1']);
    // Two browsers, 175 ms of work: neither stood idle while a unit waited.
    expect(took).toBe(90);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'keeps every limit at every moment, leaves no browser idle beside a unit it could take, and runs every unit once (seed %i)',
    async (seed) => {
      const { lane, alone, moments, order, play } = player();
      const number = (at: number, most: number): number =>
        1 + ((shuffled([...Array(97).keys()], seed * 100 + at)[0] ?? 0) % most);
      const most: Record<string, number> = {};
      const jobs: LineJob[] = [];
      let units = 0;
      for (let at = 0; at < 7; at += 1) {
        const id = `r${at}-`;
        if (at % 3 === 2) {
          jobs.push(alone(id, number(at, 90)));
          units += 1;
          continue;
        }
        most[id] = number(at, 4);
        const lengths = Array.from({ length: number(at + 50, 9) }, (_, unit) =>
          number(at * 20 + unit, 80)
        );
        units += lengths.length;
        jobs.push(lane(id, most[id] ?? 1, lengths, number(at, 30)));
      }
      const names = seed % 2 === 0 ? ['w1', 'w2'] : ['w1'];
      const all = 2 * names.length + 1;
      await play(lineOf(3, names, all), jobs);
      expect(order).toHaveLength(units);
      expect(new Set(order.map((each) => each.split(' ')[0])).size).toBe(units);
      for (const { runs, places, alone: own } of moments) {
        for (const [id, count] of Object.entries(runs)) {
          expect(count).toBeLessThanOrEqual(most[id] ?? 0);
        }
        const counts = Object.values(places);
        for (const count of counts) expect(count).toBeLessThanOrEqual(3);
        expect(counts.reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(all);
        for (const each of own) expect(places[each.split(' in ')[1] ?? ''] ?? 0).toBe(0);
      }
    }
  );

  it('takes back the browser of a unit that ended: what judges a run holds none', async () => {
    const { lane, moments, order, play } = player();
    await play(lineOf(1), [lane('a', 1, [50], 1_000), lane('b', 1, [20], 0)]);
    expect(order).toEqual(['a1 in w1', 'b1 in w1']);
    expect(moments).toContainEqual(
      expect.objectContaining({ runs: { a: 0, b: 1 }, judging: ['a'] })
    );
  });

  it('starts a run that takes a whole workspace only where no unit and no validator is at work', async () => {
    const { lane, alone, moments, order, play } = player();
    await play(lineOf(2), [lane('a', 2, [50, 40], 30), alone('q', 45), lane('b', 1, [10], 5)]);
    expect(order.at(-1)).toBe('q in w1');
    const [beside] = moments.filter((moment) => moment.alone.length > 0);
    expect(beside).toMatchObject({ runs: { a: 0, b: 0 }, judging: [] });
  });

  it('lets a second workspace help, but not with a run that is not split, nor once it could not', async () => {
    const { lane, order, play } = player();
    await play(lineOf(1, ['w1', 'w2']), [lane('a', 2, [50, 40])]);
    expect(order).toEqual(['a1 in w1', 'a2 in w2']);

    const line = lineOf(1, ['w1', 'w2']);
    const where: string[] = [];
    const run = async (own: Workspace, browsers: UnitBrowsers | undefined): Promise<void> => {
      await Promise.all(
        [3, 2, 1].map(async (weight) => {
          for (;;) {
            const lease = await browsers?.acquire({ weight, home: false });
            if (lease !== undefined && lease.workspace !== own) {
              browsers?.quarantine(lease.workspace);
              where.push(`refused ${lease.workspace.name}`);
              lease.release();
              continue;
            }
            where.push(lease?.workspace.name ?? '');
            await sleep(10);
            lease?.release();
            return;
          }
        })
      );
    };
    await play(line, [{ most: 3, weight: 3, run }]);
    expect(where).toEqual(['w1', 'refused w2', 'w1', 'w1']);
  });

  it('keeps no browser from a run that another one, which has begun, waits for', async () => {
    const { lane, order, play } = player();
    let free: () => void = () => undefined;
    const portsFree = new Promise<void>((resolve) => (free = resolve));
    const first = lane('a', 2, [50, 10]);
    const second = lane('b', 2, [30]);
    const third = lane('c', 2, [20]);
    await play(lineOf(2), [
      { ...first, run: (where, browsers) => first.run(where, browsers).finally(free) },
      // These begin, and then wait for what the first run holds until its last unit has ended.
      { ...second, run: (where, browsers) => portsFree.then(() => second.run(where, browsers)) },
      { ...third, run: (where, browsers) => portsFree.then(() => third.run(where, browsers)) },
    ]);
    expect(order).toEqual(['a1 in w1', 'a2 in w1', 'b1 in w1', 'c1 in w1']);
  });

  it('gives a browser to the longest unit, not to a run that began and is not ready yet', async () => {
    const { lane, order, play } = player();
    const after = (ms: number, job: LineJob): LineJob => ({
      ...job,
      run: (where, browsers) => sleep(ms).then(() => job.run(where, browsers)),
    });
    await play(lineOf(2), [after(1, lane('a', 2, [100, 90])), after(2, lane('b', 2, [1]))]);
    expect(order).toEqual(['a1 in w1', 'a2 in w1', 'b1 in w1']);
  });

  /** A run that is not split says nothing of the length of its one unit when it asks. */
  const whole = (job: LineJob): LineJob => ({
    ...job,
    run: (where, browsers) =>
      job.run(
        where,
        browsers && {
          ...browsers,
          acquire: (unit) => sleep(1).then(() => browsers.acquire({ ...unit, weight: 0 })),
        }
      ),
  });

  it('ranks a run that is not split by what it weighed in the line', async () => {
    const { lane, order, play } = player();
    await play(lineOf(1), [whole(lane('a', 1, [100])), lane('b', 1, [50, 40])]);
    expect(order).toEqual(['a1 in w1', 'b1 in w1', 'b2 in w1']);
  });

  it('leaves the next run to a workspace that joins, not to one whose browser the first takes', async () => {
    const { lane, order, play } = player();
    const line = lineOf(1);
    setTimeout(() => {
      line.addWorkspace(workspace('w2'), 1);
    }, 10);
    await play(line, [whole(lane('a', 1, [100])), whole(lane('b', 1, [50]))]);
    expect(order).toEqual(['a1 in w1', 'b1 in w2']);
  });

  it('gives the browser back when a run ends without asking for one, and starts nothing in the run that made room', async () => {
    const { lane, order, play } = player();
    const scope = new AsyncLocalStorage<string>();
    let seen: string | undefined = 'nothing';
    const jobs: LineJob[] = [
      { most: 1, weight: 9, run: () => scope.run('first', () => sleep(5)) },
      {
        most: 1,
        weight: 8,
        run: () => {
          seen = scope.getStore();
          return Promise.resolve();
        },
      },
      lane('a', 1, [5]),
    ];
    await play(lineOf(1), jobs);
    expect(seen).toBeUndefined();
    expect(order).toEqual(['a1 in w1']);
  });

  it('starts nothing more after an error, refuses what waits, and throws once all at work has ended', async () => {
    const { lane, order, play } = player();
    const broken: LineJob = {
      most: 1,
      weight: 60,
      run: async () => {
        await sleep(10);
        throw new Error('the lane was interrupted');
      },
    };
    const before = Date.now();
    await expect(
      play(lineOf(2), [broken, lane('a', 1, [50, 40]), lane('b', 1, [1])])
    ).rejects.toThrow('the lane was interrupted');
    expect(order).toEqual(['a1 in w1']);
    expect(Date.now() - before).toBeGreaterThanOrEqual(50);
  });

  it('refuses a unit that waits when a signal arrived', async () => {
    const browsers = ownLine(workspace('w1'), 1);
    const first = await browsers.acquire({ weight: 1, home: true });
    const second = browsers.acquire({ weight: 1, home: true });
    void runShutdown('SIGINT');
    first.release();
    await expect(second).rejects.toMatchObject({ code: 'interrupted' });
  });

  it('works off the recorded folders of a landing gate in the time its browsers need, where fixed chunks took twice that', async () => {
    // Seconds of each folder of four quiet lanes, as one gate recorded them, with three browsers each.
    const lanes = [
      [405, 387, 285],
      [515, 405, 285],
      [285, 211, 186, 138, 7],
      [280, 152, 146, 143, 73, 46, 31, 1],
    ];
    const { lane, play } = player();
    const jobs = lanes.map((units, at) => lane(`t${at}-`, 3, units));
    // One lane after another, each in three fixed chunks: 405 + 515 + 285 + 280 s at the very least.
    expect(await play(lineOf(5), jobs)).toBeLessThan(870);
    const merged = (): LineJob[] => [lane('all', 8, lanes.flat())];
    expect(await play(lineOf(5), merged())).toBeLessThan(830);
    expect(await play(lineOf(8), merged())).toBeLessThan(560);
  });
});
