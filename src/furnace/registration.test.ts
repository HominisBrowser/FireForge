// SPDX-License-Identifier: EUPL-1.2
import { parse } from 'acorn';
import { describe, expect, it } from 'vitest';

import { SYNTHETIC_FIREFOX_FILES } from '../testing/firefox.js';
import {
  elementEntries,
  elementJarEntry,
  missingJarFiles,
  planJar,
  registerElement,
  unregisterElement,
} from './registration.js';

const JAR = String(SYNTHETIC_FIREFOX_FILES['toolkit/content/jar.mn']);
const ELEMENTS = String(SYNTHETIC_FIREFOX_FILES['toolkit/content/customElements.js']);

const lines = (text: string): string[] => text.split('\n');
const parses = (text: string): void => {
  parse(text, { ecmaVersion: 'latest', sourceType: 'script' });
};

describe('planJar', () => {
  it('adds a component’s files among the element lines, in tag order, with the neighbour’s layout', () => {
    const wanted = ['moz-chip.mjs', 'moz-chip.css'].map((file) =>
      elementJarEntry('widgets/moz-chip', file)
    );
    const rows = lines(planJar(JAR, wanted, []));
    const at = (needle: string): number => rows.findIndex((row) => row.includes(needle));
    expect(at('moz-card.mjs')).toBeLessThan(at('moz-chip.css'));
    expect(at('moz-chip.css')).toBeLessThan(at('moz-chip.mjs'));
    expect(at('moz-chip.mjs')).toBeLessThan(at('moz-toggle.mjs'));
    expect(rows[at('moz-chip.css')]).toBe(
      '   content/global/elements/moz-chip.css    (widgets/moz-chip/moz-chip.css)'
    );
  });

  it('keeps an existing line, never duplicating it, and canonicalizes order regardless of deployment history', () => {
    const wanted = ['moz-card.css', 'moz-card.mjs'].map((file) =>
      elementJarEntry('widgets/moz-card', file)
    );
    const once = planJar(JAR, wanted, []);
    expect(planJar(once, wanted, [])).toBe(once);
    expect(lines(once).filter((row) => row.includes('moz-card.css'))).toHaveLength(1);
    expect(lines(once).filter((row) => row.includes('moz-card.mjs'))).toHaveLength(1);

    // Incremental deployment (deploy B then add A & C) must match fresh deployment byte-for-byte,
    // even when the manifest section has unsorted upstream entries (like real toolkit/content/jar.mn).
    const unsortedBase = [
      'toolkit.jar:',
      '   content/global/elements/videocontrols.js    (widgets/videocontrols.js)',
      '   content/global/elements/tree.js             (widgets/tree.js)',
      '   content/global/elements/wizard.js           (widgets/wizard.js)',
      '   content/global/vendor/lit.all.mjs           (widgets/vendor/lit.all.mjs)',
      '',
    ].join('\n');
    const firstBatch = [
      elementJarEntry('widgets/moz-hominis-checkbox', 'moz-hominis-checkbox.css'),
      elementJarEntry(
        'widgets/moz-hominis-workspace-switcher',
        'moz-hominis-workspace-switcher-new-identity.mjs'
      ),
    ];
    const secondBatch = [
      ...firstBatch,
      elementJarEntry('widgets/moz-hominis-bookmarks', 'moz-hominis-bookmarks-add.mjs'),
      elementJarEntry('widgets/moz-hominis-peek', 'moz-hominis-peek.css'),
    ];
    const incremental = planJar(planJar(unsortedBase, firstBatch, []), secondBatch, []);
    const fresh = planJar(unsortedBase, secondBatch, []);
    expect(incremental).toBe(fresh);
  });

  it('drops the lines of files that are gone and leaves every other line of their directory', () => {
    const text = planJar(
      JAR,
      [elementJarEntry('widgets/moz-toggle', 'moz-toggle-extra.mjs')],
      [elementJarEntry('widgets/moz-card', 'moz-card.css')]
    );
    expect(text).not.toContain('moz-card.css');
    expect(text).toContain('moz-card.mjs');
    expect(text).toContain('moz-toggle.mjs');
    expect(text).toContain('moz-toggle-extra.mjs');
    expect(text).toContain('findbar.js');
  });

  it('leaves a line that packages a component’s file under another name', () => {
    const other = '   content/global/skin/moz-card.css    (widgets/moz-card/moz-card.css)\n';
    const jar = `${JAR}${other}`;
    const card = [elementJarEntry('widgets/moz-card', 'moz-card.css')];
    const own = 'content/global/elements/moz-card.css';
    for (const text of [planJar(jar, card, []), planJar(jar, card, card)]) {
      expect(text).toContain(other);
      expect(text).toContain(own);
    }
    expect(planJar(jar, [], card)).toBe(jar.replace(/.*elements\/moz-card\.css.*\n/, ''));
  });

  it('refuses a target upstream registers with another source', () => {
    const clash = [
      { target: 'content/global/elements/moz-toggle.mjs', source: 'widgets/x/moz-toggle.mjs' },
    ];
    expect(() => planJar(JAR, clash, [])).toThrow(/different source/);
  });

  it('names the wanted lines a manifest lacks', () => {
    const wanted = [
      elementJarEntry('widgets/moz-card', 'moz-card.mjs'),
      elementJarEntry('widgets/moz-card', 'x.css'),
    ];
    expect(missingJarFiles(JAR, wanted)).toEqual([wanted[1]]);
  });
});

describe('registerElement', () => {
  it('lists a module element in the DOMContentLoaded list, in tag order, with the marker', () => {
    const text = registerElement(ELEMENTS, 'moz-chip', 'ACME');
    parses(text);
    const rows = lines(text);
    const chip = rows.findIndex((row) => row.includes('"moz-chip"'));
    expect(rows[chip]).toBe(
      '      ["moz-chip", "chrome://global/content/elements/moz-chip.mjs"],  // ACME:'
    );
    expect(rows[chip - 1]).toContain('"moz-card"');
    expect(elementEntries(text).find((entry) => entry.tag === 'moz-chip')?.module).toBe(true);
  });

  it('copies a multi-line neighbour', () => {
    const text = registerElement(ELEMENTS, 'moz-tree', 'ACME');
    parses(text);
    expect(text).toContain(
      [
        '      [  // ACME:',
        '        "moz-tree",  // ACME:',
        '        "chrome://global/content/elements/moz-tree.mjs",  // ACME:',
        '      ],  // ACME:',
      ].join('\n')
    );
  });

  it('adds a comma after a last entry that has none', () => {
    const text = 'for (let [t, s] of x) {}\nlet x = [\n  ["moz-a", "a.mjs"]\n];\n';
    const wrapped = `document.addEventListener("DOMContentLoaded", () => { for (let [t, s] of list) {} });\nlet list = [\n  ["moz-a", "a.mjs"]\n];\n`;
    expect(() => registerElement(text, 'moz-b', 'M')).toThrow(/DOMContentLoaded/);
    const next = registerElement(wrapped, 'moz-b', 'M');
    parses(next);
    expect(elementEntries(next).map((entry) => entry.tag)).toEqual(['moz-a', 'moz-b']);
  });

  it.each([
    ['', ['moz-m']],
    ['["moz-a", "a.mjs"]', ['moz-a', 'moz-m']],
    ['["moz-z", "z.mjs"]', ['moz-m', 'moz-z']],
    ['["moz-a", "a.mjs"], ["moz-z", "z.mjs"]', ['moz-a', 'moz-m', 'moz-z']],
  ])('adds to the list [%s] written on one line, and takes it out again', (list, tags) => {
    const text = `document.addEventListener("DOMContentLoaded", () => { for (let [t, s] of [${list}]) {} });`;
    const next = registerElement(text, 'moz-m', 'M');
    parses(next);
    expect(elementEntries(next).map((entry) => entry.tag)).toEqual(tags);
    expect(elementEntries(unregisterElement(next, 'moz-m')).map((entry) => entry.tag)).toEqual(
      tags.filter((tag) => tag !== 'moz-m')
    );
  });

  it('changes nothing for a listed module element or one with its own callback', () => {
    expect(registerElement(ELEMENTS, 'moz-card', 'ACME')).toBe(ELEMENTS);
    const own = `${ELEMENTS}customElements.setElementCreationCallback("moz-own", () => {});\n`;
    expect(registerElement(own, 'moz-own', 'ACME')).toBe(own);
  });

  it('moves an element listed among the subscripts into the module list', () => {
    const text = registerElement(ELEMENTS, 'menulist', 'ACME');
    parses(text);
    const entries = elementEntries(text).filter((entry) => entry.tag === 'menulist');
    expect(entries).toHaveLength(1);
    expect(entries[0]?.module).toBe(true);
  });

  it('refuses a file that does not parse', () => {
    expect(() => registerElement('for (let [a] of [', 'moz-x', 'M')).toThrow(/does not parse/);
  });
});

describe('unregisterElement', () => {
  it('removes a single-line entry with its marker and line', () => {
    const added = registerElement(ELEMENTS, 'moz-chip', 'ACME');
    expect(unregisterElement(added, 'moz-chip')).toBe(ELEMENTS);
  });

  it('removes a multi-line entry and keeps the file valid', () => {
    const text = unregisterElement(ELEMENTS, 'moz-toggle');
    parses(text);
    expect(text).not.toContain('moz-toggle');
    expect(text).toContain('"moz-card"');
  });

  it('puts an element that was moved out of a subscript list back where the file beneath has it', () => {
    const back = (beneath: string, ...tags: string[]): string =>
      tags.reduce(
        (text, tag) => unregisterElement(text, tag, beneath),
        tags.reduce((text, tag) => registerElement(text, tag, 'ACME'), beneath)
      );
    const all = ['findbar', 'menulist', 'named-deck'];
    for (const tag of all) expect(back(ELEMENTS, tag)).toBe(ELEMENTS);
    expect(back(ELEMENTS, ...all)).toBe(ELEMENTS);
    expect(back(ELEMENTS, ...all.toReversed())).toBe(ELEMENTS);
    // A list on one line gets its entries back in their order, if not each blank.
    const inline = ELEMENTS.replace(
      /of \[\n\s*(.*),\n\s*(.*),\n\s*(.*),\n\s*\]/,
      'of [$1, $2, $3]'
    );
    expect(inline).toContain('of [["findbar"');
    const again = back(inline, ...all);
    parses(again);
    expect(again.replaceAll(/\s+/g, ' ')).toBe(inline.replaceAll(/\s+/g, ' '));
  });

  it('separates an entry it puts back from its neighbours, whichever of them ends without a comma', () => {
    const [first, moved, last] = ['["a", "a.js"]', '["b", "b.js"]', '["c", "c.js"]'];
    const file = (list: string, modules = ''): string =>
      `for (let [t, s] of [${list}]) {}\n` +
      `document.addEventListener("DOMContentLoaded", () => { for (let [t, s] of [${modules}]) {} });\n`;
    const back = (list: string, beneath: string): string => {
      const text = unregisterElement(file(list, '["b", "b.mjs"]'), 'b', file(beneath));
      parses(text);
      return text;
    };
    const tags = (text: string): string[] => elementEntries(text).map((entry) => entry.tag);
    // The entry was the last one, and the engine has another behind its place.
    expect(tags(back(`\n${first},\n${last},\n`, `\n${first},\n${moved}\n`))).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(tags(back(`\n${last}\n`, `\n${moved} // last\n`))).toEqual(['b', 'c']);
    // The entry before it is the engine's last one.
    expect(tags(back(first, `${first}, ${moved}`))).toEqual(['a', 'b']);
    expect(tags(back(`\n${first}\n`, `\n${first},\n${moved},\n`))).toEqual(['a', 'b']);
    expect(tags(back(`${first}, ${last}`, `${first}, ${moved}`))).toEqual(['a', 'b', 'c']);
    // A last entry gets no comma that the file beneath does not have.
    expect(back(`\n${first}\n`, `\n${first},\n${moved}\n`)).toBe(file(`\n${first},\n${moved}\n`));
  });

  it('leaves an entry the file beneath has in the same list', () => {
    expect(unregisterElement(ELEMENTS, 'moz-card', ELEMENTS)).toBe(ELEMENTS);
    expect(unregisterElement(ELEMENTS, 'menulist', ELEMENTS)).toBe(ELEMENTS);
  });

  it('leaves a file without the tag alone, and never touches a same-named literal outside a list', () => {
    const text = `${ELEMENTS}const unrelated = ["moz-x", "y"];\n`;
    expect(unregisterElement(text, 'moz-x')).toBe(text);
  });
});
