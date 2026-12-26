// SPDX-License-Identifier: EUPL-1.2
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { GateConfig, GateLane } from '../config/schema/gate.js';
import type { Workspace } from '../engine/workspace.js';
import { ensureDir, exists } from '../kernel/fs.js';
import { inTurns } from '../kernel/turns.js';
import type { Project } from '../project/project.js';
import type { TestPlan } from '../test/plan.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import {
  type CopiedLane,
  type Declared,
  declaredEntries,
  laneBrowsers,
  type RunContext,
} from './gateEntries.js';
import type { GateEntry } from './record.js';

const state = vi.hoisted(() => ({
  exclusive: false,
  /** What the run of the tests did, in order. */
  events: [] as string[],
  validating: undefined as (<T>(body: () => Promise<T>) => Promise<T>) | undefined,
  /** The environment the native tests were started with. */
  gtestEnv: undefined as Record<string, string> | undefined,
  /** The control runs that were recorded. */
  recorded: [] as string[],
  /** The plan the last control ran. */
  controlPlan: undefined as TestPlan | undefined,
  /** Why the run of the tests was red; a pass when undefined. */
  reason: undefined as string | undefined,
  /** Sequence of reasons for consecutive runTests calls (overrides `reason` when non-empty). */
  reasons: [] as (string | undefined)[],
  /** Sequence of scene comparison results for consecutive compareLaneScenes calls. */
  scenes: [] as (GateEntry['scenes'] | undefined)[],
  /** Count of writeResults calls. */
  resultsWritten: 0,
  /** The engines tests were planned in, and the plans that were run. */
  planned: [] as unknown[],
  ran: [] as { chunks?: { index: number }[] }[],
  /** Why no test runs from a copy, when none does. */
  refusal: undefined as string | undefined,
}));

vi.mock('../kernel/process/spawn.js', async (original) => ({
  ...(await original<typeof import('../kernel/process/spawn.js')>()),
  run: (program: string, args: string[], options: { env: Record<string, string> }) => {
    state.events.push(`${program} ${args.join(' ')} OUT=${options.env['OUT'] ?? ''}`);
    return Promise.resolve({ exitCode: 3 });
  },
}));

vi.mock('../test/plan.js', async (original) => ({
  ...(await original<typeof import('../test/plan.js')>()),
  planTests: (engine: unknown, request: { browsers?: number }) => {
    state.planned.push(engine);
    const chunk = { tests: [], dispatches: [] };
    return Promise.resolve({
      ...request,
      tests: [{ path: 'a.js' }],
      headed: false,
      repeat: 1,
      dispatches: [],
      ...((request.browsers ?? 1) < 2
        ? {}
        : { chunks: [1, 2].map((index) => ({ ...chunk, index })) }),
    });
  },
}));

vi.mock('../test/testCopy.js', async (original) => ({
  ...(await original<typeof import('../test/testCopy.js')>()),
  copyRefusal: () => Promise.resolve(state.refusal),
}));

vi.mock('../test/durations.js', async (original) => ({
  ...(await original<typeof import('../test/durations.js')>()),
  readTestDurations: () => Promise.resolve(new Map()),
}));

vi.mock('../test/run.js', async (original) => ({
  ...(await original<typeof import('../test/run.js')>()),
  buildIdentity: () => Promise.resolve('built'),
  holdsPortsExclusively: () => Promise.resolve(state.exclusive),
  runTests: (
    _workspace: unknown,
    plan: { chunks?: { index: number }[] },
    options: { validating?: typeof state.validating }
  ) => {
    state.ran.push(plan);
    state.validating = options.validating;
    state.events.push('tests');
    const reason = state.reasons.length > 0 ? state.reasons.shift() : state.reason;
    return Promise.resolve({
      pass: reason === undefined,
      ...(reason === undefined ? {} : { reason }),
      tree: 'engine-tree',
      dispatches: [],
    });
  },
}));

vi.mock('../test/gtest.js', async (original) => ({
  ...(await original<typeof import('../test/gtest.js')>()),
  runGtest: (_workspace: unknown, options: { env?: Record<string, string> }) => {
    state.gtestEnv = options.env;
    return Promise.resolve({ pass: true, tree: 'engine-tree', runs: [] });
  },
  gtestReport: () => ({ document: {} }),
  runGtestControl: () => {
    state.events.push('gtest-control');
    return Promise.resolve({ outcome: 'caught', engine: 'engine-tree' });
  },
  gtestControlReport: () => ({ document: {} }),
}));

vi.mock('../test/control.js', async (original) => ({
  ...(await original<typeof import('../test/control.js')>()),
  runControl: (_workspace: unknown, plan: TestPlan) => {
    state.controlPlan = plan;
    return Promise.resolve({ outcome: 'caught', engine: 'engine-tree' });
  },
  greenDispatches: () => [{ suite: 'mochitest', paths: ['a.js'], restart: false }],
}));

vi.mock('../test/controlRecord.js', async (original) => ({
  ...(await original<typeof import('../test/controlRecord.js')>()),
  recordControlRun: (_project: unknown, run: { id: string }) => {
    state.recorded.push(run.id);
    return Promise.resolve(undefined);
  },
}));

vi.mock('../test/verdict.js', async (original) => ({
  ...(await original<typeof import('../test/verdict.js')>()),
  controlReport: () => ({ document: {} }),
  runReport: () => ({ document: {} }),
  writeResults: () => {
    state.resultsWritten += 1;
    return Promise.resolve();
  },
}));

vi.mock('./gateScenes.js', async (original) => ({
  ...(await original<typeof import('./gateScenes.js')>()),
  compareLaneScenes: () => Promise.resolve(state.scenes.shift()),
  compareRedLaneScenes: () => Promise.resolve(),
}));

const dir = useTempDir();

const project = {
  root: '/project',
  host: { locks: '/locks' },
  config: { test: {}, gate: { lanes: [{ id: 'a', files: ['a.js'], deep: false }] } },
} as unknown as Project;

const turns = { validator: inTurns(), ports: inTurns(), reruns: { left: 0 } };

const run = (from: Project = project): Promise<unknown> => {
  const [lane] = declaredEntries(from);
  const context = {
    workspace: { engineDir: '/engine', project: from } as unknown as Workspace,
    waitMs: undefined,
    session: undefined,
    source: 'feedback',
    turns: {
      ...turns,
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
  state.reasons = [];
  state.scenes = [];
  state.resultsWritten = 0;
  state.planned = [];
  state.ran = [];
  state.refusal = undefined;
});

describe('laneBrowsers', () => {
  const gate = (browsers?: number): GateConfig => ({ browsers }) as unknown as GateConfig;
  const lane = (keys: Record<string, unknown> = {}): GateLane =>
    ({ id: 'a', files: ['a.js'], headed: false, quiet: false, ...keys }) as unknown as GateLane;

  it('gives a lane one browser unless the gate allows more, and then the gate`s number or its own lower one', () => {
    expect(laneBrowsers(undefined, lane())).toBe(1);
    expect(laneBrowsers(gate(), lane({ browsers: 4 }))).toBe(1);
    expect(laneBrowsers(gate(4), lane())).toBe(4);
    expect(laneBrowsers(gate(4), lane({ browsers: 2 }))).toBe(2);
    expect(laneBrowsers(gate(4), lane({ browsers: 1 }))).toBe(1);
    expect(laneBrowsers(gate(2), lane({ browsers: 6 }))).toBe(2);
  });

  it('keeps a lane whose output is judged in one browser unless the lane itself asks for more', () => {
    const validate = { command: ['node', 'tools/validate.mjs', '{artifacts}'] };
    expect(laneBrowsers(gate(4), lane({ validate }))).toBe(1);
    expect(laneBrowsers(gate(4), lane({ scenes: { dir: '{lane}/captures' } }))).toBe(1);
    expect(laneBrowsers(gate(4), lane({ validate, browsers: 3 }))).toBe(3);
  });

  it('gives no number to a headed lane or a default quiet lane, while honoring explicit browsers on headless quiet and multi-workspace lanes', () => {
    expect(laneBrowsers(gate(4), lane({ headed: true }))).toBeUndefined();
    expect(laneBrowsers(gate(4), lane({ headed: true, browsers: 2 }))).toBeUndefined();
    expect(laneBrowsers(gate(4), lane({ quiet: true }))).toBeUndefined();
    expect(laneBrowsers(gate(4), lane({ quiet: true, browsers: 1 }))).toBe(1);
    expect(laneBrowsers(gate(4), lane({ quiet: true, browsers: 2 }))).toBe(2);
    expect(laneBrowsers(gate(4), lane({ browsers: 8 }), 1)).toBe(4);
    expect(laneBrowsers(gate(4), lane({ browsers: 8 }), 2)).toBe(8);
    expect(laneBrowsers(gate(4), lane({ browsers: 8 }), 3)).toBe(8);
    const declared = declaredEntries({
      config: {
        gate: {
          browsers: 4,
          lanes: [lane(), lane({ id: 'q', quiet: true })],
          gtest: [{ id: 'native', filters: ['Suite.*'], deep: false }],
        },
      },
    } as unknown as Project);
    // Only the lane that can share its workspace says how many browsers it takes of it.
    expect(declared.map((entry) => [entry.id, typeof entry.browsers])).toEqual([
      ['lane:a', 'function'],
      ['lane:q', 'undefined'],
      ['gtest:native', 'undefined'],
    ]);
  });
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
        test: {},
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

describe('a lane that runs from a test copy', () => {
  /** The lane `declared` makes, as the gate declares it, with up to four browsers in a workspace. */
  const declaredLane = (declared: Record<string, unknown>, root = project.root): Declared => {
    const gate = { browsers: 4, lanes: [{ id: 'a', files: ['a.js'], deep: false, ...declared }] };
    const [entry] = declaredEntries({
      ...project,
      root,
      config: { test: {}, gate },
    } as unknown as Project);
    if (entry === undefined) throw new Error('no lane');
    return entry;
  };
  const workspace = { name: 'w1', engineDir: '/engine', project } as unknown as Workspace;
  const artifacts = (): string => join(dir(), 'lane-a');
  const plan = async (entry: Declared): Promise<CopiedLane> => {
    const made = await entry.fromCopy?.(workspace, artifacts());
    if (made === undefined) throw new Error('no lane');
    return made;
  };

  it('stays in the workspace when its validator may judge something else than its output', async () => {
    const validate = (...words: string[]): Record<string, unknown> => ({
      validate: { command: ['node', 'tools/judge.mjs', ...words] },
    });
    for (const words of [['{artifacts}/upload'], ['--in', '{lane}/captures']]) {
      const made = await plan(declaredLane(validate(...words)));
      expect(made.plan.validate?.command).toContain('node');
      expect(made.refusal).toBeUndefined();
    }
    const refusal = async (declared: Record<string, unknown>): Promise<string | undefined> =>
      (await plan(declaredLane(declared))).refusal;
    expect(await refusal(validate('--all'))).toContain('names no output of the lane');
    expect(await refusal({})).toBeUndefined();
    state.refusal = 'only macOS has test copies';
    expect(await refusal({})).toBe(state.refusal);
  });

  it('stays in the workspace when a script of its validator reads the engine', async () => {
    await writeTree(dir(), {
      'tools/judge.mjs': 'readdirSync(process.env.FIREFORGE_ENGINE);\n',
      'tools/count.mjs': 'readdirSync(process.argv[2]);\n',
    });
    const refusal = async (script: string): Promise<string | undefined> => {
      const command = ['node', script, '{artifacts}'];
      return (await plan(declaredLane({ validate: { command } }, dir()))).refusal;
    };
    expect(await refusal('tools/judge.mjs')).toBe('its validator tools/judge.mjs reads the engine');
    expect(await refusal('tools/count.mjs')).toBeUndefined();
  });

  it('runs the plan made in the workspace, and leaves its green to the workspace of the build', async () => {
    const made = await plan(declaredLane({ browsers: 2, shuffle: true }));
    expect(state.planned).toEqual(['/engine']);
    // The gate clears the directory right before the lane runs.
    await rm(artifacts(), { recursive: true });
    const copied = {
      ...workspace,
      name: 'w1 (copy)',
      engineDir: '/copies/1/engine',
      copy: {
        tree: 'engine-tree',
        build: 'built',
        workspace: { name: 'w1', engineDir: '/engine' },
      },
    };
    const judged = await made.run(
      { workspace: copied, waitMs: undefined, session: undefined, source: 'gate', turns },
      artifacts()
    );
    expect(judged).toMatchObject({
      pass: true,
      tree: 'engine-tree',
      detail: expect.stringContaining(`shuffle=${made.plan.shuffle}`) as string,
    });
    expect(state.planned).toEqual(['/engine']);
    expect(state.ran).toEqual([made.plan]);
    expect(await exists(join(artifacts(), 'chunk-2'))).toBe(true);
    const greens = JSON.parse(await readFile(join(artifacts(), 'green.json'), 'utf8')) as unknown;
    expect(greens).toEqual([
      expect.objectContaining({ engineDir: '/engine', tree: 'engine-tree', build: 'built' }),
    ]);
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

  it('is planned beforehand only when how its lane runs a test names no output directory', async () => {
    const runs = async (env: Record<string, string>): Promise<{ early: boolean; env: unknown }> => {
      const gate = {
        lanes: [{ id: 'l', files: ['a.js'], env }],
        controls: [{ id: 'c', diff: 'c.diff', test: 'a.js', lane: 'l', assertions: ['x'] }],
      };
      const entry = declaredEntries({ ...controlled, config: { gate, test: {} } } as Project).find(
        (candidate) => candidate.id === 'control:c'
      );
      const workspace = { engineDir: '/engine', name: 'w1' } as unknown as Workspace;
      await entry?.run({ workspace, source: 'gate' } as RunContext, '/artifacts');
      return { early: entry?.plan !== undefined, env: state.controlPlan?.env };
    };
    expect(await runs({ MODE: 'x' })).toEqual({ early: true, env: { MODE: 'x' } });
    for (const named of ['{artifacts}', '{lane}']) {
      expect(await runs({ OUT: `${named}/captures` })).toEqual({
        early: false,
        env: { OUT: '/artifacts/captures' },
      });
    }
  });

  it('parks a gtest control on session.engineTurn and clears cached build state after mutating the engine', async () => {
    const gtestControlled = {
      ...project,
      paths: { furnace: '/project/furnace.json' },
      config: {
        gate: { controls: [{ id: 'gc', diff: 'c.diff', gtest: 'Suite.*', assertions: ['x'] }] },
      },
    } as unknown as Project;
    const entry = declaredEntries(gtestControlled).find((c) => c.id === 'control:gc');
    const session = {
      engineTree: 'engine-tree',
      buildFreshFor: 'engine-tree',
      buildIdentity: 'built-1',
      green: new Map(),
      engineTurn: async <T>(body: () => Promise<T>): Promise<T> => {
        state.events.push('engine-turn');
        return body();
      },
    };
    const res = await entry?.run(
      {
        workspace: { engineDir: '/engine', name: 'w1' } as unknown as Workspace,
        session,
        source: 'gate',
      } as RunContext,
      '/artifacts'
    );
    expect(res).toMatchObject({ pass: true, control: 'caught' });
    expect(state.events).toEqual(['engine-turn', 'gtest-control']);
    expect(session.buildFreshFor).toBeUndefined();
    expect(session.buildIdentity).toBeUndefined();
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

describe('scenes.recheckChanged', () => {
  const counts = (changed: number): NonNullable<GateEntry['scenes']>['counts'] => ({
    before: 4,
    after: 4,
    same: 4 - changed,
    small: 0,
    changed,
    resized: 0,
    added: 0,
    removed: 0,
    renamed: 0,
    volatile: 0,
  });

  const makeSceneProject = (
    scenesDir: string,
    withValidate = false,
    recheckChangedMax?: number
  ): Project =>
    ({
      ...project,
      config: {
        test: {},
        gate: {
          lanes: [
            {
              id: 'a',
              files: ['a.js'],
              deep: false,
              scenes: {
                dir: scenesDir,
                recheckChanged: true,
                ...(recheckChangedMax === undefined ? {} : { recheckChangedMax }),
              },
              ...(withValidate
                ? { validate: { command: ['node', 'judge.mjs', '{artifacts}'] } }
                : {}),
            },
          ],
        },
      },
    }) as unknown as Project;

  const runScene = (from: Project, artifacts: string): Promise<unknown> => {
    const [entry] = declaredEntries(from);
    const context = {
      workspace: { engineDir: '/engine', project: from } as unknown as Workspace,
      waitMs: undefined,
      session: undefined,
      source: 'feedback',
      turns,
    } satisfies RunContext;
    return entry?.run(context, artifacts) ?? Promise.resolve();
  };

  it('moves the first capture dir to recheck-first, reruns once, and rewrites results.json', async () => {
    const artifacts = join(dir(), 'lane-a');
    const captures = join(artifacts, 'captures');
    await ensureDir(captures);
    await writeFile(join(captures, 'manifest.jsonl'), '{"name":"s1"}\n');
    state.scenes = [
      { differing: 1, counts: counts(1) },
      { differing: 0, counts: counts(0) },
    ];
    const judged = await runScene(makeSceneProject('{artifacts}/captures'), artifacts);
    expect(judged).toMatchObject({ pass: true, scenes: { differing: 0 } });
    expect(state.events).toEqual(['tests', 'tests']);
    expect(state.resultsWritten).toBe(2);
    expect(await readFile(join(artifacts, 'recheck-first', 'manifest.jsonl'), 'utf8')).toBe(
      '{"name":"s1"}\n'
    );
    expect(await exists(captures)).toBe(true);
  });

  it('moves aside to a sibling directory when scenes.dir is {artifacts}, and validates a red retry', async () => {
    const artifacts = join(dir(), 'lane-a');
    await ensureDir(artifacts);
    await writeFile(join(artifacts, 'manifest.jsonl'), '{"name":"s1"}\n');
    state.reasons = [undefined, 'test-failures'];
    state.scenes = [{ differing: 1, counts: counts(1) }];
    const judged = await runScene(makeSceneProject('{artifacts}', true), artifacts);
    expect(judged).toMatchObject({
      pass: false,
      detail: '1 test file(s), reason=test-failures; its validator exited 3',
    });
    expect(state.events).toEqual(['tests', 'tests', `node judge.mjs ${artifacts} OUT=`]);
    expect(state.resultsWritten).toBe(2);
    expect(await readFile(join(dir(), 'lane-a-recheck-first', 'manifest.jsonl'), 'utf8')).toBe(
      '{"name":"s1"}\n'
    );
  });

  it('skips recheck when changed scenes exceed the default cap of 15 and reruns when recheckChangedMax is 0', async () => {
    const many = { ...counts(16), before: 20, after: 20, same: 4 };
    const artifacts = join(dir(), 'lane-capped');
    await ensureDir(join(artifacts, 'captures'));
    state.scenes = [{ differing: 16, counts: many }];
    const skipped = await runScene(makeSceneProject('{artifacts}/captures'), artifacts);
    expect(skipped).toMatchObject({ pass: true, scenes: { differing: 16 } });
    expect(state.events).toEqual(['tests']);

    // recheckChangedMax: 0 means unlimited, so even 16 changed scenes trigger a recheck.
    state.events = [];
    const unlimitedArtifacts = join(dir(), 'lane-unlimited');
    await ensureDir(join(unlimitedArtifacts, 'captures'));
    state.scenes = [
      { differing: 16, counts: many },
      { differing: 0, counts: counts(0) },
    ];
    const rerun = await runScene(
      makeSceneProject('{artifacts}/captures', false, 0),
      unlimitedArtifacts
    );
    expect(rerun).toMatchObject({ pass: true, scenes: { differing: 0 } });
    expect(state.events).toEqual(['tests', 'tests']);
  });
});
