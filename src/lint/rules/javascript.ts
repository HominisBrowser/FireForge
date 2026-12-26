// SPDX-License-Identifier: EUPL-1.2
/**
 * Content rules for owned JavaScript: import conventions, the marker on
 * upstream edits, JSDoc, the assertion floor of browser tests, and observer
 * topic naming.
 */
import type * as estree from 'estree';

import { markerComment } from '../../config/schema/sections.js';
import {
  blankJsComments,
  importSpecifiers,
  isStringLiteral,
  lineAt,
  parseEither,
  relativeImportLines,
  type Specifier,
  walkJs,
} from '../../syntax/js.js';
import type { OwnedFile } from '../input.js';
import {
  basename,
  type Draft,
  isJsFile,
  isUnderTests,
  type Rule,
  type RuleContext,
} from '../rule.js';
import { type JsDocProblem, moduleJsDocProblems, scriptJsDocProblems } from './jsdoc.js';

function jsFiles(context: RuleContext, accept: (file: OwnedFile) => boolean): OwnedFile[] {
  return context.owned
    .all()
    .filter((file) => file.text !== undefined && isJsFile(file.path) && accept(file));
}

function text(file: OwnedFile): string {
  return file.text ?? '';
}

/** What the scope of a browser test (testing/mochitest/browser-test.js) defines bare. */
const BARE_ASSERTIONS: ReadonlySet<string> = new Set(['ok', 'is', 'isnot']);
const NAMESPACED_ASSERTIONS: ReadonlySet<string> = new Set([
  ...BARE_ASSERTIONS,
  'isDeeply',
  'equal',
  'notEqual',
  'deepEqual',
  'notDeepEqual',
  'strictEqual',
  'notStrictEqual',
  'greater',
  'greaterOrEqual',
  'less',
  'lessOrEqual',
  'stringMatches',
  'stringContains',
  'throws',
  'rejects',
  'todo',
  'todo_is',
  'todo_isnot',
]);
const TEXTUAL_ASSERTION = new RegExp(
  `(?<![\\w.#$-])(?:(?:Assert|SimpleTest)\\??\\.(?:${[...NAMESPACED_ASSERTIONS].join('|')})\\s*\\(|(?:window\\??\\.)?(?:${[...BARE_ASSERTIONS].join('|')})\\s*\\()`
);

function isAssertionCall(call: estree.CallExpression, local: ReadonlySet<string>): boolean {
  const callee = call.callee;
  if (callee.type === 'Identifier')
    return BARE_ASSERTIONS.has(callee.name) && !local.has(callee.name);
  if (callee.type !== 'MemberExpression' || callee.computed) return false;
  if (callee.property.type !== 'Identifier' || callee.object.type !== 'Identifier') return false;
  const member = callee.property.name;
  if (callee.object.name === 'window') return BARE_ASSERTIONS.has(member);
  return (
    (callee.object.name === 'Assert' || callee.object.name === 'SimpleTest') &&
    NAMESPACED_ASSERTIONS.has(member)
  );
}

/**
 * Whether a browser test makes at least one assertion: a bare `ok`, `is` or
 * `isnot` call (also `window.`-qualified) that the file does not declare
 * itself, or an `Assert.*` / `SimpleTest.*` assertion. Optional chaining
 * changes nothing, and a call of the same name on any other object is none.
 * Strings and comments that spell a call do not count. Source acorn cannot
 * parse is matched as text at a call boundary.
 *
 * @param source - The test source
 * @param parsed - The source's program, when the caller has it
 */
export function hasAssertion(source: string, parsed = parseEither(source)): boolean {
  if (parsed === undefined) return TEXTUAL_ASSERTION.test(blankJsComments(source));
  const local = new Set<string>();
  walkJs(parsed.program, (node) => {
    if (node.type === 'FunctionDeclaration') local.add(node.id.name);
    // Not the names taken out of an object: the `ok` of a response in one function is none of another's.
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier')
      local.add(node.id.name);
  });
  let found = false;
  walkJs(parsed.program, (node) => {
    if (found || (node.type === 'CallExpression' && isAssertionCall(node, local))) found = true;
    return !found;
  });
  return found;
}

function isBrowserTest(path: string): boolean {
  return path.endsWith('.js') && isUnderTests(path) && basename(path).startsWith('browser_');
}

const OBSERVER_METHODS: ReadonlySet<string> = new Set([
  'addObserver',
  'removeObserver',
  'notifyObservers',
]);
const OBSERVER_CALL_TEXT =
  /\b(?:addObserver|removeObserver|notifyObservers)\s*\([^,()]*,\s*(["'`])([^"'`$\\]*)\1/g;

/** An observer topic a source names, and the 1-based line of the call. */
interface ObserverTopic {
  readonly topic: string;
  readonly line: number;
}

/** The topic argument of an observer-service call, when it is a plain string. */
function observerTopic(node: estree.Node): string | undefined {
  if (node.type !== 'CallExpression') return undefined;
  const callee = node.callee;
  const method =
    callee.type === 'Identifier'
      ? callee.name
      : callee.type === 'MemberExpression' && callee.property.type === 'Identifier'
        ? callee.property.name
        : undefined;
  if (method === undefined || !OBSERVER_METHODS.has(method)) return undefined;
  const topic = node.arguments[1];
  if (isStringLiteral(topic)) return topic.value;
  if (topic?.type === 'TemplateLiteral' && topic.expressions.length === 0) {
    return topic.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

/**
 * Observer topics a source names that carry the binary name but are not
 * `<name>-<noun>-<verb>` throughout (a noun or verb may hyphenate): the second argument of `addObserver`,
 * `removeObserver` and `notifyObservers`, when a plain string. Source acorn
 * cannot parse is matched as comment-blanked text.
 *
 * @param source - JavaScript source
 * @param binaryName - The project's binary name, lower case
 * @param parsed - The source's program, when the caller has it
 */
export function misnamedObserverTopics(
  source: string,
  binaryName: string,
  parsed = parseEither(source)
): ObserverTopic[] {
  const calls: { topic: string; offset: number }[] = [];
  if (parsed === undefined) {
    for (const match of blankJsComments(source).matchAll(OBSERVER_CALL_TEXT)) {
      calls.push({ topic: match[2] ?? '', offset: match.index });
    }
  } else {
    walkJs(parsed.program, (node) => {
      const topic = observerTopic(node);
      if (topic !== undefined) calls.push({ topic, offset: node.start });
    });
  }
  return calls
    .filter(
      ({ topic }) =>
        topic.toLowerCase().includes(binaryName) &&
        !(
          topic.startsWith(`${binaryName}-`) &&
          /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(topic.slice(binaryName.length + 1))
        )
    )
    .map(({ topic, offset }) => ({ topic, line: lineAt(source, offset) }));
}

/** What the rules read from one JavaScript file. */
interface JsFacts {
  readonly specifiers: readonly Specifier[];
  readonly relativeImports: readonly number[];
  readonly topics: readonly ObserverTopic[];
  /** Whether a browser test asserts; true for any other file. */
  readonly asserts: boolean;
  /** Of a created system module; none for any other file. */
  readonly jsdoc: readonly JsDocProblem[];
}

/** The facts of each file of a run. Syntax trees are not kept: over a fork they fill the memory. */
const factsByFile = new WeakMap<OwnedFile, JsFacts>();

/**
 * What the rules read from a file, from one parse of it.
 *
 * @param context - The rule context
 * @param file - A JavaScript file with text content
 */
export function jsFacts(context: RuleContext, file: OwnedFile): JsFacts {
  const known = factsByFile.get(file);
  if (known !== undefined) return known;
  const source = text(file);
  const parsed = parseEither(source);
  const facts: JsFacts = {
    specifiers: importSpecifiers(source, parsed),
    relativeImports: relativeImportLines(source, parsed),
    topics: misnamedObserverTopics(source, context.config.binaryName.toLowerCase(), parsed),
    asserts: !isBrowserTest(file.path) || hasAssertion(source, parsed),
    jsdoc:
      file.created && file.path.endsWith('.sys.mjs') ? moduleJsDocProblems(source, parsed) : [],
  };
  factsByFile.set(file, facts);
  return facts;
}

const relativeImport: Rule = {
  id: 'relative-import',
  severity: 'error',
  async check(context) {
    const drafts: Draft[] = [];
    const binary = context.config.binaryName;
    for (const file of jsFiles(context, (candidate) => !context.component(candidate.path))) {
      let lines = jsFacts(context, file).relativeImports;
      if (!file.created) {
        const added = new Set((await context.owned.added(file.change)).map((entry) => entry.line));
        lines = lines.filter((line) => added.has(line));
      }
      const [line] = lines;
      if (line === undefined) continue;
      drafts.push({
        path: file.path,
        line,
        group: file.group,
        message: `Relative imports are not allowed. Use "resource:///modules/${binary}/" for modules or "chrome://browser/content/" for subscripts.`,
      });
    }
    return drafts;
  },
};

const modificationComment: Rule = {
  id: 'missing-modification-comment',
  severity: 'warning',
  async check(context) {
    const marker = `// ${markerComment(context.config).toUpperCase()}:`;
    const drafts: Draft[] = [];
    for (const file of jsFiles(context, (candidate) => !candidate.created)) {
      const added = await context.owned.added(file.change);
      if (added.length === 0) continue;
      if (added.some((entry) => entry.text.toUpperCase().includes(marker))) continue;
      drafts.push({
        path: file.path,
        group: file.group,
        message: `This upstream file's changes carry no "${marker}" comment marking them.`,
      });
    }
    return drafts;
  },
};

function jsdocRule(id: 'jsdoc' | 'jsdoc-class-method', classMethods: boolean): Rule {
  return {
    id,
    severity: classMethods ? 'off' : 'error',
    check(context) {
      return jsFiles(context, () => true).flatMap((file) =>
        jsFacts(context, file)
          .jsdoc.filter((problem) => problem.classMethod === classMethods)
          .map((problem) => ({
            path: file.path,
            line: problem.line,
            group: file.group,
            message: problem.message,
          }))
      );
    },
  };
}

const chromeScriptJsDoc: Rule = {
  id: 'chrome-script-jsdoc',
  severity: 'off',
  check(context) {
    return jsFiles(
      context,
      (file) => file.created && file.path.endsWith('.js') && !file.path.endsWith('.sys.mjs')
    ).flatMap((file): Draft[] => {
      const problems = scriptJsDocProblems(text(file));
      if (problems === undefined) {
        return [
          {
            path: file.path,
            group: file.group,
            severity: 'notice',
            message: 'The file did not parse as a script, so its JSDoc was not checked.',
          },
        ];
      }
      return problems.map((problem) => ({
        path: file.path,
        line: problem.line,
        group: file.group,
        message: problem.message,
      }));
    });
  },
};

const testAssertion: Rule = {
  id: 'test-needs-assertion',
  severity: 'off',
  check(context) {
    return jsFiles(context, () => true)
      .filter((file) => !jsFacts(context, file).asserts)
      .map((file) => ({
        path: file.path,
        group: file.group,
        message:
          'The test makes no assertion (Assert.*, ok(), is(), isnot(), SimpleTest.isDeeply()). Add one that ' +
          'pins user-visible behaviour, or remove the test.',
      }));
  },
};

const observerTopics: Rule = {
  id: 'observer-topic-naming',
  severity: 'warning',
  check(context) {
    const name = context.config.binaryName.toLowerCase();
    return jsFiles(context, () => true).flatMap((file) =>
      jsFacts(context, file).topics.map(({ topic, line }) => ({
        path: file.path,
        line,
        group: file.group,
        message: `Observer topic "${topic}" should follow the "${name}-<noun>-<verb>" naming convention.`,
      }))
    );
  },
};

/** The JavaScript content rules. */
export const javascriptRules: readonly Rule[] = [
  relativeImport,
  modificationComment,
  jsdocRule('jsdoc', false),
  jsdocRule('jsdoc-class-method', true),
  chromeScriptJsDoc,
  testAssertion,
  observerTopics,
];
