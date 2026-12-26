// SPDX-License-Identifier: EUPL-1.2
/**
 * `moz.build`: the list assignments (`EXTRA_JS_MODULES += [...]`,
 * `EXPORTS.mozilla.widget += [...]`, `FOO["x"] = [...]`) and what they name.
 * moz.build is Python; this reads only list literals of strings at statement
 * level and tells whether each sits inside a block.
 */
import { posix } from 'node:path';

import {
  type ManifestReference,
  type PathMatcher,
  resolveManifestPath,
  TEST_MANIFEST_VARIABLES,
  type TestFlavor,
} from './paths.js';
import {
  compareInsensitive,
  type ListItem,
  scanStringList,
  type SourceLine,
  splitSource,
} from './text.js';

/** One `VARIABLE += [...]` or `VARIABLE = [...]` statement. */
export interface MozBuildList {
  /** The assignment target as written: `EXTRA_JS_MODULES.ns`, `FOO["x"]`. */
  variable: string;
  /** The variable without attributes or subscripts. */
  name: string;
  operator: '+=' | '=';
  /** The line of the opening bracket. */
  startLine: number;
  /** The line of the closing bracket. */
  endLine: number;
  /** The column of the closing bracket on `endLine`. */
  endColumn: number;
  /** The statement's indentation. */
  indent: string;
  /** Indented, so inside a block that a build may skip. */
  conditional: boolean;
  items: ListItem[];
  /**
   * The first element that is not a plain quoted string (a variable, a call,
   * a concatenation, a nested list); undefined when the whole list is
   * understood.
   */
  unrecognised?: { line: number; text: string };
}

/** A parsed moz.build. `lines` covers the whole file, so the parse is lossless. */
export interface MozBuildFile {
  lines: SourceLine[];
  lists: MozBuildList[];
}

const LIST_START = /^(\s*)([A-Z_][A-Z_0-9]*)((?:\.[A-Za-z_]\w*|\[[^\]]+\])*)\s*(\+=|=)\s*\[/;
const BLOCK_KEYWORD = /^\s*(?:if|elif|else|for|with|while|try|except|finally|def|class)\b/;

/** A line without its trailing `#` comment; strings are not modelled, which moz.build headers do not need. */
function code(line: string): string {
  return line.replace(/#.*$/, '').trimEnd();
}

/**
 * The last line of a block header starting at `index`: the line where the
 * brackets opened on the header close and the text ends with `:`, so
 * `if (\n    a\n    and b\n):` is one header. Undefined when no such line
 * follows (the keyword starts no block).
 */
function headerEnd(lines: readonly SourceLine[], index: number): number | undefined {
  let depth = 0;
  for (let at = index; at < lines.length; at++) {
    const text = code(lines[at]?.text ?? '');
    for (const char of text) {
      if ('([{'.includes(char)) depth++;
      else if (')]}'.includes(char)) depth--;
    }
    if (depth <= 0) return text.endsWith(':') ? at : undefined;
  }
  return undefined;
}

/**
 * Parses a moz.build. Never throws: statements it does not recognise are
 * skipped, so partial text (the added lines of a diff) parses as well. A
 * list is conditional whenever it is indented: an indented statement belongs
 * to some block, which a build may skip.
 *
 * @param text - moz.build text
 */
export function parseMozBuild(text: string): MozBuildFile {
  const lines = splitSource(text);
  const lists: MozBuildList[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]?.text ?? '';
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    const start = LIST_START.exec(line);
    if (start !== null) {
      const scan = scanStringList(lines, index, start[0].length);
      if (scan !== undefined) {
        lists.push({
          variable: (start[2] ?? '') + (start[3] ?? ''),
          name: start[2] ?? '',
          operator: start[4] === '=' ? '=' : '+=',
          startLine: index,
          endLine: scan.endLine,
          endColumn: scan.endColumn,
          indent: start[1] ?? '',
          conditional: indent > 0,
          items: scan.items,
          ...(scan.unrecognised === undefined ? {} : { unrecognised: scan.unrecognised }),
        });
        index = scan.endLine;
      }
      continue;
    }
    const end = BLOCK_KEYWORD.test(line) ? headerEnd(lines, index) : undefined;
    if (end !== undefined) index = end;
  }
  return { lines, lists };
}

/**
 * The paths a moz.build lists, resolved against its directory. Only list
 * items count; strings elsewhere (conditions, `with Files("...")`) are not
 * paths the build reads.
 *
 * @param manifestPath - Engine-relative path of the moz.build
 * @param text - moz.build text
 */
export function mozBuildReferences(manifestPath: string, text: string): ManifestReference[] {
  const file = parseMozBuild(text);
  const references: ManifestReference[] = [];
  for (const list of file.lists) {
    for (const item of list.items) {
      if (!item.value.includes('.') && !item.value.includes('/')) continue;
      const matcher = resolveManifestPath(manifestPath, item.value);
      if (matcher === undefined) continue;
      references.push({
        kind: 'list-item',
        token: item.value,
        line: item.line,
        text: (file.lines[item.line]?.text ?? '').trim(),
        matcher,
      });
    }
  }
  return references;
}

/** The lists that install files into the application, by the directory of it that each begins at. */
const APPLICATION_LISTS: Readonly<Record<string, string>> = {
  EXTRA_JS_MODULES: 'modules',
  EXTRA_PP_JS_MODULES: 'modules',
  FINAL_TARGET_FILES: '.',
  FINAL_TARGET_PP_FILES: '.',
};

/** Files a moz.build installs into the application, and the directory they get there. */
export interface InstalledFiles {
  readonly directory: string;
  readonly files: PathMatcher;
}

/**
 * What a moz.build installs into the application: `EXTRA_JS_MODULES.mine`
 * into `modules/mine`, which `resource:///modules/mine/` or
 * `resource://gre/modules/mine/` names. Which of the two depends on the
 * `DIST_SUBDIR` of a directory above, so the text does not tell. Headers
 * (`EXPORTS`), test modules (`TESTING_JS_MODULES`, `resource://testing-common/`)
 * and `MOZ_SRC_FILES` (`moz-src:///`) are installed elsewhere.
 *
 * @param manifestPath - Engine-relative path of the moz.build
 * @param text - moz.build text
 */
export function mozBuildInstalls(manifestPath: string, text: string): InstalledFiles[] {
  return parseMozBuild(text).lists.flatMap(({ name, variable, items }) => {
    const base = APPLICATION_LISTS[name];
    if (base === undefined) return [];
    // `["services-sync"].engines` is the directory `services-sync/engines`.
    const parts = variable.slice(name.length).matchAll(/\.(\w+)|\[\s*["']?(.*?)["']?\s*\]/g);
    const directory = posix.join(base, ...[...parts].map(([, word, key]) => word ?? key ?? ''));
    return items.flatMap(({ value }) => {
      const files = resolveManifestPath(manifestPath, value);
      return files === undefined ? [] : [{ directory, files }];
    });
  });
}

/** A test manifest a moz.build lists. */
export interface ListedTestManifest {
  /** Engine-relative path of the manifest. */
  path: string;
  flavor: TestFlavor;
  /** The list variable, such as `BROWSER_CHROME_MANIFESTS`. */
  variable: string;
  /** The item as written, relative to the moz.build. */
  value: string;
}

/**
 * The test manifests a moz.build lists in its `*_MANIFESTS` variables, with
 * the flavour each variable declares. Conditional lists count: the manifest
 * is a test manifest whether or not this build runs it.
 *
 * @param manifestPath - Engine-relative path of the moz.build
 * @param text - moz.build text
 */
export function mozBuildTestManifests(manifestPath: string, text: string): ListedTestManifest[] {
  const listed: ListedTestManifest[] = [];
  for (const list of parseMozBuild(text).lists) {
    const flavor = TEST_MANIFEST_VARIABLES[list.name];
    if (flavor === undefined) continue;
    for (const item of list.items) {
      const path = resolveManifestPath(manifestPath, item.value)?.exact;
      if (path !== undefined) listed.push({ path, flavor, variable: list.name, value: item.value });
    }
  }
  return listed;
}

/**
 * Variables mozbuild declares as strict-ordering lists: configure refuses an
 * out-of-order append. `DIRS` is not among them, since directory order
 * matters. A dotted namespace inherits its variable's rule.
 */
const STRICT_ORDERED = new Set([
  'EXTRA_COMPONENTS',
  'EXTRA_JS_MODULES',
  'EXTRA_PP_COMPONENTS',
  'EXPORTS',
  'PYTHON_UNITTEST_MANIFESTS',
  'TESTING_JS_MODULES',
  'XPIDL_SOURCES',
]);

/** Where a strict-ordering list first leaves sorted order. */
export interface SortViolation {
  variable: string;
  line: number;
  /** The item mozbuild expects at that position. */
  expected: string;
  /** The item found there. */
  got: string;
}

/**
 * The strict-ordering lists of a moz.build that are not sorted, with the
 * first out-of-place item of each, as mozbuild reports them at configure time.
 *
 * @param text - moz.build text
 */
export function mozBuildSortViolations(text: string): SortViolation[] {
  const violations: SortViolation[] = [];
  for (const list of parseMozBuild(text).lists) {
    if (!STRICT_ORDERED.has(list.name)) continue;
    const values = list.items.map((item) => item.value);
    const sorted = [...values].sort(compareInsensitive);
    const at = values.findIndex((value, i) => value !== sorted[i]);
    if (at === -1) continue;
    violations.push({
      variable: list.variable,
      line: list.items[at]?.line ?? list.startLine,
      expected: sorted[at] ?? '',
      got: values[at] ?? '',
    });
  }
  return violations;
}

/**
 * The lists whose entries a build installs and never compiles: the test
 * manifests, and the script modules the front-end build installs.
 */
const INSTALLED_LISTS: ReadonlySet<string> = new Set([
  ...Object.keys(TEST_MANIFEST_VARIABLES),
  'EXTRA_JS_MODULES',
  'MOZ_SRC_FILES',
  'TESTING_JS_MODULES',
]);

/** The names an entry of such a list may have: a script module or a test manifest. */
const INSTALLED_ENTRY = /\.(?:m?js|jsm|toml|ini)$/;

/**
 * A moz.build without the lists of {@link INSTALLED_LISTS}: the lines left,
 * blank and comment-only lines dropped, and the entries of those lists as
 * `<variable>:<value>`. Undefined when such a list holds anything but plain
 * strings or shares a line with other code. With `blocks`, an indented list
 * leaves its opening line in what is left, so that a list moved into, out of
 * or between blocks a build may skip is a change of what is left, and its
 * entries name which indented list they are in.
 */
function withoutInstalledLists(
  text: string,
  blocks = false
): { rest: string[]; entries: string[] } | undefined {
  const file = parseMozBuild(text);
  const dropped = new Set<number>();
  const markers = new Map<number, string>();
  const entries: string[] = [];
  for (const list of file.lists) {
    if (!INSTALLED_LISTS.has(list.name)) continue;
    if (list.unrecognised !== undefined) return undefined;
    const tail = (file.lines[list.endLine]?.text ?? '').slice(list.endColumn + 1).trim();
    if (tail !== '' && !tail.startsWith('#')) return undefined;
    for (let line = list.startLine; line <= list.endLine; line++) dropped.add(line);
    // In a block, an entry is also told by which of the blocked lists holds it.
    const at = blocks && list.conditional ? `#${markers.size}` : '';
    if (blocks && list.conditional) {
      markers.set(list.startLine, `${list.indent}${list.variable} ${list.operator} [`);
    }
    entries.push(...list.items.map((item) => `${list.variable}${at}:${item.value}`));
  }
  // An indented list leaves its opening, without its entries, where it stood.
  const rest = file.lines.flatMap((line, index) => {
    const marker = markers.get(index);
    if (marker !== undefined) return [marker];
    const trimmed = line.text.trim();
    return dropped.has(index) || trimmed === '' || trimmed.startsWith('#')
      ? []
      : [line.text.trimEnd()];
  });
  return { rest, entries };
}

/** The entries one of two lists holds and the other does not, counting repeats. */
function changedEntries(before: readonly string[], after: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const entry of before) counts.set(entry, (counts.get(entry) ?? 0) + 1);
  for (const entry of after) counts.set(entry, (counts.get(entry) ?? 0) - 1);
  return [...counts].filter(([, count]) => count !== 0).map(([entry]) => entry);
}

/**
 * Whether two versions of a moz.build differ only in what the lists of test
 * manifests and script modules name: entries added or removed, and whole
 * such statements added or removed. Blank and comment-only lines do not
 * count. Anything else that differs, an element of such a list that is not a
 * plain string, or a changed entry that names neither a script module nor a
 * test manifest, is a change of what the build compiles: the answer is then
 * false, as it is for text this does not understand.
 *
 * @param before - The moz.build as the last full build read it
 * @param after - The moz.build now
 */
export function mozBuildChangesInstallsOnly(before: string, after: string): boolean {
  return installedChanges(before, after, false) !== undefined;
}

/** An entry of a list of test manifests or script modules that one version of a moz.build holds and the other does not. */
export interface MozBuildEntryChange {
  /** The list's variable without attribute or subscript, such as `BROWSER_CHROME_MANIFESTS`. */
  name: string;
  /** The entry as written, relative to the moz.build. */
  value: string;
  /** Whether the variable lists test manifests. */
  manifest: boolean;
}

function installedChanges(
  before: string,
  after: string,
  blocks: boolean
): MozBuildEntryChange[] | undefined {
  const was = withoutInstalledLists(before, blocks);
  const now = withoutInstalledLists(after, blocks);
  if (was === undefined || now === undefined) return undefined;
  if (was.rest.length !== now.rest.length) return undefined;
  if (was.rest.some((line, index) => line !== now.rest[index])) return undefined;
  const changes: MozBuildEntryChange[] = [];
  for (const entry of changedEntries(was.entries, now.entries)) {
    const value = entry.slice(entry.indexOf(':') + 1);
    if (!INSTALLED_ENTRY.test(value)) return undefined;
    const name = /^[A-Z_][A-Z_0-9]*/.exec(entry)?.[0] ?? '';
    changes.push({ name, value, manifest: Object.hasOwn(TEST_MANIFEST_VARIABLES, name) });
  }
  return changes;
}

/**
 * The entries of the lists of test manifests and script modules that differ
 * between two versions of a moz.build, when nothing else does: entries added
 * or removed, and whole such statements added or removed, outside blocks or
 * into a block statement that both versions hold. Blank and comment-only
 * lines do not count. Undefined when anything else differs (another
 * statement, a list moved into, out of or between blocks, an element that is
 * not a plain string, an entry that names neither a script module nor a test
 * manifest), as it is for text this does not understand.
 *
 * @param before - One version of the moz.build
 * @param after - The other
 */
export function mozBuildEntryChanges(
  before: string,
  after: string
): MozBuildEntryChange[] | undefined {
  return installedChanges(before, after, true);
}
