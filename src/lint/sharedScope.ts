// SPDX-License-Identifier: EUPL-1.2
/**
 * One program for many test scripts.
 *
 * A script shares its top-level names with every other script of its
 * program. Written as a module, a test has a scope of its own, and many can
 * sit in one program. That change may add errors: a test about which a
 * shared program says anything is checked again alone, as the script it is,
 * and only that answer counts. What the change must not do is hide an error,
 * so {@link sharedText} refuses every test in which it could. One of these is
 * a test that names a global of its own as a property as well, for the globals
 * of a module are no properties of `window`: where the test shim gives `Window`
 * an index signature, `window.name` is `any` then, and a type with an optional
 * property of that name takes `window` whatever the global holds. Two cases
 * stay. A created module that the test imports and that reads a global only the
 * test declares gives `any` to the test: Firefox gives the module no such
 * global either, and the program of the modules reports the name there. And the
 * name of the property may not be found in the test: the type that has it comes
 * from a module or a library, or a template literal spells it, in a comment or
 * put together from parts.
 */
import type * as estree from 'estree';

import {
  isStringLiteral,
  type JsComment,
  type ParsedProgram,
  parseJs,
  patternNames,
  walkJs,
} from '../syntax/js.js';

const WORD = /[\p{ID_Start}$_][\p{ID_Continue}$]*/gu;

/**
 * Every word of a text: a superset of the names it declares or uses.
 *
 * @param text - Any source text
 */
export function words(text: string): string[] {
  return text.match(WORD) ?? [];
}

/** Names whose use makes a script something else: a CommonJS module, or one with `await` at its top. */
const TELLTALE = new Set(['await', 'require', 'module', 'exports']);

/**
 * Comments that bring in another file, that mean another `this` in a module,
 * or that hide an error, for a module can have one more: `window` lacks the
 * globals of the test, which a type from a module may ask for.
 */
const TELLTALE_COMMENT = /^\/\s*<|@import\b|\btypeof\s+this\b|@ts-(?:ignore|expect-error)\b/;

/** The names a comment's `@typedef` and `@callback` tags declare; undefined where one cannot be read. */
function typeNames(comment: string): (string | undefined)[] {
  return [...comment.matchAll(/@(?:typedef|callback)\b[\s*]*/g)].map((tag) => {
    let at = tag.index + tag[0].length;
    let depth = 0;
    if (comment[at] === '{') {
      do {
        if (comment[at] === '{') depth++;
        if (comment[at] === '}') depth--;
        at++;
      } while (depth > 0 && at < comment.length);
    }
    return /^[\s*]*([\p{ID_Start}$_][\p{ID_Continue}$]*)/u.exec(comment.slice(at))?.[1];
  });
}

/**
 * A name in a comment, with the mark beside it that the name of a property
 * has in a type: `name?: T`, `name(): T`, `{T} name`, `[name]`, `[of.name]`.
 */
const PROPERTY = /([.[}][\s*]*)?([\p{ID_Start}$_][\p{ID_Continue}$]*)([\s*]*[?:(<])?/gu;
const QUOTED = /["']([\p{ID_Start}$_][\p{ID_Continue}$]*)(?=["'])/gu;

/** The names that the types in a comment give to properties. */
function typedProperties({ value }: JsComment): (string | undefined)[] {
  const marked = [...value.matchAll(PROPERTY)].filter(
    ([, before, , after]) => (before ?? after) !== undefined
  );
  return [
    ...marked.map(([, , name]) => name),
    ...[...value.matchAll(QUOTED)].map(([, name]) => name),
  ];
}

/** The name that a node of the code gives to a property: `a.name`, `{ name }`, `a["name"]`. */
function writtenProperty(node: estree.Node): string | null | undefined {
  if (isStringLiteral(node)) return node.value;
  if (node.type === 'TemplateElement') return node.value.cooked;
  if ('computed' in node && node.computed) return undefined;
  const name = 'property' in node ? node.property : 'key' in node ? node.key : undefined;
  return name?.type === 'Identifier' ? name.name : undefined;
}

/** What a script puts into the scope it shares, and where it uses `this` at its top. */
interface TopLevel {
  readonly values: ReadonlySet<string>;
  /** Those of them that are properties of `window` in a script: `var` names and functions. */
  readonly properties: ReadonlySet<string>;
  /** Every name that stands in the script as a property's, in its code or in a type. */
  readonly named: ReadonlySet<string | null | undefined>;
  readonly types: readonly (string | undefined)[];
  /** Offsets of `this` outside every function and class. */
  readonly thisAt: readonly number[];
}

/** Whether a node has a `this` of its own; an arrow function has none. */
const bindsThis = ({ type }: estree.Node): boolean =>
  type === 'FunctionDeclaration' || type === 'FunctionExpression';
const isArrow = ({ type }: estree.Node): boolean => type === 'ArrowFunctionExpression';
const isFunction = (node: estree.Node): boolean => bindsThis(node) || isArrow(node);
const isClass = ({ type }: estree.Node): boolean =>
  type === 'ClassDeclaration' || type === 'ClassExpression';

/** Reads the top level of a script, or nothing when the script needs a program of its own. */
function topLevel({ program, comments }: ParsedProgram): TopLevel | undefined {
  if (comments.some(({ value }) => TELLTALE_COMMENT.test(value))) return undefined;
  const values = new Set<string>();
  const properties = new Set<string>();
  const named = new Set<string | null | undefined>(comments.flatMap(typedProperties));
  const thisAt: number[] = [];
  const found = { telltale: false };
  walkJs(program, (node, ancestors) => {
    const direct = ancestors.length === 1;
    named.add(writtenProperty(node));
    if (node.type === 'Identifier') {
      if (TELLTALE.has(node.name)) found.telltale = true;
    } else if (node.type === 'ThisExpression') {
      if (ancestors.some(bindsThis)) return undefined;
      // An arrow function that captures the script's `this` is an error of its own.
      if (ancestors.some((one) => isArrow(one) || isClass(one))) found.telltale = true;
      thisAt.push(node.start);
    } else if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
      if (direct) values.add(node.id.name);
      if (direct && bindsThis(node)) properties.add(node.id.name);
    } else if (node.type === 'VariableDeclaration') {
      if (direct || (node.kind === 'var' && !ancestors.some(isFunction))) {
        for (const name of node.declarations.flatMap(({ id }) => patternNames(id))) {
          values.add(name);
          if (node.kind === 'var') properties.add(name);
        }
      }
    }
    return undefined;
  });
  if (found.telltale) return undefined;
  const types = comments.flatMap(({ value }) => typeNames(value));
  return { values, properties, named, types, thisAt };
}

/**
 * A test script as a module that says of itself what the script says, or
 * nothing when it needs a program of its own. Its names are exported, which
 * keeps them from counting as unused and `let` from narrowing as only a
 * module's does; `this` at its top is written `globalThis`, which it is in a
 * script.
 *
 * @param source - The script
 * @param taken - Every name that anything the program holds beside the test may
 *   declare or use: such a name would join the two scopes
 */
export function sharedText(source: string, taken: ReadonlySet<string>): string | undefined {
  let parsed: ParsedProgram;
  try {
    parsed = parseJs(source, 'script');
  } catch {
    return undefined;
  }
  const top = topLevel(parsed);
  if (top === undefined) return undefined;
  const { values, properties, named, types, thisAt } = top;
  if ([...values, ...types].some((name) => name === undefined || taken.has(name))) return undefined;
  if ([...properties].some((name) => named.has(name))) return undefined;
  let text = '';
  let from = 0;
  for (const at of thisAt) {
    text += `${source.slice(from, at)}globalThis`;
    from = at + 'this'.length;
  }
  return `${text}${source.slice(from)}\nexport { ${[...values].join(', ')} };\n`;
}
