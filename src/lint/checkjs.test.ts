// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { listDir } from '../kernel/fs.js';
import { configureLog } from '../kernel/log.js';
import type { ChangeSet } from '../project/changes.js';
import type { TextStep } from '../testing/changes.js';
import { engineFiles, textChangeSet } from '../testing/changes.js';
import { testConfig } from '../testing/config.js';
import { lintSteps } from '../testing/lint.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { moduleMatcher, pathsCandidates } from './checkjs.js';
import type { Finding } from './rule.js';
import { checkOwnedTypes } from './run.js';

const dir = useTempDir();

type Config = Record<string, unknown>;

const checkJs = (extra: Config = {}): Config => ({
  patchLint: { checkJs: true, ...extra },
});
const strict = (extra: Config = {}): Config => checkJs({ checkJsStrict: true, ...extra });

async function typeFindings(
  steps: TextStep[],
  config: Record<string, unknown>,
  engine: Record<string, string> = {}
): Promise<[string, number, string, string][]> {
  const findings = await lintSteps(['checkjs-type-error'], steps, {
    config,
    engine,
    projectRoot: dir(),
  });
  return findings.map((f) => [
    f.path ?? '',
    f.line ?? 0,
    f.severity,
    f.message.replace(/ \(undefined identifier.*$/, ''),
  ]);
}

describe('moduleMatcher and pathsCandidates', () => {
  it('resolves a URL by unique basename, .mjs finding .sys.mjs, and nothing ambiguous or relative', () => {
    const match = moduleMatcher(['a/Foo.sys.mjs', 'b/Bar.mjs', 'c/Dup.mjs', 'd/Dup.mjs']);
    expect(match('resource:///modules/Foo.sys.mjs')).toBe('a/Foo.sys.mjs');
    expect(match('chrome://global/content/Foo.mjs?x=1')).toBe('a/Foo.sys.mjs');
    expect(match('chrome://x/content/Bar.mjs')).toBe('b/Bar.mjs');
    expect(match('chrome://x/content/Dup.mjs')).toBeUndefined();
    expect(match('./Bar.mjs')).toBeUndefined();
  });

  it('substitutes the one wildcard of a target, and matches exact patterns', () => {
    const paths = {
      'resource:///modules/x/*': ['browser/x/*', './other/*'],
      'chrome://a/content/b.mjs': ['a/b.mjs'],
    };
    expect(pathsCandidates(paths, 'resource:///modules/x/Y.sys.mjs')).toEqual([
      'browser/x/Y.sys.mjs',
      'other/Y.sys.mjs',
    ]);
    expect(pathsCandidates(paths, 'chrome://a/content/b.mjs')).toEqual(['a/b.mjs']);
    expect(pathsCandidates(paths, 'chrome://a/content/c.mjs')).toEqual([]);
  });
});

describe('checkJs over created modules', () => {
  it('reports type errors with their line, and nothing when checkJs is off', async () => {
    const steps = [
      { path: 'browser/A.sys.mjs', after: '/** @type {number} */\nexport const n = "text";\n' },
    ];
    expect(await typeFindings(steps, checkJs())).toEqual([
      [
        'browser/A.sys.mjs',
        2,
        'error',
        "TS2322: Type 'string' is not assignable to type 'number'.",
      ],
    ]);
    expect(await typeFindings(steps, {})).toEqual([]);
  });

  it('reports undefined identifiers at the configured severity', async () => {
    const steps = [{ path: 'browser/A.sys.mjs', after: 'export const v = missingName;\n' }];
    expect((await typeFindings(steps, checkJs())).map((f) => f[2])).toEqual(['warning']);
    expect(
      (await typeFindings(steps, checkJs({ undefinedIdentifiers: 'error' }))).map((f) => f[2])
    ).toEqual(['error']);
    expect(await typeFindings(steps, checkJs({ undefinedIdentifiers: 'off' }))).toEqual([]);
  });

  it('knows the Firefox globals, types Cu closed, and leaves unresolved URL imports any', async () => {
    const source = [
      'import { Thing } from "resource:///modules/Upstream.sys.mjs";',
      'const lazy = {};',
      'ChromeUtils.defineESModuleGetters(lazy, { X: "resource://gre/modules/X.sys.mjs" }, { global: "current" });',
      'ChromeUtils.idleDispatch(() => ChromeUtils.addProfilerMarker("x", ChromeUtils.now(), "text"));',
      'ChromeUtils.registerProcessActor("P", {});',
      'export const a = Services.prefs.getBoolPref("x") && new Thing() && new Localization(["a.ftl"], true);',
      'export const b = Cu.now();',
      'export const c = ChromeUtils.import("resource://gre/modules/X.sys.mjs");',
      'ChromeUtils.defineModuleGetter(lazy, "X", "resource://gre/modules/X.sys.mjs");',
    ].join('\n');
    const findings = await typeFindings([{ path: 'browser/A.sys.mjs', after: source }], strict());
    expect(findings.map((f) => f[3])).toEqual([
      "TS2339: Property 'now' does not exist on type 'CuShim'.",
      "TS2339: Property 'import' does not exist on type 'ChromeUtilsShim'.",
      "TS2551: Property 'defineModuleGetter' does not exist on type 'ChromeUtilsShim'. Did you mean 'defineESModuleGetters'?",
    ]);
  });

  it('flags implicit any only under strict, noting an unresolved URL import', async () => {
    const source =
      'import { list } from "resource:///modules/Up.sys.mjs";\nexport function f(x) { return list.map((y) => y); }\n';
    const steps = [{ path: 'browser/A.sys.mjs', after: source }];
    expect(await typeFindings(steps, checkJs())).toEqual([]);
    const findings = await typeFindings(steps, strict());
    expect(findings.map((f) => f[3].slice(0, 6))).toEqual(['TS7006', 'TS7006']);
    expect(findings[0]?.[3]).toContain(
      'resource:///modules/Up.sys.mjs resolves to no owned module here'
    );
  });

  it('resolves imports between created modules, so types and missing exports flow', async () => {
    const steps = [
      {
        path: 'browser/modules/Lib.sys.mjs',
        after:
          '/**\n * @template T\n * @param {T} v\n * @returns {T}\n */\nexport function id(v) { return v; }\n',
      },
      {
        path: 'browser/A.sys.mjs',
        after: [
          'import { id, gone } from "resource:///modules/Lib.sys.mjs";',
          '/** @type {string} */',
          'export const s = id(1);',
        ].join('\n'),
      },
    ];
    const findings = await typeFindings(steps, strict());
    expect(findings.map((f) => [f[1], f[3].slice(0, 6)])).toEqual([
      [1, 'TS2305'],
      [3, 'TS2322'],
    ]);
  });

  it('types an import with attributes as one without them', async () => {
    const steps = [
      { path: 'browser/Lib.sys.mjs', after: 'export const n = 1;\n' },
      {
        path: 'browser/A.sys.mjs',
        after: [
          'import { n } from "resource:///modules/Lib.sys.mjs" with { global: "current" };',
          'import gone from "chrome://x/content/gone.json" with { type: "json" };',
          'export const v = [n.nope, gone.anything];',
        ].join('\n'),
      },
    ];
    expect((await typeFindings(steps, strict())).map((f) => [f[1], f[3].slice(0, 6)])).toEqual([
      [3, 'TS2339'],
    ]);
  });

  it('honours the project shim, inlining its references, and refuses a missing one', async () => {
    await writeTree(dir(), {
      'types/extra.d.ts':
        '/// <reference path="./more.d.ts" />\ninterface ChromeUtilsShim { newApi(): number; }\n',
      'types/more.d.ts': 'declare var gMine: { ready: boolean };\n',
    });
    const steps = [
      {
        path: 'browser/A.sys.mjs',
        after: 'export const a = ChromeUtils.newApi() + (gMine.ready ? 1 : 0);\n',
      },
    ];
    expect(await typeFindings(steps, strict({ checkJsExtraShim: 'types/extra.d.ts' }))).toEqual([]);
    await expect(
      typeFindings(steps, strict({ checkJsExtraShim: 'types/gone.d.ts' }))
    ).rejects.toThrow('The TypeScript shim types/gone.d.ts does not exist.');
  });

  it('refuses a shim whose nested reference names no file, naming the chain', async () => {
    await writeTree(dir(), {
      'types/extra.d.ts': '/// <reference path="./mid.d.ts" />\n',
      'types/mid.d.ts': '/// <reference path="./deep/gone.d.ts" />\n',
    });
    const steps = [{ path: 'browser/A.sys.mjs', after: 'export const a = 1;\n' }];
    await expect(
      typeFindings(steps, strict({ checkJsExtraShim: 'types/extra.d.ts' }))
    ).rejects.toMatchObject({
      code: 'typescript-shim-missing',
      message:
        'The TypeScript shim file types/deep/gone.d.ts does not exist (referenced as "./deep/gone.d.ts" ' +
        'by types/extra.d.ts -> types/mid.d.ts).',
    });
  });

  it('types Lit only under litTypes', async () => {
    const source = [
      'import { MozLitElement } from "chrome://global/content/lit-utils.mjs";',
      '/** A widget. */',
      'export class W extends MozLitElement {',
      '  /** Updates. */',
      '  static properties = { ariaLabel: { type: String, mapped: true } };',
      '  go() { this.requestUpdatee(); }',
      '}',
    ].join('\n');
    const steps = [{ path: 'toolkit/W.sys.mjs', after: source }];
    expect(await typeFindings(steps, strict())).toEqual([]);
    expect(
      (await typeFindings(steps, strict({ litTypes: true }))).map((f) => f[3].slice(0, 6))
    ).toEqual(['TS2551']);
  });

  it('reads the targets of a reviewed paths mapping from the engine', async () => {
    const options = { paths: { 'resource://gre/modules/*': ['toolkit/modules/*'] } };
    const steps = [
      {
        path: 'browser/A.sys.mjs',
        after:
          'import { up } from "resource://gre/modules/Up.sys.mjs";\n/** @type {string} */\nexport const s = up;\n',
      },
    ];
    const engine = {
      'toolkit/modules/Up.sys.mjs': '/** @type {number} */\nexport const up = 1;\n',
    };
    const findings = await typeFindings(steps, strict({ checkJsCompilerOptions: options }), engine);
    expect(findings.map((f) => f[3].slice(0, 6))).toEqual(['TS2322']);
  });

  it('follows re-exports and @import tags to the targets of a paths mapping', async () => {
    const options = { paths: { 'resource://gre/modules/*': ['toolkit/modules/*'] } };
    const steps = [
      {
        path: 'browser/A.sys.mjs',
        after: [
          'import { deep } from "resource://gre/modules/Up.sys.mjs";',
          '/**',
          ' * @import { Side }',
          ' *   from "resource://gre/modules/Side.sys.mjs"',
          ' */',
          '/** @type {string} */',
          'export const s = deep;',
          '/** @type {Side} */',
          'export const t = 1;',
        ].join('\n'),
      },
    ];
    const engine = {
      'toolkit/modules/Up.sys.mjs': 'export * from "resource://gre/modules/Deep.sys.mjs";\n',
      'toolkit/modules/Deep.sys.mjs': 'export const deep = 1;\n',
      'toolkit/modules/Side.sys.mjs': '/** @typedef {string} Side */\nexport {};\n',
    };
    const findings = await typeFindings(steps, strict({ checkJsCompilerOptions: options }), engine);
    expect(findings.map((f) => [f[1], f[3].slice(0, 6)])).toEqual([
      [7, 'TS2322'],
      [9, 'TS2322'],
    ]);
  });
});

describe('module resolution precedence', () => {
  it('fails on a mapped specifier that an escape hides, instead of typing it as any', async () => {
    const config = strict({
      checkJsCompilerOptions: { paths: { 'resource://gre/modules/*': ['toolkit/modules/*'] } },
    });
    const engine = { 'toolkit/modules/Up.sys.mjs': 'export const up = 1;\n' };
    const escaped = 'import { up } from "resource://gre/modules/U\\x70.sys.mjs";\nup.gone;\n';
    const steps = [{ path: 'browser/A.sys.mjs', after: escaped }];
    const findings = await typeFindings(steps, config, engine);
    expect(findings.map((f) => [f[0], f[2]])).toEqual([['browser/A.sys.mjs', 'error']]);
    expect(findings[0]?.[3]).toContain(
      '"resource://gre/modules/Up.sys.mjs" is written with an escape'
    );
  });

  it('maps the imports of the shim as those of the files', async () => {
    await writeTree(dir(), {
      'shim.d.ts': 'declare var gUp: import("resource://gre/modules/Up.sys.mjs").Up;\n',
    });
    const config = strict({
      checkJsExtraShim: 'shim.d.ts',
      checkJsCompilerOptions: { paths: { 'resource://gre/modules/*': ['toolkit/modules/*'] } },
    });
    const engine = { 'toolkit/modules/Up.sys.mjs': 'export class Up { width = 1; }\n' };
    const steps = [{ path: 'browser/A.sys.mjs', after: 'export const w = gUp.widht;\n' }];
    expect((await typeFindings(steps, config, engine)).map((f) => f[3].slice(0, 6))).toEqual([
      'TS2551',
    ]);
  });

  it('lets an explicit paths mapping win over a basename match of a created module', async () => {
    const options = { paths: { 'resource://gre/modules/*': ['toolkit/modules/*'] } };
    const steps = [
      { path: 'browser/Up.sys.mjs', after: '/** @type {number} */\nexport const up = 1;\n' },
      {
        path: 'browser/B.sys.mjs',
        after:
          'import { up } from "resource://gre/modules/Up.sys.mjs";\n/** @type {number} */\nexport const n = up;\n',
      },
    ];
    const engine = {
      'toolkit/modules/Up.sys.mjs': '/** @type {string} */\nexport const up = "x";\n',
    };
    const findings = await typeFindings(steps, strict({ checkJsCompilerOptions: options }), engine);
    expect(findings.map((f) => [f[0], f[3].slice(0, 6)])).toEqual([
      ['browser/B.sys.mjs', 'TS2322'],
    ]);
    const noMapping = await typeFindings(steps, strict(), engine);
    expect(noMapping).toEqual([]);
  });
});

describe('checkJs over created test scripts', () => {
  it('checks each test with its directory heads and the harness globals', async () => {
    const steps = [
      {
        path: 'browser/tests/head.js',
        after: '/** @returns {number} */\nfunction helper() { return 1; }\n',
      },
      {
        path: 'browser/tests/browser_a.js',
        after:
          'add_task(async () => {\n  /** @type {string} */\n  const s = helper();\n  ok(s);\n});\n',
      },
      {
        path: 'browser/tests/browser_b.js',
        after: 'add_task(async () => { is(helper(), 1); });\n',
      },
      {
        // xpcshell's properties form, beside the browser form and its .skip().
        path: 'browser/tests/test_c.js',
        after:
          'add_setup({ pref_set: [["a.b", true]] }, async () => {});\n' +
          'add_task({ skip_if: () => false }, async () => {});\n' +
          'add_task(async () => {}).skip();\n' +
          'add_task({ skip_if: 1 }, async () => {});\n',
      },
    ];
    const findings = await typeFindings(steps, checkJs({ checkJsTestFiles: true }));
    expect(findings.map((f) => [f[0], f[1], f[3].slice(0, 6)])).toEqual([
      ['browser/tests/browser_a.js', 3, 'TS2322'],
      ['browser/tests/test_c.js', 4, 'TS2322'],
    ]);
  });

  it('lets the declarations of the project shim decide alone about a harness name', async () => {
    await writeTree(dir(), {
      'types/tests.d.ts': [
        'declare function ok(condition: boolean, message?: string): void;',
        'declare const Assert: { equal(actual: number, expected: number): void };',
        'declare var add_task: (task: () => Promise<void>) => void;',
      ].join('\n'),
    });
    const source = [
      'ok("text");',
      'Assert.equal("1", 1);',
      'add_task({}, async () => {});',
      'is(1, 1);',
      'function run_test() { run_next_test(); }',
      'executeSoon(() => requestLongerTimeout(2));',
      'isDeeply([], []);',
    ].join('\n');
    const steps = [{ path: 'browser/tests/test_a.js', after: source }];
    const config = checkJs({ checkJsTestFiles: true, checkJsTestShim: 'types/tests.d.ts' });
    expect((await typeFindings(steps, config)).map((f) => [f[1], f[3].slice(0, 6)])).toEqual([
      [1, 'TS2345'],
      [2, 'TS2345'],
      [3, 'TS2554'],
      [7, 'TS2304'],
    ]);
  });

  it('finds the declarations of the project shim wherever they stand, but in no namespace', async () => {
    await writeTree(dir(), {
      'types/tests.d.ts': [
        '/** Takes a real boolean. */ declare function ok(condition: boolean): void;',
        'interface Pair { a: 1 } declare function is(a: number, b: number): void; declare let todo: 1;',
        'type Open = `{${string}`; declare var more: Map<1, 2>, info: (text: 1, b?: 2) => void;',
        'declare namespace Other {',
        '  declare function isnot(a: number, b: number): void;',
        '}',
        '// declare var finish: 1;',
      ].join('\n'),
    });
    const source =
      'ok("text");\nis("1", 1);\ntodo.gone;\ninfo("text");\nisnot("1", 1);\nfinish();\n';
    const steps = [{ path: 'browser/tests/test_a.js', after: source }];
    const config = checkJs({ checkJsTestFiles: true, checkJsTestShim: 'types/tests.d.ts' });
    expect((await typeFindings(steps, config)).map((f) => [f[1], f[3].slice(0, 6)])).toEqual([
      [1, 'TS2345'],
      [2, 'TS2345'],
      [3, 'TS2339'],
      [4, 'TS2345'],
    ]);
  });

  it('takes every name of a list for a declaration of the project shim, and no type parameter', async () => {
    await writeTree(dir(), {
      'types/tests.d.ts': [
        'declare function same<const ok>(value: ok): ok;',
        'declare var gTriple: Triple<string, ok, Map<string, is>>',
        'type Pair<T, ok = string> = [T, ok];',
        'type Both<T, const is> = T | is;',
        'declare const first = 1, todo = 2;',
        'declare var second: Map<string, number>, info, third: 3, executeSoon',
        'interface Both2 extends First, isnot {}',
        'declare var last: string',
      ].join('\n'),
    });
    const source =
      'ok(true, "fine");\nis(1, 1);\ntodo("later");\ninfo.gone;\nexecuteSoon.gone;\nisnot.gone;\n';
    const steps = [{ path: 'browser/tests/test_a.js', after: source }];
    const config = checkJs({ checkJsTestFiles: true, checkJsTestShim: 'types/tests.d.ts' });
    expect((await typeFindings(steps, config)).map((f) => [f[1], f[3].slice(0, 6)])).toEqual([
      [3, 'TS2349'],
      [6, 'TS2339'],
    ]);
  });

  it('lets a test bind a harness name itself, and types the name by that binding', async () => {
    const source = [
      'const { TestUtils, equal } = ChromeUtils.importESModule("resource://testing-common/T.sys.mjs");',
      'let less = 3;',
      'var finish = "x";',
      'add_task(async () => equal(TestUtils.x, less.nope, finish.nope));',
      'waitForClipboard("x", () => {}, () => {}, () => {}, "text/plain", 500, true);',
      'const twice = 1;',
    ].join('\n');
    const steps = [
      { path: 'browser/test/head.js', after: 'const twice = 2;\n' },
      { path: 'browser/test/browser_a.js', after: source },
    ];
    const config = checkJs({ checkJsTestFiles: true });
    expect((await typeFindings(steps, config)).map((f) => [f[1], f[3].slice(0, 6)])).toEqual([
      [4, 'TS2339'],
      [4, 'TS2339'],
      [6, 'TS2451'],
    ]);
  });

  it.each(['browser/x/tests/browser/helper.js', 'tests/helper.js', 'test/helper.js'])(
    'checks the created helper %s as a test script',
    async (path) => {
      const steps = [{ path, after: '/** @type {number} */\nvar n = "x";\n' }];
      const config = checkJs({ checkJsTestFiles: true });
      expect((await typeFindings(steps, config)).map((f) => f[3].slice(0, 6))).toEqual(['TS2322']);
    }
  );

  it('gives a test the heads its manifest installs from elsewhere and import-globals-from names', async () => {
    const steps = [
      { path: 'browser/shared/head_far.js', after: 'function far() { return 1; }\n' },
      {
        path: 'browser/shared/head_addressed.js',
        after: '/* import-globals-from globals.js */\nfunction addressed() { return named; }\n',
      },
      { path: 'browser/shared/globals.js', after: 'var named = 1;\n' },
      { path: 'browser/shared/head_orphan.js', after: 'function orphan() {}\n' },
      {
        path: 'browser/tests/browser.toml',
        after:
          '[DEFAULT]\nsupport-files = ["../shared/head_far.js", "!/browser/shared/head_addressed.js"]\n\n["browser_a.js"]\n',
      },
      {
        path: 'browser/tests/browser_a.js',
        after: 'is(far() + addressed() + named, 3);\norphan();\n',
      },
    ];
    const config = checkJs({ checkJsTestFiles: true });
    expect((await typeFindings(steps, config)).map((f) => [f[0], f[1], f[3].slice(0, 6)])).toEqual([
      ['browser/tests/browser_a.js', 2, 'TS2304'],
    ]);
  });

  it('follows the references of a head to created files, whatever else is checked', async () => {
    const steps = [
      { path: 'browser/tests/head.js', after: '/// <reference path="../shared/far.js" />\n' },
      {
        path: 'browser/shared/far.js',
        after:
          '/// <reference path="types" />\n/** @returns {Far} */\nfunction far() { return { known: 1 }; }\n',
      },
      { path: 'browser/shared/types.d.ts', after: 'interface Far { known: number }\n' },
      { path: 'browser/tests/browser_a.js', after: 'far().gone;\n' },
    ];
    const user = {
      path: 'browser/other/test/browser_b.js',
      after: '/* import-globals-from ../../shared/far.js */\nfar();\n',
    };
    const config = checkJs({ checkJsTestFiles: true });
    for (const others of [[], [user]]) {
      const findings = await typeFindings([...steps, ...others], config);
      expect(findings.map((f) => [f[0], f[1], f[3].slice(0, 6)])).toEqual([
        ['browser/tests/browser_a.js', 1, 'TS2339'],
      ]);
    }
  });

  it('does not take a reference to a file of Firefox for a missing file', async () => {
    const after = '/// <reference path="../up/types.d.ts" />\nexport const a = 1;\n';
    const engine = { 'browser/up/types.d.ts': 'declare var gUp: number;\n' };
    expect(await typeFindings([{ path: 'browser/x/A.sys.mjs', after }], checkJs(), engine)).toEqual(
      []
    );
  });
});

describe('tests that share a program', () => {
  const HEAD = {
    path: 'browser/x/test/head.js',
    after: [
      '/** @typedef {{ size: number }} Box */',
      'const gHead = 1;',
      '/** @returns {string | undefined} */',
      'function maybe() { return document.title; }',
      '/** @param {string} text @param {object} [scope] @param {string} [charset] */',
      'function load(text, scope, charset) { return [text, scope, charset]; }',
    ].join('\n'),
  };
  const SIBLING = {
    path: 'browser/x/test/browser_sibling.js',
    after: 'const gSibling = 1;\nfunction siblingOnly() { return gSibling; }\n',
  };

  /** What is said about a test, beside another test and with none. */
  const said = async (
    source: string,
    config: Config = strict({
      checkJsTestFiles: true,
      checkJsCompilerOptions: { noUnusedLocals: true },
    })
  ): Promise<string[]> => {
    const test = { path: 'browser/x/test/browser_a.js', after: source };
    const lines = async (steps: TextStep[]): Promise<string[]> =>
      (await typeFindings(steps, config)).map(([path, line, , message]) =>
        [path.replace(/^.*_/, ''), line, message.split(':')[0]].join(' ')
      );
    const beside = await lines([HEAD, SIBLING, test]);
    expect(beside, source).toEqual(await lines([HEAD, test]));
    return beside;
  };

  it('counts neither an unused name nor `this` at the top of a test', async () => {
    expect(
      await said('const unused = 1;\nfunction alsoUnused() {}\nload("a", this);\nthis.close();\n')
    ).toEqual([]);
  });

  it('counts what is wrong inside a function, `this` and unused names included', async () => {
    const source = [
      'function run() {',
      '  const unused = 1;',
      '  return this.gone;',
      '}',
      'const run2 = () => { let unused; };',
      'load(run, run2);',
      'maybe().length;',
      'siblingOnly();',
    ].join('\n');
    expect(await said(source)).toEqual([
      'a.js 2 TS6133',
      'a.js 3 TS2683',
      'a.js 5 TS6133',
      'a.js 6 TS2345',
      'a.js 7 TS2532',
      'a.js 8 TS2304',
    ]);
  });

  it.each([
    ['a value of its helper declared again', 'let gHead = 2;', ['a.js 1 TS2451']],
    ['a type of its helper declared again', '/** @typedef {1} Box */', ['a.js 1 TS2300']],
    ['`await` at the top of a script', 'await maybe();', ['a.js 1 TS1375']],
    ['the `this` of the script captured', 'const f = () => this;', ['a.js 1 TS7041']],
    ['the script passed as text', 'load("a", {}, this);', ['a.js 1 TS2345']],
    [
      'a name of its own read from the global object',
      'var own = 1;\nglobalThis.own.gone;\nthis.own.gone;\nthis.other;',
      ['a.js 2 TS2339', 'a.js 3 TS2339', 'a.js 4 TS7017'],
    ],
    [
      'a variable that may have changed when a closure runs',
      'let own = maybe();\nif (own) load("a", () => own.length);',
      ['a.js 2 TS18048'],
    ],
    ['a name of the compiler itself declared again', 'var globalThis = 1;', ['a.js 1 TS2397']],
    [
      'what a value read behind a suppressed error is used for',
      'var own = 1;\n// @ts-ignore\nconst read = window.own;\nread.gone;\n// @ts-expect-error\nwindow.own = 2;',
      ['a.js 4 TS2339', 'a.js 5 TS2578'],
    ],
    [
      'a global of its own that is not what a property of its types is',
      'var own = 1;\n/** @param {Window & { own?: string }} win */\nfunction f(win) { return win; }\nf(window);',
      ['a.js 4 TS2345'],
    ],
    [
      'a function of its own that is not what a documented property is',
      'function own() {}\n/** @typedef {object} Win\n * @property {Document} document\n * @property {string} [own] */\n/** @type {Win} */\nconst win = this;',
      ['a.js 6 TS2322'],
    ],
    [
      'a global of its own that a type asks for in quotes',
      'var own = 1;\n/** @type {"own" extends keyof typeof globalThis ? number : string} */\nconst v = "x";',
      ['a.js 3 TS2322'],
    ],
  ])('counts %s', async (_, source, expected) => {
    expect(await said(source)).toEqual(expected);
  });

  it.each([
    ['var own = 1;\nwindow.own.gone;', ['a.js 2 TS2339']],
    ['function own() {}\nself.own(1);', ['a.js 2 TS2554']],
    ['var own = 1;\nconst { own: read } = window;\nread.gone;', ['a.js 3 TS2339']],
    ['var own = 1;\nwindow.ownOther.gone;', []],
  ])(
    'counts what is wrong with a global that the shim gives `Window` as `any`: %j',
    async (source, expected) => {
      await writeTree(dir(), {
        'tests.d.ts': 'interface Window { [name: `own${string}`]: any }\n',
      });
      const config = strict({ checkJsTestFiles: true, checkJsTestShim: 'tests.d.ts' });
      expect(await said(source, config)).toEqual(expected);
    }
  );

  it('counts a wrong use of its own globals where an unknown one is no error', async () => {
    const loose = checkJs({ checkJsTestFiles: true });
    expect(await said('var own = 1;\nglobalThis.own.gone;\n', loose)).toEqual(['a.js 2 TS2339']);
  });

  it('reads a test that another names as its helper as the script it is', async () => {
    const steps = [
      HEAD,
      SIBLING,
      {
        path: 'browser/x/test/browser_b.js',
        after: '/* import-globals-from browser_sibling.js */\nsiblingOnly();\ngSibling.gone;\n',
      },
    ];
    const findings = await typeFindings(steps, strict({ checkJsTestFiles: true }));
    expect(findings.map((f) => [f[0], f[1], f[3].slice(0, 6)])).toEqual([
      ['browser/x/test/browser_b.js', 3, 'TS2339'],
    ]);
  });

  it('counts a name of a file that its helper references declared again', async () => {
    const steps = [
      { path: 'browser/x/test/head.js', after: '/// <reference path="../globals.js" />\n' },
      { path: 'browser/x/globals.js', after: 'const far = 1;\n' },
      SIBLING,
      { path: 'browser/x/test/browser_a.js', after: 'const far = 2;\n' },
    ];
    const findings = await typeFindings(steps, strict({ checkJsTestFiles: true }));
    expect(findings.map((f) => [f[0], f[1], f[3].slice(0, 6)])).toEqual([
      ['browser/x/test/browser_a.js', 1, 'TS2451'],
    ]);
  });

  it.each([
    ['a script', '/// <reference path="globals.js" />', 'gFar;\n'],
    ['a library', '/// <reference lib="webworker" />', 'new WorkerGlobalScope();\n'],
  ])(
    'keeps the names of %s that a module references out of the other tests',
    async (_, module, after) => {
      const test = { path: 'browser/x/test/browser_a.js', after };
      const steps = [
        { path: 'browser/x/M.sys.mjs', after: `${module}\nexport {};\n` },
        { path: 'browser/x/globals.js', after: 'var gFar = 1;\n' },
        { ...SIBLING, after: 'import("resource:///modules/M.sys.mjs");\n' },
        test,
      ];
      const findings = await typeFindings(steps, strict({ checkJsTestFiles: true }));
      expect(findings.map((f) => [f[0], f[3].slice(0, 6)])).toEqual([[test.path, 'TS2304']]);
    }
  );

  it('keeps the names of a mapped script out of the other tests', async () => {
    const config = strict({
      checkJsTestFiles: true,
      checkJsCompilerOptions: { paths: { 'chrome://x/content/*': ['browser/x/content/*'] } },
    });
    const engine = { 'browser/x/content/globals.js': 'var gMapped = 1;\n' };
    const test = { path: 'browser/x/test/browser_a.js', after: 'gMapped;\n' };
    const other = { ...SIBLING, after: 'import("chrome://x/content/globals.js");\n' };
    const findings = await typeFindings([HEAD, test, other], config, engine);
    expect(findings.map((f) => [f[0], f[3].slice(0, 6)])).toEqual([[test.path, 'TS2304']]);
  });
});

describe('the result cache', () => {
  it('answers an unchanged program and rebuilds a changed one', async () => {
    const cacheDir = join(dir(), 'cache');
    const config = testConfig(checkJs());
    const steps = (value: string): ChangeSet =>
      textChangeSet([
        { path: 'browser/A.sys.mjs', after: `/** @type {number} */\nexport const n = ${value};\n` },
      ]);
    const run = (value: string): Promise<Finding[]> =>
      checkOwnedTypes(steps(value), engineFiles(), config, { projectRoot: dir(), cacheDir });
    expect(await run('"a"')).toHaveLength(1);
    expect((await listDir(cacheDir)).length).toBe(1);
    expect(await run('"a"')).toHaveLength(1);
    expect(await run('1')).toEqual([]);
    expect(await run('2')).toEqual([]);
    expect((await listDir(cacheDir)).length).toBe(2);
  });

  const TEST = 'browser/x/test/browser_a.js';
  const TILE = { path: 'browser/x/Tile.mjs', after: 'export class Tile { width = 1; }\n' };

  /** Runs the test programs of the steps against one cache, and once without it. */
  const both = async (
    steps: readonly TextStep[],
    config: Config = {}
  ): Promise<{ cached: string[]; fresh: string[] }> => {
    const settings = testConfig(strict({ checkJsTestFiles: true, ...config }));
    const run = async (options: { cacheDir?: string }): Promise<string[]> =>
      (
        await checkOwnedTypes(textChangeSet(steps), engineFiles(), settings, {
          projectRoot: dir(),
          ...options,
        })
      ).map((finding) => finding.message.slice(0, 6));
    return { cached: await run({ cacheDir: join(dir(), 'cache') }), fresh: await run({}) };
  };

  it('misses when a module that only the shim or a re-export names appears', async () => {
    await writeTree(dir(), {
      'shim.d.ts': 'declare var gTile: import("chrome://x/content/Tile.mjs").Tile;\n',
    });
    const reached: [string, readonly TextStep[], Config][] = [
      ['the shim', [{ path: TEST, after: 'gTile.widht;\n' }], { checkJsTestShim: 'shim.d.ts' }],
      [
        'a re-export',
        [
          { path: 'browser/x/Kit.mjs', after: 'export * from "chrome://x/content/Tile.mjs";\n' },
          {
            path: TEST,
            after:
              'const lib = /** @type {typeof import("chrome://x/content/Kit.mjs")} */ (Services.kit);\nnew lib.Tile().widht;\n',
          },
        ],
        {},
      ],
    ];
    for (const [name, steps, config] of reached) {
      const before = await both(steps, config);
      expect(before.cached, name).toEqual(before.fresh);
      expect(await both([...steps, TILE], config), name).toEqual({
        cached: ['TS2551'],
        fresh: ['TS2551'],
      });
    }
  });

  it.each([
    '/// <reference path="ok.d.ts" preserve="true" />',
    '/// <reference path="ok.d.ts" /> // the assertions',
    '/* The\n * license */ /// <reference path="ok.d.ts" />',
  ])('reads what the test shim names in %j, and misses when that changes', async (shim) => {
    const steps = [{ path: TEST, after: 'ok("text");\n' }];
    const config = { checkJsTestShim: 'shim.d.ts' };
    const shimmed = async (type: string): ReturnType<typeof both> => {
      const declared = `declare function ok(condition: ${type}): void;\n`;
      await writeTree(dir(), { 'shim.d.ts': `${shim}\ndeclare var gA: 1;\n`, 'ok.d.ts': declared });
      return both(steps, config);
    };
    expect(await shimmed('string')).toEqual({ cached: [], fresh: [] });
    expect(await shimmed('boolean')).toEqual({ cached: ['TS2345'], fresh: ['TS2345'] });
  });

  it('misses when a file that only a reference names changes', async () => {
    const steps = (type: string): TextStep[] => [
      { path: 'browser/x/types.d.ts', after: `declare var gFar: ${type};\n` },
      { path: 'browser/x/test/head.js', after: '/// <reference path="../types.d.ts" />\n' },
      { path: TEST, after: '/** @type {number} */\nvar n = gFar;\n' },
    ];
    expect(await both(steps('number'))).toEqual({ cached: [], fresh: [] });
    expect(await both(steps('string'))).toEqual({ cached: ['TS2322'], fresh: ['TS2322'] });
  });

  it('answers while nothing the pass reads has changed, and not after a change', async () => {
    const steps = [{ path: TEST, after: 'import("moz-src:///browser/x/Other.mjs");\n' }];
    expect((await both(steps)).cached).toEqual([]);
    // What a hit returns is what the entry says.
    const cacheDir = join(dir(), 'cache');
    const [entry] = await listDir(cacheDir);
    const stored = [{ path: TEST, line: 1, severity: 'error', message: 'stored' }];
    await writeTree(cacheDir, { [entry?.name ?? '']: JSON.stringify(stored) });
    // A file no program can hold changes nothing.
    const styles = { path: 'browser/x/x.css', after: 'a {}\n' };
    expect((await both([...steps, styles])).cached).toEqual(['stored']);
    expect((await both(steps, { undefinedIdentifiers: 'off' })).cached).toEqual([]);
    await writeTree(cacheDir, { [entry?.name ?? '']: JSON.stringify(stored) });
    expect((await both([...steps, TILE])).cached).toEqual([]);
  });

  it('is not written for a pass the compiler failed in, which still checks the other files', async () => {
    // Nested so deep that the compiler's stack overflows while it reads the file.
    const deep = `/** @type {${'('.repeat(1_500_000)}number${')'.repeat(1_500_000)}} */\nvar deep;\n`;
    const steps = [
      { path: TEST, after: '/** @type {number} */\nvar n = "x";\n' },
      { path: 'browser/x/test/browser_deep.js', after: deep },
      { path: 'browser/x/A.sys.mjs', after: '/** @type {number} */\nexport const n = "x";\n' },
    ];
    const cacheDir = join(dir(), 'cache');
    const findings = await checkOwnedTypes(
      textChangeSet(steps),
      engineFiles(),
      testConfig(strict({ checkJsTestFiles: true })),
      { projectRoot: dir(), cacheDir }
    );
    expect(findings.map(({ path, line, message }) => [path, line, message.slice(0, 38)])).toEqual([
      ['browser/x/A.sys.mjs', 2, "TS2322: Type 'string' is not assignabl"],
      [TEST, 2, "TS2322: Type 'string' is not assignabl"],
      ['browser/x/test/browser_deep.js', 1, 'The TypeScript compiler failed here (i'],
    ]);
    expect(findings[2]?.message).toContain('the program of browser/x/test/browser_deep.js was not');
    expect(await listDir(cacheDir).catch(() => [])).toEqual([]);
  }, 60_000);
});

describe('a cache that cannot be used', () => {
  it('is a miss with one warning, and the check still reports', async () => {
    const cacheDir = join(dir(), 'cache');
    // The cache directory is a file, so nothing can be written to it.
    await writeTree(dir(), { cache: 'not a directory' });
    const config = testConfig(checkJs());
    const changes = textChangeSet([
      { path: 'browser/A.sys.mjs', after: '/** @type {number} */\nexport const n = "a";\n' },
      { path: 'browser/B.sys.mjs', after: '/** @type {number} */\nexport const m = "b";\n' },
    ]);
    const lines: string[] = [];
    const previous = configureLog({ write: (text) => lines.push(text) });
    try {
      const findings = await checkOwnedTypes(changes, engineFiles(), config, {
        projectRoot: dir(),
        cacheDir,
      });
      expect(findings.map((finding) => finding.path)).toEqual([
        'browser/A.sys.mjs',
        'browser/B.sys.mjs',
      ]);
    } finally {
      configureLog(previous);
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('could not be used');
  });
});
