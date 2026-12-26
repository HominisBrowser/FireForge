// SPDX-License-Identifier: EUPL-1.2
/**
 * Test manifests (`browser.toml`, `xpcshell.toml`, `mochitest.toml`,
 * `chrome.toml`, `a11y.toml` and their `.ini` forms): sections, keys, the
 * tests a manifest lists and the files its tests read.
 *
 * Only what the tools need is read: `[DEFAULT]` and per-test sections, and
 * each key's string items. A value this does not understand yields no items
 * instead of a guess, so a file it misses is reported as unlisted rather than
 * attributed to the wrong test.
 */
import { posix } from 'node:path';

import { type ManifestReference, resolveManifestPath } from './paths.js';
import { scanStringList, type SourceLine, splitSource } from './text.js';

/** One key of a section. */
export interface ManifestKey {
  name: string;
  /** First and last line of the assignment (an array or `.ini` value may span several). */
  line: number;
  endLine: number;
  /** The value text, comments removed, lines joined by a space. */
  raw: string;
  /** The strings of a TOML value, or the whitespace-separated words of an `.ini` value, with their lines. */
  items: { value: string; line: number }[];
}

/** One section, or the keys before the first header. */
export interface ManifestSection {
  /** The header text without brackets and quotes; undefined before the first header. */
  name: string | undefined;
  /** `include` is an `include:<manifest>` header; `preamble` is the part before the first header. */
  kind: 'preamble' | 'default' | 'test' | 'include';
  /** Header line, or -1 for the preamble. */
  line: number;
  /** First line of the section's block: its header and the comments directly above it. */
  start: number;
  /** One past the last line of the block, which is where the next block starts. */
  end: number;
  keys: ManifestKey[];
}

/** A parsed test manifest. `lines` covers the whole file, so the parse is lossless. */
export interface TestManifest {
  format: 'toml' | 'ini';
  lines: SourceLine[];
  sections: ManifestSection[];
}

const HEADER = /^\s*\[\s*(.+?)\s*\]\s*(?:[#;].*)?$/;
const KEY = /^\s*([A-Za-z0-9_.-]+|"[^"]+")\s*=\s*(.*)$/;
const unquote = (text: string): string => text.replace(/^(["'])(.*)\1$/, '$2');

function sectionKind(name: string): ManifestSection['kind'] {
  if (name.toUpperCase() === 'DEFAULT') return 'default';
  return name.startsWith('include:') ? 'include' : 'test';
}

function words(text: string, line: number): { value: string; line: number }[] {
  return text
    .replace(/\s[#;].*$/, '')
    .split(/\s+/)
    .filter((word) => word !== '')
    .map((value) => ({ value, line }));
}

function parseKey(
  lines: readonly SourceLine[],
  index: number,
  format: 'toml' | 'ini'
): ManifestKey | undefined {
  const text = lines[index]?.text ?? '';
  const match = KEY.exec(text);
  if (match === null) return undefined;
  const name = unquote(match[1] ?? '');
  const value = match[2] ?? '';
  if (format === 'toml' && value.startsWith('[')) {
    const scan = scanStringList(lines, index, text.length - value.length + 1);
    if (scan === undefined) return { name, line: index, endLine: index, raw: value, items: [] };
    const raw = lines
      .slice(index, scan.endLine + 1)
      .map((line) => line.text.trim())
      .join(' ');
    return {
      name,
      line: index,
      endLine: scan.endLine,
      raw: raw.slice(raw.indexOf('[')),
      items: scan.items.map((item) => ({ value: item.value, line: item.line })),
    };
  }
  // A string in triple quotes, which may span lines, is not understood: its first two are no empty string.
  if (format === 'toml' && /^(?:"""|''')/.test(value)) {
    return { name, line: index, endLine: index, raw: value, items: [] };
  }
  if (format === 'toml') {
    const quoted = /^(["'])(.*?)\1/.exec(value);
    const bare = value.replace(/\s*[#;].*$/, '').trim();
    return {
      name,
      line: index,
      endLine: index,
      raw: bare,
      items: quoted === null ? words(bare, index) : [{ value: quoted[2] ?? '', line: index }],
    };
  }
  let end = index;
  const parts = [value];
  while (
    /^\s+\S/.test(lines[end + 1]?.text ?? '') &&
    !(lines[end + 1]?.text ?? '').trimStart().startsWith('#')
  ) {
    end++;
    parts.push((lines[end]?.text ?? '').trim());
  }
  return {
    name,
    line: index,
    endLine: end,
    raw: parts.join(' ').replace(/\s[#;].*$/, ''),
    items: parts.flatMap((part, offset) => words(part, index + offset)),
  };
}

/**
 * Parses a test manifest. Never throws, and accepts fragments.
 *
 * @param path - The manifest's path; `.ini` selects the INI reading, anything else TOML
 * @param text - Manifest text
 */
export function parseTestManifest(path: string, text: string): TestManifest {
  const format = path.endsWith('.ini') ? 'ini' : 'toml';
  const lines = splitSource(text);
  const sections: ManifestSection[] = [
    { name: undefined, kind: 'preamble', line: -1, start: 0, end: lines.length, keys: [] },
  ];
  for (let index = 0; index < lines.length; index++) {
    const header = HEADER.exec(lines[index]?.text ?? '');
    const current = sections.at(-1);
    if (header !== null) {
      const name = unquote(header[1] ?? '');
      let start = index;
      while (start > 0 && (lines[start - 1]?.text ?? '').trimStart().startsWith('#')) start--;
      if (current !== undefined) current.end = Math.max(start, current.start);
      sections.push({
        name,
        kind: sectionKind(name),
        line: index,
        start,
        end: lines.length,
        keys: [],
      });
      continue;
    }
    const key = parseKey(lines, index, format);
    if (key !== undefined && current !== undefined) {
      current.keys.push(key);
      index = key.endLine;
    }
  }
  return { format, lines, sections };
}

/**
 * The tests a manifest lists, as engine-relative paths.
 *
 * @param manifestPath - Engine-relative path of the manifest
 * @param text - Manifest text
 */
export function listTests(manifestPath: string, text: string): string[] {
  const dir = posix.dirname(manifestPath);
  return parseTestManifest(manifestPath, text)
    .sections.filter((section) => section.kind === 'test')
    .map((section) => posix.normalize(posix.join(dir, section.name ?? '')));
}

/** The keys whose items are files a test reads. */
export const FILE_KEYS = ['support-files', 'head', 'tail'] as const;

/**
 * The paths one string of such a key names, split at white space: one string
 * may name several files, as `head = "head.js ../shared/head.js"` does.
 *
 * @param value - The string
 */
export const pathsIn = (value: string): string[] =>
  value.split(/\s+/).filter((path) => path !== '');

/** One file a manifest says its tests read. */
export interface SupportEntry {
  key: (typeof FILE_KEYS)[number];
  /** The path as written. */
  entry: string;
  line: number;
  /** The trimmed text of that line. */
  text: string;
  /** The test it serves; undefined when it serves every test (`[DEFAULT]` or before any section). */
  test: string | undefined;
}

/**
 * The `support-files`, `head` and `tail` entries of a manifest, in file order.
 *
 * @param manifestPath - Engine-relative path of the manifest
 * @param text - Manifest text
 * @param keys - Which keys to read
 */
export function supportEntries(
  manifestPath: string,
  text: string,
  keys: readonly (typeof FILE_KEYS)[number][] = FILE_KEYS
): SupportEntry[] {
  const dir = posix.dirname(manifestPath);
  const manifest = parseTestManifest(manifestPath, text);
  return manifest.sections.flatMap((section) => {
    const test =
      section.kind === 'test' ? posix.normalize(posix.join(dir, section.name ?? '')) : undefined;
    return section.kind === 'include'
      ? []
      : section.keys.flatMap((key) =>
          keys.some((wanted) => wanted === key.name)
            ? key.items.flatMap(({ value, line }) =>
                pathsIn(value).map((entry) => ({
                  key: key.name as SupportEntry['key'],
                  entry,
                  line,
                  text: (manifest.lines[line]?.text ?? '').trim(),
                  test,
                }))
              )
            : []
        );
  });
}

/** What a `support-files`, `head` or `tail` value may hold and still name no path: nothing, or an empty list. */
export const NO_PATHS = /^(?:\[\s*\])?\s*(?:#.*)?$/;

/**
 * The paths a manifest installs for its tests, as written, whichever table
 * names them, and whether a `support-files`, `head` or `tail` value was
 * left unread: one that holds something but yields no path (an unterminated
 * list, say), so the manifest may install files this does not list.
 *
 * @param manifestPath - Engine-relative path of the manifest
 * @param text - Manifest text
 */
export function installedPaths(
  manifestPath: string,
  text: string
): { paths: string[]; unread: boolean } {
  const unread = parseTestManifest(manifestPath, text).sections.some(
    (section) =>
      section.kind !== 'include' &&
      section.keys.some(
        (key) =>
          FILE_KEYS.some((wanted) => wanted === key.name) &&
          key.items.length === 0 &&
          !NO_PATHS.test(key.raw.trim())
      )
  );
  return { paths: supportEntries(manifestPath, text).map(({ entry }) => entry), unread };
}

/**
 * The tests whose manifests list `path` as a file they read, sorted. A
 * manifest's own tests are never counted as their own support.
 *
 * @param path - Engine-relative path of the file
 * @param manifests - The manifests to read
 */
export function supportUsers(
  path: string,
  manifests: readonly { path: string; text: string }[]
): string[] {
  const users = new Set<string>();
  for (const manifest of manifests) {
    const tests = listTests(manifest.path, manifest.text);
    if (tests.includes(path)) continue;
    for (const { entry, test } of supportEntries(manifest.path, manifest.text)) {
      if (resolveManifestPath(manifest.path, entry, { directories: true })?.matches(path) !== true)
        continue;
      for (const user of test === undefined ? tests : [test]) users.add(user);
    }
  }
  return [...users].sort();
}

/**
 * Every path a test manifest names: its tests and its support entries.
 *
 * @param manifestPath - Engine-relative path of the manifest
 * @param text - Manifest text
 */
export function testManifestReferences(manifestPath: string, text: string): ManifestReference[] {
  const manifest = parseTestManifest(manifestPath, text);
  const references: ManifestReference[] = [];
  const add = (kind: string, token: string, line: number, directories: boolean): void => {
    const matcher = resolveManifestPath(manifestPath, token, { directories });
    if (matcher === undefined) return;
    references.push({
      kind,
      token,
      line,
      text: (manifest.lines[line]?.text ?? '').trim(),
      matcher,
    });
  };
  for (const section of manifest.sections) {
    if (section.kind === 'test') add('test', section.name ?? '', section.line, false);
  }
  for (const entry of supportEntries(manifestPath, text))
    add(entry.key, entry.entry, entry.line, true);
  return references;
}

/** One pref a manifest sets for its tests. */
export interface ManifestPref {
  name: string;
  value: string;
  /** The line of the item, counted from 1. */
  line: number;
  /** The test whose section sets it, engine-relative; undefined for `[DEFAULT]` and the preamble. */
  test: string | undefined;
}

/**
 * The tags a manifest gives a test: the words of the `tags` keys of its
 * `[DEFAULT]` section and of the test's own.
 *
 * @param manifestPath - Engine-relative path of the manifest
 * @param text - Its contents
 * @param test - The engine-relative test file
 */
export function testTags(manifestPath: string, text: string, test: string): string[] {
  const dir = posix.dirname(manifestPath);
  return parseTestManifest(manifestPath, text)
    .sections.filter(
      ({ kind, name = '' }) =>
        kind === 'preamble' ||
        kind === 'default' ||
        (kind === 'test' && posix.normalize(posix.join(dir, name)) === test)
    )
    .flatMap((section) => section.keys.filter((key) => key.name === 'tags'))
    .flatMap((key) => key.items.flatMap((item) => item.value.split(/\s+/)));
}

/**
 * The prefs a manifest's `prefs` keys set, from `[DEFAULT]` and from each
 * test's own section. An item that is not `name=value` is left out.
 *
 * @param manifestPath - Engine-relative path of the manifest
 * @param text - Manifest text
 */
export function manifestPrefs(manifestPath: string, text: string): ManifestPref[] {
  const dir = posix.dirname(manifestPath);
  const prefs: ManifestPref[] = [];
  for (const section of parseTestManifest(manifestPath, text).sections) {
    if (section.kind === 'include') continue;
    const test =
      section.kind === 'test' ? posix.normalize(posix.join(dir, section.name ?? '')) : undefined;
    for (const key of section.keys.filter((candidate) => candidate.name === 'prefs')) {
      for (const item of key.items) {
        const at = item.value.indexOf('=');
        if (at <= 0) continue;
        prefs.push({
          name: item.value.slice(0, at).trim(),
          value: item.value.slice(at + 1).trim(),
          line: item.line + 1,
          test,
        });
      }
    }
  }
  return prefs;
}

/**
 * The value of a scalar key in `[DEFAULT]` (or before the first section,
 * which the harness reads as defaults).
 *
 * @param manifestPath - Path of the manifest
 * @param text - Manifest text
 * @param key - The key, such as `firefox-appdir`
 */
export function defaultValue(
  manifestPath: string,
  text: string,
  key: string
): { value: string; line: number } | undefined {
  for (const section of parseTestManifest(manifestPath, text).sections) {
    if (section.kind !== 'preamble' && section.kind !== 'default') continue;
    const found = section.keys.find((candidate) => candidate.name === key);
    const value = found?.items[0]?.value;
    if (found !== undefined && value !== undefined && value !== '')
      return { value, line: found.line };
  }
  return undefined;
}
