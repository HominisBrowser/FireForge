// SPDX-License-Identifier: EUPL-1.2
/**
 * Content rules for owned JavaScript: import conventions, the marker on
 * upstream edits, JSDoc, the assertion floor of browser tests, and observer
 * topic naming.
 */
import type * as estree from 'estree';

import { markerComment } from '../../config/schema/sections.js';
import { giveTurn } from '../../kernel/turns.js';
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

function isAssertionCall(call: estree.CallExpression, isLocal: (name: string) => boolean): boolean {
  const callee = call.callee;
  if (callee.type === 'Identifier')
    return BARE_ASSERTIONS.has(callee.name) && !isLocal(callee.name);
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
 * `isnot` call (also `window.`-qualified) that no scope around it declares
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
  // The names each block or the program declares.
  const scopes = new Map<estree.Node | undefined, Set<string>>();
  walkJs(parsed.program, (node, ancestors) => {
    if (node.type !== 'FunctionDeclaration' && node.type !== 'VariableDeclarator') return undefined;
    // `export default function () {}` has no name. Names taken out of an object may be assertions: `const { ok } = Assert`.
    const id = node.id as estree.Pattern | null;
    if (id?.type !== 'Identifier') return undefined;
    const scope = ancestors.findLast(({ type }) => type === 'BlockStatement' || type === 'Program');
    scopes.set(scope, (scopes.get(scope) ?? new Set()).add(id.name));
    return undefined;
  });
  let found = false;
  walkJs(parsed.program, (node, ancestors) => {
    const isLocal = (name: string): boolean =>
      ancestors.some((ancestor) => scopes.get(ancestor)?.has(name) === true);
    if (found || (node.type === 'CallExpression' && isAssertionCall(node, isLocal))) found = true;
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

/** An escape that may spell a letter, a dot or a slash, in a string or a name. */
const ESCAPE = String.raw`\\[^nrtbfv"'\\]`;
/** Text in which alone each kind of fact can stand: what lacks it needs no walk of the tree. */
const MAY_HOLD = {
  installedImport: new RegExp(`["'](?:resource:|[resouc]{0,8}${ESCAPE})`),
  relativeImport: new RegExp(`["']\\.{0,2}(?:(?<=\\.)/|${ESCAPE})`),
  topic: /addObserver|removeObserver|notifyObservers|\\u/,
};

/** What the rules read from one JavaScript file. */
interface JsFacts {
  /** The module specifiers, or none in a file that names no `resource:` URL. */
  readonly specifiers: readonly Specifier[];
  readonly relativeImports: readonly number[];
  readonly topics: readonly ObserverTopic[];
  /** Whether a browser test asserts; true for any other file. */
  readonly asserts: boolean;
  /** Of a created system module; none for any other file. */
  readonly jsdoc: readonly JsDocProblem[];
  /** Of a created script, or undefined when it does not parse as one; none for any other file. */
  readonly scriptJsdoc: readonly JsDocProblem[] | undefined;
}

/** The facts of each file of a run. Syntax trees are not kept: over a fork they fill the memory. */
const factsByFile = new WeakMap<OwnedFile, JsFacts>();

/**
 * What the rules read from a file, from one parse of it. The event loop gets
 * its turns between files.
 *
 * @param context - The rule context
 * @param file - A JavaScript file with text content
 */
export async function jsFacts(context: RuleContext, file: OwnedFile): Promise<JsFacts> {
  const known = factsByFile.get(file);
  if (known !== undefined) return known;
  await giveTurn();
  const source = file.text ?? '';
  const parsed = parseEither(source);
  const facts: JsFacts = {
    specifiers: MAY_HOLD.installedImport.test(source) ? importSpecifiers(source, parsed) : [],
    relativeImports: MAY_HOLD.relativeImport.test(source)
      ? relativeImportLines(source, parsed)
      : [],
    topics: MAY_HOLD.topic.test(source)
      ? misnamedObserverTopics(source, context.config.binaryName.toLowerCase(), parsed)
      : [],
    asserts: !isBrowserTest(file.path) || hasAssertion(source, parsed),
    jsdoc:
      file.created && file.path.endsWith('.sys.mjs') ? moduleJsDocProblems(source, parsed) : [],
    scriptJsdoc:
      file.created && file.path.endsWith('.js') ? scriptJsDocProblems(source, parsed) : [],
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
      let lines = (await jsFacts(context, file)).relativeImports;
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

/** The drafts of a rule that judges each JavaScript file by its facts. */
async function draftsByFacts(
  context: RuleContext,
  judge: (facts: JsFacts) => readonly Omit<Draft, 'path' | 'group'>[]
): Promise<Draft[]> {
  const drafts: Draft[] = [];
  for (const file of jsFiles(context, () => true)) {
    for (const draft of judge(await jsFacts(context, file)))
      drafts.push({ path: file.path, group: file.group, ...draft });
  }
  return drafts;
}

function jsdocRule(id: 'jsdoc' | 'jsdoc-class-method', classMethods: boolean): Rule {
  return {
    id,
    severity: classMethods ? 'off' : 'error',
    check(context) {
      return draftsByFacts(context, ({ jsdoc }) =>
        jsdoc
          .filter((problem) => problem.classMethod === classMethods)
          .map(({ line, message }) => ({ line, message }))
      );
    },
  };
}

const chromeScriptJsDoc: Rule = {
  id: 'chrome-script-jsdoc',
  severity: 'off',
  check(context) {
    return draftsByFacts(
      context,
      ({ scriptJsdoc }) =>
        scriptJsdoc?.map(({ line, message }) => ({ line, message })) ?? [
          { message: 'The file did not parse as a script, so its JSDoc was not checked.' },
        ]
    );
  },
};

const testAssertion: Rule = {
  id: 'test-needs-assertion',
  severity: 'off',
  check(context) {
    const message =
      'The test makes no assertion (Assert.*, ok(), is(), isnot(), SimpleTest.isDeeply()). Add one that ' +
      'pins user-visible behaviour, or remove the test.';
    return draftsByFacts(context, ({ asserts }) => (asserts ? [] : [{ message }]));
  },
};

const observerTopics: Rule = {
  id: 'observer-topic-naming',
  severity: 'warning',
  check(context) {
    const name = context.config.binaryName.toLowerCase();
    return draftsByFacts(context, ({ topics }) =>
      topics.map(({ topic, line }) => ({
        line,
        message: `Observer topic "${topic}" should follow the "${name}-<noun>-<verb>" naming convention.`,
      }))
    );
  },
};

export const javascriptRules: readonly Rule[] = [
  relativeImport,
  modificationComment,
  jsdocRule('jsdoc', false),
  jsdocRule('jsdoc-class-method', true),
  chromeScriptJsDoc,
  testAssertion,
  observerTopics,
];
