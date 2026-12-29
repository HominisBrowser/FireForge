// SPDX-License-Identifier: EUPL-1.2
/**
 * What a test run waited when its parts work side by side, each with a
 * browser of its own. A lock counts every wait for the work it was part of,
 * which is right for one browser and wrong for several: a part that stands
 * in line for a browser slot while another part works waits for its own run,
 * and the waits of parts that stand in line together are one wait, not their
 * sum. So each part's waits are kept from that count, and the run counts
 * once the time none of its parts was at work.
 */
import { countWait, tallyingWaits } from '../kernel/lock.js';

/** A hold of the host a part works under, such as a browser slot. */
interface Held {
  release(): Promise<void>;
}

/** When a part began its work and ended, in milliseconds since the epoch. */
interface WorkSpan {
  from: number;
  to: number;
}

/**
 * How long, after `since`, none of the parts of a run was at work before the
 * last of them ended: the time every part still to end stood in line.
 *
 * @param since - When the parts were started, in milliseconds since the epoch
 * @param spans - The work of each part
 */
export function idleMs(since: number, spans: readonly WorkSpan[]): number {
  let idle = 0;
  let covered = since;
  for (const span of spans.toSorted((a, b) => a.from - b.from)) {
    if (span.from > covered) idle += span.from - covered;
    covered = Math.max(covered, span.to);
  }
  return idle;
}

/**
 * Runs `work` under the hold `taking` gives, and lets the hold go.
 *
 * @param taking - Takes the hold, waiting for it where it must
 * @param work - The work
 */
export async function under<T>(taking: () => Promise<Held>, work: () => Promise<T>): Promise<T> {
  const held = await taking();
  try {
    return await work();
  } finally {
    await held.release();
  }
}

/** The parts of one run that work side by side. */
export interface SideBySide {
  /** As {@link under}, for one of the parts: its work begins when it has its hold, if it had to wait for it. */
  part<T>(taking: () => Promise<Held>, work: () => Promise<T>): Promise<T>;
  /** Counts what the run waited, once every part has ended. */
  ended(): void;
}

/**
 * Starts the count of what parts wait, from when the first of them asks for its hold.
 *
 * @returns What each part runs through, and what counts the run's wait at their end
 */
export function sideBySide(): SideBySide {
  let since: number | undefined;
  const spans: WorkSpan[] = [];
  return {
    async part(taking, work) {
      const asked = Date.now();
      since ??= asked;
      const { value: held, waitedMs } = await tallyingWaits(taking);
      const from = waitedMs > 0 ? Date.now() : asked;
      try {
        return (await tallyingWaits(work)).value;
      } finally {
        spans.push({ from, to: Date.now() });
        await held.release();
      }
    },
    ended() {
      const idle = since === undefined ? 0 : idleMs(since, spans);
      if (idle > 0) countWait(Date.now() - idle);
    },
  };
}
