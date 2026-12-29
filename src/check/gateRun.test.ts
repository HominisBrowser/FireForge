// SPDX-License-Identifier: EUPL-1.2
import { readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Workspace } from '../engine/workspace.js';
import { diskReader, GIB } from '../kernel/disk.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { acquireLock } from '../kernel/lock.js';
import { configureLog, type LogConfig, passthrough } from '../kernel/log.js';
import { resetShutdown, runShutdown } from '../kernel/signals.js';
import { sleep } from '../kernel/time.js';
import type { Project } from '../project/project.js';
import type { TestPlan } from '../test/plan.js';
import type { TestCopy } from '../test/testCopy.js';
import { commitAll, initRepo } from '../testing/git.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { held, waitUntil } from '../testing/wait.js';
import type { CheckReport } from './check.js';
import type { CopiedLane, Declared, Judged, RunContext } from './gateEntries.js';
import {
  buildAndRun,
  checkAndRun,
  createGateRecorder,
  lowDisk,
  requireResults,
} from './gateRun.js';
import { interrupted } from './hostWatch.js';
import type { GateEntry, RunRecorder } from './record.js';

const state = vi.hoisted(() => ({
  /** The engine tree of each workspace, by its engine directory. */
  trees: new Map<string, string>(),
  /** A path fragment whose removal fails. */
  removeFails: undefined as string | undefined,
  /** Whether a red entry runs once more, as on a disturbed host. */
  retry: false,
  /** Why no spare is free, when none is. */
  busy: undefined as string | undefined,
  /** How long each lease of a spare was asked to wait, in milliseconds. */
  spareWaits: [] as (number | undefined)[],
  /** Whether the spare is leased. */
  leased: false,
  /** What happens while the engine is built. */
  building: undefined as (() => void) | undefined,
  /** The floor of free disk space of the host, in gigabytes. */
  minFreeGb: 0,
  /** What the check of a gate does. */
  check: undefined as (() => Promise<unknown>) | undefined,
  /** What a gate that asks for a test copy gets. */
  copy: undefined as ((plans: readonly TestPlan[]) => Promise<TestCopy | undefined>) | undefined,
}));

vi.mock('../test/testCopy.js', async (original) => ({
  ...(await original<typeof import('../test/testCopy.js')>()),
  makeTestCopy: (_workspace: unknown, plans: readonly TestPlan[]) =>
    state.copy?.(plans) ?? Promise.reject(new Error('no copy was expected')),
}));
vi.mock('../test/prepareEngine.js', () => ({
  prepareEngine: () => Promise.resolve({ ended: () => undefined }),
}));
vi.mock('../test/durations.js', async (original) => ({
  ...(await original<typeof import('../test/durations.js')>()),
  readTestDurations: () => Promise.resolve(new Map([['slow.js', 40_000]])),
}));

vi.mock('./check.js', async (original) => ({
  ...(await original<typeof import('./check.js')>()),
  runCheck: () => state.check?.() ?? Promise.reject(new Error('no check was expected')),
}));

vi.mock('../engine/build.js', async (original) => ({
  ...(await original<typeof import('../engine/build.js')>()),
  ensureBuilt: () => {
    state.building?.();
    return Promise.resolve(undefined);
  },
}));

vi.mock('../engine/hostLocks.js', async (original) => ({
  ...(await original<typeof import('../engine/hostLocks.js')>()),
  readHostConfig: () => Promise.resolve({ minFreeGb: state.minFreeGb }),
}));

vi.mock('../engine/staleness.js', async (original) => ({
  ...(await original<typeof import('../engine/staleness.js')>()),
  buildStaleness: () => Promise.resolve({ state: 'fresh' }),
}));

vi.mock('../git/capture.js', async (original) => ({
  ...(await original<typeof import('../git/capture.js')>()),
  auditCapture: () => Promise.resolve(),
  captureWorktree: (engineDir: string) => {
    const tree = state.trees.get(engineDir) ?? 'tree';
    return tree === 'unreadable'
      ? Promise.reject(new Error('git cannot read the engine'))
      : Promise.resolve(tree);
  },
}));

vi.mock('../mode/foreign.js', () => ({ refuseForeignFiles: () => Promise.resolve() }));

vi.mock('../mode/workspace.js', async (original) => ({
  ...(await original<typeof import('../mode/workspace.js')>()),
  withSpareWorkspace: async (
    _project: unknown,
    options: { except: string[]; waitMs?: number },
    body: (workspace: unknown) => Promise<unknown>
  ) => {
    state.spareWaits.push(options.waitMs);
    if (state.busy !== undefined) return { taken: false, why: state.busy };
    if (options.except.includes('w2')) return { taken: false };
    state.leased = true;
    try {
      return { taken: true, result: await body(workspaceOf('w2')) };
    } finally {
      state.leased = false;
    }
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
  more: {
    recorder?: RunRecorder;
    laneWorkers?: number;
    waitWorkers?: boolean;
    source?: RunContext['source'];
  } = {}
): Promise<GateEntry[]> => {
  const config = { gate: { laneWorkers: more.laneWorkers ?? 2 } };
  const where = { ...project, config } as Project;
  return buildAndRun(
    where,
    entries,
    {
      workspace: { ...workspaceOf('w1'), project: where },
      waitMs: undefined,
      source: more.source ?? 'feedback',
      ...(more.waitWorkers === undefined ? {} : { waitWorkers: more.waitWorkers }),
      ...(more.recorder === undefined ? {} : { recorder: more.recorder }),
    },
    dir()
  );
};

const result = (entries: GateEntry[], id: string): GateEntry | undefined =>
  entries.find((entry) => entry.id === id);

let previous: LogConfig = {};
beforeEach(() => {
  state.trees = new Map([
    ['/engine/w1', 'tree'],
    ['/engine/w2', 'tree'],
  ]);
  state.removeFails = undefined;
  state.retry = false;
  state.busy = undefined;
  state.minFreeGb = 0;
  state.spareWaits = [];
  state.building = undefined;
  state.check = undefined;
  state.copy = undefined;
  previous = configureLog({ write: () => undefined });
});
afterEach(() => {
  configureLog(previous);
  resetShutdown();
});

describe('lowDisk', () => {
  it('names the first volume below the floor, and passes one with room or one that cannot be read', async () => {
    const free = new Map([
      ['/engine/roomy', 200 * GIB],
      ['/engine/tight', 2.5 * GIB],
    ]);
    diskReader.free = (path) => Promise.resolve(free.get(path));
    state.minFreeGb = 10;
    expect(await lowDisk(project, workspaceOf('roomy'))).toBeUndefined();
    expect(await lowDisk(project, workspaceOf('unknown'))).toBeUndefined();
    expect(await lowDisk(project, workspaceOf('tight'))).toMatchObject({
      code: 'disk-low',
      exitCode: ExitCode.INCONCLUSIVE,
      message:
        'Only 2.5 GB are free on the volume of /engine/tight; the gate starts no work below 10 GB ("minFreeGb" in host.json).',
    });
    state.minFreeGb = 2;
    expect(await lowDisk(project, workspaceOf('tight'))).toBeUndefined();
  });
});

describe('requireResults', () => {
  it('fails a gate that would end without a result for an entry it owes', () => {
    const owed = [{ id: 'lane:a' }, { id: 'lane:b' }];
    expect(() => {
      requireResults(owed, [{ id: 'lane:a' }]);
    }).toThrow('without a result for lane:b');
    expect(() => {
      requireResults(owed, [{ id: 'lane:b' }, { id: 'lane:a' }]);
    }).not.toThrow();
  });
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

  it('gives the spare back before a smoke start, which runs in one workspace', async () => {
    const leased = new Map<string, boolean>();
    const seen = (id: string, pass: boolean): Declared => ({
      id,
      deep: false,
      run: () => {
        leased.set(id, state.leased);
        return Promise.resolve({ ...judged('tree'), pass });
      },
    });
    const entries = await gate(
      [
        seen('lane:a', true),
        seen('lane:b', false),
        seen('control:c', true),
        seen('control:d', true),
        seen('run:start', true),
      ],
      { source: 'gate' }
    );
    // The red lane kept the controls from starting; the spare was held for them until then.
    expect(result(entries, 'control:d')?.status).toBe('skipped');
    expect(result(entries, 'run:start')?.status).toBe('pass');
    expect([leased.get('lane:b'), leased.get('run:start')]).toEqual([true, false]);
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
    // Every entry is told the engine tree the gate built.
    expect(references).toEqual(
      new Map([
        ['w1', 'tree'],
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

  it("takes no run in the gate's own workspace whose engine is not the one it built", async () => {
    const entries = await gate([lane('a', () => Promise.resolve(judged('another')))], {
      laneWorkers: 1,
    });
    expect(result(entries, 'lane:a')).toMatchObject({ status: 'fail', blocked: 'inconclusive' });
  });

  it('takes an error for a red only while the engine is the one it built, and says both when it is not', async () => {
    const failsWith = async (tree: string): Promise<GateEntry | undefined> => {
      state.trees.set('/engine/w1', 'tree');
      const failing = lane('a', () => {
        state.trees.set('/engine/w1', tree);
        return Promise.reject(
          new FireForgeError('build-stale', 'The build is older than its engine.', {
            hint: 'Build.',
          })
        );
      });
      return result(await gate([failing], { laneWorkers: 1 }), 'lane:a');
    };
    for (const tree of ['tree', 'unreadable']) {
      const red = await failsWith(tree);
      expect(red).toMatchObject({ status: 'fail', detail: 'The build is older than its engine.' });
      expect(red).not.toHaveProperty('blocked');
    }
    const moved = await failsWith('edited');
    expect(moved).toMatchObject({ status: 'fail', blocked: 'inconclusive', hint: 'Build.' });
    expect(moved?.detail).toMatch(/was not the one the gate built .*: The build is older/);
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
    await waitUntil(() => events.length > 0, 'the first turn');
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
      return Promise.resolve({ ...judged('tree'), pass: runs > 1 });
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

describe('buildAndRun once the engine changed while it was built', () => {
  it('runs nothing, also when every file of the engine is accounted for', async () => {
    const ran = vi.fn(() => Promise.resolve(judged('tree')));
    state.building = () => state.trees.set('/engine/w1', 'another tree');
    const entries = await gate([lane('a', ran)]);
    expect(ran).not.toHaveBeenCalled();
    expect(result(entries, 'build')).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('The engine changed while it was built') as string,
      blocked: expect.anything() as unknown,
    });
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

describe('the record of a gate whose checkout moves', () => {
  it('halts for good once a file was changed as an entry ended, and not for a git call that failed', async () => {
    const root = join(dir(), 'checkout');
    await writeTree(root, { 'a.txt': 'a\n' });
    await initRepo(root);
    const commit = await commitAll(root, 'a');
    const kept: string[] = [];
    const shared: string[] = [];
    const recorder = createGateRecorder({
      project: { ...project, checkout: { worktree: root } } as unknown as Project,
      commit,
      opened: {
        begin: () => Promise.resolve(),
        complete: (entry) => Promise.resolve(void kept.push(`${entry.id} ${entry.status}`)),
        interrupted: () => Promise.resolve(),
        close: () => Promise.resolve(),
      },
      passes: {
        unrecorded: new Set(),
        record: (entry) => {
          if (entry.status === 'pass') shared.push(entry.id);
          return Promise.resolve(entry.status === 'pass');
        },
      },
    });
    const ended = (id: string, status: GateEntry['status']): Promise<void> =>
      recorder.complete({ id, status, detail: '', durationMs: 1 });

    await rename(join(root, '.git'), join(root, 'gone'));
    await ended('a', 'pass');
    await ended('b', 'fail');
    await rename(join(root, 'gone'), join(root, '.git'));
    expect(await recorder.halted?.()).toBeUndefined();
    recorder.requireStayed();
    await ended('c', 'pass');

    // A red that the changed file may have caused is no red of the commit either.
    await writeTree(root, { 'new.txt': '' });
    await ended('d', 'fail');
    await rm(join(root, 'new.txt'));
    await ended('e', 'pass');
    expect(await recorder.halted?.()).toContain('files of the working tree were changed');
    expect(() => {
      recorder.requireStayed();
    }).toThrow(/checkout left the commit/);
    expect(kept).toEqual(['a skipped', 'b fail', 'c pass', 'd skipped', 'e skipped']);
    expect(shared).toEqual(['c']);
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
    await waitUntil(() => seen.includes('end lane:a'), 'the end of the lane');
    expect(seen).toEqual(['begin check', 'begin build', 'end build', 'begin lane:a', 'end lane:a']);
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
    await waitUntil(
      () => lines.join('').includes('Gate: lane:calm held until the check has ended.'),
      'the held quiet lane'
    );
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
    await waitUntil(
      () => lines.join('').includes('Gate: the controls held until the check has ended.'),
      'the held controls'
    );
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

  it('is blocked, not red, when no step failed and some could not judge', async () => {
    const undecided: CheckReport = { ...green, pass: false, inconclusive: ['tooling'] };
    state.check = () => Promise.resolve(undecided);
    const ran = await run([], recording().recorder);
    expect(ran.checked).toMatchObject({
      status: 'fail',
      blocked: 'inconclusive',
      detail: 'inconclusive: tooling',
    });
    state.check = () => Promise.resolve({ ...undecided, failed: ['lint'] });
    const { checked } = await run([], recording().recorder);
    expect(checked).toMatchObject({ status: 'fail', detail: 'failed: lint' });
    expect(checked.blocked).toBeUndefined();
  });

  it('is an entry like any other when it could not run: blocked, with the lanes and controls beside it', async () => {
    state.check = () =>
      Promise.reject(
        new FireForgeError('lock-timeout', 'Could not take the lock.', {
          exitCode: ExitCode.LOCK_TIMEOUT,
        })
      );
    const started: string[] = [];
    const ran = await run(
      [entry('lane:a', started), entry('control:c', started)],
      recording().recorder,
      { source: 'gate' }
    );
    expect(ran.check).toBeUndefined();
    expect(ran.checked).toMatchObject({
      status: 'fail',
      blocked: 'lock-timeout',
      detail: 'Could not take the lock.',
    });
    expect(started).toEqual(['lane:a', 'control:c']);
  });

  it('starts no control of a gate whose check was interrupted', async () => {
    state.check = () => Promise.reject(interrupted());
    const started: string[] = [];
    await expect(
      run([entry('lane:a', started), entry('control:c', started)], recording().recorder, {
        source: 'gate',
      })
    ).rejects.toMatchObject({ exitCode: interrupted().exitCode });
    expect(started).toEqual(['lane:a']);
  });

  it('throws the interrupt of the check only once the entries at work have ended', async () => {
    const lane = held();
    state.check = () => Promise.reject(interrupted());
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
    await waitUntil(() => started.length > 0, 'the lane');
    await new Promise((resolve) => setImmediate(resolve));
    expect(thrown).toBeUndefined();
    lane.end();
    await expect(running).rejects.toMatchObject({ exitCode: interrupted().exitCode });
    expect(seen).toContain('end lane:a');
  });
});

describe('buildAndRun with lanes that can run from a copy of the build', () => {
  let events: string[] = [];
  let lines: string[] = [];
  /** What each entry waits for before it ends. */
  let gates: Record<string, ReturnType<typeof held>> = {};
  const removed = vi.fn(() => Promise.resolve());
  const release = vi.fn(() => {
    events.push('workspace given back');
    return Promise.resolve(true);
  });
  const copied = {
    ...workspaceOf('w1 (copy)'),
    copy: { tree: 'tree', build: 'built', workspace: { name: 'w1', engineDir: '/engine/w1' } },
  } as Workspace;

  beforeEach(() => {
    events = [];
    lines = [];
    gates = {};
    removed.mockClear();
    release.mockClear();
    state.copy = (plans) => {
      events.push(`copy for ${plans.flatMap(({ tests }) => tests.map(({ path }) => path)).join()}`);
      return Promise.resolve({ workspace: copied, remove: removed });
    };
    configureLog({ write: (text) => lines.push(text), verbose: true });
  });

  /** An entry that says where it starts and that it ended, once the test lets it. */
  const entry = (id: string, more: Partial<Declared> = {}, judge = judged('tree')): Declared => {
    const gate = held();
    gates[id] = gate;
    return {
      id,
      deep: false,
      run: async ({ workspace }) => {
        events.push(`${id} in ${workspace.name}`);
        await gate.until;
        events.push(`end ${id}`);
        return judge;
      },
      ...more,
    };
  };
  /** A lane that can run from a copy: its one test is `<name>.js`. */
  const movable = (id: string, more: Partial<Declared> = {}, judge?: Judged): Declared => {
    const declared = entry(id, more, judge);
    const path = `${id.replace(/^.*:/, '')}.js`;
    const plan = { tests: [{ path, suite: 'mochitest' }], repeat: 1, dispatches: [] };
    return {
      ...declared,
      fromCopy: () => Promise.resolve({ plan: plan as unknown as TestPlan, run: declared.run }),
    };
  };
  /** A lane that is planned beforehand as well, and stays in the workspace because `refusal`. */
  const refused = (id: string, refusal: string, more: Partial<Declared> = {}): Declared => {
    const lane = movable(id, more);
    return {
      ...lane,
      fromCopy: async (...args) => ({
        ...((await lane.fromCopy?.(...args)) as CopiedLane),
        refusal,
      }),
    };
  };
  const run = (
    entries: readonly Declared[],
    more: Partial<RunContext> & { gate?: object; release?: undefined } = {}
  ): Promise<GateEntry[]> => {
    const { gate = {}, ...context } = more;
    const where = { ...project, config: { gate } } as Project;
    return buildAndRun(
      where,
      entries,
      {
        workspace: { ...workspaceOf('w1'), project: where },
        waitMs: undefined,
        source: 'gate',
        release,
        ...context,
      },
      dir()
    );
  };
  const until = (event: string): Promise<void> =>
    waitUntil(() => events.includes(event), `"${event}" among ${events.join('; ')}`);
  /** Lets an entry end once it has started, and waits for its end. */
  const end = async (id: string): Promise<void> => {
    await waitUntil(() => events.some((event) => event.startsWith(`${id} in`)), `${id} to start`);
    gates[id]?.end();
    await until(`end ${id}`);
  };

  it('works in both places at once, keeps the quiet entries of each for a host at rest, and gives the workspace back', async () => {
    const check = held();
    const running = run(
      [
        movable('lane:a'),
        movable('lane:calm', { quiet: true }),
        entry('gtest:b'),
        entry('lane:window', { quiet: true, headed: true }),
        entry('run:smoke'),
      ],
      {
        afterCheck: async (who) => {
          events.push(`${who} asks for the check`);
          await check.until;
          return undefined;
        },
      }
    );
    await until('gtest:b in w1');
    await until('lane:a in w1 (copy)');
    expect(events[0]).toBe('copy for a.js,calm.js');
    await end('gtest:b');
    // The quiet lane of the workspace waits for the lane in the copy, and for the check.
    expect(events).not.toContain('lane:window asks for the check');
    await end('lane:a');
    await until('lane:window asks for the check');
    expect(events).not.toContain('lane:window in w1');
    check.end();
    await end('lane:window');
    await end('run:smoke');
    await end('lane:calm');
    const entries = await running;
    expect(events.filter((event) => !event.includes('asks for'))).toEqual([
      'copy for a.js,calm.js',
      ...events.filter((event) => /^(?:gtest:b|lane:a) in/.test(event)),
      'end gtest:b',
      'end lane:a',
      'lane:window in w1',
      'end lane:window',
      'run:smoke in w1',
      'end run:smoke',
      'workspace given back',
      'lane:calm in w1 (copy)',
      'end lane:calm',
    ]);
    // Reported in the order declared, whichever ended first.
    expect(entries.map(({ id, status }) => `${id} ${status}`)).toEqual([
      'build pass',
      'lane:a pass',
      'lane:calm pass',
      'gtest:b pass',
      'lane:window pass',
      'run:smoke pass',
    ]);
    expect(removed).toHaveBeenCalledOnce();
    expect(lines.join('')).toContain('Gate: from a copy of the build run lane:a, lane:calm.');
    expect(lines.join('')).toContain('Gate: lane:a runs in workspace "w1 (copy)".');
    expect(lines.join('')).toContain('Gate: workspace "w1" is free again.');
  });

  it('gives the workspace back while a lane of the copy is at work, once the check has read the engine', async () => {
    const check = held();
    const running = run([movable('lane:a'), entry('run:smoke')], {
      afterCheck: async (who) => {
        events.push(`${who} asks for the check`);
        await check.until;
        return undefined;
      },
    });
    await until('lane:a in w1 (copy)');
    await until('run:smoke asks for the check');
    check.end();
    await end('run:smoke');
    await until('workspace given back');
    expect(events).not.toContain('end lane:a');
    expect(removed).not.toHaveBeenCalled();
    await end('lane:a');
    await running;
    expect(removed).toHaveBeenCalledOnce();
  });

  it('judges the lane by the engine the gate built, and a broken copy says nothing about the commit', async () => {
    const broken = movable('lane:broken');
    const other = movable('lane:other', {}, judged('another tree'));
    const running = run([
      other,
      {
        ...broken,
        fromCopy: async (...args) => ({
          ...((await broken.fromCopy?.(...args)) as CopiedLane),
          run: () =>
            Promise.reject(
              new FireForgeError('test-copy-broken', 'The copy lacks python3.', {
                exitCode: ExitCode.INCONCLUSIVE,
              })
            ),
        }),
      },
    ]);
    await end('lane:other');
    const entries = await running;
    expect(result(entries, 'lane:other')).toMatchObject({
      status: 'fail',
      blocked: 'inconclusive',
      detail: expect.stringContaining('"w1 (copy)" was not the one the gate built') as string,
    });
    expect(result(entries, 'lane:broken')).toMatchObject({
      status: 'fail',
      blocked: 'inconclusive',
      detail: 'The copy lacks python3.',
    });
  });

  it('runs everything in the workspace when a copy is refused, not worth it or of no use', async () => {
    /** Runs the entries to their end and says where each ran. */
    const places = async (
      entries: readonly Declared[],
      more: Parameters<typeof run>[1] = {}
    ): Promise<string[]> => {
      events = [];
      for (const { id } of entries) gates[id]?.end();
      await run(entries, more);
      return events.filter((event) => !event.startsWith('end '));
    };
    expect(await places([refused('lane:a', 'it runs in a window'), entry('gtest:b')])).toEqual([
      'lane:a in w1',
      'gtest:b in w1',
    ]);
    expect(lines.join('')).toContain(
      'Gate: lane:a runs in workspace "w1" itself: it runs in a window.'
    );
    const unplanned = { fromCopy: () => Promise.reject(new Error('it selects no test')) };
    expect(await places([entry('lane:a', unplanned)])).toEqual(['lane:a in w1']);

    // A control needs the workspace afterwards, further workspaces serve the lanes, and patch mode has no release.
    const inPlace = ['lane:a in w1'];
    expect(await places([movable('lane:a'), entry('control:c')])).toEqual([
      ...inPlace,
      'control:c in w1',
    ]);
    expect(await places([movable('lane:a')], { gate: { laneWorkers: 2 } })).toEqual(inPlace);
    expect(await places([movable('lane:a')], { release: undefined })).toEqual(inPlace);

    // A feedback run has to be long enough: a file nobody measured counts five seconds, this one forty.
    const feedback = { source: 'feedback' as const };
    expect(await places([movable('lane:slow')], feedback)).toEqual(['lane:slow in w1']);
    expect(await places([movable('lane:slow'), movable('lane:b')], feedback)).toEqual([
      'copy for slow.js,b.js',
      'workspace given back',
      'lane:slow in w1 (copy)',
      'lane:b in w1 (copy)',
    ]);
    expect(await places([movable('lane:b')])).toContain('lane:b in w1 (copy)');

    state.copy = () => Promise.resolve(undefined);
    release.mockClear();
    expect(await places([movable('lane:a'), entry('run:smoke')])).toEqual([
      'lane:a in w1',
      'run:smoke in w1',
    ]);
    expect(release).not.toHaveBeenCalled();
  });

  it('runs a lane as it was planned beforehand, also when no copy is made', async () => {
    state.copy = () => Promise.resolve(undefined);
    const planned = movable('lane:a');
    const again = vi.fn(() => Promise.resolve(judged('tree')));
    const running = run([{ ...planned, run: again }]);
    await end('lane:a');
    expect(result(await running, 'lane:a')).toMatchObject({ status: 'pass' });
    expect(again).not.toHaveBeenCalled();
  });

  it('starts the lanes of the copy once a lane that stays has a browser, or has ended without one', async () => {
    let browser: (() => void) | undefined;
    const asks: Partial<Declared> = {
      run: async ({ onBrowser }) => {
        events.push('lane:stays asks');
        browser = onBrowser;
        await gates['lane:stays']?.until;
        return judged('tree');
      },
    };
    const first = run([
      movable('lane:a'),
      refused('lane:stays', 'its validator reads the engine', asks),
    ]);
    await until('lane:stays asks');
    await sleep(50);
    expect(events).not.toContain('lane:a in w1 (copy)');
    browser?.();
    await until('lane:a in w1 (copy)');
    expect(events).not.toContain('workspace given back');
    gates['lane:stays']?.end();
    await until('workspace given back');
    await end('lane:a');
    await first;

    events = [];
    const second = run([
      movable('lane:a'),
      refused('lane:stays', 'its validator reads the engine', asks),
    ]);
    await until('lane:stays asks');
    gates['lane:stays']?.end();
    await end('lane:a');
    await second;
  });

  it('does not keep the lanes of the copy waiting for a native test', async () => {
    const running = run([
      movable('lane:a'),
      entry('gtest:b'),
      refused('lane:stays', 'its validator reads the engine'),
    ]);
    await until('gtest:b in w1');
    await end('lane:a');
    expect(events).not.toContain('lane:stays in w1');
    await end('gtest:b');
    await end('lane:stays');
    await running;
  });

  it('ends without a verdict when the engine changed while it was copied', async () => {
    state.copy = () =>
      Promise.reject(
        new FireForgeError('engine-moved', 'The engine changed.', {
          exitCode: ExitCode.INCONCLUSIVE,
        })
      );
    await expect(run([movable('lane:a')])).rejects.toMatchObject({
      code: 'engine-moved',
      exitCode: ExitCode.INCONCLUSIVE,
    });
    expect(events).not.toContain('lane:a in w1');
  });

  it('ends both places on an interrupt, starts no quiet lane, removes the copy and gives nothing back early', async () => {
    const running = run([
      movable('lane:a', {
        run: async () => {
          events.push('lane:a in w1 (copy)');
          await gates['lane:a']?.until;
          throw interrupted();
        },
      }),
      movable('lane:calm', { quiet: true }),
      entry('gtest:b'),
      entry('lane:window', { quiet: true, headed: true }),
    ]);
    const failure = running.catch((error: unknown) => error);
    await until('gtest:b in w1');
    await until('lane:a in w1 (copy)');
    gates['lane:a']?.end();
    await end('gtest:b');
    expect(await failure).toMatchObject({ exitCode: interrupted().exitCode });
    expect(events.join()).not.toMatch(/lane:calm in|lane:window in|given back/);
    expect(removed).toHaveBeenCalledOnce();
  });
});
