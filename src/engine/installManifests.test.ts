// SPDX-License-Identifier: EUPL-1.2
import { utimes } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDir, writeTree } from '../testing/temp.js';
import {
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
