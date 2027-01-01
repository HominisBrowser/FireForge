// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import type { TextStep } from '../../testing/changes.js';
import { lintSteps } from '../../testing/lint.js';
import { hasAssertion, misnamedObserverTopics } from './javascript.js';

describe('hasAssertion', () => {
  it.each([
    ['add_task(() => { Assert.equal(1, 1); });', true],
    ['add_task(() => { ok(true, "fine"); });', true],
    ['add_task(() => { window.is(a, b); });', true],
    ['add_task(() => { SimpleTest.isDeeply(a, b); });', true],
    ['add_task(() => { isDeeply(a, b); });', false],
    ['add_task(() => { window.isDeeply(a, b); });', false],
    ['add_task(() => { /* Assert.equal(1, 1); */ });', false],
    ['add_task(() => { info("the tab is (not) loaded"); });', false],
    ['function is(a, b) {}\nadd_task(() => { is(1, 1); });', false],
    ['add_task(() => { SimpleTest.finish(); SpecialPowers.ok(1); });', false],
    ['add_task(() => { Assert?.ok(1); });', true],
    ['add_task(() => { window?.ok(1); });', true],
    ['add_task(() => { ok?.(1); });', true],
    ['add_task(() => { result?.ok(); });', false],
    ['add_task(() => { this.result?.ok(); });', false],
    ['add_task(() => { const { ok } = Assert; ok(1); });', true],
    [
      'async function up() { const { ok } = await fetch(gUrl); return ok; }\nadd_task(async () => { ok(await up()); });',
      true,
    ],
    ['function up() { const ok = gResponse.ok; return ok; }\nadd_task(() => { ok(up()); });', true],
    ['add_task(() => { const ok = () => {}; [1].forEach(() => { ok(1); }); });', false],
    ['export default function () { ok(true); }', true],
    ['#if X\nok(true);\n#endif', true],
    ['#if X\nAssert?.ok(true);\n#endif', true],
    ['#if X\nresult?.ok();\n#endif', false],
  ])('%j -> %s', (source, expected) => {
    expect(hasAssertion(source)).toBe(expected);
  });
});

describe('misnamedObserverTopics', () => {
  it.each([
    ['Services.obs.notifyObservers(null, "mine-update");', ['mine-update']],
    ['Services.obs.notifyObservers(null, "mine-tab-opened");', []],
    ['Services.obs.notifyObservers(null, "mine-tab-just-opened");', []],
    ['Services.obs.notifyObservers(null, "other-tab-opened-mine");', ['other-tab-opened-mine']],
    ['Services.obs.notifyObservers(null, "other-mine-tab-opened");', ['other-mine-tab-opened']],
    ['Services.obs.notifyObservers(null, "mine-tab-opened !!!");', ['mine-tab-opened !!!']],
    ['Services.obs.addObserver(this, "profile-after-change");', []],
    ['Services.obs.addObserver(this, "quit-application-granted");', []],
    ['Services.obs.addObserver(this, `mine-${x}`);', []],
    ['Services.obs.addObserver(\n  this,\n  "mineready"\n);', ['mineready']],
    ['// Services.obs.addObserver(this, "mineready");', []],
    ['Services.obs.addObserver(/[(]/.test(s) ? a : b, "mineready");', ['mineready']],
    ['#ifdef X\nServices.obs.notifyObservers(null, "mineready");\n#endif', ['mineready']],
  ])('%j -> %j', (source, topics) => {
    expect(misnamedObserverTopics(source, 'mine').map((entry) => entry.topic)).toEqual(topics);
  });
});

describe('the JavaScript rules over owned changes', () => {
  const upstream = 'const a = 1;\nimport { b } from "./upstream.mjs";\n';

  it('judges a modified file on the lines it adds and a created file whole', async () => {
    const findings = await lintSteps(
      ['relative-import'],
      [
        { path: 'browser/a.mjs', before: upstream, after: `${upstream}const c = 2;\n` },
        { path: 'browser/b.mjs', before: upstream, after: `${upstream}import "./mine.mjs";\n` },
        { path: 'browser/new.mjs', after: 'import "./x.mjs";\n' },
      ]
    );
    expect(findings.map((f) => [f.path, f.line])).toEqual([
      ['browser/b.mjs', 3],
      ['browser/new.mjs', 1],
    ]);
  });

  it('asks an upstream edit for the marker comment', async () => {
    const steps = (added: string): TextStep[] => [
      { path: 'browser/a.js', before: 'a();\n', after: `a();\n${added}\n` },
    ];
    expect(await lintSteps(['missing-modification-comment'], steps('b();'))).toHaveLength(1);
    expect(await lintSteps(['missing-modification-comment'], steps('b(); // MINE: why'))).toEqual(
      []
    );
  });

  it('finds an import and a topic that are spelled with escapes', async () => {
    const findings = await lintSteps(
      ['relative-import', 'observer-topic-naming', 'unregistered-system-module'],
      [
        {
          path: 'browser/modules/mine/A.sys.mjs',
          after: [
            'import { b } from "\\x2e/B.sys.mjs";',
            'import { c } from "\\x72esource:///modules/mine/A.sys.mjs";',
            'Services.obs.notify\\u004fbservers(b, "minebad", c);',
          ].join('\n'),
        },
      ]
    );
    expect(findings.map(({ rule }) => rule)).toEqual([
      'unregistered-system-module',
      'relative-import',
      'observer-topic-naming',
    ]);
  });

  it('gives the event loop its turns while it reads many files', async () => {
    const body = 'function f() { if (a) { b(c, d => d + 1); } }\n';
    const steps = Array.from({ length: 60 }, (_, index) => ({
      path: `browser/a${index}.js`,
      after: body.repeat(400),
    }));
    let longest = 0;
    let last = performance.now();
    const watch = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 1);
    const since = last;
    await lintSteps([], steps, {
      config: { patchLint: { fileSizeMetric: 'code', rules: { 'chrome-script-jsdoc': 'error' } } },
    });
    const took = performance.now() - since;
    clearInterval(watch);
    longest = Math.max(longest, performance.now() - last);
    expect(longest).toBeLessThan(took / 3);
  });

  it('holds created modules to jsdoc and leaves modified ones alone', async () => {
    const findings = await lintSteps(
      ['jsdoc', 'jsdoc-class-method'],
      [
        { path: 'browser/A.sys.mjs', after: 'export function a(x) {}\n' },
        { path: 'browser/B.sys.mjs', before: '', after: 'export function b() {}\n' },
      ]
    );
    expect(findings.map((f) => [f.rule, f.path, f.severity])).toEqual([
      ['jsdoc', 'browser/A.sys.mjs', 'error'],
    ]);
  });

  it('runs the opt-in rules only when patchLint.rules turns them on', async () => {
    const steps = [
      { path: 'browser/base/content/mine.js', after: 'function go() {}\n' },
      { path: 'browser/components/tests/browser/browser_mine.js', after: 'add_task(() => {});\n' },
      { path: 'browser/M.sys.mjs', after: '/** M. */\nexport class M {\n  run(a) {}\n}\n' },
    ];
    const rules = ['chrome-script-jsdoc', 'test-needs-assertion', 'jsdoc-class-method'];
    expect(await lintSteps(rules, steps)).toEqual([]);
    const on = {
      patchLint: {
        rules: {
          'chrome-script-jsdoc': 'warning',
          'test-needs-assertion': 'error',
          'jsdoc-class-method': 'warning',
        },
      },
    };
    const findings = await lintSteps(rules, steps, { config: on });
    expect(findings.map((f) => [f.rule, f.path, f.severity])).toEqual([
      ['jsdoc-class-method', 'browser/M.sys.mjs', 'warning'],
      ['chrome-script-jsdoc', 'browser/base/content/mine.js', 'warning'],
      ['test-needs-assertion', 'browser/components/tests/browser/browser_mine.js', 'error'],
    ]);
  });

  it.each(['dom/tests/browser_x.js', 'tests/browser_x.js', 'test/browser_x.js'])(
    'holds the modified browser test %s to the assertion floor too',
    async (path) => {
      const findings = await lintSteps(
        ['test-needs-assertion'],
        [{ path, before: 'ok(true);\n', after: 'info("x");\n' }],
        { config: { patchLint: { rules: { 'test-needs-assertion': 'error' } } } }
      );
      expect(findings).toHaveLength(1);
    }
  );
});
