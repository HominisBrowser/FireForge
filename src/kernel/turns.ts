// SPDX-License-Identifier: EUPL-1.2
/**
 * Work inside one process that must happen one piece at a time, or a few at a
 * time, in the order it was asked for, and reads that are cheaper together.
 */
import { setImmediate } from 'node:timers/promises';

/** Runs `body` once every body asked for before it has ended. */
export type InTurn = <T>(body: () => Promise<T>) => Promise<T>;

/**
 * A mutex: the bodies given to the function it returns run one after another,
 * first come first served. A body that throws passes its error to its own
 * caller and holds up no later body.
 */
export function inTurns(): InTurn {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(body: () => Promise<T>): Promise<T> => {
    const result = last.then(body);
    last = result.catch(() => undefined);
    return result;
  };
}

/** One of a limited number of slots, held until it is let go. */
export interface Slot {
  /** Whether no slot was free when it was asked for. */
  waited: boolean;
  /** Lets the slot go. Safe to call more than once. */
  release(): void;
}

/**
 * A counting semaphore: the function it returns gives a slot at once while
 * fewer than `limit` are held, and otherwise as soon as one is let go, first
 * come first served. The wait has no end of its own.
 *
 * @param limit - How many slots there are
 */
export function inSlots(limit: number): () => Promise<Slot> {
  let free = limit;
  const waiting: (() => void)[] = [];
  return async () => {
    const waited = free === 0;
    // A slot that is let go is handed to the first in line without becoming free in between.
    if (waited) await new Promise<void>((resolve) => waiting.push(resolve));
    else free -= 1;
    let released = false;
    return {
      waited,
      release() {
        if (released) return;
        released = true;
        const next = waiting.shift();
        if (next === undefined) free += 1;
        else next();
      },
    };
  };
}

/** How long work on this thread goes on before the event loop gets a turn. */
const LONGEST_BLOCK_MS = 20;
let lastTurn = 0;

/**
 * Gives the event loop a turn when none was given for a while. Work that
 * keeps the processor busy calls it between its pieces, so that the output of
 * children, timers and signals are seen meanwhile.
 */
export async function giveTurn(): Promise<void> {
  if (performance.now() - lastTurn < LONGEST_BLOCK_MS) return;
  await setImmediate();
  lastTurn = performance.now();
}

/**
 * Turns a reader of many things into one of single things: what is asked for
 * in one turn of the event loop is read at once. When that fails, each key is
 * read alone, so one that cannot be read fails nobody else's request.
 */
export function inBatches<T>(
  readAll: (keys: readonly string[]) => Promise<ReadonlyMap<string, T>>
): (key: string) => Promise<T | undefined> {
  let open: { keys: string[]; read: Promise<ReadonlyMap<string, T>> } | undefined;
  return async (key) => {
    if (open === undefined) {
      const keys: string[] = [];
      const read = setImmediate().then(() => {
        open = undefined;
        return readAll(keys);
      });
      open = { keys, read };
    }
    open.keys.push(key);
    return (await open.read.catch(() => readAll([key]))).get(key);
  };
}
