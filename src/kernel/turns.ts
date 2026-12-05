// SPDX-License-Identifier: EUPL-1.2
/**
 * Work that must happen one piece at a time inside one process, in the order
 * it was asked for.
 */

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
