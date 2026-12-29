// SPDX-License-Identifier: EUPL-1.2
import { afterEach, describe, expect, it, vi } from 'vitest';

import { countWait, tallyingWaits } from '../kernel/lock.js';
import { held as latch } from '../testing/wait.js';
import { idleMs, sideBySide, under } from './sideBySide.js';

afterEach(() => {
  vi.useRealTimers();
});

const held = { release: (): Promise<void> => Promise.resolve() };

describe('idleMs', () => {
  it.each([
    { name: 'no part', spans: [], idle: 0 },
    { name: 'parts at work from the start', spans: [span(0, 10), span(0, 30)], idle: 0 },
    { name: 'every part in line at first', spans: [span(7, 20), span(5, 10)], idle: 5 },
    { name: 'one part in line while another works', spans: [span(0, 10), span(10, 20)], idle: 0 },
    {
      name: 'the last part in line after the others ended',
      spans: [span(5, 10), span(15, 20)],
      idle: 10,
    },
    {
      name: 'a long part over the gaps of the short ones',
      spans: [span(0, 30), span(5, 10), span(20, 25)],
      idle: 0,
    },
  ])('counts the time no part was at work: $name', ({ spans, idle }) => {
    expect(idleMs(0, spans)).toBe(idle);
  });
});

function span(from: number, to: number): { from: number; to: number } {
  return { from, to };
}

describe('parts side by side', () => {
  it('count for the run the time none of them was at work, and none of the waits of a part beside one at work', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000);
    const slot = latch();
    const working = latch();
    const first = latch();
    const second = latch();
    const { waitedMs } = await tallyingWaits(async () => {
      const beside = sideBySide();
      // The first part stands in line for its hold until 1600, the way a lock counts it.
      const inLine = beside.part(
        async () => {
          await slot.until;
          countWait(1_000);
          return held;
        },
        async () => {
          // A wait inside its work, for a port or a turn, is the part's own.
          countWait(Date.now() - 50);
          working.end();
          await first.until;
        }
      );
      const atOnce = beside.part(
        () => Promise.resolve(held),
        () => second.until
      );
      vi.setSystemTime(1_300);
      second.end();
      await atOnce;
      vi.setSystemTime(1_600);
      slot.end();
      await working.until;
      vi.setSystemTime(2_000);
      first.end();
      await inLine;
      beside.ended();
    });
    // From 1300, when the part at work ended, to 1600, when the one in line got its hold.
    expect(waitedMs).toBe(300);
  });

  it('count the wait of the first part although a later one found its hold free', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000);
    const { waitedMs } = await tallyingWaits(async () => {
      const beside = sideBySide();
      const work = (): Promise<void> => {
        vi.setSystemTime(Date.now() + 100);
        return Promise.resolve();
      };
      await beside.part(() => {
        vi.setSystemTime(1_500);
        countWait(1_000);
        return Promise.resolve(held);
      }, work);
      // It had no workspace before the first part ended.
      await beside.part(() => Promise.resolve(held), work);
      beside.ended();
    });
    expect(waitedMs).toBe(500);
  });

  it('count nothing when a part was at work throughout', async () => {
    const { waitedMs } = await tallyingWaits(async () => {
      const beside = sideBySide();
      await Promise.all([
        beside.part(
          () => Promise.resolve(held),
          () => Promise.resolve()
        ),
        beside.part(
          () => Promise.resolve(held),
          () => Promise.resolve()
        ),
      ]);
      beside.ended();
    });
    expect(waitedMs).toBe(0);
  });

  it('let the hold of a part go when its work throws, as one part alone does', async () => {
    const released: string[] = [];
    const hold = (name: string) => () =>
      Promise.resolve({
        release: () => {
          released.push(name);
          return Promise.resolve();
        },
      });
    const failing = (): Promise<never> => Promise.reject(new Error('red'));
    await expect(sideBySide().part(hold('beside'), failing)).rejects.toThrow('red');
    await expect(under(hold('alone'), failing)).rejects.toThrow('red');
    expect(released).toEqual(['beside', 'alone']);
  });
});
