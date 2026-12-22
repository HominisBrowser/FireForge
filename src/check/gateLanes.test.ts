// SPDX-License-Identifier: EUPL-1.2
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Project } from '../project/project.js';
import type { Declared } from './gateEntries.js';
import type { Head } from './gateHead.js';
import { entryStates } from './gateLanes.js';
import type { ControlStanding } from './proofs.js';

const state = vi.hoisted(() => ({
  standings: [] as ControlStanding[],
  standingsCalls: 0,
}));

vi.mock('./proofs.js', async (original) => ({
  ...(await original<typeof import('./proofs.js')>()),
  controlStandings: () => {
    state.standingsCalls += 1;
    return Promise.resolve(state.standings);
  },
}));

const head: Head = { repository: '/repo', commit: 'a'.repeat(40), tree: 'b'.repeat(40) };

const project = (deepControlsOnChange?: boolean): Project =>
  ({
    root: '/repo',
    paths: { config: '/repo/fireforge.json' },
    config: {
      gate: {
        ...(deepControlsOnChange === undefined ? {} : { deepControlsOnChange }),
      },
    },
  }) as unknown as Project;

const deepControl = (id: string): Declared =>
  ({ id: `control:${id}`, deep: true }) as unknown as Declared;

const deepLane = (id: string): Declared =>
  ({ id: `lane:${id}`, deep: true }) as unknown as Declared;

beforeEach(() => {
  state.standings = [];
  state.standingsCalls = 0;
});

describe('entryStates with deepControlsOnChange', () => {
  it('pulls only deep controls whose own diff, declaration or inputs changed', async () => {
    state.standings = [
      {
        id: 'diff',
        owed: { id: 'diff', reason: 'changed', cause: 'diff', detail: 'its diff changed' },
      },
      {
        id: 'decl',
        owed: {
          id: 'decl',
          reason: 'changed',
          cause: 'declaration',
          detail: 'its declaration changed',
        },
      },
      {
        id: 'input',
        owed: {
          id: 'input',
          reason: 'tree-changed',
          detail: '1 input changed',
          inputs: [{ path: 'src/a.js' }],
          inputCount: 1,
        },
      },
      {
        id: 'shared',
        owed: {
          id: 'shared',
          reason: 'tree-changed',
          detail: '1 input changed',
          inputs: [{ path: 'src/head.js' }],
          inputCount: 1,
          deferred: true,
        },
      },
      {
        id: 'unreadable',
        owed: { id: 'unreadable', reason: 'tree-changed', detail: 'tree changed' },
      },
      {
        id: 'tool',
        owed: {
          id: 'tool',
          reason: 'changed',
          cause: 'tool',
          detail: 'FireForge changed since it was last caught',
        },
      },
      {
        id: 'pin',
        owed: {
          id: 'pin',
          reason: 'changed',
          cause: 'pin',
          detail: 'the pinned Firefox changed since it was last caught',
        },
      },
      { id: 'never', owed: { id: 'never', reason: 'never-run', detail: 'never run' } },
      {
        id: 'clean',
        proof: { tree: head.tree, at: '2026-01-01T00:00:00.000Z', source: 'shared' },
      },
    ];
    const states = await entryStates(
      project(true),
      head,
      [
        deepControl('diff'),
        deepControl('decl'),
        deepControl('input'),
        deepControl('shared'),
        deepControl('unreadable'),
        deepControl('tool'),
        deepControl('pin'),
        deepControl('never'),
        deepControl('clean'),
      ],
      { verified: undefined, deepRef: undefined, deep: false, allLanes: false }
    );
    expect(state.standingsCalls).toBe(1);
    expect(states.map((entry) => [entry.id, entry.state])).toEqual([
      ['control:diff', 'owed'],
      ['control:decl', 'owed'],
      ['control:input', 'owed'],
      ['control:shared', 'deep'],
      ['control:unreadable', 'deep'],
      ['control:tool', 'deep'],
      ['control:pin', 'deep'],
      ['control:never', 'deep'],
      ['control:clean', 'deep'],
    ]);
  });

  it('skips controlStandings when no deep control is declared or deepControlsOnChange is off', async () => {
    const noDeepControls = await entryStates(project(true), head, [deepLane('slow')], {
      verified: undefined,
      deepRef: undefined,
      deep: false,
      allLanes: false,
    });
    expect(noDeepControls).toEqual([
      {
        id: 'lane:slow',
        state: 'deep',
        why: 'a landing gate leaves it to "fireforge gate --deep"',
      },
    ]);
    expect(state.standingsCalls).toBe(0);

    const disabled = await entryStates(project(false), head, [deepControl('diff')], {
      verified: undefined,
      deepRef: undefined,
      deep: false,
      allLanes: false,
    });
    expect(disabled[0]?.state).toBe('deep');
    expect(state.standingsCalls).toBe(0);
  });
});
