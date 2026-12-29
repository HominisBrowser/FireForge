// SPDX-License-Identifier: EUPL-1.2
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureLog, type LogConfig } from '../kernel/log.js';
import type { Project } from '../project/project.js';
import { type Held, held, waitUntil } from '../testing/wait.js';
import { type SpareRun, withSparePool, withSpares } from './gateSpares.js';

const state = vi.hoisted(() => ({
  free: ['w2', 'w3'] as string[],
  leased: 0,
  released: [] as string[],
  /** Why no workspace is free, where the pool says so. */
  why: undefined as string | undefined,
  signals: [] as (AbortSignal | undefined)[],
  prepareGates: new Map<string, Held>(),
  preparingNow: 0,
  maxConcurrentPrepares: 0,
}));

vi.mock('../engine/staleness.js', () => ({
  buildStaleness: () => Promise.resolve({ state: 'fresh' }),
}));

vi.mock('../engine/build.js', () => ({
  ensureBuilt: () => Promise.resolve(),
}));

vi.mock('../mode/workspace.js', () => ({
  withSpareWorkspace: async (
    _project: unknown,
    options: {
      except: readonly string[];
      onPrepare?: (name: string) => void;
      signal?: AbortSignal;
    },
    body: (workspace: unknown) => Promise<unknown>
  ) => {
    const name = state.free.find((candidate) => !options.except.includes(candidate));
    if (name === undefined) return { taken: false, why: state.why };
    state.signals.push(options.signal);
    state.leased += 1;
    options.onPrepare?.(name);
    const gate = state.prepareGates.get(name);
    if (gate !== undefined) {
      state.preparingNow += 1;
      state.maxConcurrentPrepares = Math.max(state.maxConcurrentPrepares, state.preparingNow);
      await gate.until;
      state.preparingNow -= 1;
    }
    try {
      return { taken: true, result: await body({ name, engineDir: `/pool/${name}/engine` }) };
    } finally {
      state.released.push(name);
    }
  },
}));

const project = { mode: 'source', config: {} } as unknown as Project;

const baseOptions = (): SpareRun => ({
  project,
  ownWorkspace: 'w1',
  waitMs: undefined,
  hasRoom: () => Promise.resolve(true),
  reference: 'tree',
  engineTree: () => Promise.resolve('tree'),
});

let logged: string[] = [];
let previous: LogConfig = {};

beforeEach(() => {
  logged = [];
  previous = configureLog({ write: (text) => logged.push(text) });
  state.free = ['w2', 'w3'];
  state.leased = 0;
  state.released = [];
  state.why = undefined;
  state.signals = [];
  state.prepareGates = new Map();
  state.preparingNow = 0;
  state.maxConcurrentPrepares = 0;
});

afterEach(() => {
  configureLog(previous);
});

describe('gateSpares hot-join and cross-phase pool', () => {
  it('starts body immediately while preparing multiple spares in parallel and hot-joins them as they finish', async () => {
    const g2 = held();
    const g3 = held();
    const finishBody = held();
    state.prepareGates.set('w2', g2);
    state.prepareGates.set('w3', g3);

    const events: string[] = [];
    const run = withSpares(baseOptions(), 2, 'lanes', async (initial, late) => {
      events.push(`body-start:${initial.length}`);
      late.onSpare((spare) => {
        events.push(`joined:${spare.name}`);
        return Promise.resolve();
      });
      await finishBody.until;
      return 'done';
    });

    await waitUntil(
      () => events.length > 0 && state.maxConcurrentPrepares === 2,
      'the body and both preparations'
    );
    expect(events).toEqual(['body-start:0']);
    g3.end();
    await waitUntil(() => events.includes('joined:w3'), 'the spare "w3"');
    g2.end();
    await waitUntil(() => events.includes('joined:w2'), 'the spare "w2"');
    finishBody.end();
    expect(await run).toBe('done');
    expect(state.released.sort()).toEqual(['w2', 'w3']);
  });

  it('reuses held spares across phases without re-leasing and trims excess spares via trimTo', async () => {
    const g2 = held();
    const g3 = held();
    state.prepareGates.set('w2', g2);
    state.prepareGates.set('w3', g3);
    const phase1Done = held();
    const seenPhase1: string[] = [];
    let seenPhase2Initial: string[] = [];

    const run = withSparePool(baseOptions(), 2, 'lanes', async (pool) => {
      await pool.use(2, 'lanes', async (initial, late) => {
        seenPhase1.push(...initial.map((w) => w.name));
        late.onSpare((spare) => {
          seenPhase1.push(spare.name);
          return Promise.resolve();
        });
        await phase1Done.until;
      });
      await pool.trimTo(1);
      await pool.use(1, 'controls', (initial) => {
        seenPhase2Initial = initial.map((w) => w.name);
        return Promise.resolve();
      });
    });

    g2.end();
    g3.end();
    await waitUntil(() => seenPhase1.length >= 2, 'both spares');
    expect(seenPhase1.sort()).toEqual(['w2', 'w3']);
    phase1Done.end();
    await run;

    // Only 2 total leases occurred across both phases; w3 was trimmed and w2 was handed straight to phase 2.
    expect(state.leased).toBe(2);
    expect(seenPhase2Initial).toHaveLength(1);
    expect(state.released).toHaveLength(2);
  });

  it('keeps late.waiting true while one spare is preparing even after a second slot exhausts the pool', async () => {
    state.free = ['w2'];
    const g2 = held();
    const finishBody = held();
    state.prepareGates.set('w2', g2);
    let waitingAtStart = false;
    const joined: string[] = [];

    const run = withSpares(baseOptions(), 2, 'controls', async (_initial, late) => {
      // Wait a microtask so the second slot has returned `{ taken: false }` and marked the pool exhausted.
      await Promise.resolve();
      await Promise.resolve();
      waitingAtStart = late.waiting;
      late.onSpare((spare) => {
        joined.push(spare.name);
        return Promise.resolve();
      });
      await finishBody.until;
    });

    await waitUntil(() => waitingAtStart, 'the start of the body');
    g2.end();
    await waitUntil(() => joined.length > 0, 'the spare');
    expect(joined).toEqual(['w2']);
    finishBody.end();
    await run;
  });

  it('says what is missing and stops waiting once the last spare on its way has joined', async () => {
    state.free = ['w2'];
    state.why = 'the others are held';
    const g2 = held();
    const finishBody = held();
    state.prepareGates.set('w2', g2);
    const joined: string[] = [];
    let waiting = (): boolean => false;
    const run = withSpares(baseOptions(), 2, 'controls', async (_initial, late) => {
      waiting = () => late.waiting;
      late.onSpare((spare) => {
        joined.push(spare.name);
        return Promise.resolve();
      });
      await finishBody.until;
    });
    await waitUntil(() => waiting(), 'the start of the body');
    g2.end();
    await waitUntil(() => joined.length > 0, 'the spare');
    expect(waiting()).toBe(false);
    expect(logged.join('')).toContain(
      'the controls run in 2 of the 3 workspaces they could run in (gate.controlWorkers). the others are held.'
    );
    finishBody.end();
    await run;
  });

  it('gives up the spares on their way when none is kept, and goes on once they are free', async () => {
    const g2 = held();
    state.free = ['w2'];
    state.prepareGates.set('w2', g2);
    const looked: string[] = [];
    await withSparePool(
      {
        ...baseOptions(),
        hasRoom: ({ name }) => {
          looked.push(name);
          return Promise.resolve(true);
        },
      },
      1,
      'lanes',
      async (pool) => {
        await pool.use(1, 'lanes', () => Promise.resolve());
        const trimmed = pool.trimTo(0);
        expect(state.signals.every((signal) => signal?.aborted)).toBe(true);
        g2.end();
        await trimmed;
        expect(state.released).toEqual(['w2']);
      }
    );
    expect(looked).toEqual([]);
  });
});
