// SPDX-License-Identifier: EUPL-1.2
/** Real Firefox manifests, copied verbatim into `__fixtures__/`. */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { readText } from '../kernel/fs.js';
import { insertJarEntry, parseJar, removeJarEntries } from './jar.js';
import { mozBuildSortViolations, parseMozBuild } from './mozbuild.js';
import { manifestKind } from './paths.js';
import { listTests, parseTestManifest, supportEntries } from './testManifest.js';
import { joinSource, splitSource } from './text.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__');
const load = (name: string): Promise<string> => readText(join(dir, name));

const FIXTURES = [
  'browser-base.moz.build',
  'browser-components.moz.build',
  'browser-extensions.jar.mn',
  'browser-locales.jar.mn',
  'caps-browser.toml',
  'general-browser.toml',
  'toolkit-content.jar.mn',
  'toolkit-locales.jar.mn',
  'xpcshell-common.toml',
];

describe('real manifests', () => {
  it.each(FIXTURES)('%s round-trips byte for byte through every parser', async (name) => {
    const text = await load(name);
    expect(joinSource(splitSource(text))).toBe(text);
    const kind = name.endsWith('.mn')
      ? 'jar'
      : name.endsWith('.build')
        ? 'moz-build'
        : 'test-manifest';
    expect(manifestKind(name.replace(/^[^.]+\./, ''))).toBe(
      kind === 'test-manifest' ? undefined : kind
    );
    if (kind === 'jar') expect(joinSource(parseJar(text).lines)).toBe(text);
    if (kind === 'moz-build') expect(joinSource(parseMozBuild(text).lines)).toBe(text);
    if (kind === 'test-manifest')
      expect(joinSource(parseTestManifest(name, text).lines)).toBe(text);
  });

  it('parses the locale jar: two sections, chrome manifest lines and localized sources', async () => {
    const jar = parseJar(await load('browser-locales.jar.mn'));
    expect(jar.balanced).toBe(true);
    expect(jar.headers.map((h) => h.section)).toEqual([1, 2]);
    expect(jar.kinds.filter((kind) => kind === 'chrome-manifest')).toHaveLength(2);
    const wildcard = jar.entries.find((e) => e.target === 'browser');
    expect(wildcard).toMatchObject({ source: 'browser/**/*.ftl', localized: true, section: 1 });
    expect(jar.entries.every((e) => e.source !== undefined)).toBe(true);
  });

  it('reads preprocessor regions and sourceless entries in a toolkit jar.mn', async () => {
    const jar = parseJar(await load('toolkit-content.jar.mn'));
    expect(jar.entries.length).toBeGreaterThan(50);
    expect(jar.entries.some((e) => e.conditional)).toBe(true);
    expect(jar.entries.filter((e) => e.source === undefined || e.source !== '').length).toBe(
      jar.entries.length
    );
  });

  it('inserts into a real jar.mn and removing the entry restores the file exactly', async () => {
    const text = await load('toolkit-content.jar.mn');
    const target = 'content/global/elements/moz-zzz-new.mjs';
    const source = 'widgets/moz-zzz-new/moz-zzz-new.mjs';
    const placed = insertJarEntry(text, { target, source }, (key) => key);
    expect(parseJar(placed).entries.some((entry) => entry.target === target)).toBe(true);
    expect(removeJarEntries(placed, (entry) => entry.target === target)).toBe(text);
  });

  it('reads the lists of a real moz.build, conditional and namespaced ones included', async () => {
    const text = await load('browser-components.moz.build');
    const { lists } = parseMozBuild(text);
    /** Whether each list of `variable` that holds `value` is inside a block. */
    const holders = (variable: string, value: string): boolean[] =>
      lists
        .filter((list) => list.variable === variable)
        .filter((list) => list.items.some((item) => item.value === value))
        .map((list) => list.conditional);
    expect(holders('EXTRA_JS_MODULES', 'BrowserGlue.sys.mjs')).toEqual([false]);
    expect(holders('EXTRA_JS_MODULES', 'StartupRecorder.sys.mjs')).toEqual([true]);
    expect(holders('DIRS', 'touchbar')).toEqual([true]);
    expect(mozBuildSortViolations(text)).toEqual([]);
  });

  it('lists the tests and support files of real test manifests', async () => {
    const general = await load('general-browser.toml');
    const support = supportEntries('browser/base/content/test/general/browser.toml', general);
    expect(support.slice(0, 3).map((e) => [e.key, e.entry, e.test])).toEqual([
      ['support-files', 'app_bug575561.html', undefined],
      ['support-files', 'app_subframe_bug575561.html', undefined],
      ['support-files', 'audio.ogg', undefined],
    ]);
    const common = await load('xpcshell-common.toml');
    expect(listTests('toolkit/test/xpcshell-common.toml', common)[0]).toBe(
      'toolkit/test/test_ChannelWrapper.js'
    );
    expect(
      parseTestManifest('x/xpcshell-common.toml', common).sections[1]?.keys.map((k) => k.name)
    ).toEqual(['prefs', 'requesttimeoutfactor']);
  });
});
