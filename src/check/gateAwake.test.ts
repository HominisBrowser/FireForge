// SPDX-License-Identifier: EUPL-1.2
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Project } from '../project/project.js';
import { runGate } from './gate.js';

/** Whether the host is held while the gate waits, at each wait it reaches. */
const seen = vi.hoisted(() => {
  const state = {
    held: 0,
    waits: [] as number[],
    wait: (): Promise<never> => Promise.reject(new Error('unset')),
  };
  // Each wait notes whether the host is held, and ends the gate there.
  state.wait = () => {
    state.waits.push(state.held);
    return Promise.reject(new Error('stopped at the wait'));
  };
  return state;
});

vi.mock('../engine/hostLocks.js', async (original) => ({
  ...(await original<typeof import('../engine/hostLocks.js')>()),
  withHostAwake: async <T>(_host: unknown, body: () => Promise<T>): Promise<T> => {
    seen.held += 1;
    try {
      return await body();
    } finally {
      seen.held -= 1;
    }
  },
}));

vi.mock('./record.js', async (original) => ({
  ...(await original<typeof import('./record.js')>()),
  withGateRun: () => seen.wait(),
  withFeedbackDir: () => seen.wait(),
}));
vi.mock('./gateHead.js', async (original) => ({
  ...(await original<typeof import('./gateHead.js')>()),
  cleanHead: () => Promise.resolve({ repository: '/r', commit: 'a'.repeat(40), tree: 'b' }),
}));
vi.mock('./gateRun.js', async (original) => ({
  ...(await original<typeof import('./gateRun.js')>()),
  lowDisk: () => Promise.resolve(undefined),
}));
vi.mock('./hostSpeed.js', () => ({ slowHost: () => Promise.resolve(undefined) }));

const project = {
  config: { gate: { lanes: [{ id: 'a', deep: false, files: ['browser/a.js'] }] } },
  host: { root: '/host', copies: '/host/copies' },
} as unknown as Project;

beforeEach(() => {
  seen.held = 0;
  seen.waits = [];
});

describe('runGate', () => {
  it.each([
    ['for another gate of the commit', {}],
    ['for the feedback outputs', { only: ['lane:a'] }],
  ])('holds the host awake while it waits %s', async (_wait, options) => {
    await expect(runGate(project, options)).rejects.toThrow('stopped at the wait');
    expect(seen.waits).toEqual([1]);
  });
});
