// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import {
  blankCssComments,
  cssVarReferences,
  customProperties,
  foreignVariables,
  parseCss,
  rawColors,
} from './css.js';

describe('parseCss', () => {
  it('reads blocks, nesting and custom-property declarations with their lines', () => {
    const sheet = parseCss(
      ':root {\n  --a: 1;\n  --b: calc(1px + 2px); /* c */\n}\n@media (x) {\n  :root {\n    --a: 2;\n  }\n}\n'
    );
    expect(sheet.blocks.map((block) => [block.selector, block.open, block.close])).toEqual([
      [':root', 0, 3],
      ['@media (x)', 4, 8],
      [':root', 5, 7],
    ]);
    expect(sheet.declarations.map((d) => [d.name, d.value, d.line, d.block.selector])).toEqual([
      ['--a', '1', 1, ':root'],
      ['--b', 'calc(1px + 2px)', 2, ':root'],
      ['--a', '2', 6, ':root'],
    ]);
    expect(sheet.blocks[2]?.parent?.selector).toBe('@media (x)');
  });

  it('ignores braces, semicolons and declarations in comments and strings', () => {
    const sheet = parseCss(
      ':root {\n  /* --x: 1; } */\n  --a: "}{;"; /* { */\n  --b: url("a;b"); \n}\n--c: 3;\n'
    );
    expect(sheet.blocks).toHaveLength(1);
    expect(sheet.blocks[0]?.close).toBe(4);
    expect(sheet.declarations.map((d) => d.name)).toEqual(['--a', '--b']);
    expect(sheet.declarations[0]?.value).toBe('"}{;"');
  });

  it('does not end a declaration at a semicolon inside parentheses', () => {
    const sheet = parseCss(':root { --img: url(data:image/png;base64,AAA=); --next: 1; }\n');
    expect(sheet.declarations.map((d) => [d.name, d.value])).toEqual([
      ['--img', 'url(data:image/png;base64,AAA=)'],
      ['--next', '1'],
    ]);
  });

  it('reports a block that never closes and keeps what it read', () => {
    const sheet = parseCss(':root {\n  --a: 1;\n');
    expect(sheet.blocks[0]?.close).toBe(-1);
    expect(sheet.declarations).toHaveLength(1);
  });

  it('keeps comment text and positions', () => {
    const sheet = parseCss('/* one */\n/*\n * two\n */\n');
    expect(sheet.comments).toEqual([
      { text: ' one ', start: 0, end: 0 },
      { text: '\n * two\n ', start: 1, end: 3 },
    ]);
  });

  it('reads a long line of repeated openers', () => {
    expect(parseCss(`${'/*'.repeat(200_000)}\n${':root['.repeat(100_000)}`).blocks).toEqual([]);
    expect(parseCss(`${'"'.repeat(200_000)}\n`).declarations).toEqual([]);
  });
});

describe('declarations', () => {
  it('reads properties and custom properties, never a selector with a pseudo-class', () => {
    const sheet = parseCss(
      'a:hover,\nb { color: red; --x: 1 /* c */ }\n.c { &:focus { gap: 0 } }\n'
    );
    expect(sheet.declarations.map((d) => [d.name, d.value, d.line])).toEqual([
      ['color', 'red', 1],
      ['--x', '1', 1],
      ['gap', '0', 2],
    ]);
    expect(customProperties(sheet).map((d) => d.name)).toEqual(['--x']);
  });
});

describe('blankCssComments', () => {
  it('keeps newlines, runs an unclosed comment to the end and leaves strings alone', () => {
    expect(blankCssComments('a /* b\nc */ d /* e')).toBe('a     \n     d     ');
    expect(blankCssComments('a { content: "/*" } b')).toBe('a { content: "/*" } b');
  });
});

describe('cssVarReferences and foreignVariables', () => {
  it('reads references outside comments and strings, with their fallbacks', () => {
    const sheet = parseCss(
      'a {\n  color: var(--b, red); /* var(--c) */\n  content: "var(--d)";\n  gap: var( --e);\n}\n'
    );
    expect(cssVarReferences(sheet)).toEqual([
      { name: '--b', line: 1, fallback: true },
      { name: '--e', line: 3, fallback: false },
    ]);
  });

  it('reads a reference that spans lines and ignores a longer function name', () => {
    const sheet = parseCss('a {\n  color: var(\n    --b);\n  gap: my-var(--c);\n}\n');
    expect(cssVarReferences(sheet)).toEqual([{ name: '--b', line: 2, fallback: false }]);
  });

  it('leaves out prefixed, accepted and locally declared properties', () => {
    const sheet = parseCss(
      'a { --own: 1; color: var(--own) var(--mine-x) var(--ok) var(--x) var(--x); }'
    );
    expect(foreignVariables(sheet, '--mine-', new Set(['--ok'])).map((ref) => ref.name)).toEqual([
      '--x',
      '--x',
    ]);
  });
});

describe('rawColors', () => {
  it.each([
    ['a { color: #fff; }', ['#fff']],
    [
      'a { color: #A1B2C3D4; background: rgb(1 2 3) hsla(1, 2%, 3%, 0.5); }',
      ['#A1B2C3D4', 'rgb(', 'hsla('],
    ],
    [
      'a { color: oklch(0.7 0.1 200); fill: oklab(1 0 0) lab(1 0 0) lch(1 0 0) hwb(1 0% 0%); }',
      ['oklch(', 'oklab(', 'lab(', 'lch(', 'hwb('],
    ],
    ['a { color: color(display-p3 1 0 0); fill: RGB(1 2 3); }', ['color(', 'RGB(']],
    ['a { color: rgb(from var(--x) r g b / 0.5); fill: oklch( from  var(--x) l c h); }', []],
    ['a { color: rgb(from #fff r g b); }', ['rgb(', '#fff']],
    [
      'a { color: rgb(from var(--x) 255 0 0); fill: HSL(from var(--x, var(--y)) 20deg none 5% / alpha); }',
      ['rgb(', 'HSL('],
    ],
    [
      'a { color: color(from var(--x) display-p3 1 0 0); fill: color(from var(--x) srgb r g b); }',
      ['color('],
    ],
    [
      'a { color: hsl(from var(--x) h 50% 50%); fill: oklch(from var(--x) 0.5 0.1 calc(h + 20)); }',
      [],
    ],
    ['a { color: oklch(var(--l) var(--c) calc(var(--h, 0) * 1deg) / 0.2); }', []],
    ['a { color: rgb(var(--rgb)); fill: rgb(var(--rgb) / calc(1 - var(--a))); }', []],
    [
      'a { color: color(srgb var(--r) var(--g) var(--b)); fill: color(--mine var(--rgb) / calc(1 / 2)); }',
      [],
    ],
    ['a { color: color(var(--all)); fill: COLOR(srgb var(--r) 0 0); }', ['COLOR(']],
    ['a { color: rgb(calc((1 + (2 * (3 + 4))) * var(--r)), var(--g), var(--b)); }', []],
    ['a { color: rgb(calc((1 + 1) * 2), var(--g), var(--b)); }', ['rgb(']],
    [
      'a { color: oklch(var(--l)var(--c)var(--h)/.5); fill: oklch(var(--l) var(--c)250); }',
      ['oklch('],
    ],
    ['a { color: rgb(var(--r, rgb(1 2 3)) var(--g) var(--b)); }', ['rgb(']],
    ['a { color: hsl(210 50% var(--l)); }', ['hsl(']],
    ['a { color: oklch(var(--l) 0.2 250); }', ['oklch(']],
    ['a { color: rgba(var(--rgb), 0.5); fill: hsla(var(--h), var(--s), var(--l), 50%); }', []],
    [
      'a { color: rgb(var(--r), var(--g), 128); fill: rgba(1, 2, 3, var(--a)); }',
      ['rgb(', 'rgba('],
    ],
    ['a { color: rgb(max(0, var(--r)) clamp(0, 1 + (2 * var(--g)), 9) var(--b)); }', []],
    ['a { color: rgb(max(0, 1) var(--g) var(--b)); fill: rgb(my-var(--r)); }', ['rgb(', 'rgb(']],
    [
      'a { color: rgb(from color-mix(in lab, var(--x), var(--y)) r g b / 0.5); fill: lab(from red l a b); }',
      ['lab('],
    ],
    ['a { color: oklch(var(--l) var(--c) calc(20 * 1deg)); }', ['oklch(']],
    ['a { color: rgb(var(--r) 1 2) rgb(var(--g) / 1); }', ['rgb(']],
    ['a { color: color-mix(in lab, var(--x), var(--y)); fill: var(--light-color); }', []],
    ['#add-button, #fade-in, #bad { margin: 0 }', []],
    ['a { background: url("x.svg#fab"); filter: url(#bee); content: "#fff"; }', []],
    ['/* #fff */ a { color: var(--x); }', []],
    ['a { --accent: #123456; }', ['#123456']],
    ['a { grid-area: c#d; }', []],
  ])('%j -> %j', (css, colors) => {
    expect(rawColors(parseCss(css)).map((color) => color.text)).toEqual(colors);
  });

  it('reports the line of a colour in a value spanning lines', () => {
    expect(rawColors(parseCss('a {\n  border: 1px solid\n    #abc;\n}\n'))).toEqual([
      { line: 2, text: '#abc' },
    ]);
  });
});
