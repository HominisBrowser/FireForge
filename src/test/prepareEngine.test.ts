// SPDX-License-Identifier: EUPL-1.2
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Workspace } from '../engine/workspace.js';
import { prepareEngine } from './prepareEngine.js';

/** Whether the test backend has to change, which waits for the harnesses at work. */
const state = vi.hoisted(() => ({ changes: false }));

vi.mock('../engine/build.js', () => ({
  ensureBuiltTree: () => Promise.resolve({ built: undefined, tree: 'tree' }),
}));
vi.mock('../engine/installManifests.js', () => ({
  ensureTestManifests: async (_: unknown, _paths: unknown, idle: () => Promise<void>) => {
    if (state.changes) await idle();
  },
}));

let count = 0;
let workspace: Workspace;
const prepare = (helps?: boolean): ReturnType<typeof prepareEngine> =>
  prepareEngine(workspace, { dispatches: [] }, helps === undefined ? {} : { helps });

beforeEach(() => {
  state.changes = false;
  count += 1;
  workspace = { name: 'w', engineDir: `/engine-${count}` } as unknown as Workspace;
});

describe('prepareEngine for a run that helps out in another workspace', () => {
  it('is refused where it would wait for the harnesses at work, and leaves the engine to others', async () => {
    const atWork = await prepare();
    state.changes = true;
    await expect(prepare(true)).rejects.toThrow('has to wait for the runs at work there');
    state.changes = false;
    (await prepare(true)).ended();
    atWork.ended();
  });

  it('is refused behind a run that waits for them, before or after it came', async () => {
    const atWork = await prepare();
    state.changes = true;
    const own = prepare();
    const early = prepare(true);
    await expect(early).rejects.toThrow('another run waits there');
    await expect(prepare(true)).rejects.toThrow('another run waits there');
    atWork.ended();
    (await own).ended();
    (await prepare(true)).ended();
  });
});
