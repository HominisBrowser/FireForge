// SPDX-License-Identifier: EUPL-1.2
/**
 * A unified diff in any of the forms tools write it, read into the same
 * {@link FileDiff} sections {@link parsePatch} gives for git's own output.
 *
 * `parsePatch` reads exactly what git writes with its default prefixes, and
 * writes it back byte for byte. A diff a person hands over is often not
 * that: `git diff -R` swaps the prefixes (`--- b/path`, `+++ a/path`),
 * `--no-prefix` and `--relative` change them, `diff -u` and most libraries
 * write `---` and `+++` lines with no `diff --git` line at all and may add a
 * timestamp after a tab. All of them say the same thing: which file, and
 * which lines.
 *
 * So a section here starts at a `diff --git` line or at a `---` line
 * followed by a `+++` line, its paths come from those two lines where it has
 * them, and one leading `a/`, `b/` (or `c/`, `i/`, `o/`, `w/`, git's
 * mnemonic prefixes) is dropped when every side of the section has one.
 * Two sides with the same prefix (`--- a/file.js`, `+++ a/file.js`) read two
 * ways: `git diff -R --relative` writes that for `file.js`, and a tool that
 * writes no prefixes writes it for a file under a directory `a`. Such a
 * section carries both readings, for a caller that knows which file exists.
 * Hunks are read by the counts in their headers, so a removed line that
 * happens to read `--- text` is not taken for a file header. The result
 * cannot be written back to the input's bytes; it is for applying.
 */
import { unquoteC } from '../kernel/text.js';
import { type FileDiff, parseGitHeader, parsePatch } from './model.js';

/** One file section of a diff read loosely. */
export interface LooseFile extends FileDiff {
  /**
   * Set when both sides were written with the same one-letter prefix: the
   * section's path with that prefix kept, which is the other way to read it.
   */
  readonly unstripped?: string;
  /** Set when a changed line of the section belongs to no hunk: that line. */
  readonly uncounted?: string;
}

/** A diff read loosely. */
export interface LoosePatch {
  readonly files: readonly LooseFile[];
  /** Every path a file header named, as written, in order and once each. */
  readonly named: readonly string[];
  /** The first line that starts with `@@` and heads no hunk of a file: what follows it is in no section. */
  readonly stray?: string;
}

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const GIT_PREFIX = /^[abciow]\//;
const NULL_SIDE = '/dev/null';

interface RawSection {
  git?: string;
  /** Lines between the `diff --git` line and the file header or the hunks. */
  extended: string[];
  /** The `---` and `+++` sides as written; undefined before they were seen. */
  sides?: { old: string; next: string };
  body: string[];
  uncounted?: string;
}

/** A `---` or `+++` side without its timestamp, unquoted, decoded as UTF-8. */
function sidePath(raw: string): string {
  const tab = raw.indexOf('\t');
  const written = tab === -1 ? raw : raw.slice(0, tab);
  const bytes =
    written.startsWith('"') && written.endsWith('"') && written.length >= 2
      ? unquoteC(written, 'latin1')
      : Buffer.from(written, 'latin1');
  return bytes.toString('utf8');
}

/** The lines of one hunk, read by its header's counts. */
function takeHunk(lines: readonly string[], start: number): string[] {
  const counts = HUNK_HEADER.exec(lines[start] ?? '');
  let oldLeft = counts?.[1] === undefined ? 1 : Number(counts[1]);
  let newLeft = counts?.[2] === undefined ? 1 : Number(counts[2]);
  const taken = [lines[start] ?? ''];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const marker = line.charAt(0);
    if (marker === '\\') {
      if (taken.length === 1) break;
    } else if (oldLeft <= 0 && newLeft <= 0) break;
    else if (marker === ' ' || line === '') {
      oldLeft -= 1;
      newLeft -= 1;
    } else if (marker === '-') oldLeft -= 1;
    else if (marker === '+') newLeft -= 1;
    else break;
    taken.push(line);
  }
  return taken;
}

/** Whether a file header without a `diff --git` line starts here. */
function atSides(lines: readonly string[], index: number): boolean {
  return lines[index]?.startsWith('--- ') === true && lines[index + 1]?.startsWith('+++ ') === true;
}

/**
 * The first added or removed line between a file header or a hunk and the
 * next. A log or a mail may hold such lines in its text, which begins after
 * an empty line, a patch's `---` or the `-- ` of a signature.
 */
function uncountedChange(lines: readonly string[], start: number): string | undefined {
  let textMayBegin = false;
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (/^(?:@@|diff --git )/.test(line) || atSides(lines, index)) return undefined;
    if (line === '' || line === '---' || line === '-- ') textMayBegin = true;
    else if (/^[+-]/.test(line)) return line;
    else if (textMayBegin && !/^[ \\]/.test(line)) return undefined;
  }
  return undefined;
}

function readSections(lines: readonly string[]): { sections: RawSection[]; stray?: string } {
  const sections: RawSection[] = [];
  let current: RawSection | undefined;
  let stray: string | undefined;
  for (let index = 0; index < lines.length;) {
    const line = lines[index] ?? '';
    const next = lines[index + 1];
    if (line.startsWith('diff --git ')) {
      current = { git: line, extended: [], body: [] };
      sections.push(current);
      index += 1;
    } else if (next !== undefined && atSides(lines, index)) {
      if (current === undefined || current.sides !== undefined) {
        current = { extended: [], body: [] };
        sections.push(current);
      }
      current.sides = { old: line.slice(4), next: next.slice(4) };
      index += 2;
    } else if (current !== undefined && HUNK_HEADER.test(line)) {
      const hunk = takeHunk(lines, index);
      current.body.push(...hunk);
      index += hunk.length;
    } else {
      if (line.startsWith('@@')) stray ??= line;
      // Before the file header these are git's extended headers or a binary payload; elsewhere, commentary.
      if (current?.git !== undefined && current.sides === undefined) current.extended.push(line);
      index += 1;
      continue;
    }
    const uncounted = uncountedChange(lines, index);
    if (uncounted !== undefined) current.uncounted ??= uncounted;
  }
  return { sections, ...(stray === undefined ? {} : { stray }) };
}

/**
 * The two paths of a section, each undefined for `/dev/null`, with what was
 * written, and whether both sides carried the same prefix.
 */
function sectionPaths(section: RawSection): {
  old: string | undefined;
  next: string | undefined;
  written: string[];
  samePrefix?: boolean;
} {
  let sides: (string | undefined)[];
  if (section.sides !== undefined) {
    sides = [section.sides.old, section.sides.next].map((raw) => {
      const path = sidePath(raw);
      return path === NULL_SIDE ? undefined : path;
    });
  } else {
    const strict = parseGitHeader(section.git ?? '', 'latin1');
    const loose = /^diff --git (\S+) (\S+)$/.exec(section.git ?? '');
    // The strict reading has already dropped git's own prefixes.
    if (strict !== undefined) {
      return {
        old: strict.oldPath,
        next: strict.newPath,
        written: [strict.oldPath, strict.newPath],
      };
    }
    sides = loose === null ? [] : [sidePath(loose[1] ?? ''), sidePath(loose[2] ?? '')];
  }
  const written = sides.filter((side): side is string => side !== undefined);
  const prefixed = written.length > 0 && written.every((side) => GIT_PREFIX.test(side));
  const [old, next] = sides.map((side) =>
    side === undefined ? undefined : prefixed ? side.slice(2) : side
  );
  const samePrefix = prefixed && written.length === 2 && written[0]?.[0] === written[1]?.[0];
  return { old, next, written, samePrefix };
}

/** The section as git would have written it, under a stand-in path, so {@link parsePatch} reads its hunks. */
function canonical(section: RawSection, old: string | undefined, next: string | undefined): string {
  const has = (start: string): boolean => section.extended.some((line) => line.startsWith(start));
  const header =
    section.sides === undefined
      ? []
      : [
          ...(old === undefined && !has('new file mode') ? ['new file mode 100644'] : []),
          ...(next === undefined && !has('deleted file mode') ? ['deleted file mode 100644'] : []),
          `--- ${old === undefined ? NULL_SIDE : 'a/x'}`,
          `+++ ${next === undefined ? NULL_SIDE : 'b/x'}`,
        ];
  return `${['diff --git a/x b/x', ...section.extended, ...header, ...section.body].join('\n')}\n`;
}

/**
 * Reads a unified diff in whatever form it was written. Never throws: text
 * that is no diff yields no file.
 *
 * @param input - The diff's bytes, or text
 */
export function parseLoosePatch(input: string | Uint8Array): LoosePatch {
  const text = Buffer.from(typeof input === 'string' ? Buffer.from(input, 'utf8') : input).toString(
    'latin1'
  );
  let lines = text === '' ? [] : text.split('\n');
  const finalNewline = lines.at(-1) === '';
  if (finalNewline) lines.pop();
  if (finalNewline && lines.length > 0 && lines.every((line) => line.endsWith('\r'))) {
    lines = lines.map((line) => line.slice(0, -1));
  }
  const files: LooseFile[] = [];
  const named: string[] = [];
  const { sections, stray } = readSections(lines);
  for (const section of sections) {
    const { old, next, written, samePrefix } = sectionPaths(section);
    for (const path of written) if (!named.includes(path)) named.push(path);
    const oldPath = old ?? next;
    const newPath = next ?? old;
    if (oldPath === undefined || newPath === undefined) continue;
    const [parsed] = parsePatch(Buffer.from(canonical(section, old, next), 'latin1')).files;
    if (parsed === undefined) continue;
    const unstripped = parsed.status === 'deleted' ? written[0] : written.at(-1);
    files.push({
      ...parsed,
      oldPath,
      newPath,
      path: parsed.status === 'deleted' ? oldPath : newPath,
      ...(samePrefix === true && unstripped !== undefined ? { unstripped } : {}),
      ...(section.uncounted === undefined
        ? {}
        : { uncounted: Buffer.from(section.uncounted, 'latin1').toString('utf8') }),
    });
  }
  return {
    files,
    named,
    ...(stray === undefined ? {} : { stray: Buffer.from(stray, 'latin1').toString('utf8') }),
  };
}
