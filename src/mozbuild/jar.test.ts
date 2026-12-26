// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { insertJarEntry, jarReferences, parseJar, removeJarEntries } from './jar.js';

/** The manifest with one more entry, sorted by its whole target unless told otherwise. */
const insert = (
  text: string,
  target: string,
  source: string,
  sortKey = (key: string): string => key
): string => insertJarEntry(text, { target, source }, sortKey);

/** The line the entry for `target` is on. */
const lineOf = (text: string, target: string): number | undefined =>
  parseJar(text).entries.find((entry) => entry.target === target)?.line;

const lines = (...rows: string[]): string => rows.join('\n') + '\n';

describe('parseJar line classification', () => {
  const CASES: [string, string, string][] = [
    ['a header', 'browser.jar:', 'header'],
    ['a localization header', '[localization] @AB_CD@.jar:', 'header'],
    ['a chrome manifest line', '% content global %content/global/', 'chrome-manifest'],
    ['an indented entry', '   content/global/a.js  (widgets/a.js)', 'entry'],
    ['a tab-indented entry', '\tcontent/global/a.js  (widgets/a.js)', 'entry'],
    ['a flagged entry', '*  content/a.xhtml  (a.xhtml)', 'entry'],
    ['an entry with no source', '   content/branding/about.png', 'entry'],
    ['an entry with nested parentheses', '  content/a.js  (widgets/a(1).js)', 'entry'],
    ['an entry with a trailing comment', '  content/a.js  (a.js) # note', 'entry'],
    ['a truncated entry', '   content/global/a.js  (widgets/a.js', 'unknown'],
    ['a comment', '# top comment', 'comment'],
    ['a double-hash comment', '## double', 'comment'],
    ['a prose comment that starts with "if"', '# if you add a file, sort it', 'comment'],
    ['an #ifdef', '#ifdef XP_WIN', 'preprocessor'],
    ['an #include', '#include foo.inc', 'preprocessor'],
    ['a #filter', '#filter substitution', 'preprocessor'],
    ['a blank line', '', 'blank'],
    ['a whitespace line', ' \t ', 'blank'],
  ];

  it.each(CASES)('classifies %s', (_label, line, kind) => {
    expect(parseJar(`${line}\n`).kinds[0]).toBe(kind);
  });

  it('reads the fields of an entry', () => {
    const [entry] = parseJar(
      'browser.jar:\n*   content/browser/a.xhtml    (content/a.xhtml)\n'
    ).entries;
    expect(entry).toMatchObject({
      line: 1,
      target: 'content/browser/a.xhtml',
      source: 'content/a.xhtml',
      localized: false,
      section: 1,
      conditional: false,
      targetColumn: 4,
    });
    expect(entry?.text.charAt(entry.sourceColumn ?? 0)).toBe('(');
  });

  it('reads nested parentheses, localized sources and sourceless entries', () => {
    const entries = parseJar(
      lines(
        '@AB_CD@.jar:',
        '  locale/a.ftl  (%toolkit/a.ftl)',
        '  content/a.js  (widgets/a(1).js)',
        '  content/b.png'
      )
    ).entries;
    expect(entries.map((e) => [e.target, e.source, e.localized])).toEqual([
      ['locale/a.ftl', 'toolkit/a.ftl', true],
      ['content/a.js', 'widgets/a(1).js', false],
      ['content/b.png', undefined, false],
    ]);
  });

  it('keeps the section of each entry across several jars', () => {
    const entries = parseJar(
      lines('a.jar:', '  x/1 (1)', '', '[localization] b.jar:', '  x/2 (2)')
    ).entries;
    expect(entries.map((e) => [e.target, e.section])).toEqual([
      ['x/1', 1],
      ['x/2', 2],
    ]);
  });

  it('reads a jar prefix written on the entry line', () => {
    const [entry] = parseJar('en-US.jar:   content/foo.js  (content/foo.js)\n').entries;
    expect(entry).toMatchObject({
      target: 'content/foo.js',
      source: 'content/foo.js',
    });
  });

  it('marks entries inside conditionals, nested or with #else', () => {
    const manifest = parseJar(
      lines('a.jar:', '#ifdef X', '  x/1 (1)', '#else', '  x/2 (2)', '#endif', '  x/3 (3)')
    );
    expect(manifest.entries.map((e) => e.conditional)).toEqual([true, true, false]);
    expect(manifest.balanced).toBe(true);
  });

  it.each(['#endif', '#else', '#elif DEBUG', '#ifdef DEBUG'])('flags unbalanced %s', (text) => {
    expect(parseJar(text).balanced).toBe(false);
  });
});

describe('insertJarEntry', () => {
  const widgets = lines(
    'toolkit.jar:',
    '% content global %content/global/',
    '   content/global/elements/findbar.js  (widgets/findbar/findbar.js)',
    '   content/global/elements/wizard.js  (widgets/wizard/wizard.js)'
  );
  const tagKey = (target: string): string => target.split('/').pop()?.split('.')[0] ?? target;

  it('keeps the indentation of a neighbour that carries a flag', () => {
    const flagged = lines(
      'browser.jar:',
      '*       content/browser/a.xhtml  (content/a.xhtml)',
      '        content/browser/c.js     (content/c.js)'
    );
    const text = insert(flagged, 'content/browser/b.js', 'content/b.js');
    expect(text.split('\n')[2]).toBe('        content/browser/b.js     (content/b.js)');
  });

  it('inserts in sort order, keeping a batch of one tag together', () => {
    let text = widgets;
    for (const file of ['search-textbox.mjs', 'search-textbox.css']) {
      text = insert(
        text,
        `content/global/elements/${file}`,
        `widgets/search-textbox/${file}`,
        tagKey
      );
    }
    const rows = text.split('\n');
    const at = (needle: string): number => rows.findIndex((row) => row.includes(needle));
    expect(at('findbar.js')).toBeLessThan(at('search-textbox.mjs'));
    expect(at('search-textbox.css')).toBeLessThan(at('wizard.js'));
  });

  it('copies indentation and the source column of its neighbour', () => {
    const text = insert(
      widgets,
      'content/global/elements/moz-card.mjs',
      'widgets/moz-card/moz-card.mjs'
    );
    expect(text.split('\n')[3]).toBe(
      '   content/global/elements/moz-card.mjs  (widgets/moz-card/moz-card.mjs)'
    );
  });

  it('aligns the source column with neighbours when the target fits', () => {
    const text = lines(
      'a.jar:',
      '  skin/a.css                      (../shared/a.css)',
      '  skin/c.css                      (../shared/c.css)'
    );
    const placed = insert(text, 'skin/b.css', '../shared/b.css');
    expect(placed.split('\n')[2]).toBe('  skin/b.css                      (../shared/b.css)');
  });

  it('keeps a gap when the target outgrows the column', () => {
    const text = lines('a.jar:', '  skin/a.css   (../shared/a.css)');
    const placed = insert(text, 'skin/a-very-long-name-indeed.css', '../shared/x.css');
    expect(placed).toContain('  skin/a-very-long-name-indeed.css  (../shared/x.css)');
  });

  it('appends after the group when it is not sorted', () => {
    const text = lines('a.jar:', '  x/z.js (z.js)', '  x/a.js (a.js)', '', '  y/q.js (q.js)');
    const placed = insert(text, 'x/m.js', 'm.js');
    expect(placed.split('\n').slice(1, 4)).toEqual([
      '  x/z.js (z.js)',
      '  x/a.js (a.js)',
      '  x/m.js  (m.js)',
    ]);
  });

  it('inserts case-insensitively when the group is sorted that way', () => {
    const text = lines('a.jar:', '  x/Alpha.js (a)', '  x/beta.js (b)');
    expect(lineOf(insert(text, 'x/Charlie.js', 'c'), 'x/Charlie.js')).toBe(3);
    expect(lineOf(insert(text, 'x/alpine.js', 'c'), 'x/alpine.js')).toBe(2);
  });

  it('falls back to the nearest ancestor directory with entries', () => {
    const text = lines(
      'toolkit.jar:',
      '% content global %content/global/',
      '   content/global/aaa.js (aaa.js)',
      '',
      '   other/bar.js (bar.js)'
    );
    const target = 'content/global/elements/x.js';
    expect(lineOf(insert(text, target, 'x.js'), target)).toBe(3);
  });

  it('starts an empty jar after its header and chrome manifest lines', () => {
    const placed = insert(lines('# c', 'a.jar:', '% content a %a/'), 'a/x', 'x');
    expect(lineOf(placed, 'a/x')).toBe(3);
  });

  it('inserts outside nested conditionals and leaves their bytes alone', () => {
    const conditional =
      '#ifdef WIN\n#ifdef DEBUG\n  content/browser/z.js (content/z.js)\n#endif\n#endif';
    const text = `browser.jar:\n  content/browser/a.js (content/a.js)\n${conditional}\n`;
    const result = insert(text, 'content/browser/new.js', 'content/new.js');
    expect(result).toContain(conditional);
    expect(result.indexOf('new.js')).toBeLessThan(result.indexOf('#ifdef WIN'));
  });

  it('uses the header when every neighbour is conditional', () => {
    const text =
      'browser.jar:\n#ifdef WIN\n  content/browser/z.js (z)\n#else\n  content/browser/a.js (a)\n#endif\n';
    expect(insert(text, 'content/browser/new.js', 'n')).toBe(
      'browser.jar:\n    content/browser/new.js  (n)\n#ifdef WIN\n  content/browser/z.js (z)\n#else\n  content/browser/a.js (a)\n#endif\n'
    );
  });

  it('refuses a section whose header is inside a conditional', () => {
    const text = '#ifdef WIN\na.jar:\n  x/a (a)\n#endif\n';
    expect(() => insert(text, 'x/new', 'n')).toThrow(/inside a preprocessor conditional/);
  });

  it('is a no-op for an existing entry and refuses a different source', () => {
    const text = lines('a.jar:', '  x/a.js (a.js)');
    expect(insert(text, 'x/a.js', 'a.js')).toBe(text);
    expect(() => insert(text, 'x/a.js', 'other.js')).toThrow(/different source/);
  });

  it('refuses an unbalanced conditional and an ambiguous section', () => {
    expect(() => insert('a.jar:\n#endif\n', 'x/a', 'a')).toThrow(/unbalanced/);
    const two = lines('a.jar:', '  content/a.js (a)', 'b.jar:', '  content/z.js (z)');
    for (const target of ['content/m.js', 'other/m.js']) {
      expect(() => insert(two, target, 'm')).toThrow(/several jar sections/);
    }
  });

  it('keeps a comment attached to the entry below it', () => {
    const text = lines('a.jar:', '  x/a.js (a)', '# explains c', '  x/c.js (c)');
    expect(lineOf(insert(text, 'x/b.js', 'b'), 'x/b.js')).toBe(2);
  });

  it('preserves CRLF endings and a missing final newline', () => {
    const crlf = 'a.jar:\r\n  x/a.js (a)\r\n  x/c.js (c)';
    expect(insert(crlf, 'x/b.js', 'b')).toBe(
      'a.jar:\r\n  x/a.js (a)\r\n  x/b.js  (b)\r\n  x/c.js (c)'
    );
    expect(insert(crlf, 'x/d.js', 'd').endsWith('(d)')).toBe(true);
  });
});

describe('removeJarEntries', () => {
  const text = lines(
    'toolkit.jar:',
    '   content/global/elements/moz-card.mjs      (widgets/moz-card/moz-card.mjs)',
    '   content/global/elements/moz-card.css  (widgets/moz-card/moz-card.css) # keep',
    '   content/global/elements/moz-card-group.mjs  (widgets/moz-card-group/moz-card-group.mjs)',
    '# widgets/moz-card/ (not an entry)'
  );

  it('removes only the selected lines', () => {
    expect(
      removeJarEntries(text, (entry) => entry.source?.startsWith('widgets/moz-card/') === true)
    ).toBe(
      lines(
        'toolkit.jar:',
        '   content/global/elements/moz-card-group.mjs  (widgets/moz-card-group/moz-card-group.mjs)',
        '# widgets/moz-card/ (not an entry)'
      )
    );
  });

  it('returns the text untouched when nothing matches', () => {
    expect(removeJarEntries(text, () => false)).toBe(text);
  });

  it('keeps an unterminated last line unterminated', () => {
    const open = 'a.jar:\n  x/a (a)\n  x/b (b)';
    expect(removeJarEntries(open, (entry) => entry.target === 'x/b')).toBe('a.jar:\n  x/a (a)');
  });
});

describe('jarReferences', () => {
  it('resolves sources against the manifest directory and skips locale and substituted sources', () => {
    const refs = jarReferences(
      'browser/base/jar.mn',
      lines(
        'browser.jar:',
        '  content/browser/a.js  (content/a.js)',
        '  content/browser/b.md  (../app/b.md)',
        '  content/browser/c.js  (content/*.js)',
        '  locale/a.ftl  (%a.ftl)',
        '  content/@AB_CD@/d  (@AB_CD@/d)',
        '  content/e  (../../../../outside)'
      )
    );
    expect(refs.map((ref) => [ref.token, ref.matcher.exact])).toEqual([
      ['content/a.js', 'browser/base/content/a.js'],
      ['../app/b.md', 'browser/app/b.md'],
      ['content/*.js', undefined],
    ]);
    expect(refs[2]?.matcher.matches('browser/base/content/z.js')).toBe(true);
    expect(refs[0]?.line).toBe(1);
  });

  it('reads an entry without a source as the target file name beside the manifest', () => {
    const refs = jarReferences(
      'toolkit/content/jar.mn',
      lines(
        'toolkit.jar:',
        '   content/global/aboutSupport.xhtml',
        '*  content/global/license.html'
      )
    );
    expect(refs.map((ref) => [ref.token, ref.matcher.exact])).toEqual([
      ['aboutSupport.xhtml', 'toolkit/content/aboutSupport.xhtml'],
      ['license.html', 'toolkit/content/license.html'],
    ]);
  });

  it('lists a locale source as the en-US file it names, only when asked', () => {
    const text = lines(
      '[localization] @AB_CD@.jar:',
      '  preview/a.ftl  (../components/a/a.ftl)',
      '  browser  (%browser/**/*.ftl)',
      '@AB_CD@.jar:',
      '  locale/browser/b.properties  (%chrome/browser/b.properties)'
    );
    expect(jarReferences('browser/locales/jar.mn', text).map((ref) => ref.token)).toEqual([
      '../components/a/a.ftl',
    ]);
    const refs = jarReferences('browser/locales/jar.mn', text, { locale: true });
    expect(refs.map((ref) => [ref.kind, ref.token, ref.matcher.exact])).toEqual([
      ['jar-source', '../components/a/a.ftl', 'browser/components/a/a.ftl'],
      ['jar-locale-source', '%browser/**/*.ftl', undefined],
      [
        'jar-locale-source',
        '%chrome/browser/b.properties',
        'browser/locales/en-US/chrome/browser/b.properties',
      ],
    ]);
    const glob = refs[1]?.matcher;
    expect(glob?.matches('browser/locales/en-US/browser/mybrowser-panel.ftl')).toBe(true);
    expect(glob?.matches('browser/locales/en-US/browser/preferences/more.ftl')).toBe(true);
    expect(glob?.matches('browser/locales/en-US/chrome/browser/x.ftl')).toBe(false);
    expect(glob?.matches('browser/locales/de/browser/x.ftl')).toBe(false);
  });

  it('reads a locale source from the tree a relativesrcdir line names for its section', () => {
    const refs = jarReferences(
      'mobile/android/locales/jar.mn',
      lines(
        '@AB_CD@.jar:',
        '  locale/a.properties  (%chrome/a.properties)',
        '@AB_CD@.jar:',
        'relativesrcdir toolkit/locales:',
        '  locale/b.ftl  (%chrome/global/b.ftl)',
        '@AB_CD@.jar:',
        '  locale/c.ftl  (%c.ftl)'
      ),
      { locale: true }
    );
    expect(refs.map((ref) => ref.matcher.exact)).toEqual([
      'mobile/android/locales/en-US/chrome/a.properties',
      'toolkit/locales/en-US/chrome/global/b.ftl',
      'mobile/android/locales/en-US/c.ftl',
    ]);
  });

  it('lists no locale source of an included manifest', () => {
    expect(
      jarReferences('a/locales/x.inc.mn', '  locale/a.ftl  (%a.ftl)', { locale: true })
    ).toEqual([]);
  });

  it('lists only the root-relative sources of an included manifest', () => {
    const refs = jarReferences(
      'toolkit/themes/shared/desktop-jar.inc.mn',
      lines('  skin/classic/global/a.css  (../../shared/a.css)', '  skin/b.css  (/toolkit/b.css)')
    );
    expect(refs.map((ref) => ref.matcher.exact)).toEqual(['toolkit/b.css']);
  });
});
