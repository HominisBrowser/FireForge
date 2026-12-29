// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { sharedText, words } from './sharedScope.js';

const TAKEN = new Set(['helper', 'gShim', 'Array']);

describe('words', () => {
  it('finds every name a text may declare or use, in comments and strings too', () => {
    expect(words('/** {Foo} */ let añb$_1 = obj.prop + "in string";')).toEqual([
      'Foo',
      'let',
      'añb$_1',
      'obj',
      'prop',
      'in',
      'string',
    ]);
  });
});

describe('sharedText', () => {
  it('exports every top-level name, and leaves the lines where they are', () => {
    const source = [
      'const { a, b: [c = 1, ...d], ...e } = thing();',
      'let f;',
      'for (var g of []) { var h; let inBlock; }',
      'function i() { var inside; }',
      'class J {}',
      '() => { var k; };',
    ].join('\n');
    expect(sharedText(source, TAKEN)).toBe(`${source}\nexport { a, c, d, e, f, g, h, i, J };\n`);
    expect(sharedText('ok(1);', TAKEN)).toBe('ok(1);\nexport {  };\n');
  });

  it('writes the `this` of the script as what it is, and no other', () => {
    expect(sharedText('load("x", this, { a: this });\nfunction f() { this.a; }', TAKEN)).toBe(
      'load("x", globalThis, { a: globalThis });\nfunction f() { this.a; }\nexport { f };\n'
    );
    const own = 'const o = { m() { return this; }, f: function () { return () => this; } };';
    expect(sharedText(own, TAKEN)).toBe(`${own}\nexport { o };\n`);
  });

  it('takes a test whose types name what is no property of `window`', () => {
    const own = [
      '/** Calls a, then b.',
      ' * @type {{ x?: string, y?: string }} */',
      'let x;',
      'function a() { var y; }',
      'var b;',
      'window.x[b].y;',
    ].join('\n');
    expect(sharedText(own, TAKEN)).toBe(`${own}\nexport { x, a, b };\n`);
  });

  it('refuses a test whose errors it could hide', () => {
    for (const source of [
      // It does not parse as a script.
      'const = 1;',
      'await Promise.resolve();',
      'import "x:y";',
      // `await` is a name in a script, and an operator in a module.
      'await (1);',
      // It makes the script a CommonJS module.
      'module.exports = 1;',
      'const x = require("x");',
      // The script's `this`, captured.
      'const f = () => this;',
      'class A { [this.name]() {} }',
      '/** @type {typeof this} */ let x;',
      // It hides an error only a module has, and the value behind it is `any`.
      'var a = 1;\n// @ts-ignore\nwindow.a;',
      '/* @ts-expect-error */ this.a;',
      // It brings in other names.
      '/// <reference path="./other.js" />\n',
      '/** @import { T } from "x:y" */',
      // A name something else declares or uses.
      'const helper = 1;',
      'function gShim() {}',
      'if (a) { var Array; }',
      '/** @typedef {{ a: {} }} helper */',
      '/** @typedef {"}x"} helper */',
      '/**\n * @callback\n * gShim\n * @param {number} a\n */',
      // A type whose name cannot be read.
      '/** @typedef {number} */',
      // A global of its own whose name is that of a property as well, in its code.
      'var a = 1; window.a;',
      'function a() {} self.a();',
      'if (b) { var a = 1; } window["a"];',
      'var a = 1; window[`a`];',
      'var a = 1; const { a: b } = window;',
      'var a = 1; let b = c ? { a: "text" } : {}; b = window;',
      // And in a type.
      'var a = 1; /** @type {{ a?: string }} */ let x;',
      'function a() {} /** @type {{ a?(): string }} */ let x;',
      '{ var a; } /** @type {Partial<Record<"a", string>>} */ let x;',
      '/**\n * @typedef {object} T\n * @property {string=} a\n */ var a;',
      '/** @param {object} o\n * @param {string} [o.a] */ var b = (o) => {}, a;',
    ]) {
      expect(sharedText(source, TAKEN), source).toBeUndefined();
    }
  });
});
