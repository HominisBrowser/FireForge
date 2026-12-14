// SPDX-License-Identifier: EUPL-1.2
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Workspace } from '../engine/workspace.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { countWait, tallyingWaits } from '../kernel/lock.js';
import type { Project } from '../project/project.js';
import type { ControlSession, GreenRun } from '../test/control.js';
import type { TestPlan } from '../test/plan.js';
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
  /** The workspaces whose restored engine was built, in order. */
  settled: [] as string[],
  /** Tree hash returned by captureWorktree after an overlay wave (defaults to 'tree'). */
  afterTree: 'tree',
  /** Batches of control IDs committed via recordControlRuns. */
  recordedBatches: [] as string[][],
  /** When set, fires `onWait` and waits for `release` before yielding `w2`. */
  delayedSpare: undefined as { release: Promise<void> } | undefined,
}));

vi.mock('../test/control.js', async (original) => ({
  ...(await original<typeof import('../test/control.js')>()),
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
  settleControls: (workspace: { name: string }, session: { restoreOwed?: boolean }) => {
    if (session.restoreOwed !== true) return Promise.resolve(undefined);
    session.restoreOwed = false;
    state.settled.push(workspace.name);
    return Promise.resolve('done');
  },
}));

vi.mock('../engine/staleness.js', () => ({
  buildStaleness: () => Promise.resolve({ state: 'fresh' }),
}));

vi.mock('../engine/build.js', () => ({
  ensureBuilt: () => Promise.resolve(),
}));

vi.mock('../git/capture.js', () => ({
  captureWorktree: () => Promise.resolve(state.afterTree),
}));

vi.mock('../test/controlRecord.js', async (original) => ({
  ...(await original<typeof import('../test/controlRecord.js')>()),
  recordControlRuns: (_project: unknown, inputs: ReadonlyArray<{ id: string }>) => {
    state.recordedBatches.push(inputs.map((item) => item.id));
    return Promise.resolve(inputs.map((item) => ({ id: item.id })));
  },
}));

vi.mock('../mode/workspace.js', () => ({
  withSpareWorkspace: async (
    _project: unknown,
    options: {
      except: string[];
      before?: () => Promise<void>;
      prepared?: (workspace: unknown) => Promise<void>;
      onWait?: () => void;
      signal?: AbortSignal;
    },
    body: (workspace: unknown) => Promise<unknown>
  ) => {
    if (state.delayedSpare !== undefined && !options.except.includes('w2')) {
      const delayed = state.delayedSpare;
      state.delayedSpare = undefined;
      options.onWait?.();
      await delayed.release;
      if (options.signal?.aborted === true) return { taken: false };
      return { taken: true, result: await body({ name: 'w2' }) };
    }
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
  state.settled = [];
  state.afterTree = 'tree';
  state.recordedBatches = [];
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

  it('prefers same-workspace lane baselines first, then adopts cross-workspace lane baselines for remaining and stolen groups', async () => {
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
    // Pass 1 keeps locality: X stays in w2 and Y stays in w1.
    expect(where.get('control:c1')).toBe('w2');
    expect(where.get('control:c2')).toBe('w1');
    // Pass 1 asks w1 about all groups and w2 only about what w1 did not adopt locally;
    // Pass 2/3 pre-populate cross-workspace lane baselines so remaining and stolen groups skip unmutated runs.
    expect(state.asked.slice(0, 2)).toEqual([
      { workspace: 'w1', files: ['X', 'Y', 'Z'] },
      { workspace: 'w2', files: ['X', 'Z'] },
    ]);
    expect(planned).toEqual(expect.arrayContaining(['X in w2', 'Z in w2']));
  });

  it('adopts cross-workspace lane baselines even when controls run in a single workspace', async () => {
    state.spare = false;
    state.adoptedIn = new Map([['w2', ['X']]]);
    const where = await ranIn([control('c1', 'X'), control('c2', 'Y')], {
      workers: 2,
      greens: [green('w2')],
    });
    expect([...where.values()]).toEqual(['w1', 'w1']);
    // Even without a spare control worker, w1 checks cross-workspace lane greens from w2.
    expect(state.asked).toEqual([{ workspace: 'w1', files: ['X', 'Y'] }]);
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

describe('runControls with controls laid over clones of the application', () => {
  const overlaid = (browsers: number): Project =>
    ({
      config: { gate: { controlWorkers: 1, controlOverlay: 'on', browsers } },
    }) as unknown as Project;

  /** A promise and the calls that settle it. */
  function held(): { done: Promise<void>; pass: () => void; fail: (error: Error) => void } {
    let pass: () => void = () => undefined;
    let fail: (error: Error) => void = () => undefined;
    const done = new Promise<void>((resolve, reject) => {
      pass = resolve;
      fail = reject;
    });
    return { done, pass, fail };
  }

  /** Runs the controls in the gate's own workspace; `body` is what running one does. */
  function start(
    controls: Declared[],
    browsers: number,
    body: (id: string, session: ControlSession) => Promise<void>
  ): Promise<Map<string, GateEntry>> {
    state.spare = false;
    return runControls(controls, {
      project: overlaid(browsers),
      workspace: workspace('w1'),
      waitMs: undefined,
      greens: [],
      run: async (entry, _ws, session) => {
        await body(entry.id, session);
        return passed(entry.id);
      },
      hasRoom: () => Promise.resolve(true),
      reference: 'tree',
      engineTree: () => Promise.resolve('tree'),
    });
  }

  it('has as many controls of one workspace at work as the gate has browsers, and no more', async () => {
    const started: string[] = [];
    const holds = new Map(['control:c1', 'control:c2', 'control:c3'].map((id) => [id, held()]));
    const run = start([control('c1', 'X'), control('c2', 'X'), control('c3', 'Y')], 2, (id) => {
      started.push(id);
      return holds.get(id)?.done ?? Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(started).toEqual(['control:c1', 'control:c2']);
    });
    // The third waits for one of the two browsers: nothing but the end of a control starts it.
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toEqual(['control:c1', 'control:c2']);
    holds.get('control:c1')?.pass();
    await vi.waitFor(() => {
      expect(started).toEqual(['control:c1', 'control:c2', 'control:c3']);
    });
    holds.get('control:c2')?.pass();
    holds.get('control:c3')?.pass();
    expect([...(await run).keys()].sort()).toEqual(['control:c1', 'control:c2', 'control:c3']);
  });

  it('gives a control the engine only once no other control of the workspace is at work, one at a time, and builds the restored engine after them', async () => {
    const events: string[] = [];
    const clone = held();
    let atWork = 0;
    let inEngine = 0;
    const engine = (id: string, session: ControlSession): Promise<void> => {
      atWork -= 1;
      const turn = session.engineTurn;
      if (turn === undefined) throw new Error('the worker gave the session no turn at the engine');
      return turn(async () => {
        atWork += 1;
        inEngine += 1;
        events.push(
          `${id} takes the engine beside ${atWork - 1} at work, ${inEngine - 1} in the engine`
        );
        await new Promise((resolve) => setImmediate(resolve));
        session.restoreOwed = true;
        inEngine -= 1;
        events.push(`${id} leaves the engine`);
      });
    };
    const run = start(
      [control('c1', 'X'), control('c2', 'X'), control('c3', 'Y')],
      2,
      async (id, session) => {
        atWork += 1;
        events.push(`${id} starts`);
        // The first stays over its clone; the others ask for the engine.
        await (id === 'control:c1' ? clone.done : engine(id, session));
        atWork -= 1;
      }
    );
    // Both that ask for the engine have asked, the second in the browser the first gave back.
    await vi.waitFor(() => {
      expect(events).toEqual(['control:c1 starts', 'control:c2 starts', 'control:c3 starts']);
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toHaveLength(3);
    expect(state.settled).toEqual([]);
    clone.pass();
    await run;
    expect(events.slice(3)).toEqual([
      'control:c2 takes the engine beside 0 at work, 0 in the engine',
      'control:c2 leaves the engine',
      'control:c3 takes the engine beside 0 at work, 0 in the engine',
      'control:c3 leaves the engine',
    ]);
    expect(state.settled).toEqual(['w1']);
  });

  it('applies no mutation to the engine after an interrupt: the controls that wait for the engine end with it', async () => {
    const clone = held();
    const engine = vi.fn(() => Promise.resolve());
    const waiting = held();
    const run = start([control('c1', 'X'), control('c2', 'X')], 2, async (id, session) => {
      if (id === 'control:c1') return clone.done;
      waiting.pass();
      await session.engineTurn?.(engine);
    });
    await waiting.done;
    clone.fail(interrupt());
    await expect(run).rejects.toMatchObject({ exitCode: ExitCode.USER_CANCELLED });
    expect(engine).not.toHaveBeenCalled();
    expect(state.settled).toEqual([]);
  });

  it('gives the engine to no further control once one was interrupted in it', async () => {
    const engine = vi.fn(() => Promise.resolve());
    const run = start([control('c1', 'X'), control('c2', 'X')], 2, async (id, session) => {
      await session.engineTurn?.(id === 'control:c1' ? () => Promise.reject(interrupt()) : engine);
    });
    await expect(run).rejects.toMatchObject({ exitCode: ExitCode.USER_CANCELLED });
    expect(engine).not.toHaveBeenCalled();
  });

  it('gives no turn at the engine where controls are not laid over clones: each changes it when it gets there', async () => {
    const turns: unknown[] = [];
    await runControls([control('c1', 'X'), control('c2', 'X')], {
      project: project(1),
      workspace: workspace('w1'),
      waitMs: undefined,
      greens: [],
      run: (entry, _ws, session) => {
        turns.push(session.engineTurn);
        return Promise.resolve(passed(entry.id));
      },
      hasRoom: () => Promise.resolve(true),
      reference: 'tree',
      engineTree: () => Promise.resolve('tree'),
    });
    expect(turns).toEqual([undefined, undefined]);
  });

  it('commits deferred overlay passes in one batch only after post-wave tree verification succeeds', async () => {
    state.afterTree = 'tree';
    state.spare = false;
    const committedWaves: string[][] = [];
    const proofs: string[] = [];
    await runControls([control('c1', 'X'), control('c2', 'Y')], {
      project: overlaid(2),
      workspace: workspace('w1'),
      waitMs: undefined,
      greens: [],
      run: (entry, _ws, session, waveBatch) => {
        session.engineTree = 'tree';
        const shortId = entry.id.slice('control:'.length);
        waveBatch?.deferRecord({ id: shortId } as never, (recorded) => {
          if (recorded.id !== undefined) proofs.push(recorded.id);
        });
        waveBatch?.markProvisional(entry.id);
        return Promise.resolve(passed(entry.id));
      },
      commitWave: (entries) => {
        committedWaves.push(entries.map((entry) => entry.id));
        return Promise.resolve();
      },
      hasRoom: () => Promise.resolve(true),
      reference: 'tree',
      engineTree: () => Promise.resolve('tree'),
    });
    expect(state.recordedBatches).toHaveLength(1);
    expect(state.recordedBatches[0]?.sort()).toEqual(['c1', 'c2']);
    expect(proofs.sort()).toEqual(['c1', 'c2']);
    expect(committedWaves).toHaveLength(1);
    expect(committedWaves[0]?.sort()).toEqual(['control:c1', 'control:c2']);
  });

  it('marks overlay-wave controls inconclusive, discards deferred records, and cancels parked controls on tree drift', async () => {
    state.afterTree = 'drifted-tree';
    const amended: GateEntry[] = [];
    const committedWaves: string[][] = [];
    const parkedEngine = vi.fn(() => Promise.resolve());
    let observedSession: ControlSession | undefined;
    state.spare = false;
    const done = await runControls([control('c1', 'X'), control('c2', 'Y'), control('c3', 'Z')], {
      project: overlaid(3),
      workspace: workspace('w1'),
      waitMs: undefined,
      greens: [],
      run: async (entry, _ws, session, waveBatch) => {
        observedSession = session;
        session.engineTree = 'tree';
        session.buildFreshFor = 'tree';
        session.buildIdentity = 'built-1';
        session.green.set('k', { engine: 'tree', from: 'lane:a' });
        if (entry.id === 'control:c3') {
          await session.engineTurn?.(parkedEngine);
        } else {
          waveBatch?.deferRecord({ id: entry.id.slice('control:'.length) } as never);
          waveBatch?.markProvisional(entry.id);
        }
        return passed(entry.id);
      },
      commitWave: (entries) => {
        committedWaves.push(entries.map((entry) => entry.id));
        return Promise.resolve();
      },
      amend: (entry) => {
        amended.push(entry);
        return Promise.resolve();
      },
      hasRoom: () => Promise.resolve(true),
      reference: 'tree',
      engineTree: () => Promise.resolve('tree'),
    });
    expect(done.get('control:c1')).toMatchObject({
      status: 'fail',
      blocked: 'inconclusive',
      control: 'inconclusive',
    });
    expect(done.get('control:c2')).toMatchObject({
      status: 'fail',
      blocked: 'inconclusive',
      control: 'inconclusive',
    });
    expect(done.get('control:c3')).toMatchObject({
      status: 'fail',
      blocked: 'inconclusive',
      control: 'inconclusive',
    });
    expect(parkedEngine).not.toHaveBeenCalled();
    expect(amended.map((e) => e.id).sort()).toEqual(['control:c1', 'control:c2']);
    expect(state.recordedBatches).toEqual([]);
    expect(committedWaves).toEqual([]);
    expect(observedSession?.engineTree).toBeUndefined();
    expect(observedSession?.buildFreshFor).toBeUndefined();
    expect(observedSession?.buildIdentity).toBeUndefined();
    expect(observedSession?.green.size).toBe(0);
    state.afterTree = 'tree';
  });

  it('discards deferred overlay passes when the wave is interrupted before tree verification', async () => {
    const amended: GateEntry[] = [];
    const committedWaves: string[][] = [];
    const second = held();
    state.spare = false;
    const run = runControls([control('c1', 'X'), control('c2', 'Y')], {
      project: overlaid(2),
      workspace: workspace('w1'),
      waitMs: undefined,
      greens: [],
      run: async (entry, _ws, session, waveBatch) => {
        session.engineTree = 'tree';
        if (entry.id === 'control:c1') {
          waveBatch?.deferRecord({ id: 'c1' } as never);
          waveBatch?.markProvisional(entry.id);
          return passed(entry.id);
        }
        await second.done;
        return passed(entry.id);
      },
      commitWave: (entries) => {
        committedWaves.push(entries.map((entry) => entry.id));
        return Promise.resolve();
      },
      amend: (entry) => {
        amended.push(entry);
        return Promise.resolve();
      },
      hasRoom: () => Promise.resolve(true),
      reference: 'tree',
      engineTree: () => Promise.resolve('tree'),
    });
    await new Promise((resolve) => setImmediate(resolve));
    second.fail(interrupt());
    await expect(run).rejects.toMatchObject({ exitCode: ExitCode.USER_CANCELLED });
    expect(amended).toMatchObject([
      { id: 'control:c1', status: 'fail', blocked: 'inconclusive', control: 'inconclusive' },
    ]);
    expect(state.recordedBatches).toEqual([]);
    expect(committedWaves).toEqual([]);
  });

  it('credits parked engineTurn wait time and inner lock waits to tallyingWaits so durationMs excludes both', async () => {
    state.spare = false;
    const waited: Record<string, number> = {};
    await runControls([control('c1', 'X'), control('c2', 'Y')], {
      project: overlaid(2),
      workspace: workspace('w1'),
      waitMs: undefined,
      greens: [],
      run: async (entry, _ws, session) => {
        const { value, waitedMs } = await tallyingWaits(async () => {
          await session.engineTurn?.(async () => {
            if (entry.id === 'control:c2') countWait(Date.now() - 500);
            await new Promise((resolve) => setTimeout(resolve, 40));
          });
          return passed(entry.id);
        });
        waited[entry.id] = waitedMs;
        return value;
      },
      hasRoom: () => Promise.resolve(true),
      reference: 'tree',
      engineTree: () => Promise.resolve('tree'),
    });
    // Control c2 parked behind c1 (~40ms) AND incurred a 500ms lock wait inside body(): both credit waitedMs.
    expect(waited['control:c2']).toBeGreaterThanOrEqual(520);
  });

  it('starts own workspace immediately when spares are busy under --wait-workers and lets a late spare steal groups', async () => {
    state.spare = false;
    const spareGate = held();
    const firstControl = held();
    state.delayedSpare = { release: spareGate.done };
    const where: Record<string, string> = {};
    const running = runControls([control('c1', 'X'), control('c2', 'Y')], {
      project: { mode: 'source', config: { gate: { controlWorkers: 2 } } } as unknown as Project,
      workspace: workspace('w1'),
      waitMs: undefined,
      spareWaitMs: 60_000,
      greens: [],
      run: async (entry, ws) => {
        where[entry.id] = ws.name;
        if (entry.id === 'control:c1') await firstControl.done;
        return passed(entry.id);
      },
      hasRoom: () => Promise.resolve(true),
      reference: 'tree',
      engineTree: () => Promise.resolve('tree'),
    });
    await vi.waitFor(() => {
      expect(where['control:c1']).toBe('w1');
    });
    spareGate.pass();
    await vi.waitFor(() => {
      expect(where['control:c2']).toBe('w2');
    });
    firstControl.pass();
    await running;
    expect(where).toEqual({ 'control:c1': 'w1', 'control:c2': 'w2' });
  });
});
