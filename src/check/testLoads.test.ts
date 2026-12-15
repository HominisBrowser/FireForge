// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import {
  harnessPaths,
  manifestShare,
  messagesOf,
  scriptConstants,
  scriptLoads,
} from './testLoads.js';

const MANIFEST = 'a/test/browser.toml';
const TEST = 'a/test/browser_one.js';
const TOML = [
  'subsuite = "x"',
  '[DEFAULT]',
  'support-files = ["head.js", "file_*.html"]',
  '',
  '# about the first test',
  '["browser_one.js"]',
  'head = "head_one.js"',
  'tags = "a"',
  '',
  '["browser_two.js"]',
  'support-files = ["file_two.json"]',
  '',
].join('\n');

describe('manifestShare', () => {
  it('takes the keys before the first table, the defaults and the test own table', () => {
    expect(manifestShare(MANIFEST, TOML, TEST)).toEqual({
      projection: [
        'subsuite = "x"',
        '[DEFAULT]',
        'support-files = ["head.js", "file_*.html"]',
        '["browser_one.js"]',
        'head = "head_one.js"',
        'tags = "a"',
      ].join('\n'),
      shared: ['subsuite = "x"', '[DEFAULT]', 'support-files = ["head.js", "file_*.html"]'].join(
        '\n'
      ),
      installed: ['head.js', 'file_*.html', 'head_one.js'],
      sharedSupport: [],
      heads: ['head_one.js'],
      unread: false,
    });
  });

  it('is the same whatever another table or a comment says', () => {
    const base = manifestShare(MANIFEST, TOML, TEST).projection;
    for (const edit of [
      `${TOML}\n["browser_three.js"]\n`,
      TOML.replace('file_two.json', 'file_other.json'),
      TOML.replace('# about the first test', '# reworded'),
      TOML.replace('tags = "a"', 'tags = "a"\n\n'),
    ]) {
      expect(manifestShare(MANIFEST, edit, TEST).projection).toBe(base);
    }
    for (const edit of [
      TOML.replace('tags = "a"', 'tags = "b"'),
      TOML.replace('[DEFAULT]', '[DEFAULT]\nprefs = ["x=1"]'),
      `${TOML}\n["include:more.toml"]\n`,
    ]) {
      expect(manifestShare(MANIFEST, edit, TEST).projection).not.toBe(base);
    }
  });

  it('says nothing applies when the manifest neither lists the test nor includes another', () => {
    expect(manifestShare(MANIFEST, TOML, 'a/test/browser_none.js')).toMatchObject({
      projection: undefined,
      installed: [],
      heads: [],
      unread: false,
    });
    expect(
      manifestShare(MANIFEST, '["include:b.toml"]\n', 'a/test/browser_none.js').projection
    ).toBe('["include:b.toml"]');
  });

  it('reads a table that names the test by a relative path', () => {
    const text = '["../test/browser_one.js"]\ntags = "a"\n';
    expect(manifestShare('a/other/browser.toml', text, TEST).projection).toBe(text.trim());
  });

  it('marks a manifest it cannot read whole, and a value that names no path', () => {
    for (const text of [
      `${TOML}skip-if = [\n  "debug",\n`,
      `${TOML}not a key\n`,
      TOML.replace('head = "head_one.js"', 'head = [\n  "head_one.js",'),
    ]) {
      expect(manifestShare(MANIFEST, text, TEST).unread).toBe(true);
    }
    expect(manifestShare(MANIFEST, `${TOML}skip-if = ["debug"] # why\n`, TEST).unread).toBe(false);
    expect(
      manifestShare('a/test/xpcshell.ini', '[DEFAULT]\nhead = head.js\n  head_more.js\n', TEST)
    ).toMatchObject({ unread: false });
  });
});

describe('scriptLoads', () => {
  it('reads the name each load writes out', () => {
    expect(
      scriptLoads(
        [
          'Services.scriptloader.loadSubScript("chrome://mochitests/content/browser/a/head_x.js", this);',
          'loadSubScript(getRootDirectory(gTestPath) + "head_y.js");',
          'loadSubScript(`${dir}sub/head_z.js`);',
          'scriptloader.loadSubScriptWithOptions(`plain.js`, {});',
        ].join('\n')
      )
    ).toEqual([
      { kind: 'exact', value: 'chrome://mochitests/content/browser/a/head_x.js' },
      { kind: 'tail', value: 'head_y.js' },
      { kind: 'tail', value: 'sub/head_z.js' },
      { kind: 'exact', value: 'plain.js' },
    ]);
  });

  it('says when a name is assembled at run time, and when the text does not parse', () => {
    expect(scriptLoads('loadSubScript(name);')).toEqual([{ kind: 'unknown' }]);
    expect(scriptLoads('loadSubScript(`${dir}${name}`);')).toEqual([{ kind: 'unknown' }]);
    expect(scriptLoads('loadSubScript(dir + name);')).toEqual([{ kind: 'unknown' }]);
    expect(scriptLoads('loadSubScript(...args);')).toEqual([{ kind: 'unknown' }]);
    expect(scriptLoads('loadSubScript();')).toEqual([{ kind: 'unknown' }]);
    expect(scriptLoads('function (')).toBeUndefined();
    expect(scriptLoads('add_task(async function () {});')).toEqual([]);
  });

  it('reads a name a single top-level const binds to a string, here or in a script read before', () => {
    const HARNESS = 'chrome://mochitests/content/browser/a/';
    const own = [
      `const HARNESS = "${HARNESS}";`,
      'const HEAD = `${HARNESS}head_a.js`;',
      'loadSubScript(HARNESS + "head_b.js", this);',
      'loadSubScript(HEAD, this);',
    ].join('\n');
    expect(scriptLoads(own)).toEqual([
      { kind: 'exact', value: `${HARNESS}head_b.js` },
      { kind: 'exact', value: `${HARNESS}head_a.js` },
    ]);
    expect(scriptConstants(own)).toEqual(
      new Map([
        ['HARNESS', HARNESS],
        ['HEAD', `${HARNESS}head_a.js`],
      ])
    );
    const known = new Map([['HARNESS', HARNESS]]);
    expect(scriptLoads('loadSubScript(HARNESS + "head_c.js", this);', known)).toEqual([
      { kind: 'exact', value: `${HARNESS}head_c.js` },
    ]);
  });

  it('does not read a name the script binds otherwise, one bound to different strings, or a let', () => {
    const known = new Map<string, string | null>([
      ['HARNESS', 'chrome://mochitests/content/browser/a/'],
      ['SPLIT', null],
    ]);
    for (const text of [
      'function load(HARNESS) { loadSubScript(HARNESS + "head_c.js"); }',
      'const f = (HARNESS) => loadSubScript(HARNESS + "head_c.js");',
      'try {} catch (HARNESS) { loadSubScript(HARNESS + "head_c.js"); }',
      'if (x) { const HARNESS = "elsewhere/"; loadSubScript(HARNESS + "head_c.js"); }',
      'const { HARNESS } = other; loadSubScript(HARNESS + "head_c.js");',
      'loadSubScript(SPLIT + "head_c.js");',
      'let ROOT = "a/"; loadSubScript(ROOT + "head_c.js");',
      'const TWICE = "a/"; function f() { const TWICE = "b/"; } loadSubScript(TWICE + "head_c.js");',
    ]) {
      expect(scriptLoads(text, known)).toEqual([{ kind: 'tail', value: 'head_c.js' }]);
    }
    expect(scriptLoads('function f(url) { loadSubScript(url); }', known)).toEqual([
      { kind: 'unknown' },
    ]);
  });

  it('reads a parameter of a function a spawn runs as the string the spawn passes it', () => {
    const head = 'const FACTS = "chrome://mochitests/content/browser/a/head_facts.js";\n';
    const spawn = (list: string, params: string, body: string): string =>
      `${head}SpecialPowers.spawn(browser, [${list}], async (${params}) => { ${body} });\n`;
    expect(
      scriptLoads(
        spawn('FACTS, "b.js"', 'url, other', 'loadSubScript(url, scope); loadSubScript(other);')
      )
    ).toEqual([
      { kind: 'exact', value: 'chrome://mochitests/content/browser/a/head_facts.js' },
      { kind: 'exact', value: 'b.js' },
    ]);
    for (const text of [
      // Assigned, bound again elsewhere, passed after a spread, no array, or used outside the spawned function.
      spawn('FACTS', 'url', 'url = pick(); loadSubScript(url);'),
      `${spawn('FACTS', 'url', 'loadSubScript(url);')}function g(url) {}\n`,
      spawn('...rest, FACTS', 'first, url', 'loadSubScript(url);'),
      `${head}SpecialPowers.spawn(browser, FACTS, async (url) => { loadSubScript(url); });\n`,
      `${spawn('FACTS', 'url', '')}loadSubScript(url);\n`,
    ]) {
      expect(scriptLoads(text)).toEqual([{ kind: 'unknown' }]);
    }
  });
});

describe('harnessPaths', () => {
  it('reads the engine paths of the addresses the harness serves test files at', () => {
    expect(
      harnessPaths(
        'const a = "chrome://mochitests/content/browser/browser/x/head.js"; const b = `chrome://mochitests/content/chrome/./y/file.html?q`;'
      )
    ).toEqual(['browser/x/head.js', 'y/file.html']);
  });
});

describe('messagesOf', () => {
  it('reads the strings written out whole, and the messages built at run time as patterns', () => {
    const found = messagesOf(
      [
        'ok(true, "the panel opens");',
        'is(a, b, `${name} counts once`);',
        'ok(x, "tile " + index + " moves");',
        'ok(y, `plain`);',
        'ok(z, prefix + suffix);',
      ].join('\n')
    );
    expect(found?.literals).toEqual(['the panel opens', 'plain']);
    const matches = (label: string): boolean =>
      found?.patterns.some((pattern) => pattern.test(label)) ?? false;
    expect(['b counts once', 'tile 4 moves', 'tile  moves'].map(matches)).toEqual([
      true,
      true,
      true,
    ]);
    // A computed part matches anything, but the written parts must be there, in order and whole.
    expect(['counts twice', 'tile 4 moved', 'the tile 4 moves', 'anything'].map(matches)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(messagesOf('ok(')).toBeUndefined();
  });
});
