// SPDX-License-Identifier: EUPL-1.2
/**
 * Which tests a change inside a function of a head selects: its callers,
 * direct and through other functions, and every test wherever the change
 * could reach one that does not write the function's name.
 */
import { describe, expect, it } from 'vitest';

import { git } from '../testing/git.js';
import { createSourceFixture } from '../testing/source.js';
import { useTempDir } from '../testing/temp.js';
import { affectedTests, describeReason } from './affected.js';
import { VERIFIED_REF } from './record.js';

const dir = useTempDir();

/** A head: one helper that is changed below, one that calls it, one on its own. */
const head = (helper = 'return 1;', rest = ''): string =>
  [
    '"use strict";',
    'const LIMIT = 5;',
    `function helper() { ${helper} }`,
    'async function caller() { return helper(); }',
    'function lonely() { return LIMIT; }',
    rest,
    '',
  ].join('\n');

const loading = (file: string, target = 'this'): string =>
  `Services.scriptloader.loadSubScript(getRootDirectory(gTestPath) + "${file}", ${target});\n`;

const task = (body: string): string => `add_task(async function check() { ${body} });\n`;

/** Files of one directory by name; null for one that is not there. */
type Files = Record<string, string | null>;

const MORE = 'function far() { return caller(); }\nfunction near() { return 2; }\n';

const FILES: Files = {
  'browser.toml': [
    '[DEFAULT]',
    'support-files = ["head.js", "head_more.js", "file_page.html"]',
    '["browser_direct.js"]',
    '["browser_through.js"]',
    '["browser_other.js"]',
    '["browser_far.js"]',
    '',
  ].join('\n'),
  'head.js': head(),
  'head_more.js': MORE,
  'browser_direct.js': task('helper();'),
  'browser_through.js': task('await caller();'),
  'browser_other.js': task('lonely();'),
  'browser_far.js': `${loading('head_more.js')}${task('await far();')}`,
  'file_page.html': '<p>a page</p>\n',
};

const ALL = ['direct', 'far', 'other', 'through'];

/** One directory of tests: what it holds over the usual files, and what of it changes. */
interface Case {
  before?: Files;
  after: Files;
}

/** The tests selected in each of several directories of one project, with their reasons. */
async function selected<Name extends string>(
  cases: Record<Name, Case>
): Promise<Record<Name, Record<string, string[]>>> {
  const f = await createSourceFixture(dir());
  const names = Object.keys(cases) as Name[];
  const at = (name: Name): string => `src/browser/case${names.indexOf(name)}`;
  const placed = (name: Name, files: Files): Record<string, string> =>
    Object.fromEntries(
      Object.entries(files).flatMap(([file, text]) =>
        text === null ? [] : [[`${at(name)}/${file}`, text]]
      )
    );
  for (const name of names) await f.write(placed(name, { ...FILES, ...cases[name].before }));
  await git(f.root, ['update-ref', VERIFIED_REF, await f.commit('the project')]);
  for (const name of names) await f.write(placed(name, cases[name].after));
  const { tests } = await affectedTests(await f.load());
  const of = (name: Name): [string, string[]][] =>
    tests
      .filter(({ path }) => `src/${path}`.startsWith(`${at(name)}/`))
      .map(({ path, reasons }) => [
        path.replace(/^.*\/(?:browser|test)_|\.js$/g, ''),
        reasons.map((reason) => describeReason(reason).replace(`${at(name)}/`, '')),
      ]);
  return Object.fromEntries(names.map((name) => [name, Object.fromEntries(of(name))])) as Record<
    Name,
    Record<string, string[]>
  >;
}

/** A directory in which only the body of `helper` changes. */
const helperChanges = (before: Files = {}, rest = ''): Case => ({
  before: { 'head.js': head(undefined, rest), ...before },
  after: { 'head.js': head('return 3;', rest) },
});

/** The same for every entry of a table. */
const each = <Value>(
  table: Record<string, Value>,
  make: (value: Value) => Case
): Record<string, Case> =>
  Object.fromEntries(Object.entries(table).map(([name, value]) => [name, make(value)]));

/** What every directory selected, by what `read` takes from it. */
const every = <Value>(
  found: Record<string, Record<string, string[]>>,
  read: (tests: Record<string, string[]>) => Value
): Record<string, Value> =>
  Object.fromEntries(Object.entries(found).map(([name, tests]) => [name, read(tests)]));

const same = <Value>(table: Record<string, unknown>, value: Value): Record<string, Value> =>
  Object.fromEntries(Object.keys(table).map((name) => [name, value]));

const BY_HELPER = ['loads head.js helper()'];
const WHOLE = ['loads head.js'];

describe('a change inside a function of a head', () => {
  it('selects its callers, direct, through a second helper and through another head', async () => {
    const { plain, added, late, renamed, both } = await selected({
      plain: helperChanges(),
      added: { after: { 'head.js': head(undefined, 'function lonelier() {}') } },
      late: {
        before: { 'browser_other.js': task('typeof late === "function" && late();') },
        after: { 'head.js': head(undefined, 'function late() {}') },
      },
      renamed: { after: { 'head.js': head().replace('function lonely', 'function alone') } },
      both: {
        before: { 'browser_direct.js': task('alone();') },
        after: { 'head.js': head().replace('function lonely', 'function alone') },
      },
    });
    expect(plain).toEqual({ direct: BY_HELPER, far: BY_HELPER, through: BY_HELPER });
    // A function added, removed or renamed counts under each of its names.
    expect(added).toEqual({});
    expect(late).toEqual({ other: ['loads head.js late()'] });
    expect(renamed).toEqual({ other: ['loads head.js lonely()'] });
    expect(both).toEqual({ direct: ['loads head.js alone()'], other: ['loads head.js lonely()'] });
  });

  it('selects nothing when only comments and layout differ', async () => {
    const reworded = head().replace('const LIMIT', '// a sentence\nconst  LIMIT');
    expect(await selected({ reworded: { after: { 'head.js': reworded } } })).toEqual({
      reworded: {},
    });
  });

  it('selects a test that names the function in any way', async () => {
    const ways = {
      'a property of the scope': 'this["helper"]();',
      'a property of the global': 'globalThis.helper();',
      'a property of the window': 'window["helper"]();',
      'a string': 'call("run helper now");',
      'a template': 'call(`helper(${1})`);',
      'a destructured name': 'const { helper: mine } = tools; mine();',
      'a function handed to a page': 'await SpecialPowers.spawn(browser, [], helper);',
      'the body of a content task': 'await SpecialPowers.spawn(browser, [], () => helper());',
      'a cleanup': 'registerCleanupFunction(helper);',
    };
    const found = await selected(
      each(ways, (body) => helperChanges({ 'browser_other.js': task(body) }))
    );
    expect(every(found, (tests) => tests['other'])).toEqual(same(ways, BY_HELPER));
  });

  it('selects a test whose page names the function, or loads the head itself', async () => {
    const page = (html: string): Case =>
      helperChanges({
        'browser_other.js': task('open("file_page.html");'),
        'file_page.html': html,
      });
    const found = await selected({
      names: page('<p onclick="opener.helper()">\n'),
      loads: page('<script src="head.js"></script>\n'),
      neither: page('<p>nothing</p>\n'),
    });
    expect(found.names['other']).toEqual(BY_HELPER);
    expect(found.loads['other']).toEqual(WHOLE);
    expect(found.neither['other']).toBeUndefined();
  });

  it('selects every test for a change outside the functions, or a head that does not parse', async () => {
    const broken = `${head()}function (\n`;
    const changes: Record<string, Case> = {
      'a constant': { after: { 'head.js': head().replace('LIMIT = 5', 'LIMIT = 6') } },
      'a new variable': { after: { 'head.js': head(undefined, 'let on = 1;') } },
      'a function no longer alone': { after: { 'head.js': `${head()}function helper() {}\n` } },
      'a directive': { after: { 'head.js': head().replace('"use strict";\n', '') } },
      'a syntax error': { after: { 'head.js': broken } },
      'a syntax error that went': { before: { 'head.js': broken }, after: { 'head.js': head() } },
    };
    expect(every(await selected(changes), (tests) => tests)).toEqual(
      same(changes, Object.fromEntries(ALL.map((test) => [test, WHOLE])))
    );
  });

  it('selects every test when the function runs or is passed on while the head loads', async () => {
    const uses = {
      'called at the top level': 'helper();',
      'called there through a second function': 'caller();',
      'called in a cleanup': 'registerCleanupFunction(() => helper());',
      'called in a setup': 'add_setup(async () => { await caller(); });',
      'put on an object': 'const tools = { helper };',
      'put on the scope under another name': 'var other = this.helper;',
      'called by a class': 'class Kit { run() { helper(); } }',
      'called by a variable that holds a function': 'const quick = () => helper();',
      'called by one the harness calls': 'function finish() { helper(); }',
      'called by one of the harness by its prefix': 'function do_it() { helper(); }',
      'called by one with the name of a global': 'function setTimeout() { helper(); }',
    };
    const found = await selected(each(uses, (rest) => helperChanges({}, rest)));
    expect(every(found, (tests) => tests)).toEqual(
      same(uses, Object.fromEntries(ALL.map((test) => [test, WHOLE])))
    );
  });

  const UNWRITTEN = {
    'its scope by a computed name': 'this["hel" + "per"]();',
    'the global by a computed name': 'globalThis[name]();',
    'its scope by a computed name, in a function within a method':
      'const kit = { run(name) { function inner() { this[name](); } inner(); } };',
    'a window by a computed name': 'window[name]();',
    'the global behind itself by a computed name': 'globalThis.globalThis[name]();',
    'the global behind a window, handed on': 'run(window["globalThis"]);',
    'the window behind the global by a computed name': 'globalThis.window[name]();',
    'what only a module may say, so that it does not load':
      'function where() { return import.meta.url; }',
    'its scope under another name': 'const scope = this;',
    'its scope in a call': 'Kit.init(this);',
    'its scope in a function of its own': 'function reach(scope) { scope[name](); } reach(this);',
    eval: 'eval(text);',
    'a function made from text': 'new Function(text)();',
    'a loader it keeps': 'const bring = Services.scriptloader.loadSubScript;',
    'a script it loads by the name of a variable': 'load(path);',
    'a script loaded into an object': loading('head_more.js', 'tools'),
    'a script loaded without a target':
      'Services.scriptloader.loadSubScript("chrome://mochitests/content/browser/browser/x/y.js");',
    'a script that is not held here':
      'Services.scriptloader.loadSubScript("chrome://mochikit/content/y.js", this);',
    'the text of the head': 'fetch(root + "head.js");',
  };

  it('selects a test that could use the function unwritten, and no other for it', async () => {
    const found = await selected(
      each(UNWRITTEN, (code) => helperChanges({ 'browser_other.js': `${code}\n` }))
    );
    expect(every(found, (tests) => tests)).toEqual(
      same(UNWRITTEN, { direct: BY_HELPER, far: BY_HELPER, other: WHOLE, through: BY_HELPER })
    );
  });

  it('selects every test when a head could use the function unwritten', async () => {
    const found = await selected(each(UNWRITTEN, (code) => helperChanges({}, code)));
    expect(every(found, (tests) => tests)).toEqual(
      same(UNWRITTEN, Object.fromEntries(ALL.map((test) => [test, WHOLE])))
    );
  });

  it('selects a test that loads another head with a function of the same name', async () => {
    const { shadow } = await selected({
      shadow: helperChanges({ 'head_more.js': `${MORE}function helper() {}\n` }),
    });
    expect(shadow).toEqual({ direct: BY_HELPER, far: WHOLE, through: BY_HELPER });
  });

  it('follows a head that a function loads into the scope it is handed', async () => {
    const rest = `function bring(scope) { ${loading('head_more.js', 'scope').trim()} }`;
    const bring = (code: string, by = rest): Case =>
      helperChanges({ 'browser_other.js': `${code}\n` }, by);
    const found = await selected({
      near: bring('bring(this); near();'),
      far: bring('bring(this); far();'),
      object: bring('bring({});'),
      alias: bring('const again = bring; again(this);'),
      spread: bring('bring(...[this]);'),
      reads: bring('bring(this);', rest.replace('{ ', '{ scope[name](); ')),
      shadowed: bring('bring(this);', rest.replace('{ ', '{ call(scope => scope); ')),
    });
    expect(every(found, (tests) => tests['other'])).toEqual({
      near: undefined,
      far: BY_HELPER,
      object: WHOLE,
      alias: WHOLE,
      spread: WHOLE,
      reads: WHOLE,
      shadowed: WHOLE,
    });
  });

  it('follows a head loaded into an object that is written out and used by written names', async () => {
    const into = (object: string, use: string): Case =>
      helperChanges({
        'browser_other.js': `const kit = ${object};\n${loading('head_more.js', 'kit')}${use}\n`,
      });
    const found = await selected({
      near: into('{ caller }', 'kit.near();'),
      far: into('{ window }', 'kit.far();'),
      computed: into('{}', 'kit[name]();'),
      passed: into('{}', 'run(kit);'),
      called: into('makeKit()', 'kit.near();'),
      own: into('{ run() { this[name](); } }', 'kit.near();'),
    });
    expect(every(found, (tests) => tests['other'])).toEqual({
      near: BY_HELPER,
      far: BY_HELPER,
      computed: WHOLE,
      passed: WHOLE,
      called: WHOLE,
      own: WHOLE,
    });
    const { apart } = await selected({ apart: into('{}', 'kit.near();') });
    expect(apart['other']).toBeUndefined();
  });

  it('counts an object one head loads into for every script that uses it by a computed name', async () => {
    const kit = `const kit = {};\n${loading('head_more.js', 'kit')}`;
    const nearChanges = (use: string): Case => ({
      before: { 'head.js': head(undefined, kit), 'browser_other.js': `${use}\n` },
      after: { 'head_more.js': MORE.replace('return 2;', 'return 3;') },
    });
    const found = await selected({
      written: nearChanges('kit.near();'),
      computed: nearChanges('kit["ne" + "ar"]();'),
      behind: nearChanges('globalThis.kit["ne" + "ar"]();'),
      passed: nearChanges('run(kit);'),
      unused: nearChanges('lonely();'),
    });
    // An object inside a function is no other script's.
    const own = `function bring() { const kit = {}; ${loading('head_more.js', 'kit').trim()} }`;
    const { local } = await selected({
      local: {
        before: { 'head.js': head(undefined, own), 'browser_other.js': 'run(kit);\n' },
        after: { 'head_more.js': MORE.replace('return 2;', 'return 3;') },
      },
    });
    expect(local['other']).toBeUndefined();
    expect(every(found, (tests) => tests['other'])).toEqual({
      written: ['loads head_more.js near()'],
      computed: ['loads head_more.js'],
      behind: ['loads head_more.js'],
      passed: ['loads head_more.js'],
      unused: undefined,
    });
  });

  it('counts the head whole where none is held beside the test: Firefox may bring one', async () => {
    const test = { 'browser_other.js': `${loading('head_more.js')}${task('lonely();')}` };
    const change = (beside: string | null): Case => ({
      before: { ...test, 'head.js': beside, 'head_more.js': head() },
      after: { 'head_more.js': head('return 3;') },
    });
    const { held, missing } = await selected({ held: change(''), missing: change(null) });
    expect(held['other']).toBeUndefined();
    expect(missing['other']).toEqual(['loads head_more.js']);
  });

  it('follows the head of an xpcshell test, which shares its scope with the harness', async () => {
    const unit = {
      'xpcshell.toml': '[DEFAULT]\nhead = "head.js"\n["test_one.js"]\n["test_two.js"]\n',
      'test_one.js': 'add_task(() => caller());\n',
      'test_two.js': 'add_task(() => lonely());\n',
    };
    const { plain, named } = await selected({
      plain: helperChanges(unit),
      named: helperChanges(unit, 'function run_next_test() { helper(); }'),
    });
    expect(plain['one']).toEqual(BY_HELPER);
    expect(plain['two']).toBeUndefined();
    expect(named['two']).toEqual(WHOLE);
  });
});
