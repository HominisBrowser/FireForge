// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { parseIdleSeconds, readInputIdle } from './hostInput.js';

const listing = (...idle: number[]): string =>
  [
    '+-o Root  <class IORegistryEntry, id 0x100000100, retain 28>',
    ...idle.flatMap((value, index) => [
      `  +-o IOHIDSystem  <class IOHIDSystem, id 0x10000${index}>`,
      '    {',
      '      "HIDParameters" = {"HIDClickTime"=500000000}',
      `      "HIDIdleTime" = ${value}`,
      '    }',
    ]),
  ].join('\n');

describe('parseIdleSeconds', () => {
  it('reads the nanoseconds since the last input as seconds', () => {
    expect(parseIdleSeconds(listing(2_500_000_000))).toBe(2.5);
    expect(parseIdleSeconds(listing(0))).toBe(0);
  });

  it('takes the least of several systems, the one a person used last', () => {
    expect(parseIdleSeconds(listing(90_000_000_000, 4_000_000_000))).toBe(4);
  });

  it('says nothing for a listing without the key', () => {
    expect(parseIdleSeconds('')).toBeUndefined();
    expect(parseIdleSeconds('"HIDIdleTime" = <unreadable>')).toBeUndefined();
  });
});

describe('readInputIdle', () => {
  it('gives no reading where the host has no source for it', async () => {
    expect(await readInputIdle('linux')).toBeUndefined();
    expect(await readInputIdle('win32')).toBeUndefined();
  });
});
