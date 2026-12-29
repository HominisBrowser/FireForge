// SPDX-License-Identifier: EUPL-1.2
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Workspace } from '../engine/workspace.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { countWait, tallyingWaits } from '../kernel/lock.js';
import { sleep } from '../kernel/time.js';
import type { Project } from '../project/project.js';
import type { ControlSession, GreenRun } from '../test/control.js';
import type { TestPlan } from '../test/plan.js';
import { held, waitUntil } from '../testing/wait.js';
import type { Declared } from './gateEntries.js';
import { controlWorkers, runControls } from './gateWorkers.js';
import type { GateEntry } from './record.js';

const state = vi.hoisted(() => ({
  proved: [] as { workspace: string; files: string[] }[],
  proveError: undefined as Error | undefined,
  adoptError: undefined as Error | undefined,
  /** The test files a lane of the gate passed in the gate's own workspace. */
  adopted: ['Y'] as string[],
  /** The test files a lane of the gate passed in a spare workspace, by workspace. */
  adoptedIn: new Map<string, string[]>(),
  /** Each time a workspace was asked to take lane results, of its own or of another workspace. */
  asked: [] as { workspace: string; files: string[]; crossWorkspace: boolean | undefined }[],
  spare: true,
  /** The workspaces whose restored engine was built, in order. */
  settled: [] as string[],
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
  adoptBaselines: (
    workspace: { name: string },
    _session: unknown,
    plans: TestPlan[],
    _greens: unknown,
    options: { crossWorkspace?: boolean }
  ) => {
    if (state.adoptError !== undefined) return Promise.reject(state.adoptError);
    state.asked.push({
      workspace: workspace.name,
      files: plans.map((plan) => plan.tests[0]?.path ?? ''),
      crossWorkspace: options.crossWorkspace,
    });
    const by = new Map([...state.adoptedIn, ['w1', state.adopted]]);
    const passed =
      options.crossWorkspace === true
        ? [...by].flatMap(([name, files]) => (name === workspace.name ? [] : files))
        : (by.get(workspace.name) ?? []);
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

vi.mock('../mode/workspace.js', () => ({
  withSpareWorkspace: async (
    _project: unknown,
    options: {
      except: string[];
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
      return { taken: true, result: await body(workspace('w2')) };
    }
    if (!state.spare || options.except.includes('w2')) return { taken: false };
    return { taken: true, result: await body(workspace('w2')) };
  },
}));

const workspace = (name: string): Workspace =>
  ({
    name,
    engineDir: `/pool/${name}/engine`,
    objDir: `/pool/${name}/obj`,
  }) as unknown as Workspace;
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
});

const interrupt = (): FireForgeError =>
  new FireForgeError('cancelled', 'Cancelled.', { exitCode: ExitCode.USER_CANCELLED });

describe('controlWorkers', () => {
  const four = ['c1', 'c2', 'c3', 'c4'].map((id) => control(id, id));
  const overlaid = (gate: Record<string, unknown>): Project =>
    ({
      config: { gate: { controlWorkers: 4, controlOverlay: 'on', browsers: 1, ...gate } },
    }) as unknown as Project;

  it('gives controls over clones only the workspaces that fill the browser slots of the host', () => {
    expect(controlWorkers(overlaid({ controlBrowsers: 4 }), four, 2)).toBe(1);
    expect(controlWorkers(overlaid({ controlBrowsers: 4 }), four, 5)).toBe(2);
    expect(controlWorkers(overlaid({}), four, 3)).toBe(3);
    expect(controlWorkers(overlaid({ controlWorkers: 1 }), four, 5)).toBe(1);
    expect(controlWorkers(overlaid({}), four.slice(0, 2), 5)).toBe(2);
  });

  it('leaves the limit to the project without clones or without slots, and counts controls that need a workspace', () => {
    expect(controlWorkers(overlaid({ controlOverlay: 'off' }), four, 1)).toBe(4);
    expect(controlWorkers(overlaid({ controlBrowsers: 4 }), four, undefined)).toBe(4);
    const native = ['n1', 'n2', 'n3'].map((id) => ({ id: `control:${id}` }) as unknown as Declared);
    expect(controlWorkers(overlaid({ controlBrowsers: 4 }), [...four, ...native], 2)).toBe(3);
  });
});

describe('runControls', () => {
  /** Where each control ran, with the control of `late` held until all of `first` ran. */
  async function ranIn(
    controls: Declared[],
    options: { workers: number; greens?: GreenRun[]; hold?: string; until?: string[] }
  ): Promise<Map<string, string>> {
    const where = new Map<string, string>();
    const gate = held();
    const left = new Set(options.until ?? []);
    await runControls(controls, {
      project: project(options.workers),
      workspace: workspace('w1'),
      waitMs: undefined,
      greens: options.greens ?? [],
      run: async (entry, ws) => {
        where.set(entry.id, ws.name);
        if (entry.id === options.hold) await gate.until;
        left.delete(entry.id);
        if (options.hold !== undefined && left.size === 0) gate.end();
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

  it('deals a group to the workspace a lane passed it in, and takes what other workspaces passed for every group', async () => {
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
    expect(where.get('control:c1')).toBe('w2');
    expect(where.get('control:c2')).toBe('w1');
    // Each asks for every group, so one it takes from the other repeats no unmutated run.
    const files = ['X', 'Y', 'Z'];
    for (const name of ['w1', 'w2']) {
      expect(state.asked.filter((asked) => asked.workspace === name)).toEqual([
        { workspace: name, files, crossWorkspace: false },
        { workspace: name, files, crossWorkspace: true },
      ]);
    }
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
    expect(state.asked).toContainEqual({
      workspace: 'w1',
      files: ['X', 'Y'],
      crossWorkspace: true,
    });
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
      const interrupting = {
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
      return holds.get(id)?.until ?? Promise.resolve();
    });
    await waitUntil(() => started.length >= 2, 'two controls at work');
    expect(started).toEqual(['control:c1', 'control:c2']);
    // The third waits for one of the two browsers: nothing but the end of a control starts it.
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toEqual(['control:c1', 'control:c2']);
    holds.get('control:c1')?.end();
    await waitUntil(() => started.length >= 3, 'the third control');
    holds.get('control:c2')?.end();
    holds.get('control:c3')?.end();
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
        await (id === 'control:c1' ? clone.until : engine(id, session));
        atWork -= 1;
      }
    );
    // Both that ask for the engine have asked, the second in the browser the first gave back.
    await waitUntil(() => events.length >= 3, 'the start of every control');
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual(['control:c1 starts', 'control:c2 starts', 'control:c3 starts']);
    expect(state.settled).toEqual([]);
    clone.end();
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
      if (id === 'control:c1') return clone.until;
      waiting.end();
      await session.engineTurn?.(engine);
    });
    await waiting.until;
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
    // It waited behind the other control, and 500 ms for a lock once it had its turn: both count.
    expect(waited['control:c2']).toBeGreaterThan(500);
  });

  it('starts own workspace immediately when spares are busy under --wait-workers and lets a late spare steal groups', async () => {
    state.spare = false;
    const spareGate = held();
    const firstControl = held();
    state.delayedSpare = { release: spareGate.until };
    const where: Record<string, string> = {};
    const running = runControls([control('c1', 'X'), control('c2', 'Y')], {
      project: { mode: 'source', config: { gate: { controlWorkers: 2 } } } as unknown as Project,
      workspace: workspace('w1'),
      waitMs: undefined,
      spareWaitMs: 60_000,
      greens: [],
      run: async (entry, ws) => {
        where[entry.id] = ws.name;
        if (entry.id === 'control:c1') await firstControl.until;
        return passed(entry.id);
      },
      hasRoom: () => Promise.resolve(true),
      reference: 'tree',
      engineTree: () => Promise.resolve('tree'),
    });
    await waitUntil(() => where['control:c1'] === 'w1', 'the first control');
    spareGate.end();
    await waitUntil(() => where['control:c2'] === 'w2', 'the late spare');
    firstControl.end();
    await running;
    expect(where).toEqual({ 'control:c1': 'w1', 'control:c2': 'w2' });
  });

  it('ends with the interrupt of a spare that was joining when the last control ended', async () => {
    const spareGate = held();
    const firstControl = held();
    const planned = held();
    state.delayedSpare = { release: spareGate.until };
    let joining = false;
    const ended: string[] = [];
    const second = {
      id: 'control:c2',
      plan: async ({ name }: Workspace) => {
        if (name === 'w2') {
          joining = true;
          await planned.until;
        }
        return plan('Y');
      },
    } as unknown as Declared;
    const running = runControls([control('c1', 'X'), second], {
      project: { mode: 'source', config: { gate: { controlWorkers: 2 } } } as unknown as Project,
      workspace: workspace('w1'),
      waitMs: undefined,
      spareWaitMs: 60_000,
      greens: [green('w1')],
      run: async (entry) => {
        if (entry.id === 'control:c1') await firstControl.until;
        ended.push(entry.id);
        return passed(entry.id);
      },
      hasRoom: () => Promise.resolve(true),
      reference: 'tree',
      engineTree: () => Promise.resolve('tree'),
    });
    const outcome = expect(running).rejects.toMatchObject({ exitCode: ExitCode.USER_CANCELLED });
    spareGate.end();
    await waitUntil(() => joining, 'the spare to join');
    firstControl.end();
    await waitUntil(() => ended.length === 2, 'both controls');
    await sleep(20);
    planned.fail(interrupt());
    await outcome;
  });
});
