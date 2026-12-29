// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import {
  defaultValue,
  installedPaths,
  listTests,
  parseTestManifest,
  supportEntries,
  supportUsers,
  testManifestReferences,
} from './testManifest.js';

const lines = (...rows: string[]): string => rows.join('\n') + '\n';
const MANIFEST = 'browser/modules/test/unit/xpcshell.toml';

describe('parseTestManifest', () => {
  it('reads sections and the keys under them', () => {
    const manifest = parseTestManifest(
      MANIFEST,
      lines(
        'prefs = ["a=1"]',
        '',
        '[DEFAULT]',
        'head = "head.js"',
        'support-files = [',
        '  "a.json",',
        '  "b.json",  # note',
        ']',
        '',
        '# about the test',
        '["test_a.js"]',
        'skip-if = ["os == \'win\'"]',
        '',
        '[include:other.toml]'
      )
    );
    expect(manifest.sections.map((s) => [s.kind, s.name, s.line, s.end])).toEqual([
      ['preamble', undefined, -1, 2],
      ['default', 'DEFAULT', 2, 9],
      ['test', 'test_a.js', 10, 13],
      ['include', 'include:other.toml', 13, 14],
    ]);
    const support = manifest.sections[1]?.keys.find((key) => key.name === 'support-files');
    expect(support).toMatchObject({
      line: 4,
      endLine: 7,
      items: [
        { value: 'a.json', line: 5 },
        { value: 'b.json', line: 6 },
      ],
    });
    expect(manifest.sections[2]?.keys[0]?.items[0]?.value).toBe("os == 'win'");
  });

  it('reads the .ini spelling with continuation lines and bare section names', () => {
    const manifest = parseTestManifest(
      'dom/test/mochitest.ini',
      lines(
        '[DEFAULT]',
        'support-files =',
        '  a.html',
        '  b.html',
        '  # note',
        '  ; note',
        '# note',
        '  c.html # note',
        'tags = x y',
        'head = # none',
        'skip-if =',
        "  os == 'win' # note",
        '  headless',
        '',
        '[test_a.html]'
      )
    );
    expect(manifest.format).toBe('ini');
    const keys = manifest.sections[1]?.keys;
    expect(keys?.[0]?.items.map((i) => [i.value, i.line])).toEqual([
      ['a.html', 2],
      ['b.html', 3],
      ['c.html', 7],
    ]);
    expect(keys?.[1]?.items.map((i) => i.value)).toEqual(['x', 'y']);
    expect(keys?.[2]?.items).toEqual([]);
    expect(keys?.[3]?.lines).toEqual(["os == 'win'", 'headless']);
    expect(manifest.sections[2]?.name).toBe('test_a.html');
  });

  it('does not walk the file on an unterminated array', () => {
    const manifest = parseTestManifest(
      MANIFEST,
      lines('support-files = [', '  "a",', '', '["test_a.js"]')
    );
    expect(manifest.sections.map((s) => s.name)).toEqual([undefined, 'test_a.js']);
    expect(manifest.sections[0]?.keys[0]?.items).toEqual([]);
  });
});

describe('queries', () => {
  const text = lines(
    '[DEFAULT]',
    'head = "head.js"',
    'support-files = ["fixtures/*.sqlite", "../shared/"]',
    '',
    '["test_a.js"]',
    'support-files = "a-only.json"',
    '',
    '["sub/test_b.js"]'
  );

  it('lists the tests as engine paths', () => {
    expect(listTests(MANIFEST, text)).toEqual([
      'browser/modules/test/unit/test_a.js',
      'browser/modules/test/unit/sub/test_b.js',
    ]);
  });

  it('lists support entries with their line and the test they serve', () => {
    expect(supportEntries(MANIFEST, text).map((e) => [e.key, e.entry, e.line, e.test])).toEqual([
      ['head', 'head.js', 1, undefined],
      ['support-files', 'fixtures/*.sqlite', 2, undefined],
      ['support-files', '../shared/', 2, undefined],
      ['support-files', 'a-only.json', 5, 'browser/modules/test/unit/test_a.js'],
    ]);
  });

  it('reads the added lines of a patch as a fragment', () => {
    expect(
      supportEntries(MANIFEST, 'support-files = ["fixtures/*.sqlite", "head.js"]').map(
        (e) => e.entry
      )
    ).toEqual(['fixtures/*.sqlite', 'head.js']);
    expect(supportEntries(MANIFEST, 'support-files = a.json b.json').map((e) => e.entry)).toEqual([
      'a.json',
      'b.json',
    ]);
  });

  it('ignores every other key', () => {
    expect(
      supportEntries(MANIFEST, 'head = "head.js ../shared/head.js"').map((e) => e.entry)
    ).toEqual(['head.js', '../shared/head.js']);
    expect(supportEntries(MANIFEST, 'generated-files = ["x"]\nskip-if = ["y"]')).toEqual([]);
  });

  describe('supportUsers', () => {
    const manifests = [{ path: MANIFEST, text }];
    it('gives a default entry to every test and a section entry to its test only', () => {
      expect(supportUsers('browser/modules/test/unit/fixtures/schema.sqlite', manifests)).toEqual([
        'browser/modules/test/unit/sub/test_b.js',
        'browser/modules/test/unit/test_a.js',
      ]);
      expect(supportUsers('browser/modules/test/unit/a-only.json', manifests)).toEqual([
        'browser/modules/test/unit/test_a.js',
      ]);
    });
    it('reads ../ and directory entries that cover everything beneath', () => {
      expect(supportUsers('browser/modules/test/shared/deep/x.js', manifests)).toHaveLength(2);
    });
    it('does not let a single * cross a directory, and never counts a test as its own support', () => {
      expect(supportUsers('browser/modules/test/unit/fixtures/deep/x.sqlite', manifests)).toEqual(
        []
      );
      expect(supportUsers('browser/modules/test/unit/test_a.js', manifests)).toEqual([]);
    });
    it('reads root-relative and ** entries', () => {
      const rooted = [
        {
          path: MANIFEST,
          text: lines(
            '[DEFAULT]',
            'support-files = ["!/browser/other/**", "/tools/x.js"]',
            '["t.js"]'
          ),
        },
      ];
      expect(supportUsers('browser/other/deep/f.js', rooted)).toEqual([
        'browser/modules/test/unit/t.js',
      ]);
      expect(supportUsers('tools/x.js', rooted)).toHaveLength(1);
    });
  });

  it('names every test and support entry as a reference', () => {
    const refs = testManifestReferences(MANIFEST, text);
    expect(refs.map((r) => [r.kind, r.token])).toEqual([
      ['test', 'test_a.js'],
      ['test', 'sub/test_b.js'],
      ['head', 'head.js'],
      ['support-files', 'fixtures/*.sqlite'],
      ['support-files', '../shared/'],
      ['support-files', 'a-only.json'],
    ]);
  });

  it('reads a scalar default, with quoted or bare values, and ignores sections', () => {
    const toml = lines(
      '[DEFAULT]',
      'firefox-appdir = browser  # trailing',
      '["test_a.js"]',
      'firefox-appdir = "other"'
    );
    expect(defaultValue(MANIFEST, toml, 'firefox-appdir')).toEqual({ value: 'browser', line: 1 });
    expect(defaultValue(MANIFEST, 'firefox-appdir = "browser"\n', 'firefox-appdir')?.value).toBe(
      'browser'
    );
    expect(
      defaultValue(MANIFEST, lines('["t.js"]', 'firefox-appdir = "x"'), 'firefox-appdir')
    ).toBeUndefined();
    expect(defaultValue(MANIFEST, '# firefox-appdir = "x"\n', 'firefox-appdir')).toBeUndefined();
  });
});

describe('installedPaths', () => {
  it('lists what every table installs, as written', () => {
    expect(
      installedPaths(
        MANIFEST,
        lines(
          '[DEFAULT]',
          'support-files = ["head.js", "../shared/file_x.html"]',
          '["test_a.js"]',
          'head = "head_a.js"',
          'tail = ["tail_a.js"]',
          '["test_b.js"]',
          'skip-if = ["debug"]'
        )
      )
    ).toEqual({
      paths: ['head.js', '../shared/file_x.html', 'head_a.js', 'tail_a.js'],
      unread: false,
    });
  });

  it('reads an .ini manifest, and an empty value as nothing to install', () => {
    expect(
      installedPaths(
        'browser/modules/test/unit/xpcshell.ini',
        'support-files =\n  head.js\n  data/*\n[test_a.js]\nhead =\n'
      )
    ).toEqual({ paths: ['head.js', 'data/*'], unread: false });
    expect(installedPaths(MANIFEST, lines('support-files = []', 'head = ""'))).toEqual({
      paths: [],
      unread: false,
    });
  });

  it('says when a value holds something it could not read', () => {
    expect(installedPaths(MANIFEST, lines('head = [', '  "head.js",')).unread).toBe(true);
    expect(installedPaths(MANIFEST, 'support-files = ["a.js", ["b.js"]]').unread).toBe(true);
    expect(installedPaths(MANIFEST, 'support-files = ["a.js", VAR]').unread).toBe(true);
    expect(installedPaths(MANIFEST, lines('support-files = [  # none', ']')).unread).toBe(false);
    expect(installedPaths(MANIFEST, lines('["include:more.toml"]', 'head = [')).unread).toBe(false);
    for (const quotes of ['"""', "'''"]) {
      expect(
        installedPaths(MANIFEST, lines(`support-files = ${quotes}`, '  helper.js', quotes))
      ).toEqual({ paths: [], unread: true });
      expect(installedPaths(MANIFEST, `head = ${quotes}head.js${quotes} # one`).unread).toBe(true);
    }
  });
});
