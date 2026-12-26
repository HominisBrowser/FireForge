// SPDX-License-Identifier: EUPL-1.2
/**
 * The test files a change affects: each reason alone, the fallback to the
 * directory, what leaves the list empty, and where the change starts.
 */
import { describe, expect, it } from 'vitest';

import { git } from '../testing/git.js';
import { createSourceFixture, type SourceFixture } from '../testing/source.js';
import { useTempDir } from '../testing/temp.js';
import { affectedTests, describeReason, renderAffected, topAffectedReasons } from './affected.js';
import { VERIFIED_REF } from './record.js';

const dir = useTempDir();

const DIR = 'src/browser/test';
const WIDE = 'src/toolkit/wide';

const diffOf = (path: string, from: string, to: string): string =>
  [`--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', `-${from}`, `+${to}`, ''].join('\n');

const FILES = {
  [`${DIR}/browser.toml`]: [
    '[DEFAULT]',
    'support-files = ["head.js"]',
    '',
    '["browser_a.js"]',
    'support-files = ["file_page.html"]',
    '',
    '["browser_b.js"]',
    '',
    '["browser_c.js"]',
    'head = "head_c.js"',
    '',
  ].join('\n'),
  [`${DIR}/browser_a.js`]: 'add_task(async function a() { openPage("file_page.html"); });\n',
  [`${DIR}/browser_b.js`]: 'add_task(async function b() {});\n',
  [`${DIR}/browser_c.js`]: 'add_task(async function c() {});\n',
  [`${DIR}/head.js`]: '// the head of the directory\n',
  [`${DIR}/head_c.js`]: '// what the third test loads\n',
  [`${DIR}/head_nobody.js`]: '// what no test loads\n',
  [`${DIR}/file_page.html`]: '<p>a page</p>\n',
  [`${WIDE}/browser.toml`]: '["browser_w1.js"]\n["browser_w2.js"]\n',
  [`${WIDE}/browser_w1.js`]: 'Services.scriptloader.loadSubScript(name);\n',
  [`${WIDE}/browser_w2.js`]: 'add_task(async function w2() {});\n',
  [`${WIDE}/helper.js`]: '// a helper some test loads by a computed name\n',
  'src/browser/product/browser.toml': '["browser_guard.js"]\n["browser_idle.js"]\n',
  'src/browser/product/browser_guard.js': 'add_task(async function guard() {});\n',
  'src/browser/product/browser_idle.js': 'add_task(async function idle() {});\n',
  'src/browser/modules/Product.sys.mjs': 'export const first = 1;\n',
  'src/browser/modules/Mapped.sys.mjs': 'export const mapped = 1;\n',
  'src/browser/mapped/browser.toml': '["browser_m1.js"]\n["browser_m2.js"]\n["browser_x.js"]\n',
  'src/browser/mapped/browser_m1.js': '// mapped\n',
  'src/browser/mapped/browser_m2.js': '// mapped\n',
  'src/browser/mapped/browser_x.js': '// not mapped\n',
  'src/browser/other/xpcshell.toml': '["test_x.js"]\n',
  'src/browser/other/test_x.js': '// another directory\n',
  'controls/guard.diff': diffOf(
    'src/browser/modules/Product.sys.mjs',
    'export const first = 1;',
    'export const first = 2;'
  ),
  'docs/guide.txt': 'words\n',
};

const CONFIG = {
  gate: {
    documents: ['docs/**'],
    controls: [
      {
        id: 'guard',
        diff: 'controls/guard.diff',
        test: 'browser/product/browser_guard.js',
        assertions: ['guard holds'],
      },
    ],
  },
  test: {
    affected: [
      {
        paths: ['src/browser/modules/Mapped*.mjs'],
        tests: ['browser/mapped/browser_m*.js'],
      },
    ],
  },
};

/** A committed project with `refs/fireforge/verified` at its commit. */
async function fixture(): Promise<SourceFixture> {
  const made = await createSourceFixture(dir(), { config: CONFIG });
  await made.write(FILES);
  const commit = await made.commit('the project');
  await git(made.root, ['update-ref', VERIFIED_REF, commit]);
  return made;
}

/** The affected files with their reasons, as lines. */
async function affected(f: SourceFixture, since?: string): Promise<Record<string, string[]>> {
  const found = await affectedTests(await f.load(), since === undefined ? {} : { since });
  return Object.fromEntries(
    found.tests.map((test) => [test.path, test.reasons.map(describeReason)])
  );
}

describe('affectedTests', () => {
  it('finds a test file that changed: edited, new, uncommitted', async () => {
    const f = await fixture();
    await f.write({
      [`${DIR}/browser_b.js`]: 'add_task(async function b() { ok(true); });\n',
      [`${DIR}/browser.toml`]: `${FILES[`${DIR}/browser.toml`]}\n["browser_new.js"]\n`,
      [`${DIR}/browser_new.js`]: 'add_task(async function added() {});\n',
      // A test file no manifest lists is no test.
      [`${DIR}/browser_unlisted.js`]: '// nobody lists this\n',
    });
    // A new test also differs in the manifest, in the part that applies to it.
    expect(await affected(f)).toEqual({
      'browser/test/browser_b.js': ['changed'],
      'browser/test/browser_new.js': ['changed', `loads ${DIR}/browser.toml`],
    });
  });

  it('finds what a test loads, and not the other files of its directory', async () => {
    const f = await fixture();
    const page = `${DIR}/file_page.html`;
    await f.write({ [page]: '<p>edited</p>\n' });
    expect(await affected(f)).toEqual({ 'browser/test/browser_a.js': [`loads ${page}`] });
    await f.write({ [page]: FILES[page], [`${DIR}/head_c.js`]: '// edited\n' });
    expect(await affected(f)).toEqual({
      'browser/test/browser_c.js': [`loads ${DIR}/head_c.js`],
    });
    // A head another directory holds, named in one string with the test's own.
    const both = `${DIR}/browser.toml`;
    await f.write({
      [`${DIR}/head_c.js`]: FILES[`${DIR}/head_c.js`],
      [both]: FILES[both].replace('"head_c.js"', '"head_c.js ../../toolkit/wide/helper.js"'),
    });
    await git(f.root, ['update-ref', VERIFIED_REF, await f.commit('two heads in one string')]);
    await f.write({ [`${WIDE}/helper.js`]: '// edited\n' });
    expect(Object.keys(await affected(f))).toContain('browser/test/browser_c.js');
    await f.write({ [`${WIDE}/helper.js`]: FILES[`${WIDE}/helper.js`] });
    // The head of the directory: every test of it.
    await f.write({
      [`${DIR}/head_c.js`]: FILES[`${DIR}/head_c.js`],
      [`${DIR}/head.js`]: '// edited\n',
    });
    expect(Object.keys(await affected(f))).toEqual([
      'browser/test/browser_a.js',
      'browser/test/browser_b.js',
      'browser/test/browser_c.js',
    ]);
    // A head no test loads, and a test of another directory.
    await f.write({
      [`${DIR}/head.js`]: FILES[`${DIR}/head.js`],
      [`${DIR}/head_nobody.js`]: '// edited\n',
    });
    expect(await affected(f)).toEqual({});
  });

  it('finds what a manifest above its directory loads for a test it lists, and for no other', async () => {
    const f = await fixture();
    const above = 'src/browser/above';
    await f.write({
      [`${above}/xpcshell.toml`]: [
        '[DEFAULT]',
        'head = "head_above.js"',
        '["deep/nested/test_listed.js"]',
        'support-files = ["data/file.json"]',
        '',
      ].join('\n'),
      [`${above}/head_above.js`]: 'load("chrome://mochitests/content/browser/x/part.js");\n',
      [`${above}/data/file.json`]: '{}\n',
      [`${above}/deep/nested/test_listed.js`]: '// what the manifest above lists\n',
      [`${above}/deep/nested/xpcshell.toml`]: '["test_own.js"]\n',
      [`${above}/deep/nested/test_own.js`]: '// what the manifest beside it lists\n',
    });
    await git(f.root, ['update-ref', VERIFIED_REF, await f.commit('a manifest above')]);
    for (const [path, edited] of [
      [`${above}/head_above.js`, '// edited\n'],
      [`${above}/data/file.json`, '[]\n'],
    ] as const) {
      await f.write({ [path]: edited });
      expect(await affected(f)).toEqual({
        'browser/above/deep/nested/test_listed.js': [`loads ${path}`],
      });
      await git(f.root, ['checkout', '--', '.']);
    }
  });

  it('knows a manifest whose name does not say so by the moz.build above that lists it', async () => {
    const f = await fixture();
    const own = 'src/browser/own';
    const evaluated = 'browser/own/deep/browser_eval.js';
    const FROM = {
      // A moz.build beside or below the manifest's directory says nothing about it, as for the planner.
      'src/browser/moz.build': 'BROWSER_CHROME_MANIFESTS += ["own/eval.toml", "own/run.toml"]\n',
      'src/browser/other/moz.build': 'BROWSER_CHROME_MANIFESTS += ["../own/notes.toml"]\n',
      [`${own}/eval.toml`]:
        '["deep/browser_eval.js"]\nhead = "../shared/head_eval.js"\n["deep/browser_gone.js"]\n',
      [`${own}/deep/browser_eval.js`]: '// listed from above\n',
      [`${own}/run.toml`]: '["browser_run.js"]\nhead = "../shared/head_run.js"\n',
      [`${own}/browser_run.js`]: '// listed from beside it\n',
      [`${own}/notes.toml`]: '["browser_notes.js"]\nhead = "../shared/head_run.js"\n',
      [`${own}/browser_notes.js`]: '// in a file that is no test manifest\n',
      'src/browser/shared/head_eval.js': '// one head\n',
      'src/browser/shared/head_run.js': '// another head\n',
    };
    await f.write(FROM);
    await git(f.root, ['update-ref', VERIFIED_REF, await f.commit('names of their own')]);
    for (const [path, edit, test] of [
      ['src/browser/shared/head_eval.js', '// edited\n', evaluated],
      ['src/browser/shared/head_run.js', '// edited\n', 'browser/own/browser_run.js'],
      // A manifest above a test counts whole, also in the table of another test.
      [`${own}/eval.toml`, 'tags = "x"\n', evaluated],
    ] as const) {
      await f.write({ [path]: `${FROM[path]}${edit}` });
      expect(await affected(f)).toEqual({ [test]: [`loads ${path}`] });
      await git(f.root, ['checkout', '--', '.']);
    }
  });

  it('keeps the part of a manifest that applies to a test: a table of another test is no reason', async () => {
    const f = await fixture();
    const manifest = `${DIR}/browser.toml`;
    await f.write({
      [manifest]: FILES[manifest].replace('["browser_b.js"]', '["browser_b.js"]\ntags = "x"'),
    });
    expect(await affected(f)).toEqual({
      'browser/test/browser_b.js': [`loads ${manifest}`],
    });
  });

  it('counts a change to the [DEFAULT] of a manifest for every test it lists', async () => {
    const f = await fixture();
    const manifest = `${DIR}/browser.toml`;
    await f.write({
      [manifest]: FILES[manifest].replace('[DEFAULT]\n', '[DEFAULT]\nprefs = ["a.b=true"]\n'),
    });
    expect(await affected(f)).toEqual({
      'browser/test/browser_a.js': [`loads ${manifest}`],
      'browser/test/browser_b.js': [`loads ${manifest}`],
      'browser/test/browser_c.js': [`loads ${manifest}`],
    });
  });

  it('leaves out a test that a changed moz.build cannot reach, and lists one it can', async () => {
    const f = await fixture();
    const build = 'src/browser/moz.build';
    const lists = (modules: string, manifests: string): string =>
      `EXTRA_JS_MODULES += [${modules}]\nBROWSER_CHROME_MANIFESTS += [${manifests}]\n`;
    await f.write({ [build]: lists('"modules/Mapped.sys.mjs"', '"test/browser.toml"') });
    await git(f.root, ['update-ref', VERIFIED_REF, await f.commit('a moz.build')]);
    // A module the tests do not load joins the list.
    await f.write({
      [build]: lists('"modules/Mapped.sys.mjs", "modules/Other.sys.mjs"', '"test/browser.toml"'),
    });
    expect(await affected(f)).toEqual({});
    // A manifest list entry that holds the tests' directory reaches them.
    await f.write({
      [build]: lists('"modules/Mapped.sys.mjs"', '"test/browser.toml", "test/other.toml"'),
    });
    expect(Object.keys(await affected(f))).toEqual([
      'browser/test/browser_a.js',
      'browser/test/browser_b.js',
      'browser/test/browser_c.js',
    ]);
  });

  it('reads a script shared by two tests under the constants each test binds', async () => {
    const f = await fixture();
    const shared = 'src/browser/named';
    // Both tests have the same text; each head binds the name to another part, which no text names whole.
    const load = 'Services.scriptloader.loadSubScript(PART, this);\n';
    await f.write({
      [`${shared}/browser.toml`]:
        '["browser_p.js"]\nhead = "head_p.js"\n\n["browser_q.js"]\nhead = "head_q.js"\n',
      [`${shared}/browser_p.js`]: load,
      [`${shared}/browser_q.js`]: load,
      [`${shared}/head_p.js`]: 'const PART = "part_" + "p.js";\n',
      [`${shared}/head_q.js`]: 'const PART = "part_" + "q.js";\n',
      [`${shared}/part_p.js`]: '// the first part\n',
      [`${shared}/part_q.js`]: '// the second part\n',
    });
    await git(f.root, ['update-ref', VERIFIED_REF, await f.commit('two tests, one text')]);
    await f.write({ [`${shared}/part_q.js`]: '// edited\n' });
    expect(await affected(f)).toEqual({
      'browser/named/browser_q.js': [`loads ${shared}/part_q.js`],
    });
    await f.write({
      [`${shared}/part_q.js`]: '// the second part\n',
      [`${shared}/part_p.js`]: '// edited\n',
    });
    expect(await affected(f)).toEqual({
      'browser/named/browser_p.js': [`loads ${shared}/part_p.js`],
    });
  });

  it('counts the whole directory for a test whose loads cannot be read, and only for that test', async () => {
    const f = await fixture();
    await f.write({ [`${WIDE}/helper.js`]: '// edited\n' });
    expect(await affected(f)).toEqual({
      'toolkit/wide/browser_w1.js': [`loads ${WIDE}/helper.js`],
    });
  });

  it('finds the tests a control selects when a file it patches changed', async () => {
    const f = await fixture();
    await f.write({ 'src/browser/modules/Product.sys.mjs': 'export const first = 3;\n' });
    expect(await affected(f)).toEqual({ 'browser/product/browser_guard.js': ['control guard'] });
  });

  it('finds the tests a project maps a changed path to', async () => {
    const f = await fixture();
    await f.write({ 'src/browser/modules/Mapped.sys.mjs': 'export const mapped = 2;\n' });
    expect(await affected(f)).toEqual({
      'browser/mapped/browser_m1.js': ['mapped src/browser/modules/Mapped*.mjs'],
      'browser/mapped/browser_m2.js': ['mapped src/browser/modules/Mapped*.mjs'],
    });
  });

  it('joins the reasons of a test, and leaves out a deleted one', async () => {
    const f = await fixture();
    await f.write({
      [`${DIR}/browser_a.js`]:
        'add_task(async function a() { openPage("file_page.html"); ok(1); });\n',
      [`${DIR}/file_page.html`]: '<p>edited</p>\n',
    });
    await f.remove(`${DIR}/browser_b.js`);
    await f.write({
      [`${DIR}/browser.toml`]: FILES[`${DIR}/browser.toml`].replace('["browser_b.js"]\n\n', ''),
    });
    expect(await affected(f)).toEqual({
      'browser/test/browser_a.js': ['changed', `loads ${DIR}/file_page.html`],
    });
  });

  it('finds nothing for a change to documents only', async () => {
    const f = await fixture();
    await f.write({ 'docs/guide.txt': 'other words\n' });
    const found = await affectedTests(await f.load());
    expect(found).toMatchObject({ changed: 1, tests: [], notes: [] });
    expect(renderAffected(found)).toEqual([
      `No test file is affected by the 1 path(s) changed since ${found.since}.`,
    ]);
    // Nothing changed at all.
    await git(f.root, ['checkout', '--', '.']);
    expect(await affected(f)).toEqual({});
  });

  it('counts the change from the merge base with the verified commit, committed and not', async () => {
    const f = await fixture();
    await f.write({ [`${DIR}/browser_b.js`]: '// committed edit\n' });
    await f.commit('a commit past the verified one');
    await f.write({ [`${DIR}/browser_c.js`]: '// uncommitted edit\n' });
    expect(await affected(f)).toEqual({
      'browser/test/browser_b.js': ['changed'],
      'browser/test/browser_c.js': ['changed'],
    });
  });

  it('does not count the work that the verified commit holds beyond the merge base', async () => {
    const f = await fixture();
    await git(f.root, ['switch', '-q', '-c', 'side']);
    await f.write({ [`${DIR}/browser_b.js`]: '// work on the side\n' });
    await f.commit('side');
    await git(f.root, ['switch', '-q', '-']);
    await f.write({ [`${DIR}/browser_c.js`]: '// work that was verified\n' });
    const verified = await f.commit('verified work');
    await git(f.root, ['update-ref', VERIFIED_REF, verified]);
    await git(f.root, ['switch', '-q', 'side']);
    await f.write({ [`${DIR}/browser_a.js`]: '// uncommitted\n' });
    expect(await affected(f)).toEqual({
      'browser/test/browser_a.js': ['changed'],
      'browser/test/browser_b.js': ['changed'],
    });
  });

  it('counts the change from --since, whatever the verified commit is', async () => {
    const f = await fixture();
    await f.write({ [`${DIR}/browser_b.js`]: '// first\n' });
    const first = await f.commit('first');
    await f.write({ [`${DIR}/browser_c.js`]: '// second\n' });
    await f.commit('second');
    expect(await affected(f, first)).toEqual({ 'browser/test/browser_c.js': ['changed'] });
    expect(Object.keys(await affected(f, 'HEAD~2')).sort()).toEqual([
      'browser/test/browser_b.js',
      'browser/test/browser_c.js',
    ]);
    await expect(affected(f, 'no-such-revision')).rejects.toMatchObject({
      code: 'invalid-argument',
    });
  });

  it('asks for --since when there is no verified commit to start from', async () => {
    const f = await fixture();
    await git(f.root, ['update-ref', '-d', VERIFIED_REF]);
    const refused = await affected(f).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'affected-base-missing' });
    expect((refused as { hint?: string }).hint).toContain('--since');
    expect(await affected(f, 'HEAD')).toEqual({});
  });

  it('notes a control whose diff cannot be read and a selection that finds no test', async () => {
    const f = await fixture();
    await f.remove('controls/guard.diff');
    await f.write({ 'src/browser/modules/Mapped.sys.mjs': 'export const mapped = 2;\n' });
    await f.remove('src/browser/mapped/browser_m1.js', 'src/browser/mapped/browser_m2.js');
    await f.write({ 'src/browser/mapped/browser.toml': '["browser_x.js"]\n' });
    const found = await affectedTests(await f.load());
    expect(found.tests).toEqual([]);
    expect(found.notes.join('\n')).toContain('control guard: its diff cannot be read');
    expect(found.notes.join('\n')).toContain('selects no test the project holds');
  });

  it('names the changed files under a root that lead to no test, and no other', async () => {
    const f = await fixture();
    await f.write({
      [`${DIR}/head_nobody.js`]: '// edited\n',
      'src/browser/modules/Product.sys.mjs': 'export const first = 3;\n',
      'src/browser/modules/Mapped.sys.mjs': 'export const mapped = 3;\n',
      'docs/guide.txt': 'other words\n',
    });
    const { notes, tests } = await affectedTests(await f.load());
    expect(tests).not.toEqual([]);
    expect(notes).toEqual([
      `1 changed file(s) lead to no test: ${DIR}/head_nobody.js. Name their tests in test.affected, or run them yourself.`,
    ]);
  });

  it('ranks widest fan-out reasons excluding self-changed tests', () => {
    const top = topAffectedReasons(
      {
        since: 'HEAD~1',
        changed: 2,
        notes: [],
        tests: [
          {
            path: 'a.js',
            reasons: [{ kind: 'changed' }, { kind: 'loads', path: 'head.js' }],
          },
          {
            path: 'b.js',
            reasons: [
              { kind: 'loads', path: 'head.js' },
              { kind: 'mapped', glob: 'prefs/**' },
            ],
          },
          {
            path: 'c.js',
            reasons: [{ kind: 'loads', path: 'head.js' }],
          },
        ],
      },
      2
    );
    expect(top).toEqual([
      { reason: 'loads head.js', count: 3 },
      { reason: 'mapped prefs/**', count: 1 },
    ]);
  });
});
