// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { preflightEntries, staleControls } from './gateCarry.js';
import type { Declared } from './gateEntries.js';
import type { GateEntry } from './record.js';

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
    const timeout = new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(new Error('the second control never began beside the first'));
      }, 2_000);
    });
    await expect(Promise.race([refused, timeout])).rejects.toThrow(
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

const control = (id: string, deep = false): Declared => ({ ...entry(`control:${id}`), deep });

const ENTRY = (id: string, extra: Partial<GateEntry> = {}): GateEntry => ({
  id: `control:${id}`,
  status: 'pass',
  detail: '',
  durationMs: 1,
  ...extra,
});
const carried = { tree: 't', at: '2026-01-01T00:00:00.000Z', source: 'shared' as const };

describe('staleControls', () => {
  const declared = [control('one'), control('two'), control('deep-one', true), entry('lane:a')];
  const landing = { allControls: true, deep: false };

  it('answers a gate that did not ask for every control, whatever the result carried', () => {
    const found = { entries: [ENTRY('one', { carried }), ENTRY('two', { reused: true })] };
    expect(staleControls(found, declared, { allControls: false, deep: false })).toBeUndefined();
  });

  it('answers a landing gate asked for every control when every landing control ran in the result', () => {
    const found = { entries: [ENTRY('one'), ENTRY('two')] };
    expect(staleControls(found, declared, landing)).toBeUndefined();
    // A deep control a deep result carried is outside that scope.
    const deepResult = {
      deep: true,
      entries: [ENTRY('one'), ENTRY('two'), ENTRY('deep-one', { carried })],
    };
    expect(staleControls(deepResult, declared, landing)).toBeUndefined();
  });

  it.each([
    ['carried', [ENTRY('one'), ENTRY('two', { carried })]],
    ['reused', [ENTRY('one', { reused: true }), ENTRY('two')]],
    ['skipped', [ENTRY('one'), ENTRY('two', { status: 'skipped' })]],
    ['absent', [ENTRY('one')]],
  ])('does not answer a gate asked for every control when one is %s', (_name, entries) => {
    expect(staleControls({ entries }, declared, landing)).toBe(
      'not every control ran in it, and --all-controls asks for every one in its scope'
    );
  });

  it('asks every declared control of a gate that runs the deep entries', () => {
    const deep = { allControls: true, deep: true };
    const ran = { deep: true, entries: [ENTRY('one'), ENTRY('two'), ENTRY('deep-one')] };
    expect(staleControls(ran, declared, deep)).toBeUndefined();
    for (const entries of [
      [ENTRY('one'), ENTRY('two'), ENTRY('deep-one', { carried })],
      [ENTRY('one'), ENTRY('two')],
    ]) {
      expect(staleControls({ deep: true, entries }, declared, deep)).toContain('not every control');
    }
  });

  it('does not take a landing result that lists a deep control as carried', () => {
    const found = { entries: [ENTRY('one'), ENTRY('two'), ENTRY('deep-one', { carried })] };
    for (const asked of [landing, { allControls: false, deep: false }]) {
      expect(staleControls(found, declared, asked)).toBe(
        'it lists control:deep-one as carried, and a landing gate leaves that deep control to the deep run'
      );
    }
    // A control of the landing tier that was carried is the result of a landing gate.
    const fine = { entries: [ENTRY('one', { carried }), ENTRY('two')] };
    expect(staleControls(fine, declared, { allControls: false, deep: false })).toBeUndefined();
  });
});
