// SPDX-License-Identifier: EUPL-1.2
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Workspace } from '../engine/index.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import type { Project } from '../project/index.js';
import type { GreenRun, TestPlan } from '../test/index.js';
import type { Declared } from './gateEntries.js';
import { runControls } from './gateWorkers.js';
import type { GateEntry } from './record.js';

const state = vi.hoisted(() => ({
  proved: [] as { workspace: string; files: string[] }[],
  proveError: undefined as Error | undefined,
  adoptError: undefined as Error | undefined,
  /** The test files a lane of the gate passed in the gate's own workspace. */
  adopted: ['Y'] as string[],
  /** The test files a lane of the gate passed in a spare workspace, by workspace. */
  adoptedIn: new Map<string, string[]>(),
  /** Each time a workspace was asked to take lane results: its name and the test files asked about. */
  asked: [] as { workspace: string; files: string[] }[],
  spare: true,
}));

vi.mock('../test/index.js', async (original) => ({
  ...(await original<typeof import('../test/index.js')>()),
  controlSession: () => ({ baselines: new Map(), green: new Map(), from: new Map() }),
  proveBaselines: (workspace: { name: string }, plans: TestPlan[]) => {
    state.proved.push({
      workspace: workspace.name,
      files: plans.map((plan) => plan.tests[0]?.path ?? ''),
    });
    return state.proveError === undefined ? Promise.resolve() : Promise.reject(state.proveError);
  },
  // The lane passed the test files in `adopted` (in a spare: `adoptedIn`), and one plan of each is taken.
  adoptBaselines: (workspace: { name: string }, _session: unknown, plans: TestPlan[]) => {
    if (state.adoptError !== undefined) return Promise.reject(state.adoptError);
    state.asked.push({
      workspace: workspace.name,
      files: plans.map((plan) => plan.tests[0]?.path ?? ''),
    });
    const passed =
      workspace.name === 'w1' ? state.adopted : (state.adoptedIn.get(workspace.name) ?? []);
    return Promise.resolve(
      passed.flatMap((file) => {
        const found = plans.find((plan) => plan.tests[0]?.path === file);
        return found === undefined ? [] : [found];
      })
    );
  },
  settleControls: () => Promise.resolve(undefined),
}));

vi.mock('../engine/index.js', () => ({
  buildStaleness: () => Promise.resolve({ state: 'fresh' }),
  ensureBuilt: () => Promise.resolve(),
}));

vi.mock('../mode/index.js', () => ({
  withSpareWorkspace: async (
    _project: unknown,
    options: {
      except: string[];
      before?: () => Promise<void>;
      prepared?: (workspace: unknown) => Promise<void>;
    },
    body: (workspace: unknown) => Promise<unknown>
  ) => {
    if (!state.spare || options.except.includes('w2')) return { taken: false };
    const workspace = { name: 'w2', engineDir: '/pool/w2/engine' };
    try {
      await options.before?.();
      await options.prepared?.(workspace);
    } catch (error: unknown) {
      return { taken: false, name: 'w2', why: (error as Error).message };
    }
    return { taken: true, result: await body(workspace) };
  },
}));

const workspace = (name: string): Workspace =>
  ({ name, engineDir: `/pool/${name}/engine` }) as unknown as Workspace;
/** What a lane passed in the workspace of that name. */
const green = (name: string): GreenRun =>
  ({ engineDir: `/pool/${name}/engine` }) as unknown as GreenRun;
const project = (workers: number): Project =>
  ({ config: { gate: { controlWorkers: workers } } }) as unknown as Project;

const plan = (file: string): TestPlan =>
  ({
    tests: [{ path: file }],
    dispatches: [{ suite: 'mochitest', paths: [file], restart: false }],
    repeat: 1,
    headed: false,
  }) as unknown as TestPlan;

const control = (id: string, file: string): Declared =>
  ({ id: `control:${id}`, plan: () => Promise.resolve(plan(file)) }) as unknown as Declared;

const passed = (id: string): GateEntry => ({ id, status: 'pass', detail: '', durationMs: 0 });

beforeEach(() => {
  state.proved = [];
  state.proveError = undefined;
  state.adoptError = undefined;
  state.adopted = ['Y'];
  state.adoptedIn = new Map();
  state.asked = [];
  state.spare = true;
});

const interrupt = (): FireForgeError =>
  new FireForgeError('cancelled', 'Cancelled.', { exitCode: ExitCode.USER_CANCELLED });

describe('runControls', () => {
  /** Where each control ran, with the control of `late` held until all of `first` ran. */
  async function ranIn(
    controls: Declared[],
    options: { workers: number; greens?: GreenRun[]; hold?: string; until?: string[] }
  ): Promise<Map<string, string>> {
    const where = new Map<string, string>();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const left = new Set(options.until ?? []);
    await runControls(controls, {
      project: project(options.workers),
      workspace: workspace('w1'),
      waitMs: undefined,
      greens: options.greens ?? [],
      run: async (entry, ws) => {
        where.set(entry.id, ws.name);
        if (entry.id === options.hold) await gate;
        left.delete(entry.id);
        if (options.hold !== undefined && left.size === 0) release();
        return passed(entry.id);
      },
      hasRoom: () => Promise.resolve(true),
      reference: 'tree',
      engineTree: () => Promise.resolve('tree'),
    });
    return where;
  }

  it('deals the controls of one test file to one worker, so its unmutated tests run once in the gate', async () => {
    const controls = [
      control('c1', 'X'),
      control('c2', 'X'),
      control('c3', 'X'),
      control('c4', 'Y'),
    ];
    const where = await ranIn(controls, {
      workers: 2,
      hold: 'control:c4',
      until: ['control:c1', 'control:c2', 'control:c3'],
    });
    expect([...where]).toEqual(
      expect.arrayContaining([
        ['control:c1', 'w1'],
        ['control:c2', 'w1'],
        ['control:c3', 'w1'],
        ['control:c4', 'w2'],
      ])
    );
    // Only the worker with several controls runs the unmutated tests first, and those of the one file.
    expect(state.proved).toEqual([{ workspace: 'w1', files: ['X', 'X', 'X'] }]);
  });

  it('gives the own worker the groups whose baseline it adopted from a lane, and the others to the smaller share', async () => {
    const controls = [
      control('c1', 'X'),
      control('c2', 'X'),
      control('c3', 'X'),
      control('c4', 'Y'),
      control('c5', 'Y'),
      control('c6', 'Z'),
    ];
    const lane = green('w1');
    const where = await ranIn(controls, {
      workers: 2,
      greens: [lane],
      hold: 'control:c6',
      until: ['control:c4', 'control:c5', 'control:c1', 'control:c2', 'control:c3'],
    });
    // Y was adopted: it is the own worker's. X (3) goes to the worker with less, Z to the one with less then.
    expect(where.get('control:c4')).toBe('w1');
    expect(where.get('control:c5')).toBe('w1');
    expect(where.get('control:c1')).toBe('w2');
    expect(where.get('control:c2')).toBe('w2');
    expect(where.get('control:c3')).toBe('w2');
    expect(where.get('control:c6')).toBe('w1');
  });

  it('gives a control the baseline of a lane that ran in the workspace the control runs in, and of no lane that ran in another', async () => {
    // A lane passed X in the spare workspace and Y in the gate's own; no lane passed Z.
    state.adopted = ['Y'];
    state.adoptedIn = new Map([['w2', ['X']]]);
    const planned: string[] = [];
    const at = (id: string, file: string): Declared =>
      ({
        id: `control:${id}`,
        plan: (where: Workspace) => {
          planned.push(`${file} in ${where.name}`);
          return Promise.resolve(plan(file));
        },
      }) as unknown as Declared;
    const where = await ranIn([at('c1', 'X'), at('c2', 'Y'), at('c3', 'Z')], {
      workers: 2,
      greens: [green('w1'), green('w2')],
      hold: 'control:c3',
      until: ['control:c1', 'control:c2'],
    });
    // Dealt by size alone, X would go to the gate's own workspace and Y to the spare.
    expect(where.get('control:c1')).toBe('w2');
    expect(where.get('control:c2')).toBe('w1');
    // Each workspace was asked only about the tests no other had taken, planned in that workspace.
    expect(state.asked).toEqual([
      { workspace: 'w1', files: ['X', 'Y', 'Z'] },
      { workspace: 'w2', files: ['X', 'Z'] },
    ]);
    expect(planned).toEqual(expect.arrayContaining(['X in w2', 'Z in w2']));
    expect(planned).not.toContain('Y in w2');
  });

  it('takes no baseline from a lane that ran in a workspace the controls do not run in', async () => {
    state.spare = false;
    state.adoptedIn = new Map([['w2', ['X']]]);
    const where = await ranIn([control('c1', 'X'), control('c2', 'Y')], {
      workers: 2,
      greens: [green('w2')],
    });
    expect([...where.values()]).toEqual(['w1', 'w1']);
    // The lane ran elsewhere: the gate's own workspace is not even asked.
    expect(state.asked).toEqual([]);
  });

  it('lets an interrupt of the unmutated tests end the gate before any control is applied', async () => {
    state.proveError = new FireForgeError('cancelled', 'Cancelled.', {
      exitCode: ExitCode.USER_CANCELLED,
    });
    const run = vi.fn();
    await expect(
      runControls([control('c1', 'X'), control('c2', 'X')], {
        project: project(1),
        workspace: workspace('w1'),
        waitMs: undefined,
        greens: [],
        run,
        hasRoom: () => Promise.resolve(true),
        reference: 'tree',
        engineTree: () => Promise.resolve('tree'),
      })
    ).rejects.toMatchObject({ exitCode: ExitCode.USER_CANCELLED });
    expect(run).not.toHaveBeenCalled();
  });

  it('goes on after a failure of the unmutated tests that is no interrupt', async () => {
    state.proveError = new Error('build-stale');
    const where = await ranIn([control('c1', 'X'), control('c2', 'X')], { workers: 1 });
    expect([...where.keys()]).toEqual(['control:c1', 'control:c2']);
  });

  it.each([
    ['moved right before the preparation read it', 'before'],
    ["holding another commit's files once it was prepared", 'after'],
  ])('runs no control of this gate in a spare workspace %s', async (_when, which) => {
    const wrong = new FireForgeError('gate-tree-moved', 'The checkout moved.');
    const ran = new Map<string, string>();
    const asked: string[] = [];
    await runControls([control('c1', 'X'), control('c2', 'Y')], {
      project: project(2),
      workspace: workspace('w1'),
      waitMs: undefined,
      greens: [],
      guard: {
        before: () => {
          asked.push('before');
          return which === 'before' ? Promise.reject(wrong) : Promise.resolve();
        },
        after: () => {
          asked.push('after');
          return which === 'after' ? Promise.reject(wrong) : Promise.resolve();
        },
      },
      run: (entry, ws) => {
        ran.set(entry.id, ws.name);
        return Promise.resolve(passed(entry.id));
      },
      hasRoom: () => Promise.resolve(true),
      reference: 'tree',
      engineTree: () => Promise.resolve('tree'),
    });
    expect([...ran.values()]).toEqual(['w1', 'w1']);
    // The preparation of the spare is not read at all once the checkout is known to have moved.
    expect(asked).toEqual(which === 'before' ? ['before'] : ['before', 'after']);
  });

  it('works in a spare workspace both checks passed for', async () => {
    const ran = new Set<string>();
    await runControls([control('c1', 'X'), control('c2', 'Y')], {
      project: project(2),
      workspace: workspace('w1'),
      waitMs: undefined,
      greens: [],
      guard: { before: () => Promise.resolve(), after: () => Promise.resolve() },
      run: (entry, ws) => {
        ran.add(ws.name);
        return Promise.resolve(passed(entry.id));
      },
      hasRoom: () => Promise.resolve(true),
      reference: 'tree',
      engineTree: () => Promise.resolve('tree'),
    });
    expect([...ran].sort()).toEqual(['w1', 'w2']);
  });

  it("runs no control in a spare whose unmutated engine is not the gate's own", async () => {
    const ran = new Map<string, string>();
    await runControls([control('c1', 'X'), control('c2', 'Y')], {
      project: project(2),
      workspace: workspace('w1'),
      waitMs: undefined,
      greens: [],
      run: (entry, ws) => {
        ran.set(entry.id, ws.name);
        return Promise.resolve(passed(entry.id));
      },
      hasRoom: () => Promise.resolve(true),
      reference: 'tree',
      engineTree: (ws) => Promise.resolve(ws.name === 'w1' ? 'tree' : 'edited upstream file'),
    });
    expect([...ran.values()]).toEqual(['w1', 'w1']);
  });

  it('runs the unmutated tests of one test file once and steals nothing when a worker is idle from the start', async () => {
    const controls = [control('c1', 'X'), control('c2', 'X'), control('c3', 'X')];
    const where = await ranIn(controls, { workers: 2 });
    expect([...where]).toEqual([
      ['control:c1', 'w1'],
      ['control:c2', 'w1'],
      ['control:c3', 'w1'],
    ]);
    expect(state.proved).toEqual([{ workspace: 'w1', files: ['X', 'X', 'X'] }]);
  });

  it('lets an idle worker take a whole group that its worker has not started, in the order declared', async () => {
    state.adopted = ['A', 'B'];
    const controls = [
      control('c1', 'A'),
      control('c2', 'B'),
      control('c3', 'B'),
      control('c4', 'X'),
    ];
    // The lane passed A and B, so the own worker holds both groups; the other worker runs X and then has nothing.
    const where = await ranIn(controls, {
      workers: 2,
      greens: [green('w1')],
      hold: 'control:c1',
      until: ['control:c2', 'control:c3'],
    });
    // The worker that ran X took the group B whole, c2 before c3, and the own worker kept c1.
    expect([...where].filter(([, name]) => name === 'w2').map(([id]) => id)).toEqual([
      'control:c4',
      'control:c2',
      'control:c3',
    ]);
    expect(where.get('control:c1')).toBe('w1');
    for (const id of ['c2', 'c3', 'c4']) expect(where.get(`control:${id}`)).toBe('w2');
  });

  it('does not take a group that its worker has started', async () => {
    state.adopted = ['A'];
    const controls = [control('c1', 'A'), control('c2', 'A'), control('c3', 'X')];
    const where = await ranIn(controls, {
      workers: 2,
      greens: [green('w1')],
      hold: 'control:c1',
      until: ['control:c3'],
    });
    expect(where.get('control:c1')).toBe('w1');
    expect(where.get('control:c2')).toBe('w1');
    expect(where.get('control:c3')).toBe('w2');
  });

  it.each([
    ['planning a control', () => undefined, false],
    ['taking the lanes as baselines', () => (state.adoptError = interrupt()), true],
  ])(
    'lets an interrupt while %s end the gate before any control runs',
    async (_when, set, lanes) => {
      set();
      const interrupting: Declared = {
        id: 'control:c1',
        plan: () => Promise.reject(interrupt()),
      } as unknown as Declared;
      const run = vi.fn();
      await expect(
        runControls([lanes ? control('c1', 'X') : interrupting, control('c2', 'Y')], {
          project: project(2),
          workspace: workspace('w1'),
          waitMs: undefined,
          greens: lanes ? [green('w1')] : [],
          run,
          hasRoom: () => Promise.resolve(true),
          reference: 'tree',
          engineTree: () => Promise.resolve('tree'),
        })
      ).rejects.toMatchObject({ exitCode: ExitCode.USER_CANCELLED });
      expect(run).not.toHaveBeenCalled();
    }
  );

  it('deals a control whose plan cannot be made, and goes on when the lanes cannot be taken, without an interrupt', async () => {
    state.adoptError = new Error('no lane result');
    const failing: Declared = {
      id: 'control:c1',
      plan: () => Promise.reject(new Error('no plan')),
    } as unknown as Declared;
    const where = await ranIn([failing, control('c2', 'Y')], {
      workers: 2,
      greens: [green('w1')],
    });
    expect([...where.keys()].sort()).toEqual(['control:c1', 'control:c2']);
  });
});
