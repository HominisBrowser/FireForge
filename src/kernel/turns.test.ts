// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { inTurns } from './turns.js';

/** A promise a test settles by hand. */
function held(): { until: Promise<void>; end: () => void } {
  let end = (): void => undefined;
  const until = new Promise<void>((resolve) => {
    end = resolve;
  });
  return { until, end };
}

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
