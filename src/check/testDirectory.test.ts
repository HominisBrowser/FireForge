// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import {
  installedBy,
  isManifestName,
  isTestFile,
  namesFile,
  selectionOf,
  withoutHeaders,
} from './testDirectory.js';

describe('isTestFile and isManifestName', () => {
  it('tell a test from a helper script, a support file and a manifest', () => {
    expect(
      ['browser_a.js', 'test_x.js', 'test_page.html', 'browser_m.mjs', 'test_p.xhtml'].map(
        isTestFile
      )
    ).toEqual([true, true, true, true, true]);
    expect(['head.js', 'file_a.js', 'browser.toml', 'test_a.json'].map(isTestFile)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(
      ['a/browser.toml', 'xpcshell.ini', 'browser-extra.toml', 'a/data.toml', 'eval.toml'].map(
        isManifestName
      )
    ).toEqual([true, true, true, false, false]);
  });
});

describe('selectionOf', () => {
  it('reads a regular test file by its name, with the planner normalization', () => {
    const file = { kind: 'file', file: 'browser/tests/browser_a.js' };
    expect(selectionOf('browser/tests/browser_a.js')).toEqual(file);
    expect(selectionOf('browser/./tests/browser_a.js')).toEqual(file);
    expect(selectionOf('engine/browser/tests//browser_a.js')).toEqual(file);
    expect(selectionOf('browser\\tests\\browser_a.js')).toEqual(file);
    expect(selectionOf('browser_a.js')).toEqual({ kind: 'file', file: 'browser_a.js' });
  });

  it('reads a glob as everything below its fixed prefix', () => {
    expect(selectionOf('browser/tests/browser_*.js')).toEqual({
      kind: 'under',
      directory: 'browser/tests',
    });
    expect(selectionOf('browser/*/tests/test_a.js')).toEqual({
      kind: 'under',
      directory: 'browser',
    });
    expect(selectionOf('**/browser_a.js')).toEqual({ kind: 'under', directory: '.' });
  });

  it('reads a directory, a manifest and a name that is no test as what they select tests from', () => {
    expect(selectionOf('browser/tests')).toEqual({ kind: 'under', directory: 'browser/tests' });
    expect(selectionOf('browser/tests/')).toEqual({ kind: 'under', directory: 'browser/tests' });
    expect(selectionOf('browser/tests/browser.toml')).toEqual({
      kind: 'under',
      directory: 'browser/tests',
    });
    expect(selectionOf('browser/tests/eval.toml')).toEqual({
      kind: 'under',
      directory: 'browser/tests',
    });
    expect(selectionOf('layout/reftests/reftest.list')).toEqual({
      kind: 'under',
      directory: 'layout/reftests',
    });
    expect(selectionOf('browser/tests/check.js')).toEqual({
      kind: 'under',
      directory: 'browser/tests',
    });
    expect(selectionOf('browser.toml')).toEqual({ kind: 'under', directory: '.' });
  });

  it('refuses a path outside the engine', () => {
    expect(() => selectionOf('../browser_a.js')).toThrow('not an engine-relative path');
    expect(() => selectionOf('')).toThrow('not an engine-relative path');
  });
});

describe('namesFile and withoutHeaders', () => {
  it('finds a file name literally, in the text of a test', () => {
    expect(namesFile('loadSubScript(`${dir}browser_b.js`);', 'browser_b.js')).toBe(true);
    expect(namesFile('add_task(async function a() {});', 'browser_b.js')).toBe(false);
  });

  it('leaves out the table headers and the comment lines of a manifest', () => {
    const manifest = [
      '[DEFAULT]',
      'support-files = ["head.js"]',
      '',
      '["browser_a.js"]',
      '  ["browser_b.js"]',
      '# browser_d.js is the one that pushes it back',
      '  # test_e.html too',
      'skip-if = ["debug"] # test_c.html',
      '',
    ].join('\n');
    const text = withoutHeaders(manifest);
    expect(namesFile(text, 'browser_a.js')).toBe(false);
    expect(namesFile(text, 'browser_b.js')).toBe(false);
    expect(namesFile(text, 'head.js')).toBe(true);
    expect(namesFile(text, 'test_c.html')).toBe(true);
    // A comment line explains; it does not install.
    expect(namesFile(text, 'browser_d.js')).toBe(false);
    expect(namesFile(text, 'test_e.html')).toBe(false);
  });
});

describe('installedBy', () => {
  const manifest = 'browser/tests/browser.toml';
  const toml = (...rows: string[]): string => rows.join('\n') + '\n';

  it('resolves a path against the manifest, or from the engine top when it starts with a slash', () => {
    expect(
      installedBy(
        manifest,
        toml(
          '[DEFAULT]',
          'support-files = ["head.js", "../shared/file_x.html", "/toolkit/content/file_y.js", "!/toolkit/z.js"]',
          '',
          '["browser_a.js"]',
          'head = "../head_a.js"'
        )
      )
    ).toEqual({
      prefixes: [
        'browser/tests/head.js',
        'browser/shared/file_x.html',
        'toolkit/content/file_y.js',
        'toolkit/z.js',
        'browser/head_a.js',
      ],
      everything: false,
    });
  });

  it('counts a glob or a substitution as the directory before it', () => {
    expect(
      installedBy(
        manifest,
        toml('support-files = ["../shared/*.html", "../data/**", "../l10n/@AB_CD@/x.ftl", "/*.js"]')
      )
    ).toEqual({
      prefixes: ['browser/shared', 'browser/data', 'browser/l10n', ''],
      everything: false,
    });
  });

  it('cannot bound a path that climbs out of the engine, or a value that was not read', () => {
    expect(installedBy(manifest, toml('support-files = ["../../../../x.js"]')).everything).toBe(
      true
    );
    expect(installedBy(manifest, toml('head = [', '  "head.js",')).everything).toBe(true);
    expect(installedBy(manifest, toml('head = []', 'tail = "t.js"')).everything).toBe(false);
  });

  it('reads the files of an .ini manifest, and sees a path outside the directory as one', () => {
    expect(
      installedBy(
        'toolkit/tests/xpcshell.ini',
        'support-files =\n  head.js\n  ../shared/data.json\n[test_a.js]\n'
      )
    ).toEqual({
      prefixes: ['toolkit/tests/head.js', 'toolkit/shared/data.json'],
      everything: false,
    });
  });
});
