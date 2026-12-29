// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { loadProject, type Project } from '../project/project.js';
import { makeEngineProject } from '../testing/engine.js';
import { initRepo } from '../testing/git.js';
import { useTempDir } from '../testing/temp.js';
import { gatedEntries, owedToRun, preflightEntries } from './gateCarry.js';
import type { Declared } from './gateEntries.js';
import { headCommit } from './gateHead.js';

const dir = useTempDir();

const entry = (id: string, preflight?: () => Promise<void>): Declared => ({
  id,
  run: () => Promise.resolve({ pass: true, detail: '' }),
  deep: false,
  ...(preflight === undefined ? {} : { preflight }),
});

const refusing = (message: string) => (): Promise<void> =>
  Promise.reject(new FireForgeError('negative-control', message, { hint: 'How a diff is read.' }));

describe('preflightEntries', () => {
  it('passes entries that have nothing to judge or judge fine', async () => {
    await expect(
      preflightEntries([entry('lane:a'), entry('control:fine', () => Promise.resolve())])
    ).resolves.toBeUndefined();
  });

  it('names the control that cannot run', async () => {
    const refused = preflightEntries([
      entry('control:fine', () => Promise.resolve()),
      entry('control:stale', refusing('The control does not apply to browser/a.js.')),
    ]);
    await expect(refused).rejects.toMatchObject({
      code: 'negative-control',
      exitCode: ExitCode.GENERAL_ERROR,
      hint: 'How a diff is read.',
      message: 'control:stale cannot run: The control does not apply to browser/a.js.',
    });
  });

  it('names every control that cannot run in one stop', async () => {
    const refused = preflightEntries([
      entry('control:one', refusing('first reason')),
      entry('control:two', () => Promise.resolve()),
      entry('control:three', refusing('second reason')),
    ]);
    await expect(refused).rejects.toThrow(
      '2 declared controls cannot run:\n  control:one: first reason\n  control:three: second reason'
    );
  });

  it('judges several controls at once and names the refused in the order declared', async () => {
    // Each preflight ends only once the other has begun: one after another, neither ever would.
    const signal = (): { reached: Promise<void>; reach: () => void } => {
      let reach = (): void => undefined;
      const reached = new Promise<void>((resolve) => {
        reach = resolve;
      });
      return { reached, reach };
    };
    const one = signal();
    const two = signal();
    const refused = preflightEntries([
      entry('control:one', async () => {
        one.reach();
        await two.reached;
        // The first declared refuses last.
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        throw new FireForgeError('negative-control', 'first reason');
      }),
      entry('control:two', async () => {
        two.reach();
        await one.reached;
        throw new FireForgeError('negative-control', 'second reason');
      }),
    ]);
    await expect(refused).rejects.toThrow(
      '2 declared controls cannot run:\n  control:one: first reason\n  control:two: second reason'
    );
  });

  it('lets anything that is not a refusal through as it is', async () => {
    const broken = new TypeError('a bug');
    await expect(preflightEntries([entry('control:x', () => Promise.reject(broken))])).rejects.toBe(
      broken
    );
  });
});

describe('owedToRun', () => {
  it('owes every control a run when how they stand cannot be read, one named as evidence too', async () => {
    const control = { diff: 'a.diff', test: 'browser/a.js', assertions: ['holds'] };
    const made = await makeEngineProject(dir(), {
      config: {
        gate: {
          controls: [
            { id: 'one', ...control },
            { id: 'look', ...control },
          ],
          acceptance: [{ id: 'eye', reason: 'r', evidence: ['control:look'] }],
        },
      },
      files: { '.gitignore': 'engine/\n.fireforge/\n', 'furnace.json': '{ not json' },
    });
    await initRepo(made.root);
    const project = await loadProject(made.root, { FIREFORGE_HOME: join(dir(), 'home') });
    const declared = [entry('lane:a'), entry('control:one'), entry('control:look')];
    expect(await owedToRun(project, await headCommit(project), declared)).toEqual([
      'control:one',
      'control:look',
    ]);
  });
});

describe('gatedEntries', () => {
  const declared = [entry('lane:a'), entry('control:one'), entry('control:look'), entry('run:x')];
  const project = {
    config: { gate: { acceptance: [{ id: 'eye', reason: 'r', evidence: ['control:look'] }] } },
  } as unknown as Project;
  const ids = (asked: { deep: boolean; allControls: boolean }): string[] =>
    gatedEntries(project, declared, asked).map(({ id }) => id);

  it('leaves a landing gate the controls an acceptance names as evidence and no other', () => {
    expect(ids({ deep: false, allControls: false })).toEqual(['lane:a', 'control:look', 'run:x']);
  });

  it('gives a deep run and a gate asked for every control all of them', () => {
    const all = ['lane:a', 'control:one', 'control:look', 'run:x'];
    expect(ids({ deep: true, allControls: false })).toEqual(all);
    expect(ids({ deep: false, allControls: true })).toEqual(all);
  });
});
