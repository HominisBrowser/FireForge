// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { conditionHolds, type ConditionValue } from './condition.js';

const LINUX = new Map<string, ConditionValue>([
  ['os', 'linux'],
  ['bits', 64],
  ['debug', false],
  ['asan', true],
  ['toolkit', ''],
]);

describe('conditionHolds', () => {
  it.each([
    ["os == 'mac'", false],
    ['os == "linux"', true],
    ["os != 'mac' && bits == 64", true],
    ['bits >= 32 && bits < 64', false],
    ['debug || asan', true],
    ['!debug', true],
    ['toolkit', false],
    ['true', true],
    ['asan == 1', true],
    // && binds tighter than ||, and ! only what follows it.
    ["asan || debug && os == 'mac'", true],
    ["(asan || debug) && os == 'mac'", false],
    ['!debug == asan', true],
  ])('reads %s', (text, holds) => {
    expect(conditionHolds(text, LINUX)).toBe(holds);
  });

  it('has no answer where one depends on a name it does not know, and one where it does not', () => {
    expect(conditionHolds("os_version == '15.30'", LINUX)).toBeUndefined();
    expect(conditionHolds('!fission', LINUX)).toBeUndefined();
    expect(conditionHolds("os == 'linux' && fission", LINUX)).toBeUndefined();
    expect(conditionHolds("os == 'mac' && fission", LINUX)).toBe(false);
    expect(conditionHolds('fission && debug', LINUX)).toBe(false);
    expect(conditionHolds('fission || asan', LINUX)).toBe(true);
    expect(conditionHolds('fission || debug', LINUX)).toBeUndefined();
  });

  it.each([
    '',
    'os ==',
    'os = 1',
    '(debug',
    'debug)',
    'debug asan',
    '&& debug',
    'os < 3',
    "os == 'x",
  ])('has no answer for %j', (text) => {
    expect(conditionHolds(text, LINUX)).toBeUndefined();
  });
});
