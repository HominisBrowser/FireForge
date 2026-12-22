// SPDX-License-Identifier: EUPL-1.2
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { GateConfig, GateLane } from '../config/schema/gate.js';
import type { Workspace } from '../engine/workspace.js';
import { ensureDir, exists } from '../kernel/fs.js';
import { inTurns } from '../kernel/turns.js';
import type { Project } from '../project/project.js';
import { useTempDir } from '../testing/temp.js';
import { declaredEntries, laneBrowsers, type RunContext } from './gateEntries.js';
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
  /** Why the run of the tests was red; a pass when undefined. */
  reason: undefined as string | undefined,
  /** Sequence of reasons for consecutive runTests calls (overrides `reason` when non-empty). */
  reasons: [] as (string | undefined)[],
  /** Sequence of scene comparison results for consecutive compareLaneScenes calls. */
  scenes: [] as (GateEntry['scenes'] | undefined)[],
  /** Count of writeResults calls. */
  resultsWritten: 0,
  /** Dispatches returned by runTests when non-empty. */
  dispatches: [] as unknown[],
  /** Sampled host load override for high-load flake rerun tests. */
  load: undefined as { load: number; cpus: number } | undefined,
  /** Affected test paths returned by affectedTests. */
  affected: [] as string[],
  /** How consecutive validator runs end; each exits 3 and prints nothing when empty. */
  validators: [] as { exitCode: number; line?: string }[],
  /** Resolved ref map for resolveRevision (ref -> commit). */
  refs: new Map<string, string>(),
  /** Merge-base override returned by mergeBase. */
  mergeBaseCommit: undefined as string | undefined,
}));

vi.mock('../git/repo.js', async (original) => ({
  ...(await original<typeof import('../git/repo.js')>()),
  resolveRevision: (_root: string, ref: string) => Promise.resolve(state.refs.get(ref)),
  mergeBase: () => Promise.resolve(state.mergeBaseCommit),
}));

vi.mock('../kernel/process/spawn.js', async (original) => ({
  ...(await original<typeof import('../kernel/process/spawn.js')>()),
  run: (
    program: string,
    args: string[],
    options: { env: Record<string, string>; onLine?: (line: string) => void }
  ) => {
    state.events.push(`${program} ${args.join(' ')} OUT=${options.env['OUT'] ?? ''}`);
    const { exitCode, line } = state.validators.shift() ?? { exitCode: 3 };
    if (line !== undefined) options.onLine?.(line);
    return Promise.resolve({ exitCode });
  },
}));

vi.mock('../test/plan.js', async (original) => ({
  ...(await original<typeof import('../test/plan.js')>()),
  planTests: (_engine: unknown, request: object) =>
    Promise.resolve({
      ...request,
      tests: [{ path: 'a.js' }],
      headed: false,
      repeat: 1,
      dispatches: [],
    }),
}));

vi.mock('../test/run.js', async (original) => ({
  ...(await original<typeof import('../test/run.js')>()),
  buildIdentity: () => Promise.resolve('built'),
  holdsPortsExclusively: () => Promise.resolve(state.exclusive),
  runTests: (
    _workspace: unknown,
    _plan: unknown,
    options: { validating?: typeof state.validating }
  ) => {
    state.validating = options.validating;
    state.events.push('tests');
    const reason = state.reasons.length > 0 ? state.reasons.shift() : state.reason;
    return Promise.resolve({
      pass: reason === undefined,
      ...(reason === undefined ? {} : { reason }),
      tree: 'engine-tree',
      dispatches: state.dispatches,
    });
  },
}));

vi.mock('./hostLoad.js', async (original) => ({
  ...(await original<typeof import('./hostLoad.js')>()),
  sampleLoad: () => state.load,
}));

vi.mock('./affected.js', async (original) => ({
  ...(await original<typeof import('./affected.js')>()),
  affectedTests: () => Promise.resolve({ tests: state.affected.map((path) => ({ path })) }),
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
  runControl: () => Promise.resolve({ outcome: 'caught', engine: 'engine-tree' }),
  greenDispatches: () => [],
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
  state.reasons = [];
  state.scenes = [];
  state.resultsWritten = 0;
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

describe('high-load isolated flake recovery', () => {
  beforeEach(() => {
    state.events = [];
    state.reasons = [];
    state.reason = undefined;
    state.dispatches = [];
    state.load = undefined;
    state.affected = [];
  });

  const makeLaneProject = (hostRoot: string, flakeRerunOnLoad?: boolean): Project =>
    ({
      root: '/project',
      host: { root: hostRoot, locks: '/locks' },
      config: {
        test: {},
        gate: {
          ...(flakeRerunOnLoad === undefined ? {} : { flakeRerunOnLoad }),
          lanes: [{ id: 'a', files: ['a.js'], deep: false }],
        },
      },
    }) as unknown as Project;

  const failedDispatch = (test: string): unknown => ({
    verdict: { kind: 'test-failures' },
    files: [{ test, planned: true, unexpected: true, failures: [] }],
  });

  const runFullLane = (from: Project, artifacts: string): Promise<unknown> => {
    const [entry] = declaredEntries(from);
    const context = {
      workspace: { engineDir: '/engine', project: from } as unknown as Workspace,
      waitMs: undefined,
      session: undefined,
      source: 'gate',
      head: { commit: 'c'.repeat(40), tree: 't'.repeat(40) },
      turns,
      peakLoad: () => (state.load === undefined ? undefined : { load: state.load.load, at: 10 }),
    } satisfies RunContext;
    return entry?.run(context, artifacts) ?? Promise.resolve();
  };

  it('recovers an untouched failing file that passes in isolation when host load exceeds 2x CPUs and logs flakes.jsonl', async () => {
    const hostRoot = join(dir(), 'host');
    const artifacts = join(dir(), 'lane-flake');
    await ensureDir(hostRoot);
    await ensureDir(artifacts);
    state.refs = new Map([['refs/fireforge/verified', 'a'.repeat(40)]]);
    state.mergeBaseCommit = 'a'.repeat(40);
    state.load = { load: 24, cpus: 8 };
    state.affected = ['browser/other.js'];
    state.dispatches = [failedDispatch('browser/untouched_flake.js')];
    state.reasons = ['test-failures', undefined];

    const judged = await runFullLane(makeLaneProject(hostRoot), artifacts);
    expect(judged).toMatchObject({
      pass: true,
      flaky: ['browser/untouched_flake.js'],
    });
    expect(state.events).toEqual(['tests', 'tests']);
    const log = await readFile(join(hostRoot, 'flakes.jsonl'), 'utf8');
    expect(JSON.parse(log.trim())).toMatchObject({
      lane: 'lane:a',
      test: 'browser/untouched_flake.js',
      cpus: 8,
    });
  });

  it.each([
    ['accepted', { exitCode: 0 }],
    ['found something else', { exitCode: 1, line: 'red a.png is missing' }],
  ])(
    'names what the validator found after the isolated rerun, when it first %s',
    async (_, first) => {
      const hostRoot = join(dir(), 'host');
      const artifacts = join(dir(), 'lane-flake');
      await ensureDir(hostRoot);
      await ensureDir(artifacts);
      state.refs = new Map([['refs/fireforge/verified', 'a'.repeat(40)]]);
      state.mergeBaseCommit = 'a'.repeat(40);
      state.load = { load: 24, cpus: 8 };
      state.dispatches = [failedDispatch('browser/untouched_flake.js')];
      state.reasons = ['test-failures', undefined];
      state.validators = [first, { exitCode: 2, line: 'red a.png is blank' }];
      const project = makeLaneProject(hostRoot);
      const [lane] = project.config.gate?.lanes ?? [];
      Object.assign(lane ?? {}, {
        validate: { command: ['node', 'judge.mjs'] },
        ...(first.exitCode === 0 ? {} : { scenes: {} }),
      });
      expect(await runFullLane(project, artifacts)).toMatchObject({
        pass: false,
        detail: expect.stringContaining('its validator exited 2') as unknown,
        findings: ['red a.png is blank'],
      });
    }
  );

  it('does not rerun when the failing file is affected, load is normal, or flakeRerunOnLoad is false', async () => {
    const hostRoot = join(dir(), 'host-no');
    const artifacts = join(dir(), 'lane-no');
    await ensureDir(hostRoot);
    await ensureDir(artifacts);
    state.refs = new Map([['refs/fireforge/verified', 'a'.repeat(40)]]);
    state.mergeBaseCommit = 'a'.repeat(40);
    state.dispatches = [failedDispatch('browser/touched.js')];

    // Affected file: never rerun even at high load.
    state.load = { load: 24, cpus: 8 };
    state.affected = ['browser/touched.js'];
    state.reasons = ['test-failures'];
    expect(await runFullLane(makeLaneProject(hostRoot), artifacts)).toMatchObject({ pass: false });
    expect(state.events).toEqual(['tests']);

    // Low load: never rerun.
    state.events = [];
    state.affected = [];
    state.load = { load: 8, cpus: 8 };
    state.reasons = ['test-failures'];
    expect(await runFullLane(makeLaneProject(hostRoot), artifacts)).toMatchObject({ pass: false });
    expect(state.events).toEqual(['tests']);

    // Opted out via gate.flakeRerunOnLoad: false.
    state.events = [];
    state.load = { load: 24, cpus: 8 };
    state.reasons = ['test-failures'];
    expect(await runFullLane(makeLaneProject(hostRoot, false), artifacts)).toMatchObject({
      pass: false,
    });
    expect(state.events).toEqual(['tests']);

    // Unplanned unexpected failure (e.g. automation.py) or unattributed unexpected count (e.g. leak): never rerun.
    state.events = [];
    state.load = { load: 24, cpus: 8 };
    state.dispatches = [
      {
        verdict: { kind: 'test-failures', unexpected: 2 },
        files: [
          {
            test: 'browser/untouched.js',
            planned: true,
            unexpected: true,
            failures: [{ assertion: 'x' }],
          },
          {
            test: 'automation.py',
            planned: false,
            unexpected: true,
            failures: [{ assertion: 'leak' }],
          },
        ],
      },
    ];
    state.reasons = ['test-failures', undefined];
    expect(await runFullLane(makeLaneProject(hostRoot), artifacts)).toMatchObject({ pass: false });
    expect(state.events).toEqual(['tests']);

    // Stress runs are never auto-recovered as flakes under high load.
    state.events = [];
    state.affected = [];
    state.load = { load: 24, cpus: 8 };
    state.dispatches = [failedDispatch('browser/untouched_flake.js')];
    state.reasons = ['test-failures', undefined];
    const stressProject = {
      root: dir(),
      host: { root: hostRoot },
      config: {
        test: {},
        gate: {
          stress: [{ id: 's', files: ['browser/untouched_flake.js'], repeat: 3 }],
          flakeRerunOnLoad: true,
        },
      },
    } as unknown as Project;
    const stressEntry = declaredEntries(stressProject).find((item) => item.id === 'stress:s');
    const stressResult = await stressEntry?.run(
      {
        workspace: { name: 'w1', engineDir: '/e', objDir: '/o' } as unknown as Workspace,
        waitMs: undefined,
        session: undefined,
        source: 'gate',
        head: { commit: 'c'.repeat(40), tree: 't'.repeat(40) },
        turns,
        peakLoad: () => ({ load: 24, at: 10 }),
      } satisfies RunContext,
      artifacts
    );
    expect(stressResult).toMatchObject({ pass: false });
    expect(state.events).toEqual(['tests']);

    // Deep lane with no refs/fireforge/deep yet fails closed instead of falling back to refs/fireforge/verified.
    state.events = [];
    state.refs = new Map([['refs/fireforge/verified', 'c'.repeat(40)]]);
    state.mergeBaseCommit = 'c'.repeat(40);
    state.reasons = ['test-failures', undefined];
    const deepProject = {
      root: dir(),
      host: { root: hostRoot },
      config: {
        test: {},
        gate: {
          lanes: [{ id: 'd', files: ['browser/untouched_flake.js'], deep: true }],
          flakeRerunOnLoad: true,
        },
      },
    } as unknown as Project;
    const deepEntry = declaredEntries(deepProject).find((item) => item.id === 'lane:d');
    const deepResult = await deepEntry?.run(
      {
        workspace: { name: 'w1', engineDir: '/e', objDir: '/o' } as unknown as Workspace,
        waitMs: undefined,
        session: undefined,
        source: 'gate',
        head: { commit: 'c'.repeat(40), tree: 't'.repeat(40) },
        turns,
        peakLoad: () => ({ load: 24, at: 10 }),
      } satisfies RunContext,
      artifacts
    );
    expect(deepResult).toMatchObject({ pass: false });
    expect(state.events).toEqual(['tests']);
  });
});
