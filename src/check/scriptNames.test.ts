// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { scriptNames } from './scriptNames.js';
import { readScript } from './testLoads.js';

describe('scriptNames', () => {
  it.each([
    [
      'a method',
      'const o = { m() { return this[name]; }, f: function () { return this[name]; } };',
    ],
    ['a class', 'class A { x = this[name]; m() { use(this); } static { use(this); } }'],
    ['a function put on an object', 'o.m = function (...args) { return was.apply(this, args); };'],
    ['a written name of the scope', 'this.a; this["a"]; globalThis.a;'],
    [
      'a definition on the scope',
      'ChromeUtils.defineESModuleGetters(this, { A: "resource://a" });',
    ],
  ])('reads no use of the scope in %s', (_what, text) => {
    const script = readScript(text);
    expect(script && scriptNames(script).opaque).toBe(false);
  });

  it.each([
    ['a task', 'add_task(async function () { this[name]; });'],
    ['a function put on the scope', 'this.m = function () { return this[name]; };'],
    ['an arrow function of a task', 'add_task(() => { use([this]); });'],
    ['a top-level function', 'function f() { return Object.keys(this); }'],
  ])('reads a use of the scope in %s', (_what, text) => {
    const script = readScript(text);
    expect(script && scriptNames(script).opaque).toBe(true);
  });
});
