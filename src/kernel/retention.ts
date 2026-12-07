// SPDX-License-Identifier: EUPL-1.2
/**
 * Which kept records may go: the ones past a count floor and past an age.
 * A record is dropped only when it is not among the newest `floor` and is
 * older than `maxAgeMs`, so a busy host keeps everything of the last hours
 * and an idle one never keeps fewer than the floor.
 */

/** Milliseconds in an hour. */
export const HOUR_MS = 3_600_000;

/** A record with the time it was last written. */
export interface Aged {
  /** Epoch milliseconds, or undefined when it could not be read. */
  readonly mtimeMs: number | undefined;
}

/**
 * The records that may be removed.
 *
 * @param records - Every record of one kind, in any order
 * @param keep - The newest records kept whatever their age
 * @param maxAgeMs - Records younger than this are kept (0 keeps none by age)
 * @param nowMs - The current time
 * @returns Records beyond the `keep` newest and older than `maxAgeMs`; a record whose time is unknown is never returned
 */
export function removable<T extends Aged>(
  records: readonly T[],
  keep: number,
  maxAgeMs: number,
  nowMs: number
): T[] {
  const newestFirst = [...records].sort(
    (a, b) => (b.mtimeMs ?? Infinity) - (a.mtimeMs ?? Infinity)
  );
  return newestFirst
    .slice(Math.max(0, keep))
    .filter((record) => record.mtimeMs !== undefined && nowMs - record.mtimeMs > maxAgeMs);
}
