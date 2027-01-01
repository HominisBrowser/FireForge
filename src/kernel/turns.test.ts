// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { held } from '../testing/wait.js';
import { giveTurn, inSlots, inTurns } from './turns.js';

describe('inTurns', () => {
  it('runs the bodies one at a time, in the order they were asked for', async () => {
    const turn = inTurns();
    const first = held();
    const events: string[] = [];
    const a = turn(async () => {
      events.push('a starts');
      await first.until;
      events.push('a ends');
    });
    const b = turn(() => {
      events.push('b starts');
      return Promise.resolve();
    });
    // b has been asked for and waits: a still holds the turn.
    await Promise.resolve();
    expect(events).toEqual(['a starts']);
    first.end();
    await Promise.all([a, b]);
    expect(events).toEqual(['a starts', 'a ends', 'b starts']);
  });

  it('hands a failure to its own caller and holds up no later body', async () => {
    const turn = inTurns();
    const failed = turn(() => Promise.reject(new Error('boom')));
    const next = turn(() => Promise.resolve('went on'));
    await expect(failed).rejects.toThrow('boom');
    await expect(next).resolves.toBe('went on');
  });
});

describe('giveTurn', () => {
  it('lets what waits for the event loop run once the thread was busy for a while', async () => {
    await giveTurn();
    let ran = false;
    setImmediate(() => (ran = true));
    const since = performance.now();
    while (performance.now() - since < 40);
    await giveTurn();
    expect(ran).toBe(true);
  });
});

describe('inSlots', () => {
  it('gives the slots at once while some are free, and then in the order they were asked for', async () => {
    const slots = inSlots(2);
    const [a, b] = [await slots(), await slots()];
    expect([a.waited, b.waited]).toEqual([false, false]);
    const events: string[] = [];
    const later = ['c', 'd'].map(async (name) => {
      const slot = await slots();
      events.push(name);
      return slot;
    });
    // A turn of the event loop settles everything that waits for nobody.
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual([]);
    a.release();
    const c = await later[0];
    // Let go twice, a slot is given away once.
    a.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual(['c']);
    b.release();
    const d = await later[1];
    expect([c?.waited, d?.waited]).toEqual([true, true]);
    c?.release();
    d?.release();
    expect((await slots()).waited).toBe(false);
  });
});
