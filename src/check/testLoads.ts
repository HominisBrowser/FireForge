// SPDX-License-Identifier: EUPL-1.2
/**
 * What one regular test file takes from the files around it, read without
 * running it: the parts of a test manifest that apply to it, and the scripts
 * it and its heads load. The proof of a control on such a test reads these
 * on two trees (`proofReach.ts`) and counts only what they reach.
 *
 * Everything here reads text statically. A load whose target is assembled
 * at run time, or a manifest value that could not be read, is reported as
 * such, so the caller can fall back to counting the whole directory.
 */
import { posix } from 'node:path';

import type * as estree from 'estree';

import {
  FILE_KEYS,
  parseTestManifest,
  pathsIn,
  type TestManifest,
} from '../mozbuild/testManifest.js';
import { asScript, isStringLiteral, parseEither, patternNames, walkJs } from '../syntax/js.js';

/** What of one test manifest applies to one test. */
export interface ManifestShare {
  /**
   * The lines that apply to the test: the keys before the first table, the
   * `[DEFAULT]` table, every `include:` table and the test's own tables, with
   * blank and comment lines left out. Undefined when the manifest neither
   * lists the test nor includes another manifest, so nothing in it applies.
   */
  projection: string | undefined;
  /** The `support-files`, `head` and `tail` entries that apply unconditionally to the test, as written. */
  installed: string[];
  /** Concrete single-file `support-files` entries declared in `[DEFAULT]` / preamble (counted only when referenced by the test or its loaded scripts). */
  sharedSupport: string[];
  /** The `head` entries of those parts, as written. */
  heads: string[];
  /**
   * The manifest could not be read whole (a line that is neither a table, a
   * key, a comment nor part of a value, a list that never closes, or a value
   * that holds more than strings).
   */
  unread: boolean;
}

/** Whether every line of a parsed manifest was read as a table header, a key, a comment or a blank, and every value wholly. */
function readWhole(parsed: TestManifest): boolean {
  const read = new Set<number>();
  for (const section of parsed.sections) {
    if (section.line >= 0) read.add(section.line);
    for (const key of section.keys) {
      if (key.unread) return false;
      for (let line = key.line; line <= key.endLine; line++) read.add(line);
    }
  }
  return parsed.lines.every((line, index) => {
    const text = line.text.trim();
    return read.has(index) || text === '' || text.startsWith('#') || text.startsWith(';');
  });
}

/**
 * The parts of a test manifest that apply to one test of its directory.
 *
 * @param manifest - The manifest's path, in the same tree of paths as `test`
 */
export function manifestShare(manifest: string, text: string, test: string): ManifestShare {
  const parsed = parseTestManifest(manifest, text);
  if (!readWhole(parsed)) {
    return {
      projection: text,
      installed: [],
      sharedSupport: [],
      heads: [],
      unread: true,
    };
  }
  const directory = posix.dirname(manifest);
  const ownTable = (name: string | undefined): boolean =>
    name !== undefined && posix.normalize(posix.join(directory, name)) === test;
  const sections = parsed.sections.filter(
    (section) =>
      section.kind === 'preamble' ||
      section.kind === 'default' ||
      section.kind === 'include' ||
      ownTable(section.name)
  );
  const projection = sections
    .flatMap((section) =>
      parsed.lines
        .slice(Math.max(section.line, 0), section.end)
        .map((line) => line.text.trimEnd())
        .filter((line) => line.trim() !== '' && !line.trimStart().startsWith('#'))
    )
    .join('\n');
  const applies = sections.some((section) => section.kind === 'include' || section.kind === 'test');
  if (!applies) {
    return {
      projection: undefined,
      installed: [],
      sharedSupport: [],
      heads: [],
      unread: false,
    };
  }
  const installed: string[] = [];
  const sharedSupport: string[] = [];
  const heads: string[] = [];
  for (const section of sections) {
    if (section.kind === 'include') continue;
    for (const key of section.keys) {
      if (!FILE_KEYS.some((wanted) => wanted === key.name)) continue;
      for (const value of key.items.flatMap((item) => pathsIn(item.value))) {
        const concreteDefaultSupport =
          section.kind !== 'test' &&
          key.name === 'support-files' &&
          !value.startsWith('!') &&
          !value.startsWith('/') &&
          !/[*?[\]{}@]/.test(value) &&
          namesAFile(value) &&
          posix.basename(value) !== 'head.js';
        if (concreteDefaultSupport) {
          sharedSupport.push(value);
        } else {
          installed.push(value);
        }
        if (key.name === 'head') heads.push(value);
      }
    }
  }
  return { projection, installed, sharedSupport, heads, unread: false };
}

/** A script one file loads, as far as its text says. */
export type Load =
  /** The whole name is written out: a URL, or a path. */
  | { kind: 'exact'; value: string }
  /** Only the end of the name is written: a directory found at run time, then this. */
  | { kind: 'tail'; value: string }
  /** Nothing of the name is written out. */
  | { kind: 'unknown' };

/** The calls that load a script by its address. */
export const LOADERS = new Set(['loadSubScript', 'loadSubScriptWithOptions']);

/** The name a call goes by: the function's, or the method's when it is written out. */
export const calleeName = (callee: estree.Node): string | undefined => {
  if (callee.type === 'Identifier') return callee.name;
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier'
  )
    return callee.property.name;
  return undefined;
};

/** What a name stands for where it is used: a string a single top-level `const` binds, if any. */
type Resolve = (name: string) => string | undefined;

/** The whole string an expression always is, when every part of it is written out or a name that resolves. */
function valueOf(node: estree.Node, resolve: Resolve): string | undefined {
  if (isStringLiteral(node)) return node.value;
  if (node.type === 'Identifier') return resolve(node.name);
  if (node.type === 'TemplateLiteral') {
    let value = node.quasis[0]?.value.cooked ?? '';
    for (const [index, expression] of node.expressions.entries()) {
      const part = valueOf(expression, resolve);
      if (part === undefined) return undefined;
      value += part + (node.quasis[index + 1]?.value.cooked ?? '');
    }
    return value;
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = node.left.type === 'PrivateIdentifier' ? undefined : valueOf(node.left, resolve);
    const right = valueOf(node.right, resolve);
    return left === undefined || right === undefined ? undefined : left + right;
  }
  return undefined;
}

/** What the first argument of a load says of the address. */
function loadOf(argument: estree.Node | undefined, resolve: Resolve): Load {
  if (argument === undefined) return { kind: 'unknown' };
  const whole = valueOf(argument, resolve);
  if (whole !== undefined) return { kind: 'exact', value: whole };
  if (argument.type === 'TemplateLiteral') {
    const last = argument.quasis.at(-1)?.value.cooked ?? '';
    return last === '' ? { kind: 'unknown' } : { kind: 'tail', value: last };
  }
  if (argument.type === 'BinaryExpression' && argument.operator === '+') {
    const right = loadOf(argument.right, resolve);
    return right.kind === 'unknown' ? right : { kind: 'tail', value: right.value };
  }
  return { kind: 'unknown' };
}

/** A script parsed once, with what its readings under any set of known constants share. */
export interface Script {
  program: estree.Program;
  /** Whether it parses the way a harness loads it, as a script and not only as a module. */
  classic: () => boolean;
  /** How many times each name is bound in the script: declarations, parameters, functions, classes, catch clauses, imports. */
  bound: ReadonlyMap<string, number>;
  /** Every name the script uses and binds nowhere: the only names a constant of another script can supply. */
  free: ReadonlySet<string>;
}

/**
 * A script's text parsed, with the names it binds and the names it uses
 * unbound.
 *
 * @returns Undefined when the text does not parse as JavaScript
 */
export function readScript(text: string): Script | undefined {
  const parsed = parseEither(text);
  if (parsed === undefined) return undefined;
  const { program } = parsed;
  const bound = new Map<string, number>();
  const used = new Set<string>();
  const bind = (names: readonly string[]): void => {
    for (const name of names) bound.set(name, (bound.get(name) ?? 0) + 1);
  };
  walkJs(program, (node) => {
    if (node.type === 'Identifier') used.add(node.name);
    if (node.type === 'VariableDeclarator') bind(patternNames(node.id));
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      if (node.type !== 'ArrowFunctionExpression' && node.id) bind([node.id.name]);
      bind(node.params.flatMap((param) => patternNames(param)));
    }
    if ((node.type === 'ClassDeclaration' || node.type === 'ClassExpression') && node.id) {
      bind([node.id.name]);
    }
    if (node.type === 'CatchClause') bind(patternNames(node.param));
    if (
      node.type === 'ImportSpecifier' ||
      node.type === 'ImportDefaultSpecifier' ||
      node.type === 'ImportNamespaceSpecifier'
    ) {
      bind([node.local.name]);
    }
    return undefined;
  });
  return {
    program,
    classic: () => asScript(text, parsed) !== undefined,
    bound,
    free: new Set([...used].filter((name) => !bound.has(name))),
  };
}

const scriptOf = (source: string | Script): Script | undefined =>
  typeof source === 'string' ? readScript(source) : source;

/** Each name a top-level `const` of a script binds to a string, resolved against `known` where it uses another. */
function constantsOf(
  script: Script,
  known: ReadonlyMap<string, string | null>
): Map<string, string> {
  const { program, bound } = script;
  const constants = new Map<string, string>();
  const resolve: Resolve = (name) =>
    constants.get(name) ?? (bound.has(name) ? undefined : (known.get(name) ?? undefined));
  for (const statement of program.body) {
    if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') continue;
    for (const declarator of statement.declarations) {
      if (declarator.id.type !== 'Identifier' || bound.get(declarator.id.name) !== 1) continue;
      const value = declarator.init ? valueOf(declarator.init, resolve) : undefined;
      if (value !== undefined) constants.set(declarator.id.name, value);
    }
  }
  return constants;
}

/**
 * The strings the top-level `const` declarations of a script bind, each a
 * name bound nowhere else in it: a script another loads into the same scope
 * can use them by name.
 *
 * @param source - The script's text, or the script read
 * @param known - Strings bound by the scripts read before it; null for a name bound to different strings
 * @returns Undefined when the text does not parse as JavaScript
 */
export function scriptConstants(
  source: string | Script,
  known: ReadonlyMap<string, string | null> = new Map()
): Map<string, string> | undefined {
  const script = scriptOf(source);
  return script === undefined ? undefined : constantsOf(script, known);
}

/**
 * The scripts a file loads with `loadSubScript` or `loadSubScriptWithOptions`,
 * in the order it names them. A name in the address is read as the string a
 * single top-level `const` binds it to, in the file or in `known`, when the
 * file binds that name nowhere else; any other name is computed at run time.
 *
 * @param source - The file's text, or the script read
 * @param known - Strings the top-level constants of scripts read before it bind; null for a name bound to different strings
 * @returns Undefined when the text does not parse as JavaScript
 */
export function scriptLoads(
  source: string | Script,
  known: ReadonlyMap<string, string | null> = new Map()
): Load[] | undefined {
  const parsed = scriptOf(source);
  if (parsed === undefined) return undefined;
  const { bound } = parsed;
  const constants = constantsOf(parsed, known);
  const resolve: Resolve = (name) =>
    constants.get(name) ?? (bound.has(name) ? undefined : (known.get(name) ?? undefined));
  const spawned = spawnedArguments(parsed.program, bound, resolve);
  const loads: Load[] = [];
  walkJs(parsed.program, (node, ancestors) => {
    if (node.type !== 'CallExpression') return undefined;
    const name = calleeName(node.callee);
    if (name === undefined || !LOADERS.has(name)) return undefined;
    const [first] = node.arguments;
    // Inside a function a spawn runs, its parameters hold the strings the spawn passed.
    const passed = ancestors.flatMap((ancestor) => [...(spawned.get(ancestor) ?? [])]);
    const within: Resolve = (wanted) =>
      passed.find(([parameter]) => parameter === wanted)?.[1] ?? resolve(wanted);
    loads.push(loadOf(first?.type === 'SpreadElement' ? undefined : first, within));
    return undefined;
  });
  return loads;
}

/**
 * The strings the parameters of each function a spawn runs receive:
 * `<target>.spawn(<browser>, [a, b], (x, y) => ...)` passes each element of
 * the array to the parameter in its place. A parameter counts when it is a
 * plain name the script binds nowhere else and never assigns, and its
 * element is a string written out or a name that resolves.
 */
function spawnedArguments(
  program: estree.Program,
  bound: ReadonlyMap<string, number>,
  resolve: Resolve
): Map<estree.Node, Map<string, string>> {
  const assigned = new Set<string>();
  walkJs(program, (node) => {
    if (node.type === 'AssignmentExpression') {
      for (const name of patternNames(node.left)) assigned.add(name);
    }
    if (node.type === 'UpdateExpression' && node.argument.type === 'Identifier') {
      assigned.add(node.argument.name);
    }
    return undefined;
  });
  const spawned = new Map<estree.Node, Map<string, string>>();
  walkJs(program, (node) => {
    if (node.type !== 'CallExpression' || calleeName(node.callee) !== 'spawn') return undefined;
    const [, list, task] = node.arguments;
    if (list?.type !== 'ArrayExpression') return undefined;
    if (task?.type !== 'ArrowFunctionExpression' && task?.type !== 'FunctionExpression') {
      return undefined;
    }
    const values = new Map<string, string>();
    for (const [index, parameter] of task.params.entries()) {
      const element = list.elements[index];
      // What a spread passes moves every element after it.
      if (element?.type === 'SpreadElement') break;
      if (parameter.type !== 'Identifier' || element === null || element === undefined) continue;
      if (bound.get(parameter.name) !== 1 || assigned.has(parameter.name)) continue;
      const value = valueOf(element, resolve);
      if (value !== undefined) values.set(parameter.name, value);
    }
    if (values.size > 0) spawned.set(task, values);
    return undefined;
  });
  return spawned;
}

const MOCHITESTS = /chrome:\/\/mochitests\/content\/[^/"'`\s]+\/([^"'`\s?#)]+)/g;

/**
 * The engine paths a text names through the address the test harness serves
 * test files at (`chrome://mochitests/content/<suite>/<engine path>`).
 *
 * @param text - A test's or a helper's text
 */
export function harnessPaths(text: string): string[] {
  return [...new Set([...text.matchAll(MOCHITESTS)].map(([, path = '']) => posix.normalize(path)))];
}

/** Whether a name ends in a file name with an extension, which is what a tail must for it to be placed. */
export const namesAFile = (value: string): boolean => /[^/]\.[\w]+$/.test(value);
