// SPDX-License-Identifier: EUPL-1.2
/**
 * `jar.mn` and `jar.inc.mn`: parsing, queries and edits.
 *
 * A jar manifest is a list of jar sections (`browser.jar:`, `@AB_CD@.jar:`,
 * `[localization] @AB_CD@.jar:`), each holding `%` chrome-manifest lines and
 * entries of the form `[flags] target (source)`. Preprocessor lines (`#ifdef`,
 * `#include`, ...) are kept as they are and never evaluated; entries between
 * a conditional and its `#endif` are marked `conditional`, and edits never
 * place or anchor an entry inside one.
 */
import { posix } from 'node:path';

import { FireForgeError } from '../kernel/errors.js';
import { type ManifestReference, resolveManifestPath } from './paths.js';
import {
  joinSource,
  sortedInsertIndex,
  type SourceLine,
  spliceLines,
  splitSource,
} from './text.js';

/** What one line of a jar manifest is. */
export type JarLineKind =
  'blank' | 'comment' | 'preprocessor' | 'chrome-manifest' | 'header' | 'entry' | 'unknown';

/** One packaging entry. */
export interface JarEntry {
  /** Zero-based line index. */
  line: number;
  /** The whole line. */
  text: string;
  /** The path inside the jar. */
  target: string;
  /** The path inside the parentheses, without a leading `%`; undefined when the entry has no parentheses (the source is then the target's last segment, beside the manifest). */
  source: string | undefined;
  /** The source began with `%`: it lives in the locale's source tree. */
  localized: boolean;
  /** 0 before the first header, then 1 for each header. */
  section: number;
  /** Inside `#if`/`#ifdef`/`#ifndef`. */
  conditional: boolean;
  /** Column of the target. */
  targetColumn: number;
  /** Column of the opening parenthesis. */
  sourceColumn: number | undefined;
}

/** A jar section header. */
export interface JarHeader {
  line: number;
  section: number;
  /** Inside `#if`/`#ifdef`/`#ifndef`. */
  conditional: boolean;
}

/** A parsed jar manifest. `lines` and `kinds` cover every line, so the parse is lossless. */
export interface JarManifest {
  lines: SourceLine[];
  kinds: JarLineKind[];
  entries: JarEntry[];
  headers: JarHeader[];
  /** Every conditional is closed and none is closed twice. */
  balanced: boolean;
}

const PP_OPEN = /^#(?:if|ifdef|ifndef)\b/;
const PP_MIDDLE = /^#(?:else|elif\w*)\b/;
const PP_CLOSE = /^#endif\b/;
const PP_OTHER = /^#(?:define|undef|include|filter|unfilter|expand|literal|error)\b/;
const HEADER = /^(?:\[[^\]]+\]\s+)?\S+?\s*:\s*$/;
const INLINE_JAR = /^\S+\.jar:\s+(?=\S)/;
const ENTRY = /^\s*[*+]*\s*([^\s(]+)(?:\s*\((%?)(.*?)\))?\s*(?:#.*)?$/d;

type ParsedEntry = Pick<
  JarEntry,
  'target' | 'source' | 'localized' | 'targetColumn' | 'sourceColumn'
>;

function parseEntryText(text: string, offset: number): ParsedEntry | undefined {
  const match = ENTRY.exec(text.slice(offset));
  const target = match?.indices?.[1];
  if (match === null || target === undefined) return undefined;
  const source = match.indices?.[3];
  const localized = match[2] === '%';
  return {
    target: match[1] ?? '',
    source: match[3],
    localized,
    targetColumn: offset + target[0],
    sourceColumn: source === undefined ? undefined : offset + source[0] - (localized ? 2 : 1),
  };
}

/**
 * Parses a jar manifest. Never throws: a line it cannot read is `unknown`,
 * and an unbalanced conditional only clears `balanced`. Fragments (the added
 * lines of a diff) parse as well as whole files.
 *
 * @param text - Manifest text
 */
export function parseJar(text: string): JarManifest {
  const lines = splitSource(text);
  const manifest: JarManifest = {
    lines,
    kinds: [],
    entries: [],
    headers: [],
    balanced: true,
  };
  let depth = 0;
  let section = 0;
  for (const [index, { text: line }] of lines.entries()) {
    const trimmed = line.trim();
    let kind: JarLineKind = 'unknown';
    if (trimmed === '') {
      kind = 'blank';
    } else if (trimmed.startsWith('#')) {
      kind = 'comment';
      if (PP_OPEN.test(trimmed)) {
        kind = 'preprocessor';
        depth++;
      } else if (PP_CLOSE.test(trimmed)) {
        kind = 'preprocessor';
        if (depth === 0) manifest.balanced = false;
        else depth--;
      } else if (PP_MIDDLE.test(trimmed)) {
        kind = 'preprocessor';
        if (depth === 0) manifest.balanced = false;
      } else if (PP_OTHER.test(trimmed)) {
        kind = 'preprocessor';
      }
    } else if (trimmed.startsWith('%')) {
      kind = 'chrome-manifest';
    } else if (!/^\s/.test(line) && HEADER.test(line)) {
      kind = 'header';
      section++;
      manifest.headers.push({ line: index, section, conditional: depth > 0 });
    } else {
      const parsed = parseEntryText(line, INLINE_JAR.exec(line)?.[0].length ?? 0);
      if (parsed !== undefined) {
        kind = 'entry';
        const conditional = depth > 0;
        manifest.entries.push({ line: index, text: line, ...parsed, section, conditional });
      }
    }
    manifest.kinds.push(kind);
  }
  if (depth !== 0) manifest.balanced = false;
  return manifest;
}

/** A `relativesrcdir <path>:` line, which moves the locale tree of the section it follows. */
const RELATIVE_SRCDIR = /^relativesrcdir\s+(\S+?)\s*:\s*$/;

/** The directory each section's `%` sources are read from, when a `relativesrcdir` line names one. */
function localeRoots(manifest: JarManifest): Map<number, string> {
  const roots = new Map<number, string>();
  for (const [index, { text }] of manifest.lines.entries()) {
    const written = RELATIVE_SRCDIR.exec(text.trim())?.[1];
    if (written === undefined) continue;
    const section = manifest.headers.findLast((header) => header.line < index)?.section ?? 0;
    roots.set(section, written);
  }
  return roots;
}

/** How {@link jarReferences} reads a manifest. */
export interface JarReferenceOptions {
  /**
   * Also list sources with `%`, as the en-US files they name: `%a/*.ftl` in
   * `browser/locales/jar.mn` is `browser/locales/en-US/a/*.ftl`. Their kind
   * is `jar-locale-source`.
   */
  locale?: boolean;
}

/**
 * The engine paths a jar manifest's sources name. An entry without
 * parentheses packages the file named by its target's last segment, found
 * beside the manifest, as Firefox's jar maker reads it. A source with `%`
 * lives in the locale tree: an en-US build reads it from `en-US/` beside the
 * manifest, or beside the directory a `relativesrcdir` line of its section
 * names, and it is listed only with `locale`. An included manifest
 * (`*.inc.mn`) is read from the directory of the manifest that includes it,
 * which the file does not name, so only its root-relative (`/…`) sources
 * are listed.
 *
 * @param manifestPath - Engine-relative path of the manifest
 * @param text - Manifest text
 */
export function jarReferences(
  manifestPath: string,
  text: string,
  options: JarReferenceOptions = {}
): ManifestReference[] {
  const included = manifestPath.endsWith('.inc.mn');
  const references: ManifestReference[] = [];
  const manifest = parseJar(text);
  const roots = options.locale === true ? localeRoots(manifest) : new Map<number, string>();
  for (const entry of manifest.entries) {
    const token = entry.source ?? posix.basename(entry.target);
    let matcher;
    if (entry.localized) {
      if (options.locale !== true || included) continue;
      const root = roots.get(entry.section);
      matcher = resolveManifestPath(
        manifestPath,
        root === undefined ? `en-US/${token}` : `/${root}/en-US/${token}`
      );
    } else {
      if (included && !token.startsWith('/')) continue;
      matcher = resolveManifestPath(manifestPath, token);
    }
    if (matcher !== undefined)
      references.push({
        kind: entry.localized ? 'jar-locale-source' : 'jar-source',
        token: entry.localized ? `%${token}` : token,
        line: entry.line,
        matcher,
      });
  }
  return references;
}

/** An edit that the manifest's structure does not allow. */
function manifestError(message: string, hint?: string): FireForgeError {
  return new FireForgeError('manifest-edit', message, hint === undefined ? {} : { hint });
}

/** Indentation when no neighbour shows one. */
const DEFAULT_INDENT = '    ';
/** Fewest spaces between a target and its `(`. */
const MIN_GAP = 2;

/** Lines of comment directly above `index`: a comment belongs to the entry below it. */
function blockStart(manifest: JarManifest, index: number): number {
  let start = index;
  while (start > 0 && manifest.kinds[start - 1] === 'comment') start--;
  return start;
}

/** Entries near `target`'s directory: the same directory, else the nearest ancestor with any. */
function neighbourhood(entries: readonly JarEntry[], target: string): JarEntry[] {
  let dir = posix.dirname(target);
  const same = entries.filter((entry) => posix.dirname(entry.target) === dir);
  if (same.length > 0) return same;
  while (dir !== '.' && dir !== '/') {
    const below = entries.filter((entry) => entry.target.startsWith(`${dir}/`));
    if (below.length > 0) return below;
    dir = posix.dirname(dir);
  }
  return [];
}

/** The one section that holds the entry's neighbours, or the manifest's only one. */
function chooseSection(manifest: JarManifest, target: string): number {
  const near = neighbourhood(manifest.entries, target);
  const sections = new Set((near.length > 0 ? near : manifest.headers).map((at) => at.section));
  if (sections.size > 1) {
    throw manifestError(
      `${target} could belong to several jar sections.`,
      `Keep the entries of ${posix.dirname(target)}/ in one section of the manifest.`
    );
  }
  return [...sections][0] ?? 0;
}

/** The line after a section's header and the `%` lines that follow it. */
function headOfSection(manifest: JarManifest, section: number): number {
  const header = manifest.headers.find((candidate) => candidate.section === section);
  if (header?.conditional === true) {
    throw manifestError(
      'The only place for the entry is inside a preprocessor conditional.',
      'Add the entry by hand.'
    );
  }
  let at = header === undefined ? 0 : header.line + 1;
  while (manifest.kinds[at] === 'chrome-manifest') at++;
  return at;
}

/**
 * Adds an entry to a jar manifest. The entry joins the entries of its own
 * directory (or the nearest directory that has any) in one jar section, in
 * sort order when those are sorted and after them when they are not, never
 * inside a preprocessor conditional. It copies the neighbour's indentation
 * and source column. A leading comment stays attached to its entry.
 *
 * An entry already present (same target, same source) changes nothing. The
 * same target with another source, an unbalanced conditional, or several
 * candidate jar sections is refused.
 *
 * @param text - Manifest text
 * @param entry - The entry to add
 * @param sortKey - What a target sorts by
 */
export function insertJarEntry(
  text: string,
  entry: { target: string; source: string },
  sortKey: (target: string) => string
): string {
  const manifest = parseJar(text);
  if (!manifest.balanced)
    throw manifestError('The manifest has an unbalanced preprocessor conditional.');
  const present = manifest.entries.find((existing) => existing.target === entry.target);
  if (present !== undefined) {
    if (present.source === entry.source && !present.localized) return text;
    throw manifestError(`${entry.target} is already registered with a different source.`);
  }

  const section = chooseSection(manifest, entry.target);
  const slots = neighbourhood(
    manifest.entries.filter((existing) => existing.section === section && !existing.conditional),
    entry.target
  );
  const index = sortedInsertIndex(
    slots.map((slot) => sortKey(slot.target)),
    sortKey(entry.target)
  );
  const next = slots[index];
  const previous = slots[index - 1];
  let at: number;
  if (next !== undefined) at = blockStart(manifest, next.line);
  else if (previous !== undefined) at = previous.line + 1;
  else at = headOfSection(manifest, section);

  const beside = previous ?? next;
  const indent = beside?.text.slice(0, beside.targetColumn).replace(/[*+]/g, ' ') ?? DEFAULT_INDENT;
  const head = indent + entry.target;
  const column = [previous, ...slots].find((slot) => slot?.sourceColumn !== undefined);
  const width = Math.max(column?.sourceColumn ?? 0, head.length + MIN_GAP);
  const line = `${head.padEnd(width)}(${entry.source})`;
  return joinSource(spliceLines(manifest.lines, at, 0, [line]));
}

/**
 * A jar manifest without the entries `gone` selects; every other line keeps
 * its bytes.
 *
 * @param text - Manifest text
 * @param gone - Called for each entry in file order
 */
export function removeJarEntries(text: string, gone: (entry: JarEntry) => boolean): string {
  const { entries, lines } = parseJar(text);
  return joinSource(
    entries.filter(gone).reduceRight((left, { line }) => spliceLines(left, line, 1, []), lines)
  );
}
