// SPDX-License-Identifier: EUPL-1.2
import { readFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDir, writeTree } from '../testing/temp.js';
import {
  installTestSymlinks,
  markTestManifestsRegenerated,
  staleTestManifests,
  testsUnknownToBuild,
} from './installManifests.js';

const dir = useTempDir();
const SEPARATOR = '\x1f';

describe('testsUnknownToBuild', () => {
  it('names the planned tests no entry of the test install manifest installs', async () => {
    const engineDir = join(dir(), 'engine');
    const objDir = join(engineDir, 'obj-fireforge');
    const unit = 'browser/modules/fork/test/unit';
    await writeTree(engineDir, { [`${unit}/test_known.js`]: '', [`${unit}/test_new.js`]: '' });
    await writeTree(objDir, {
      '_build_manifests/install/_test_files': [
        '5',
        ['1', `xpcshell/./${unit}/test_known.js`, join(engineDir, unit, 'test_known.js')].join(
          SEPARATOR
        ),
        ['5', `xpcshell/./${unit}`, join(engineDir, unit), 'data/*.js', `xpcshell/./${unit}`].join(
          SEPARATOR
        ),
        '',
      ].join('\n'),
    });
    expect(
      await testsUnknownToBuild(engineDir, objDir, [
        `${unit}/test_known.js`,
        `${unit}/test_new.js`,
        `${unit}/data/test_by_pattern.js`,
      ])
    ).toEqual([`${unit}/test_new.js`]);
  });

  it('reads the manifest again when another of equal size and time took its place', async () => {
    const engineDir = join(dir(), 'engine');
    const objDir = join(engineDir, 'obj-fireforge');
    await writeTree(engineDir, { 'a/test_a.js': '', 'a/test_b.js': '' });
    const manifest = join(objDir, '_build_manifests/install/_test_files');
    const stamp = new Date(Date.now() - 60_000);
    const unknown = async (name: string): Promise<string[]> => {
      await writeTree(objDir, {
        '_build_manifests/install/_test_files': `5\n${['1', `xpcshell/a/${name}`, join(engineDir, 'a', name)].join(SEPARATOR)}\n`,
      });
      await utimes(manifest, stamp, stamp);
      return testsUnknownToBuild(engineDir, objDir, ['a/test_a.js', 'a/test_b.js']);
    };
    expect(await unknown('test_a.js')).toEqual(['a/test_b.js']);
    expect(await unknown('test_b.js')).toEqual(['a/test_a.js']);
  });

  it('says nothing for an object directory without that manifest', async () => {
    const engineDir = join(dir(), 'engine');
    await writeTree(engineDir, { 'a/test_a.js': '' });
    expect(
      await testsUnknownToBuild(engineDir, join(engineDir, 'obj-fireforge'), ['a/test_a.js'])
    ).toEqual([]);
  });
});

describe('staleTestManifests', () => {
  it('flags a manifest whose mtime is newer than the test backend or whose support-files entry is missing from _test_files', async () => {
    const engineDir = join(dir(), 'engine');
    const objDir = join(engineDir, 'obj-fireforge');
    const suite = 'browser/base/content/test/focus';
    await writeTree(engineDir, {
      [`${suite}/browser.toml`]:
        '[DEFAULT]\nsupport-files = ["file_a.html"]\n\n["browser_one.js"]\n',
      [`${suite}/browser_one.js`]: '',
      [`${suite}/file_a.html`]: '',
    });
    await writeTree(objDir, {
      '_build_manifests/install/_test_files': [
        '5',
        [
          '1',
          `testing/mochitest/browser/${suite}/browser_one.js`,
          join(engineDir, suite, 'browser_one.js'),
        ].join(SEPARATOR),
        [
          '1',
          `testing/mochitest/browser/${suite}/file_a.html`,
          join(engineDir, suite, 'file_a.html'),
        ].join(SEPARATOR),
        '',
      ].join('\n'),
      'backend.TestManifestBackend': 'ok\n',
    });
    const old = new Date(Date.now() - 60_000);
    await utimes(join(engineDir, suite, 'browser.toml'), old, old);
    expect(await staleTestManifests(engineDir, objDir, [`${suite}/browser_one.js`])).toEqual([]);

    // Adding a support file that exists in engineDir but is missing from _test_files flags the manifest even with an old mtime.
    await writeTree(engineDir, {
      [`${suite}/browser.toml`]:
        '[DEFAULT]\nsupport-files = ["file_a.html", "file_new.html"]\n\n["browser_one.js"]\n',
      [`${suite}/file_new.html`]: '',
    });
    await utimes(join(engineDir, suite, 'browser.toml'), old, old);
    expect(await staleTestManifests(engineDir, objDir, [`${suite}/browser_one.js`])).toEqual([
      `${suite}/browser.toml`,
    ]);

    // A manifest newer than the backend (e.g. prefs edit) is also flagged even when all files are installed.
    await writeTree(engineDir, {
      [`${suite}/browser.toml`]:
        '[DEFAULT]\nsupport-files = ["file_a.html"]\nprefs = ["x=1"]\n\n["browser_one.js"]\n',
    });
    const future = new Date(Date.now() + 60_000);
    await utimes(join(engineDir, suite, 'browser.toml'), future, future);
    expect(await staleTestManifests(engineDir, objDir, [`${suite}/browser_one.js`])).toEqual([
      `${suite}/browser.toml`,
    ]);

    // Marking regenerated suppresses repeat hits while mtime/size stay unchanged, and resets on a new edit.
    await markTestManifestsRegenerated(engineDir, objDir, [`${suite}/browser.toml`]);
    expect(await staleTestManifests(engineDir, objDir, [`${suite}/browser_one.js`])).toEqual([]);
    await writeTree(engineDir, {
      [`${suite}/browser.toml`]:
        '[DEFAULT]\nsupport-files = ["file_a.html"]\nprefs = ["x=2", "y=3"]\n\n["browser_one.js"]\n',
    });
    const later = new Date(Date.now() + 120_000);
    await utimes(join(engineDir, suite, 'browser.toml'), later, later);
    expect(await staleTestManifests(engineDir, objDir, [`${suite}/browser_one.js`])).toEqual([
      `${suite}/browser.toml`,
    ]);
  });

  it('looks for the file of a rooted support-files entry beside the manifest', async () => {
    const engineDir = join(dir(), 'engine-rooted');
    const objDir = join(engineDir, 'obj-fireforge');
    const suite = 'browser/test/own';
    await writeTree(engineDir, {
      [`${suite}/browser.toml`]:
        '[DEFAULT]\nsupport-files = ["/shared/rooted.js"]\n\n["browser_one.js"]\n',
      [`${suite}/browser_one.js`]: '',
      'shared/rooted.js': '// a file of the same name, which the entry does not mean\n',
    });
    await writeTree(objDir, {
      '_build_manifests/install/_test_files': '5\n',
      'backend.TestManifestBackend': 'ok\n',
    });
    const old = new Date(Date.now() - 60_000);
    await utimes(join(engineDir, suite, 'browser.toml'), old, old);
    const tests = [`${suite}/browser_one.js`];
    expect(await staleTestManifests(engineDir, objDir, tests)).toEqual([]);
    await writeTree(engineDir, { [`${suite}/rooted.js`]: '' });
    expect(await staleTestManifests(engineDir, objDir, tests)).toEqual([`${suite}/browser.toml`]);
  });

  it('ignores non-test manifests, head/tail keys, deferred ! entries, and directories in support-files', async () => {
    const engineDir = join(dir(), 'engine-edge');
    const objDir = join(engineDir, 'obj-fireforge');
    const suite = 'browser/base/content/test/edge';
    await writeTree(engineDir, {
      'browser/base/content/test/head.js': '// shared head\n',
      [`${suite}/browser.toml`]: [
        '[DEFAULT]',
        'head = "../head.js"',
        'support-files = ["file_a.html", "!/browser/other/deferred.js", "subdir"]',
        '',
        '["browser_one.js"]',
        'head = ""',
      ].join('\n'),
      [`${suite}/rustfmt.toml`]: 'max_width = 100\n',
      [`${suite}/browser_one.js`]: '',
      [`${suite}/file_a.html`]: '',
      [`${suite}/subdir/nested.txt`]: '',
    });
    await writeTree(objDir, {
      '_build_manifests/install/_test_files': [
        '5',
        [
          '1',
          `testing/mochitest/browser/${suite}/browser_one.js`,
          join(engineDir, suite, 'browser_one.js'),
        ].join(SEPARATOR),
        [
          '1',
          `testing/mochitest/browser/${suite}/file_a.html`,
          join(engineDir, suite, 'file_a.html'),
        ].join(SEPARATOR),
        '',
      ].join('\n'),
      'backend.TestManifestBackend': 'ok\n',
    });
    const old = new Date(Date.now() - 60_000);
    await utimes(join(engineDir, suite, 'browser.toml'), old, old);
    const future = new Date(Date.now() + 60_000);
    await utimes(join(engineDir, suite, 'rustfmt.toml'), future, future);
    expect(await staleTestManifests(engineDir, objDir, [`${suite}/browser_one.js`])).toEqual([]);
  });
});

describe('installTestSymlinks', () => {
  it('installs missing symlink entries for planned test directories and returns false on missing non-symlink files', async () => {
    const engineDir = join(dir(), 'engine-sym');
    const objDir = join(engineDir, 'obj-fireforge');
    const suite = 'browser/base/content/test/focus';
    await writeTree(engineDir, {
      [`${suite}/browser_a.js`]: '// test\n',
      [`${suite}/head_overlays.js`]: '// overlay helper\n',
    });
    await writeTree(objDir, {
      '_build_manifests/install/_test_files': [
        '5',
        [
          '1',
          `testing/mochitest/browser/${suite}/browser_a.js`,
          join(engineDir, suite, 'browser_a.js'),
        ].join(SEPARATOR),
        [
          '1',
          `testing/mochitest/browser/${suite}/head_overlays.js`,
          join(engineDir, suite, 'head_overlays.js'),
        ].join(SEPARATOR),
        '',
      ].join('\n'),
    });

    expect(await installTestSymlinks(engineDir, objDir, [`${suite}/browser_a.js`])).toBe(true);
    expect(
      await readFile(
        join(objDir, '_tests', 'testing/mochitest/browser', suite, 'head_overlays.js'),
        'utf8'
      )
    ).toBe('// overlay helper\n');

    // A non-symlink entry (type 2 = copy) whose target does not exist returns false so caller can fall back to mach.
    await writeTree(objDir, {
      '_build_manifests/install/_test_files': [
        '5',
        [
          '2',
          `testing/mochitest/browser/${suite}/preprocessed.html`,
          join(engineDir, suite, 'preprocessed.html'),
        ].join(SEPARATOR),
        '',
      ].join('\n'),
    });
    expect(await installTestSymlinks(engineDir, objDir, [`${suite}/browser_a.js`])).toBe(false);
    // Suite-scoped call ignores a missing xpcshell non-symlink file when running mochitest.
    await writeTree(objDir, {
      '_build_manifests/install/_test_files': [
        '5',
        ['2', `xpcshell/${suite}/unit_data.txt`, join(engineDir, suite, 'unit_data.txt')].join(
          SEPARATOR
        ),
        '',
      ].join('\n'),
    });
    expect(
      await installTestSymlinks(engineDir, objDir, [`${suite}/browser_a.js`], 'mochitest')
    ).toBe(true);

    // Pattern symlink entry (type 5) links matching files under the planned folder.
    await writeTree(engineDir, { [`${suite}/data/fixture.html`]: '<p>ok</p>\n' });
    await writeTree(objDir, {
      '_build_manifests/install/_test_files': [
        '5',
        [
          '5',
          `testing/mochitest/browser/${suite}/data`,
          join(engineDir, suite, 'data'),
          '*.html',
          `testing/mochitest/browser/${suite}/data`,
        ].join(SEPARATOR),
        '',
      ].join('\n'),
    });
    expect(
      await installTestSymlinks(engineDir, objDir, [`${suite}/browser_a.js`], 'mochitest')
    ).toBe(true);
    expect(
      await readFile(
        join(objDir, '_tests', 'testing/mochitest/browser', suite, 'data', 'fixture.html'),
        'utf8'
      )
    ).toBe('<p>ok</p>\n');

    // A pattern of copies that matches no file has nothing to install.
    await writeTree(objDir, {
      '_build_manifests/install/_test_files': [
        '5',
        [
          '6',
          `testing/mochitest/browser/${suite}/copies`,
          join(engineDir, suite, 'data'),
          '*.txt',
          `testing/mochitest/browser/${suite}/copies`,
        ].join(SEPARATOR),
        '',
      ].join('\n'),
    });
    expect(
      await installTestSymlinks(engineDir, objDir, [`${suite}/browser_a.js`], 'mochitest')
    ).toBe(true);

    // Repairs a dangling symlink in `_tests` pointing at a removed file.
    const { symlink, rm } = await import('node:fs/promises');
    const linkDest = join(objDir, '_tests', 'testing/mochitest/browser', suite, 'head_overlays.js');
    await rm(linkDest, { force: true });
    await symlink(join(dir(), 'nonexistent-target.js'), linkDest);
    await writeTree(objDir, {
      '_build_manifests/install/_test_files': [
        '5',
        [
          '1',
          `testing/mochitest/browser/${suite}/head_overlays.js`,
          join(engineDir, suite, 'head_overlays.js'),
        ].join(SEPARATOR),
        '',
      ].join('\n'),
    });
    expect(
      await installTestSymlinks(engineDir, objDir, [`${suite}/browser_a.js`], 'mochitest')
    ).toBe(true);
    expect(await readFile(linkDest, 'utf8')).toBe('// overlay helper\n');
  });

  it('installs the files of other folders the manifests of the planned tests load, and no others', async () => {
    const engineDir = join(dir(), 'engine-shared');
    const objDir = join(engineDir, 'obj-fireforge');
    const suite = 'browser/test/own';
    const other = 'browser/test/tiles';
    const files = [`${suite}/browser_a.js`, `${suite}/browser_b.js`];
    const shared = [
      'head.js',
      'data/one.html',
      'glob/two.html',
      'pages/three.html',
      'head_xpc.js',
      'unused.js',
    ];
    await writeTree(engineDir, {
      ...Object.fromEntries(files.map((file) => [file, '// test\n'])),
      [`${suite}/rooted.js`]: '// rooted\n',
      ...Object.fromEntries(shared.map((name) => [`${other}/${name}`, `// ${name}\n`])),
      [`${suite}/browser.toml`]:
        `[DEFAULT]\nhead = "head_own.js ../tiles/head_xpc.js"\nsupport-files = ["!/${other}/head.js", "!/${other}/data/**", "!/${other}/pages/*.html", "/shared/rooted.js"]\n\n` +
        `["browser_a.js"]\nsupport-files = ["!/${other}/glob/two.html"]\n`,
      // The manifest of a test that is not planned asks for nothing.
      [`${suite}/later.toml`]: `[DEFAULT]\nsupport-files = ["!/${other}/unused.js"]\n\n["browser_b.js"]\n`,
    });
    const root = 'testing/mochitest/browser';
    const link = (path: string): string =>
      ['1', `${root}/${path}`, join(engineDir, path)].join(SEPARATOR);
    await writeTree(objDir, {
      '_build_manifests/install/_test_files': [
        '5',
        ...files.map(link),
        ...['head.js', 'data/one.html', 'head_xpc.js', 'unused.js'].map((name) =>
          link(`${other}/${name}`)
        ),
        ['5', `${root}/${other}`, join(engineDir, other), 'glob/*.html', `${root}/${other}`].join(
          SEPARATOR
        ),
        ['5', `${root}/${other}`, join(engineDir, other), 'pages/*.html', `${root}/${other}`].join(
          SEPARATOR
        ),
        ['1', 'testing/mochitest/shared/rooted.js', join(engineDir, suite, 'rooted.js')].join(
          SEPARATOR
        ),
        // A copy in the folder of the shared files that no planned test asks for is not missed.
        ['2', `${root}/${other}/copied.txt`, join(engineDir, other, 'copied.txt')].join(SEPARATOR),
        '',
      ].join('\n'),
    });
    expect(
      await installTestSymlinks(engineDir, objDir, [`${suite}/browser_a.js`], 'mochitest')
    ).toBe(true);
    const installed = join(objDir, '_tests', root, other);
    for (const name of [
      'head.js',
      'data/one.html',
      'glob/two.html',
      'pages/three.html',
      'head_xpc.js',
    ]) {
      expect(await readFile(join(installed, name), 'utf8')).toBe(`// ${name}\n`);
    }
    expect(await readFile(join(objDir, '_tests/testing/mochitest/shared/rooted.js'), 'utf8')).toBe(
      '// rooted\n'
    );
    await expect(readFile(join(installed, 'unused.js'), 'utf8')).rejects.toThrow('ENOENT');
  });
});
