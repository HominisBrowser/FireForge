// SPDX-License-Identifier: EUPL-1.2
/**
 * JavaScript: acorn parsing under the module and script goals, one walker,
 * tokens, comment blanking that keeps offsets, and the facts several
 * modules read from source (import specifiers, relative imports). Positions
 * are acorn's character offsets.
 */
import * as acorn from 'acorn';
import type * as estree from 'estree';
import { walk } from 'estree-walker';

/** An ESTree node with acorn's character offsets. */
export type Positioned<T extends estree.Node = estree.Node> = T & { start: number; end: number };

/** A comment acorn reported: its kind, text and offsets. */
export type JsComment = acorn.Comment;

/** `module` for ES modules; `script` for chrome subscripts, which have no import syntax. */
export type JsGoal = 'module' | 'script';

/** A parsed program with its comments. */
export interface ParsedProgram {
  readonly program: Positioned<estree.Program>;
  readonly comments: readonly JsComment[];
}

function options(goal: JsGoal, comments: JsComment[]): acorn.Options {
  return { sourceType: goal, ecmaVersion: 'latest', allowHashBang: true, onComment: comments };
}

/**
 * Parses JavaScript under one goal.
 *
 * @throws acorn's SyntaxError when the source does not parse
 */
export function parseJs(source: string, goal: JsGoal): ParsedProgram {
  const comments: JsComment[] = [];
  // acorn's Program carries the ESTree shape and offsets at runtime but is a
  // nominally distinct type; this is the one place the two meet.
  const program = acorn.parse(source, options(goal, comments)) as acorn.Program &
    Positioned<estree.Program>;
  return { program, comments };
}

/**
 * Parses under the module goal, then the script goal.
 *
 * @returns The program, or undefined when neither goal parses
 */
export function parseEither(source: string): ParsedProgram | undefined {
  for (const goal of ['module', 'script'] as const) {
    try {
      return parseJs(source, goal);
    } catch {
      // Try the other goal.
    }
  }
  return undefined;
}

/** Text a script may read differently: an HTML-like comment, or `import.meta`, a comment in it or not. */
const MODULE_TEXT = /<!--|-->|\bimport\s*[./]/;

/**
 * The program of a source that is read as a script, from a parse under either
 * goal. What parses as a module parses to the same tree as a script, unless it
 * holds one of the few things only one of the two knows.
 *
 * @param source - The source
 * @param parsed - Its program, when the caller has it
 * @returns The program, or undefined when the source does not parse as a script
 */
export function asScript(
  source: string,
  parsed: ParsedProgram | undefined
): ParsedProgram | undefined {
  if (parsed?.program.sourceType === 'script') return parsed;
  if (parsed !== undefined && !MODULE_TEXT.test(source) && !hasModuleSyntax(parsed.program))
    return parsed;
  try {
    return parseJs(source, 'script');
  } catch {
    return undefined;
  }
}

/** Whether a program imports or exports, or awaits or declares with `using` outside every function. */
function hasModuleSyntax(program: estree.Program): boolean {
  let found = false;
  walkJs(program, (node) => {
    found ||=
      node.type === 'AwaitExpression' ||
      (node.type === 'ForOfStatement' && node.await) ||
      (node.type === 'VariableDeclaration' && !/^(?:var|let|const)$/.test(node.kind)) ||
      /^(?:Import|Export).*Declaration$/.test(node.type);
    return !found && !/Function/.test(node.type);
  });
  return found;
}

/**
 * Visits every node under `root`, parents first. `enter` receives the node
 * and its ancestors (outermost first); returning `false` skips the node's
 * children.
 */
export function walkJs(
  root: estree.Node,
  enter: (node: Positioned, ancestors: readonly estree.Node[]) => boolean | undefined
): void {
  const ancestors: estree.Node[] = [];
  walk(root, {
    enter(node) {
      if (enter(node as Positioned, ancestors) === false) {
        this.skip();
        return;
      }
      ancestors.push(node);
    },
    leave() {
      ancestors.pop();
    },
  });
}

/** One token: acorn's type label (`name`, `` ` ``, `template`, `${`, ...) and its offsets. */
export interface JsToken {
  readonly label: string;
  readonly start: number;
  readonly end: number;
}

/**
 * The tokens of a module, up to the first error: a file being edited keeps
 * what precedes the error.
 */
export function jsTokens(source: string): JsToken[] {
  const tokens: JsToken[] = [];
  try {
    for (const token of acorn.tokenizer(source, options('module', []))) {
      tokens.push({ label: token.type.label, start: token.start, end: token.end });
    }
  } catch {
    // Keep the tokens read before the error.
  }
  return tokens;
}

function commentRanges(source: string, goal: JsGoal): JsComment[] | undefined {
  const comments: JsComment[] = [];
  try {
    const tokens = acorn.tokenizer(source, options(goal, comments));
    for (let token = tokens.getToken(); token.type !== acorn.tokTypes.eof;) {
      token = tokens.getToken();
    }
  } catch {
    return undefined;
  }
  return comments;
}

/**
 * Blanks comments with spaces, keeping newlines and offsets. acorn's
 * tokenizer decides what a comment is (module goal, then script), so a regex
 * literal holding `/*` or a string holding `//` is judged correctly.
 *
 * @returns The blanked source, or undefined when neither goal tokenizes
 */
export function blankJsCommentsParsed(source: string): string | undefined {
  const comments = commentRanges(source, 'module') ?? commentRanges(source, 'script');
  if (comments === undefined) return undefined;
  let blanked = '';
  let copied = 0;
  for (const { start, end } of comments) {
    blanked +=
      source.slice(copied, start) +
      source.slice(start, end).replace(/[^\r\n]+/g, (text) => ' '.repeat(text.length));
    copied = end;
  }
  return blanked + source.slice(copied);
}

/**
 * {@link blankJsCommentsParsed}, falling back to {@link maskJs} for source
 * acorn cannot tokenize (preprocessor directives, syntax errors).
 */
export function blankJsComments(source: string): string {
  return blankJsCommentsParsed(source) ?? maskJs(source).plain;
}

/** The 1-based line of a character offset. */
export function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let i = source.indexOf('\n'); i !== -1 && i < offset; i = source.indexOf('\n', i + 1)) {
    line++;
  }
  return line;
}

/** Whether a node is a string literal. */
export function isStringLiteral(
  node: estree.Node | null | undefined
): node is Positioned<estree.SimpleLiteral & { value: string }> {
  return node?.type === 'Literal' && typeof node.value === 'string';
}

/**
 * A node's code as text that is equal for equal code: comments, layout and
 * positions are left out, every name and literal is kept.
 */
export function codeOf(node: estree.Node): string {
  return JSON.stringify(node, (key, value: unknown) => {
    if (key === 'start' || key === 'end') return undefined;
    return typeof value === 'bigint' ? String(value) : value;
  });
}

/**
 * The names a pattern binds: a declaration's, or a parameter's.
 *
 * @param pattern - The pattern, or the hole of an array pattern
 */
export function patternNames(pattern: estree.Node | null): string[] {
  switch (pattern?.type) {
    case 'Identifier':
      return [pattern.name];
    case 'AssignmentPattern':
      return patternNames(pattern.left);
    case 'RestElement':
      return patternNames(pattern.argument);
    case 'ArrayPattern':
      return pattern.elements.flatMap(patternNames);
    case 'ObjectPattern':
      return pattern.properties.flatMap((property) =>
        patternNames(property.type === 'RestElement' ? property : property.value)
      );
    default:
      return [];
  }
}

/** An import specifier and the 1-based line it is written on. */
export interface Specifier {
  readonly specifier: string;
  readonly line: number;
}

/** A module URL a getter map or a bare getter line names. */
const GETTER_URL = /^(?:resource|chrome|moz-src):\/\//;

/** What stands in for the characters of a string or template literal in {@link maskJs}. */
const FILLER = '\u0001';

/** Source with comments blanked and string contents replaced by filler, and the literals it hid. */
interface Masked {
  /** Same length and line structure as the source; quotes are kept, their contents are filler. */
  readonly text: string;
  /** The source with only its comments blanked. */
  readonly plain: string;
  /** Each single- or double-quoted literal by the offset of its opening quote. */
  readonly literals: ReadonlyMap<number, string>;
}

/**
 * Masks what is not code, for source that does not parse: comments become
 * spaces and the contents of strings and templates become filler, so a
 * pattern over the result only sees real code. Offsets and newlines are
 * kept. A quoted string that is not closed on its line ends there; regex
 * literals are not modelled.
 */
function maskJs(source: string): Masked {
  const chars = source.split('');
  const plain = source.split('');
  const literals = new Map<number, string>();
  const hide = (from: number, to: number, fill: string, target = chars): void => {
    for (let i = from; i < Math.min(to, source.length); i++) {
      if (target[i] !== '\n' && target[i] !== '\r') target[i] = fill;
    }
  };
  const hideComment = (from: number, to: number): void => {
    hide(from, to, ' ');
    hide(from, to, ' ', plain);
  };
  // Scans code from `i` to the end of the source, or to the `}` that closes a template substitution.
  const code = (start: number, substitution: boolean): number => {
    let depth = 0;
    let i = start;
    while (i < source.length) {
      const char = source.charAt(i);
      const next = source.charAt(i + 1);
      if (char === '/' && next === '/') {
        const end = source.indexOf('\n', i);
        const stop = end === -1 ? source.length : end;
        hideComment(i, stop);
        i = stop;
      } else if (char === '/' && next === '*') {
        const end = source.indexOf('*/', i + 2);
        const stop = end === -1 ? source.length : end + 2;
        hideComment(i, stop);
        i = stop;
      } else if (char === '"' || char === "'") {
        let end = i + 1;
        while (
          end < source.length &&
          source.charAt(end) !== char &&
          !/[\r\n]/.test(source.charAt(end))
        ) {
          end += source.charAt(end) === '\\' ? 2 : 1;
        }
        const closed = source.charAt(end) === char;
        if (closed) literals.set(i, source.slice(i + 1, end));
        hide(i + 1, end, FILLER);
        i = closed ? end + 1 : end;
      } else if (char === '`') {
        i = template(i + 1);
      } else {
        if (substitution && char === '{') depth++;
        if (substitution && char === '}' && depth-- === 0) return i;
        i++;
      }
    }
    return i;
  };
  const template = (start: number): number => {
    let i = start;
    while (i < source.length && source.charAt(i) !== '`') {
      if (source.charAt(i) === '\\') {
        hide(i, i + 2, FILLER);
        i += 2;
      } else if (source.charAt(i) === '$' && source.charAt(i + 1) === '{') {
        hide(i, i + 2, FILLER);
        i = code(i + 2, true);
        hide(i, i + 1, FILLER);
        i++;
      } else {
        hide(i, i + 1, FILLER);
        i++;
      }
    }
    return i + 1;
  };
  code(0, false);
  return { text: chars.join(''), plain: plain.join(''), literals };
}

/** `Name: "scheme://…"` as a whole line, with a quoted or bare name. */
const GETTER_LINE = new RegExp(
  `^\\s*(?:["']${FILLER}+["']|[A-Za-z_$][\\w$]*)\\s*:\\s*(["'])${FILLER}+\\1\\s*,?\\s*$`
);

/**
 * The values of the properties of the map whose body starts at `open`: the
 * quoted text after each top-level colon, in masked text where braces in
 * strings and comments are not structure.
 */
function getterValues(
  text: string,
  open: number,
  literals: ReadonlyMap<number, string>,
  add: (specifier: string | undefined, offset: number) => void
): void {
  let depth = 1;
  let close = open;
  for (; close < text.length && depth > 0; close++) {
    if (text[close] === '{') depth++;
    else if (text[close] === '}') depth--;
  }
  let nesting = 0;
  let colon = -1;
  for (let at = open; at < close - 1; at++) {
    const char = text.charAt(at);
    if ('([{'.includes(char)) nesting++;
    else if (')]}'.includes(char)) nesting--;
    else if (char === ',' && nesting === 0) colon = -1;
    else if (char === ':' && nesting === 0 && colon === -1) {
      colon = at;
      const position = at + 1 + (/^\s*/.exec(text.slice(at + 1))?.[0].length ?? 0);
      const literal = literals.get(position);
      const after = text.slice(position + (literal?.length ?? 0) + 2, close);
      if (literal !== undefined && /^\s*[,}]/.test(after)) add(literal, position);
    }
  }
}

/** The specifiers of source that does not parse as a whole, found in its masked text. */
function textSpecifiers(
  source: string,
  add: (specifier: string | undefined, offset: number) => void
): void {
  const { text, literals } = maskJs(source);
  const quoted = `(["'])${FILLER}*\\1`;
  const patterns = [
    new RegExp(`\\bimport\\s+(?:[^'"]*?\\s+from\\s+)?${quoted}`, 'dg'),
    new RegExp(
      `\\bexport\\s*(?:\\*(?:\\s*as\\s+[\\w$]+)?|\\{[^{}'"]*\\})\\s*from\\s*${quoted}`,
      'dg'
    ),
    new RegExp(`\\bimport\\s*\\(\\s*${quoted}\\s*\\)`, 'dg'),
    new RegExp(`ChromeUtils\\.importESModule\\s*\\(\\s*${quoted}`, 'dg'),
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const open = match.indices?.[1]?.[0];
      if (open !== undefined) add(literals.get(open), match.index);
    }
  }
  for (const call of text.matchAll(/defineESModuleGetters\s*\([^{)]*\{/g)) {
    getterValues(text, call.index + call[0].length, literals, add);
  }
  let offset = 0;
  for (const line of text.split('\n')) {
    const match = GETTER_LINE.exec(line);
    const open = match === null ? undefined : line.indexOf(match[1] ?? '"', line.indexOf(':'));
    const value = open === undefined ? undefined : literals.get(offset + open);
    if (value !== undefined && GETTER_URL.test(value)) add(value, offset);
    offset += line.length + 1;
  }
}

/** The module specifiers of a program that parsed, read from its import, export and call nodes. */
function programSpecifiers(
  program: estree.Program,
  add: (specifier: string | undefined, offset: number) => void
): void {
  walkJs(program, (node) => {
    // Only imports and re-exports have a `source`.
    if ('source' in node) {
      if (isStringLiteral(node.source)) add(node.source.value, node.start);
    } else if (node.type === 'CallExpression') {
      const { callee } = node;
      const member =
        callee.type === 'MemberExpression' &&
        !callee.computed &&
        callee.property.type === 'Identifier'
          ? callee.property.name
          : callee.type === 'Identifier'
            ? callee.name
            : undefined;
      const first = node.arguments[0];
      if (member === 'importESModule' && callee.type === 'MemberExpression') {
        const object = callee.object;
        if (
          object.type === 'Identifier' &&
          object.name === 'ChromeUtils' &&
          isStringLiteral(first)
        ) {
          add(first.value, node.start);
        }
      } else if (member === 'defineESModuleGetters') {
        const map = node.arguments[1];
        if (map?.type === 'ObjectExpression') {
          for (const property of map.properties) {
            if (property.type === 'Property' && isStringLiteral(property.value)) {
              add(property.value.value, property.value.start);
            }
          }
        }
      }
    } else if (
      node.type === 'LabeledStatement' &&
      node.body.type === 'ExpressionStatement' &&
      isStringLiteral(node.body.expression) &&
      GETTER_URL.test(node.body.expression.value)
    ) {
      // `Name: "resource://…"` is a getter-map line when the lines around it are not there.
      add(node.body.expression.value, node.body.expression.start);
    }
    return undefined;
  });
}

/**
 * The module specifiers a source names: static, side-effect and dynamic
 * imports, re-exports, `ChromeUtils.importESModule`, the values of a
 * `defineESModuleGetters` map, and bare getter-property lines. A source
 * that parses as a program is read from its syntax tree, so import-looking
 * text in a string, template or comment is not a specifier and a quoted key
 * of a getter map is not a value. A fragment that does not parse (the lines
 * a change adds) is read as text with comments and string contents masked.
 *
 * @param source - Source text or a fragment of it
 * @param parsed - The source's program, when the caller has it
 */
export function importSpecifiers(source: string, parsed = parseEither(source)): Specifier[] {
  const found = new Map<string, Specifier>();
  const add = (specifier: string | undefined, offset: number): void => {
    if (specifier === undefined || specifier === '') return;
    const line = lineAt(source, offset);
    found.set(`${specifier}\0${line}`, { specifier, line });
  };
  if (parsed === undefined) textSpecifiers(source, add);
  else programSpecifiers(parsed.program, add);
  return [...found.values()];
}

/** An import, re-export or `import*` call in masked text, up to the quote that opens its specifier. */
const IMPORT_TEXT =
  /(?:\bimport\s*(?:\(\s*|[^'"();=]*?\bfrom\s*)?|\bexport\s*[^'"();=]*?\bfrom\s*|(?:ChromeUtils\.import(?:ESModule)?|Cu\.import)\s*\(\s*)["']/g;

const isRelative = (specifier: string): boolean => /^\.\.?\//.test(specifier);

function isChromeImport(node: estree.CallExpression): boolean {
  const callee = node.callee;
  if (callee.type !== 'MemberExpression' || callee.computed) return false;
  if (callee.object.type !== 'Identifier' || callee.property.type !== 'Identifier') return false;
  const [object, member] = [callee.object.name, callee.property.name];
  return (
    (object === 'Cu' && member === 'import') ||
    (object === 'ChromeUtils' && (member === 'import' || member === 'importESModule'))
  );
}

/**
 * The 1-based lines of relative specifiers (`./`, `../`) in imports,
 * re-exports, dynamic imports and `ChromeUtils.import*` / `Cu.import`
 * calls. Source acorn cannot parse is read as text, as in {@link importSpecifiers}.
 *
 * @param source - JavaScript source
 * @param parsed - The source's program, when the caller has it
 */
export function relativeImportLines(source: string, parsed = parseEither(source)): number[] {
  const offsets: number[] = [];
  if (parsed === undefined) {
    const { text, literals } = maskJs(source);
    for (const match of text.matchAll(IMPORT_TEXT)) {
      const open = match.index + match[0].length - 1;
      if (isRelative(literals.get(open) ?? '')) offsets.push(open);
    }
  } else {
    walkJs(parsed.program, (node) => {
      const sources =
        node.type === 'ImportDeclaration' ||
        node.type === 'ImportExpression' ||
        node.type === 'ExportNamedDeclaration' ||
        node.type === 'ExportAllDeclaration'
          ? [node.source]
          : node.type === 'CallExpression' && isChromeImport(node)
            ? [node.arguments[0] as estree.Node | undefined]
            : [];
      for (const candidate of sources) {
        if (isStringLiteral(candidate) && isRelative(candidate.value))
          offsets.push(candidate.start);
      }
    });
  }
  return [...new Set(offsets.map((offset) => lineAt(source, offset)))].sort((a, b) => a - b);
}
