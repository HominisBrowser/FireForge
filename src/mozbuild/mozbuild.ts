// SPDX-License-Identifier: EUPL-1.2
/**
 * `moz.build`: the list assignments (`EXTRA_JS_MODULES += [...]`,
 * `EXTRA_JS_MODULES.ns += [...]`, `FOO["x"] = [...]`) and the edits that keep
 * them valid. moz.build is Python; this reads only list literals of strings
 * at statement level and tells whether each sits inside a block.
 */
import {
  type ManifestReference,
  resolveManifestPath,
  TEST_MANIFEST_VARIABLES,
  type TestFlavor,
} from './paths.js';
import {
  compareInsensitive,
  joinSource,
  type ListItem,
  literalText,
  type ManifestEdit,
  manifestError,
  type Placement,
  scanStringList,
  sortedInsertIndex,
  type SourceLine,
  spliceLines,
  splitSource,
} from './text.js';

/** One `VARIABLE += [...]` or `VARIABLE = [...]` statement. */
export interface MozBuildList {
  /** The assignment target as written: `EXTRA_JS_MODULES.ns`, `FOO["x"]`. */
  variable: string;
  /** The variable without attribute or subscript. */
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
   * understood. An edit that rewrites or reorders the list refuses one that
   * has this, since it could not keep that element.
   */
  unrecognised?: { line: number; text: string };
}

/** A parsed moz.build. `lines` covers the whole file, so the parse is lossless. */
export interface MozBuildFile {
  lines: SourceLine[];
  lists: MozBuildList[];
}

const LIST_START = /^(\s*)([A-Z_][A-Z_0-9]*)((?:\.[A-Za-z_]\w*)|(?:\[[^\]]+\]))?\s*(\+=|=)\s*\[/;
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
 * to some block, and an edit must not treat a list a block may skip as the
 * file's own.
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

/** Which of several lists of one variable an operation uses. */
export interface MozBuildListSelector {
  /** Also consider lists inside `if` blocks (default: unconditional lists only). */
  conditional?: boolean;
  /** Use the list whose opening bracket is on this line. */
  line?: number;
}

/**
 * The lists assigned to `variable` (exactly as written, so
 * `EXTRA_JS_MODULES.ns` is not `EXTRA_JS_MODULES`).
 *
 * @param text - moz.build text
 * @param variable - Assignment target
 * @param selector - Which lists count
 */
export function findMozBuildLists(
  text: string,
  variable: string,
  selector: MozBuildListSelector = {}
): MozBuildList[] {
  return selectLists(parseMozBuild(text), variable, selector);
}

/** How {@link addToMozBuildList} treats a missing list. */
export interface MozBuildAddOptions extends MozBuildListSelector {
  /** Append a new `variable += [...]` statement when no list exists (default: refuse). */
  create?: boolean;
}

function selectLists(
  file: MozBuildFile,
  variable: string,
  selector: MozBuildListSelector
): MozBuildList[] {
  return file.lists.filter(
    (list) =>
      list.variable === variable &&
      (selector.line === undefined
        ? selector.conditional === true || !list.conditional
        : list.startLine === selector.line)
  );
}

function single(
  file: MozBuildFile,
  variable: string,
  selector: MozBuildListSelector
): MozBuildList | undefined {
  const matches = selectLists(file, variable, selector);
  if (matches.length > 1) {
    throw manifestError(
      `${variable} is assigned in several places.`,
      'Select one list with the line option.'
    );
  }
  return matches[0];
}

function quoted(value: string, quote: '"' | "'"): string {
  return `${quote}${literalText(value, 'The list entry', quote)}${quote}`;
}

/** Refuses to edit a list holding anything but quoted strings, which an edit could not preserve. */
function requireUnderstood(list: MozBuildList): void {
  if (list.unrecognised === undefined) return;
  const { line, text } = list.unrecognised;
  throw manifestError(
    `${list.variable} at line ${line + 1} holds ${JSON.stringify(text)}, which is not a plain quoted string, so FireForge cannot edit it without risking that element.`,
    'Edit the list by hand.'
  );
}

/** Comment lines directly above `line` belong to the item on it. */
function blockStart(lines: readonly SourceLine[], line: number, floor: number): number {
  let start = line;
  while (start - 1 > floor && (lines[start - 1]?.text ?? '').trimStart().startsWith('#')) start--;
  return start;
}

/** Rewrites a one-line list as the multi-line shape, with its items on their own lines. */
function expandList(file: MozBuildFile, list: MozBuildList, extra: string): Placement {
  const text = file.lines[list.startLine]?.text ?? '';
  const quote = list.items[0]?.quote ?? '"';
  const open = text.slice(0, LIST_START.exec(text)?.[0].length ?? 0);
  const close = text.slice(list.endColumn);
  const itemIndent = `${list.indent}    `;
  const values = list.items.map((item) => item.value);
  const sorted = values.every(
    (value, i) => i === 0 || compareInsensitive(values[i - 1] ?? '', value) <= 0
  );
  // Existing literals keep their bytes; only the new one is written.
  const all = list.items.map((item) => text.slice(item.start, item.end));
  const at = sorted ? sortedInsertIndex(values, extra) : values.length;
  all.splice(at, 0, quoted(extra, quote));
  const body = all.map((literal) => `${itemIndent}${literal},`);
  const lines = spliceLines(file.lines, list.startLine, 1, [
    open,
    ...body,
    `${list.indent}${close}`,
  ]);
  return { text: joinSource(lines), changed: true, line: list.startLine + 1 + at };
}

/**
 * Adds `value` to a list of `variable`, in sort order when the list is
 * sorted (case-insensitively, as mozbuild checks) and last when it is not.
 * A one-line list becomes a multi-line one. An item already present changes
 * nothing; two candidate lists, or none without `create`, are refused.
 *
 * @param text - moz.build text
 * @param variable - Assignment target
 * @param value - The string to add
 * @param options - Which list, and whether to create one
 */
export function addToMozBuildList(
  text: string,
  variable: string,
  value: string,
  options: MozBuildAddOptions = {}
): Placement {
  const file = parseMozBuild(text);
  const list = single(file, variable, options);
  if (list === undefined) {
    if (options.create !== true) throw manifestError(`No list assigned to ${variable} was found.`);
    return appendList(file, variable, value);
  }
  const present = list.items.find((item) => item.value === value);
  if (present !== undefined) return { text, changed: false, line: present.line };
  requireUnderstood(list);
  return list.startLine === list.endLine
    ? expandList(file, list, value)
    : insertItemLine(file, list, value);
}

/** Adds a new `variable += [...]` statement at the end of the file. */
function appendList(file: MozBuildFile, variable: string, value: string): Placement {
  // After the last line with content; blank lines and an unterminated last line stay as they are.
  const end = file.lines.findLastIndex((line) => line.text.trim() !== '') + 1;
  const block = [...(end > 0 ? [''] : []), `${variable} += [`, `    ${quoted(value, '"')},`, ']'];
  return {
    text: joinSource(spliceLines(file.lines, end, 0, block)),
    changed: true,
    line: end + (end > 0 ? 2 : 1),
  };
}

/** Puts a new item on its own line of a multi-line list, copying a neighbour's indentation and quotes. */
function insertItemLine(file: MozBuildFile, list: MozBuildList, value: string): Placement {
  const shared = list.items.find((item) => !item.ownLine);
  if (shared !== undefined) {
    throw manifestError(
      `${list.variable} at line ${shared.line + 1} has "${shared.value}" sharing its line with other code, so FireForge cannot place a new line beside it.`,
      'Add the entry to the list by hand.'
    );
  }
  const index = sortedInsertIndex(
    list.items.map((item) => item.value),
    value
  );
  const next = list.items[index];
  const previous = list.items[index - 1];
  const at =
    next === undefined
      ? (previous?.line ?? list.startLine) + 1
      : blockStart(file.lines, next.line, previous?.line ?? list.startLine);
  const neighbour = previous ?? next;
  const indent =
    neighbour === undefined
      ? `${list.indent}    `
      : (file.lines[neighbour.line]?.text.slice(0, neighbour.start) ?? '');
  let lines = [...file.lines];
  const before = previous === undefined ? undefined : lines[previous.line];
  if (previous !== undefined && before !== undefined) {
    if (!before.text.slice(previous.end).trimStart().startsWith(',')) {
      const text = `${before.text.slice(0, previous.end)},${before.text.slice(previous.end)}`;
      lines[previous.line] = { ...before, text };
    }
  }
  lines = spliceLines(lines, at, 0, [`${indent}${quoted(value, neighbour?.quote ?? '"')},`]);
  const result: Placement = { text: joinSource(lines), changed: true, line: at };
  if (before !== undefined) result.previous = before.text.trim();
  return result;
}

/**
 * Removes `value` from a list of `variable`. An item alone on its line takes
 * the line with it; one sharing a line takes only itself and a neighbouring
 * comma.
 *
 * @param text - moz.build text
 * @param variable - Assignment target
 * @param value - The string to remove
 * @param selector - Which list
 */
export function removeFromMozBuildList(
  text: string,
  variable: string,
  value: string,
  selector: MozBuildListSelector = {}
): ManifestEdit {
  const file = parseMozBuild(text);
  const list = single(file, variable, selector);
  const item = list?.items.find((candidate) => candidate.value === value);
  if (list === undefined || item === undefined) return { text, changed: false };
  requireUnderstood(list);
  if (item.ownLine && list.startLine !== item.line) {
    return { text: joinSource(spliceLines(file.lines, item.line, 1, [])), changed: true };
  }
  const line = file.lines[item.line];
  if (line === undefined) return { text, changed: false };
  const after = /^\s*,\s*/.exec(line.text.slice(item.end));
  const before = /,\s*$/.exec(line.text.slice(0, item.start));
  const from = after === null && before !== null ? item.start - before[0].length : item.start;
  const to = item.end + (after?.[0].length ?? 0);
  const lines = [...file.lines];
  lines[item.line] = { ...line, text: line.text.slice(0, from) + line.text.slice(to) };
  return { text: joinSource(lines), changed: true };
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
