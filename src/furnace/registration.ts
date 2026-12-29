// SPDX-License-Identifier: EUPL-1.2
/**
 * The two engine files a deployed component is registered in.
 *
 * `toolkit/content/jar.mn` packages every module and stylesheet of a custom
 * component as `content/global/elements/<file> (<dir>/<file>)`. Furnace owns
 * the lines of the files it deploys, and drops one that names a file which
 * left a component; it adds the ones a component needs, in tag order among
 * the element lines. Parsing and placement are `src/mozbuild`'s.
 *
 * `toolkit/content/customElements.js` lists lazily defined elements in
 * arrays iterated by `for (let [tag, script] of …)` loops. An ES module
 * element belongs in the list iterated inside the `DOMContentLoaded`
 * listener (which imports modules); the other lists load subscripts. The
 * file is parsed, never pattern-matched, so a reformatted file still edits
 * correctly, and an entry keeps the layout of its neighbours.
 */
import type * as estree from 'estree';
import MagicString from 'magic-string';

import type { FireForgeError } from '../kernel/errors.js';
import { lineIndent, lineStart } from '../kernel/text.js';
import { insertJarEntry, parseJar, removeJarEntries } from '../mozbuild/jar.js';
import { compareBytes } from '../mozbuild/text.js';
import { isStringLiteral, parseJs, type Positioned, walkJs } from '../syntax/js.js';
import { CUSTOM_ELEMENTS_JS, ELEMENTS_URL, furnaceError } from './config.js';

/** A jar.mn entry: the path in the jar and its source. */
export interface JarFile {
  target: string;
  source: string;
}

/**
 * The jar.mn entry of a custom element file, packaged by
 * `toolkit/content/jar.mn` under `chrome://global/content/elements/`.
 *
 * @param sourceDir - The file's directory, relative to `toolkit/content`
 */
export function elementJarEntry(sourceDir: string, file: string): JarFile {
  return { target: `content/global/elements/${file}`, source: `${sourceDir}/${file}` };
}

const jarLine = ({ target, source }: JarFile): string => `${target}\0${source}`;

/** Element lines sort by the file's stem, so a component's files stay together. */
const tagKey = (target: string): string => target.split('/').pop()?.split('.')[0] ?? target;

/**
 * The jar manifest with the wanted component lines, and without the lines of
 * files that are gone. The wanted lines are placed anew in canonical order,
 * so the text does not depend on which of them an earlier deployment had
 * placed. Every other line is untouched, also one that packages the same
 * file under another name.
 *
 * @param text - jar.mn text
 * @param wanted - The lines the deployed components need
 * @param gone - Lines of files that nothing has any more
 * @throws `manifest-edit` when a wanted target is registered with another source
 */
export function planJar(
  text: string,
  wanted: readonly JarFile[],
  gone: readonly JarFile[]
): string {
  const owned = new Set([...gone, ...wanted].map(jarLine));
  let next = removeJarEntries(
    text,
    ({ target, source }) => source !== undefined && owned.has(jarLine({ target, source }))
  );
  for (const file of [...wanted].sort((a, b) => compareBytes(a.target, b.target))) {
    next = insertJarEntry(next, file, tagKey);
  }
  return next;
}

/**
 * The entries of a jar manifest that name their source.
 */
export function jarFiles(text: string): JarFile[] {
  return parseJar(text).entries.flatMap(({ target, source }) =>
    source === undefined ? [] : [{ target, source }]
  );
}

/**
 * The jar lines of `wanted` that the manifest lacks.
 */
export function missingJarFiles(text: string, wanted: readonly JarFile[]): JarFile[] {
  const present = new Set(jarFiles(text).map(jarLine));
  return wanted.filter((file) => !present.has(jarLine(file)));
}

/** One `[tag, script]` entry of a registration list. */
export interface ElementEntry {
  tag: string;
  /** Inside the list the `DOMContentLoaded` listener imports as modules. */
  module: boolean;
  /** Which of the file's lists holds it. */
  list: number;
  start: number;
  end: number;
}

interface RegistrationList {
  array: Positioned<estree.ArrayExpression>;
  module: boolean;
}

function unreadable(cause: unknown): FireForgeError {
  return furnaceError(
    'furnace-custom-elements-unreadable',
    `${CUSTOM_ELEMENTS_JS} does not parse as JavaScript, so its registrations cannot be edited.`,
    { hint: 'Restore the file from upstream and apply again.', cause }
  );
}

function isDomContentLoadedListener(node: estree.Node): boolean {
  if (node.type !== 'CallExpression') return false;
  const { callee, arguments: args } = node;
  const first = args[0];
  return (
    callee.type === 'MemberExpression' &&
    callee.property.type === 'Identifier' &&
    callee.property.name === 'addEventListener' &&
    isStringLiteral(first) &&
    first.value === 'DOMContentLoaded'
  );
}

/** Every registration list: the array of each `for (… of <array or name>)` loop. */
function registrationLists(program: estree.Program): RegistrationList[] {
  const declared = new Map<string, Positioned<estree.ArrayExpression>>();
  walkJs(program, (node) => {
    if (
      node.type === 'VariableDeclarator' &&
      node.id.type === 'Identifier' &&
      node.init?.type === 'ArrayExpression'
    ) {
      declared.set(node.id.name, node.init as Positioned<estree.ArrayExpression>);
    }
  });
  const lists: RegistrationList[] = [];
  walkJs(program, (node, ancestors) => {
    if (node.type !== 'ForOfStatement') return;
    const array =
      node.right.type === 'ArrayExpression'
        ? (node.right as Positioned<estree.ArrayExpression>)
        : node.right.type === 'Identifier'
          ? declared.get(node.right.name)
          : undefined;
    if (array !== undefined) {
      lists.push({ array, module: ancestors.some(isDomContentLoadedListener) });
    }
  });
  return lists;
}

interface ParsedElements {
  lists: RegistrationList[];
  entries: ElementEntry[];
  /** Tags given a creation callback of their own, outside any list. */
  callbacks: Set<string>;
}

function parseElements(text: string): ParsedElements {
  let program: estree.Program;
  try {
    program = parseJs(text, 'script').program;
  } catch (error: unknown) {
    throw unreadable(error);
  }
  const lists = registrationLists(program);
  const entries: ElementEntry[] = [];
  for (const [index, list] of lists.entries()) {
    for (const element of list.array.elements) {
      const first = element?.type === 'ArrayExpression' ? element.elements[0] : undefined;
      if (!isStringLiteral(first)) continue;
      const { start, end } = element as Positioned<estree.ArrayExpression>;
      entries.push({ tag: first.value, module: list.module, list: index, start, end });
    }
  }
  const callbacks = new Set<string>();
  walkJs(program, (node) => {
    if (
      node.type === 'CallExpression' &&
      node.callee.type === 'MemberExpression' &&
      node.callee.property.type === 'Identifier' &&
      node.callee.property.name === 'setElementCreationCallback' &&
      isStringLiteral(node.arguments[0])
    ) {
      callbacks.add(node.arguments[0].value);
    }
  });
  return { lists, entries, callbacks };
}

/**
 * The entries of every registration list.
 *
 * @throws `furnace-custom-elements-unreadable` when the file does not parse
 */
export function elementEntries(text: string): ElementEntry[] {
  return parseElements(text).entries;
}

/**
 * Widens an entry's range to its whole line or lines: the trailing comma,
 * a trailing line comment (the marker) and the line break, and the
 * indentation before it, so removal leaves no hole.
 */
function removalRange(text: string, start: number, end: number): [number, number] {
  let to = end;
  const skipBlanks = (): void => {
    while (text[to] === ' ' || text[to] === '\t') to++;
  };
  skipBlanks();
  if (text[to] === ',') to++;
  skipBlanks();
  if (text.startsWith('//', to)) {
    while (to < text.length && text[to] !== '\n') to++;
  }
  if (text[to] === '\n') to++;
  let from = start;
  while (from > 0 && (text[from - 1] === ' ' || text[from - 1] === '\t')) from--;
  return [from, to];
}

/** Where the first entry of a list goes: on the line after its bracket, or behind the bracket. */
function listTop(text: string, { start }: { start: number }): number {
  return start + 1 + (/^[ \t]*\n/.exec(text.slice(start + 1))?.[0].length ?? 0);
}

/** The comma an entry that ends at `end` lacks before a next one: the last of a list may have none. */
const missingComma = (text: string, end: number): string =>
  /^[ \t]*,/.test(text.slice(end)) ? '' : ',';

/**
 * customElements.js without the entry {@link registerElement} gave `tag`: what
 * the file beneath the components lists stays, and an entry that was moved out
 * of a subscript list goes back to its place there. A tag that is not listed
 * changes nothing.
 *
 * @param text - customElements.js text
 * @param tag - The element
 * @param beneath - The file as it is without components
 */
export function unregisterElement(text: string, tag: string, beneath = ''): string {
  const { lists, entries } = parseElements(text);
  const under = parseElements(beneath).entries;
  const own = under.find((entry) => entry.tag === tag);
  const listed = entries.filter((entry) => entry.tag === tag);
  if (listed.length === 0 || listed.some((entry) => entry.module === own?.module)) return text;
  const edit = new MagicString(text);
  for (const entry of listed) {
    const [from, to] = removalRange(text, entry.start, entry.end);
    edit.remove(from, to);
  }
  const list = own === undefined ? undefined : lists[own.list];
  if (own !== undefined && list !== undefined) {
    const before = new Set(
      under.flatMap((entry) =>
        entry.list === own.list && entry.start < own.start ? [entry.tag] : []
      )
    );
    const previous = entries.findLast((entry) => entry.list === own.list && before.has(entry.tag));
    const at =
      previous === undefined
        ? listTop(text, list.array)
        : removalRange(text, previous.start, previous.end)[1];
    if (previous !== undefined) edit.appendLeft(previous.end, missingComma(text, previous.end));
    const [from, to] = removalRange(beneath, own.start, own.end);
    const last = list.array.elements.at(-1) as Positioned<estree.Expression> | null | undefined;
    const comma = (last?.start ?? 0) >= at ? missingComma(beneath, own.end) : '';
    edit.appendLeft(at, beneath.slice(from, own.end) + comma + beneath.slice(own.end, to));
  }
  return edit.toString();
}

function entryText(
  text: string,
  reference: ElementEntry | undefined,
  tag: string,
  marker: string
): string {
  const script = `${ELEMENTS_URL}${tag}.mjs`;
  const suffix = `  // ${marker}:`;
  if (reference === undefined)
    return `      [${JSON.stringify(tag)}, ${JSON.stringify(script)}],${suffix}`;
  const indent = lineIndent(text, reference.start);
  if (!text.slice(reference.start, reference.end).includes('\n')) {
    return `${indent}[${JSON.stringify(tag)}, ${JSON.stringify(script)}],${suffix}`;
  }
  const inner = `${indent}  `;
  return [
    `${indent}[${suffix}`,
    `${inner}${JSON.stringify(tag)},${suffix}`,
    `${inner}${JSON.stringify(script)},${suffix}`,
    `${indent}],${suffix}`,
  ].join('\n');
}

/**
 * customElements.js with `tag` listed as an ES module element
 * (`chrome://global/content/elements/<tag>.mjs`), in tag order, each line
 * ending with the project marker. A tag already in the module list, or with
 * a creation callback of its own, changes nothing; one in a subscript list
 * is moved.
 *
 * @param text - customElements.js text
 * @param tag - The element
 * @param marker - The project marker, such as `MYBROWSER`
 * @throws `furnace-custom-elements-unreadable` when the file does not parse
 *   or has no list inside a `DOMContentLoaded` listener
 */
export function registerElement(text: string, tag: string, marker: string): string {
  const parsed = parseElements(text);
  if (parsed.callbacks.has(tag)) return text;
  if (parsed.entries.some((entry) => entry.tag === tag && entry.module)) return text;
  if (parsed.entries.some((entry) => entry.tag === tag)) {
    return registerElement(unregisterElement(text, tag), tag, marker);
  }
  const list = parsed.lists.find((candidate) => candidate.module);
  if (list === undefined) {
    throw furnaceError(
      'furnace-custom-elements-unreadable',
      `${CUSTOM_ELEMENTS_JS} has no element list iterated inside its DOMContentLoaded listener.`,
      { hint: 'Restore the file from upstream and apply again.' }
    );
  }
  const siblings = parsed.entries.filter(
    (entry) => entry.module && entry.start >= list.array.start && entry.end <= list.array.end
  );
  const next = siblings.find((entry) => compareBytes(entry.tag, tag) > 0);
  const previous = [...siblings].reverse().find((entry) => compareBytes(entry.tag, tag) < 0);
  const line = entryText(text, previous ?? next, tag, marker);
  const edit = new MagicString(text);
  if (next !== undefined) {
    const start = lineStart(text, next.start);
    const alone = text.slice(start, next.start).trim() === '';
    edit.appendLeft(alone ? start : next.start, `${line}\n`);
  } else if (previous === undefined) {
    edit.appendLeft(listTop(text, list.array), `${line}\n`);
  } else {
    edit.appendLeft(previous.end, missingComma(text, previous.end));
    edit.appendLeft(removalRange(text, previous.start, previous.end)[1], `${line}\n`);
  }
  return edit.toString();
}
