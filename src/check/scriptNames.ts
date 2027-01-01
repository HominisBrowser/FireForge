// SPDX-License-Identifier: EUPL-1.2
/**
 * What the text of a script says of names, read without running it: its
 * top-level functions, the names each part mentions, and whether it can
 * reach a function of the scope it runs in without mentioning it. That
 * decides which tests a change inside a function reaches (`headFunctions.ts`).
 *
 * A name is mentioned where it is written at all: as an identifier, as a
 * property or as a word of a string. That takes a local variable of the same
 * name for a use, which can only add tests.
 */
import type * as estree from 'estree';

import { codeOf, isStringLiteral, walkJs } from '../syntax/js.js';
import { calleeName, LOADERS, type Script } from './testLoads.js';

/** Top-level statements of a script, and the names they mention. */
interface Part {
  statements: estree.Node[];
  mentions: Set<string>;
}

/** What a script says of names: its own functions, and every name it mentions. */
export interface ScriptNames {
  functions: Map<string, Part>;
  /** What is outside the top-level functions. */
  rest: Part;
  /** How often the script mentions each name. */
  mentions: Map<string, number>;
  /** The strings of the script but the addresses it loads. */
  strings: string[];
  /** Whether the script can reach a function of its scope without mentioning its name. */
  opaque: boolean;
  /** The functions that load a script into the scope they are handed, with the place of that parameter. */
  relays: Map<string, number>;
  /** The objects it loads scripts into that other scripts see by name: those of no function. */
  targets: ReadonlySet<string>;
  /** The names used other than by a name written after them: handed on, or read by a computed name. */
  loose: ReadonlySet<string>;
  /** The functions the script hands its scope to, with the place of the argument. */
  handed: [name: string, place: number][];
}

/** Calls that define on the object they get first what their other arguments write out. */
const DEFINERS = new Set([
  'defineESModuleGetters',
  'defineLazyGetter',
  'defineLazyPreferenceGetter',
  'defineLazyServiceGetter',
  'defineLazyServiceGetters',
]);

/** What makes code from text. */
const RUNS_TEXT = new Set(['eval', 'Function']);

/** Names of the global object beside `this`. `globalThis` can be the scope of a test; a window is not, but is read as one where a name is computed. */
const WINDOWS = new Set(['window', 'self', 'top']);

/** The words of a text that could be names. */
export const wordsOf = (text: string): string[] => text.match(/[\w$\u0080-\uffff]+/g) ?? [];

/**
 * Whether `this` below these nodes can be the scope: not inside a method, or a function put on
 * another object. A function declared inside a method has a `this` of its own, the scope when it is
 * called by its name alone.
 */
function thisIsScope(ancestors: readonly estree.Node[]): boolean {
  for (let at = ancestors.length - 1; at > 0; at--) {
    const node = ancestors[at];
    const parent = ancestors[at - 1];
    if (node?.type === 'PropertyDefinition' || node?.type === 'StaticBlock') return false;
    if (node?.type === 'FunctionDeclaration') return true;
    if (node?.type !== 'FunctionExpression') continue;
    if (parent?.type === 'MethodDefinition' || parent?.type === 'Property') return false;
    if (parent?.type === 'AssignmentExpression' && parent.left.type === 'MemberExpression') {
      const { object } = parent.left;
      return (
        object.type === 'ThisExpression' ||
        (object.type === 'Identifier' && object.name === 'globalThis')
      );
    }
    return true;
  }
  return true;
}

/** Whether a node that holds the scope is used in a way that writes out every name it reaches. */
function plainUse(node: estree.Node, parent: estree.Node | undefined): boolean {
  if (parent?.type === 'MemberExpression') {
    return parent.object === node && (!parent.computed || isStringLiteral(parent.property));
  }
  if (parent?.type !== 'CallExpression') return false;
  const name = calleeName(parent.callee) ?? '';
  return (
    (LOADERS.has(name) && parent.arguments[1] === node) ||
    (DEFINERS.has(name) && parent.arguments[0] === node)
  );
}

/** Whether a call or a name can run code, or load a script, that the script does not write out. */
function runsUnwritten(node: estree.Node, parent: estree.Node | undefined): boolean {
  if (node.type === 'Identifier') {
    if (RUNS_TEXT.has(node.name)) return true;
    if (!LOADERS.has(node.name)) return false;
    // A loader that is not called where it is named loads what nobody reads.
    const member = parent?.type === 'MemberExpression' && parent.property === node;
    return (
      !(member && !parent.computed) &&
      !(parent?.type === 'CallExpression' && parent.callee === node)
    );
  }
  if (node.type === 'MemberExpression') {
    const named =
      !node.computed && node.property.type === 'Identifier' && LOADERS.has(node.property.name);
    return named && !(parent?.type === 'CallExpression' && parent.callee === node);
  }
  return (
    node.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    (node.callee.name === 'load' || node.callee.name === 'importScripts') &&
    !node.arguments.every((argument) => isStringLiteral(argument))
  );
}

/** Whether a node lies in the address of a load. */
const inAddress = (path: readonly estree.Node[]): boolean =>
  path.some(
    (node, at) =>
      node.type === 'CallExpression' &&
      LOADERS.has(calleeName(node.callee) ?? '') &&
      path[at + 1] !== undefined &&
      path[at + 1] === node.arguments[0]
  );

/** Reads what a script says of names. */
export function scriptNames({ program, bound, classic }: Script): ScriptNames {
  const functions = new Map<string, Part>();
  const rest: Part = { statements: [], mentions: new Set() };
  const owners = new Map<estree.Node, Part>();
  for (const statement of program.body) {
    // The estree type leaves the name open for an `export default`, which is no statement of its own.
    if (statement.type === 'FunctionDeclaration' && !functions.has(statement.id.name)) {
      const own = { statements: [statement], mentions: new Set<string>() };
      functions.set(statement.id.name, own);
      owners.set(statement, own);
    } else {
      rest.statements.push(statement);
    }
  }
  // The names loads have as target beside the scope, those that hold an object written out, and those used other than by a written name.
  const targets = new Set<string>();
  const shared = new Set<string>();
  const inFunctions = new Set<string>();
  const objects = new Map<string, estree.ObjectExpression>();
  const loose = new Set<string>();
  const names: ScriptNames = {
    functions,
    rest,
    mentions: new Map(),
    strings: [],
    opaque: !classic(),
    relays: new Map(),
    handed: [],
    targets: shared,
    loose,
  };
  // Parameters a function uses other than by a written name, each after the function's name; the function alone when it reads `arguments`.
  const unfit = new Set<string>();
  walkJs(program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    const top = ancestors[1] ?? node;
    const mention = (name: string): void => {
      names.mentions.set(name, (names.mentions.get(name) ?? 0) + 1);
      (owners.get(top) ?? rest).mentions.add(name);
    };
    const text = writtenIn(node);
    if (text !== undefined) {
      const words = wordsOf(text);
      words.forEach(mention);
      names.opaque ||= RUNS_TEXT.has(text) || words.some((word) => LOADERS.has(word));
      if (!inAddress([...ancestors, node])) names.strings.push(text);
    }
    if (node.type === 'Identifier') {
      mention(node.name);
      if (node.name === 'arguments') unfit.add(nameOf(top));
      const place = parameterPlace(top, node.name);
      if (place !== -1 && parent !== top && !plainUse(node, parent)) {
        unfit.add(`${nameOf(top)}\0${place}`);
      }
      // `holder.name` stands for the variable when the holder is the scope.
      const written = isMemberName(node, parent)
        ? plainUse(parent as estree.Node, ancestors.at(-2))
        : plainUse(node, parent);
      const declared = parent?.type === 'VariableDeclarator' && parent.id === node;
      if (!declared && !written) loose.add(node.name);
    }
    names.opaque ||= runsUnwritten(node, parent) || readsUnwritten(node, parent);
    if (node.type === 'VariableDeclarator') noteVariable(node, ancestors, objects, inFunctions);
    if (node.type === 'CallExpression') {
      const target = noteTarget(names, node, top, bound);
      if (target !== undefined) targets.add(target);
    }
    if (isScope(node, ancestors) && !plainUse(node, parent)) {
      const handed = handedTo(node, parent);
      if (handed === undefined) names.opaque = true;
      else names.handed.push(handed);
    }
    return undefined;
  });
  for (const target of targets) {
    if (!inFunctions.has(target)) shared.add(target);
    const object = objects.get(target);
    // A function of the object that reads `this` can read by a computed name what is loaded into it.
    const clear = object !== undefined && !codeOf(object).includes('"ThisExpression"');
    names.opaque ||= bound.get(target) !== 1 || !clear || loose.has(target);
  }
  for (const [name, place] of names.relays) {
    names.opaque ||= unfit.has(name) || unfit.has(`${name}\0${place}`);
  }
  return names;
}

/** The code of a part, equal for equal code whatever its comments and layout; undefined for a part that is not there. */
export const partCode = (part: Part | undefined): string | undefined =>
  part?.statements.map(codeOf).join('\n');

/** The text a string or a part of a template writes out. */
function writtenIn(node: estree.Node): string | undefined {
  if (isStringLiteral(node)) return node.value;
  return node.type === 'TemplateElement' ? (node.value.cooked ?? node.value.raw) : undefined;
}

/** Notes a variable that holds an object written out, and one that a function declares for itself. */
function noteVariable(
  { id, init }: estree.VariableDeclarator,
  ancestors: readonly estree.Node[],
  objects: Map<string, estree.ObjectExpression>,
  inFunctions: Set<string>
): void {
  if (id.type !== 'Identifier') return;
  if (init?.type === 'ObjectExpression') objects.set(id.name, init);
  if (ancestors.some(({ type }) => type.includes('Function'))) inFunctions.add(id.name);
}

/** Whether a node reads a window, also one behind a dot (`globalThis.window`), by a computed name. */
function readsWindow(node: estree.Node): boolean {
  if (node.type !== 'MemberExpression' || !node.computed || isStringLiteral(node.property))
    return false;
  const { object } = node;
  const name = object.type === 'MemberExpression' ? calleeName(object) : undefined;
  return WINDOWS.has(object.type === 'Identifier' ? object.name : (name ?? ''));
}

/** Whether a node reads the scope, or that of another script, from behind a dot (`globalThis.globalThis`). */
const holdsScope = (node: estree.Node): boolean =>
  node.type === 'MemberExpression' &&
  (calleeName(node) === 'globalThis' ||
    (isStringLiteral(node.property) && node.property.value === 'globalThis'));

/** Whether a node reads what it does not name: a window by a computed name, or the scope behind a dot as a value. */
const readsUnwritten = (node: estree.Node, parent: estree.Node | undefined): boolean =>
  readsWindow(node) || (holdsScope(node) && !plainUse(node, parent));

/** Whether a node is the scope the script runs in. */
function isScope(node: estree.Node, ancestors: readonly estree.Node[]): boolean {
  if (node.type === 'ThisExpression') return thisIsScope(ancestors);
  return isNamed(node, 'globalThis') && !isMemberName(node, ancestors.at(-1));
}

/** Whether a node is the name after the dot, which stands for no variable. */
const isMemberName = (node: estree.Node, parent: estree.Node | undefined): boolean =>
  parent?.type === 'MemberExpression' && parent.property === node && !parent.computed;

/**
 * Notes what a load loads into: the scope, or what a top-level function is
 * handed, which makes that a relay. Any other name is returned: an object of
 * the script's own.
 */
function noteTarget(
  names: ScriptNames,
  call: estree.CallExpression,
  top: estree.Node,
  bound: Script['bound']
): string | undefined {
  if (!LOADERS.has(calleeName(call.callee) ?? '')) return undefined;
  const target = call.arguments[1];
  if (target?.type === 'ThisExpression') return undefined;
  const name = target?.type === 'Identifier' ? target.name : '';
  if (name === 'globalThis') return undefined;
  const place = bound.get(name) === 1 ? parameterPlace(top, name) : -1;
  if (place === -1) return name;
  if ((names.relays.get(nameOf(top)) ?? place) !== place) names.opaque = true;
  names.relays.set(nameOf(top), place);
  return undefined;
}

const isNamed = (node: estree.Node, name: string): boolean =>
  node.type === 'Identifier' && node.name === name;

const nameOf = (statement: estree.Node): string =>
  statement.type === 'FunctionDeclaration' ? statement.id.name : '';

/** The place of a parameter of a top-level function that is a plain name; -1 for any other name. */
const parameterPlace = (statement: estree.Node, name: string): number =>
  statement.type === 'FunctionDeclaration'
    ? statement.params.findIndex((parameter) => isNamed(parameter, name))
    : -1;

/** The function a call by name hands a node to, and as which argument. */
function handedTo(
  node: estree.Node,
  parent: estree.Node | undefined
): [string, number] | undefined {
  if (parent?.type !== 'CallExpression' || parent.callee.type !== 'Identifier') return undefined;
  if (parent.arguments.some((argument) => argument.type === 'SpreadElement')) return undefined;
  const place = parent.arguments.findIndex((argument) => argument === node);
  return place === -1 ? undefined : [parent.callee.name, place];
}
