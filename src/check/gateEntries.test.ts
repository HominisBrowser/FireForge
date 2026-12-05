// SPDX-License-Identifier: EUPL-1.2
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Workspace } from '../engine/index.js';
import { inTurns } from '../kernel/turns.js';
import type { Project } from '../project/index.js';
import { declaredEntries, type RunContext } from './gateEntries.js';

const state = vi.hoisted(() => ({
  exclusive: false,
  /** What the run of the tests did, in order. */
  events: [] as string[],
  validating: undefined as (<T>(body: () => Promise<T>) => Promise<T>) | undefined,
  /** The environment the native tests were started with. */
  gtestEnv: undefined as Record<string, string> | undefined,
  /** The control runs that were recorded. */
  recorded: [] as string[],
  /** Why the run of the tests was red; a pass when undefined. */
  reason: undefined as string | undefined,
}));

vi.mock('../kernel/process/index.js', async (original) => ({
  ...(await original<typeof import('../kernel/process/index.js')>()),
  run: (program: string, args: string[], options: { env: Record<string, string> }) => {
    state.events.push(`${program} ${args.join(' ')} OUT=${options.env['OUT'] ?? ''}`);
    return Promise.resolve({ exitCode: 3 });
  },
}));

vi.mock('../test/index.js', async (original) => ({
  ...(await original<typeof import('../test/index.js')>()),
  planTests: (_engine: unknown, request: object) =>
    Promise.resolve({
      ...request,
      tests: [{ path: 'a.js' }],
      headed: false,
      repeat: 1,
      dispatches: [],
    }),
  buildIdentity: () => Promise.resolve('built'),
  holdsPortsExclusively: () => Promise.resolve(state.exclusive),
  runTests: (
    _workspace: unknown,
    _plan: unknown,
    options: { validating?: typeof state.validating }
  ) => {
    state.validating = options.validating;
    state.events.push('tests');
    return Promise.resolve({
      pass: state.reason === undefined,
      ...(state.reason === undefined ? {} : { reason: state.reason }),
      tree: 'engine-tree',
      dispatches: [],
    });
  },
  runGtest: (_workspace: unknown, options: { env?: Record<string, string> }) => {
    state.gtestEnv = options.env;
    return Promise.resolve({ pass: true, tree: 'engine-tree', runs: [] });
  },
  runControl: () => Promise.resolve({ outcome: 'caught', engine: 'engine-tree' }),
  recordControlRun: (_project: unknown, run: { id: string }) => {
    state.recorded.push(run.id);
    return Promise.resolve(undefined);
  },
  controlReport: () => ({ document: {} }),
  gtestReport: () => ({ document: {} }),
  runReport: () => ({ document: {} }),
  writeResults: () => Promise.resolve(),
  greenDispatches: () => [],
}));

const project = {
  root: '/project',
  host: { locks: '/locks' },
  config: { gate: { lanes: [{ id: 'a', files: ['a.js'], deep: false }] } },
} as unknown as Project;

const turns = { validator: inTurns(), ports: inTurns() };

const run = (from: Project = project): Promise<unknown> => {
  const [lane] = declaredEntries(from);
  const context = {
    workspace: { engineDir: '/engine', project: from } as unknown as Workspace,
    waitMs: undefined,
    session: undefined,
    source: 'feedback',
    turns: {
      validator: turns.validator,
      ports: <T>(body: () => Promise<T>): Promise<T> => {
        state.events.push('ports turn');
        return turns.ports(body);
      },
    },
  } satisfies RunContext;
  return lane?.run(context, '/artifacts') ?? Promise.resolve();
};

beforeEach(() => {
  state.exclusive = false;
  state.events = [];
  state.validating = undefined;
  state.reason = undefined;
});

describe('a declared lane', () => {
  it("takes the gate's turn for the ports when its tests hold them exclusively, and none otherwise", async () => {
    state.exclusive = true;
    await run();
    expect(state.events).toEqual(['ports turn', 'tests']);
    state.events = [];
    state.exclusive = false;
    await run();
    expect(state.events).toEqual(['tests']);
  });

  it("runs its validator in the gate's turn, and gives back the engine tree its run recorded", async () => {
    const judged = await run();
    expect(state.validating).toBe(turns.validator);
    expect(judged).toMatchObject({ pass: true, tree: 'engine-tree' });
  });

  it('runs its validator after tests that ran to their end and were red, and stays red with both named', async () => {
    const validated = {
      ...project,
      config: {
        gate: {
          lanes: [
            {
              id: 'a',
              files: ['a.js'],
              env: { OUT: '{artifacts}/out' },
              validate: { command: ['node', 'judge.mjs', '{artifacts}'] },
            },
          ],
        },
      },
    } as unknown as Project;
    state.reason = 'test-failures';
    expect(await run(validated)).toMatchObject({
      pass: false,
      detail: '1 test file(s), reason=test-failures; its validator exited 3',
    });
    expect(state.events).toEqual(['tests', 'node judge.mjs /artifacts OUT=/artifacts/out']);
    // A harness that did not run its tests to their end left nothing to judge.
    state.events = [];
    state.reason = 'crash';
    expect(await run(validated)).toMatchObject({
      pass: false,
      detail: '1 test file(s), reason=crash',
    });
    expect(state.events).toEqual(['tests']);
  });
});

describe('a declared control', () => {
  const controlled = {
    ...project,
    paths: { furnace: '/project/furnace.json' },
    config: { gate: { controls: [{ id: 'c', diff: 'c.diff', test: 'a.js', assertions: ['x'] }] } },
  } as unknown as Project;
  const runIn = (reference: string | undefined): Promise<unknown> => {
    const entry = declaredEntries(controlled).find((candidate) => candidate.id === 'control:c');
    const workspace = { engineDir: '/engine', name: 'w2' } as unknown as Workspace;
    return (
      entry?.run({ workspace, source: 'gate', reference } as RunContext, '/artifacts') ??
      Promise.resolve()
    );
  };

  it("records a run in a spare only when it ran against the gate's own engine tree", async () => {
    state.recorded = [];
    expect(await runIn('another-tree')).toMatchObject({ pass: false, blocked: 'inconclusive' });
    expect(state.recorded).toEqual([]);
    expect(await runIn('engine-tree')).toMatchObject({ pass: true, control: 'caught' });
    expect(await runIn(undefined)).toMatchObject({ pass: true });
    expect(state.recorded).toEqual(['c', 'c']);
  });
});

describe('a declared native test entry', () => {
  it('expands the artifacts directory in its environment as a lane does', async () => {
    const gtestProject = {
      ...project,
      config: {
        gate: { gtest: [{ id: 'g', filters: ['A.*'], env: { OUT: '{artifacts}/capture.json' } }] },
      },
    } as unknown as Project;
    const entry = declaredEntries(gtestProject).find((candidate) => candidate.id === 'gtest:g');
    await entry?.run(
      { workspace: { engineDir: '/engine' } as unknown as Workspace } as RunContext,
      '/artifacts'
    );
    expect(state.gtestEnv).toEqual({ OUT: '/artifacts/capture.json' });
  });
});
