// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { removable } from './retention.js';

const HOUR = 3_600_000;
const at = (
  name: string,
  hoursAgo: number | undefined
): { name: string; mtimeMs: number | undefined } => ({
  name,
  mtimeMs: hoursAgo === undefined ? undefined : 100 * HOUR - hoursAgo * HOUR,
});
const names = (records: readonly { name: string }[]): string[] => records.map((r) => r.name);

describe('removable', () => {
  const records = [at('a', 1), at('b', 30), at('c', 2), at('d', 50), at('e', 25)];

  it('keeps what is young and the newest floor, and drops the rest', () => {
    // newest first: a(1h) c(2h) e(25h) b(30h) d(50h); the floor of 2 keeps a and c
    expect(names(removable(records, 2, 24 * HOUR, 100 * HOUR))).toEqual(['e', 'b', 'd']);
  });

  it('keeps a record inside the age even beyond the floor', () => {
    expect(names(removable(records, 1, 3 * HOUR, 100 * HOUR))).toEqual(['e', 'b', 'd']);
    expect(names(removable(records, 1, 26 * HOUR, 100 * HOUR))).toEqual(['b', 'd']);
  });

  it('keeps the floor however old', () => {
    expect(names(removable(records, 5, 0, 100 * HOUR))).toEqual([]);
    expect(names(removable(records, 3, 0, 100 * HOUR))).toEqual(['b', 'd']);
  });

  it('is a count alone when the age is zero', () => {
    expect(names(removable(records, 4, 0, 100 * HOUR))).toEqual(['d']);
  });

  it('never returns a record whose time is unknown', () => {
    expect(names(removable([at('x', undefined), at('y', 90)], 0, HOUR, 100 * HOUR))).toEqual(['y']);
  });
});
