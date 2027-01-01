// SPDX-License-Identifier: EUPL-1.2
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDir, writeTree } from '../testing/temp.js';
import {
  checkMachArgument,
  cutChunks,
  globBase,
  isGlob,
  normalizeRequest,
  planDispatches,
  planTests,
  resolveTests,
  shuffled,
  type Suite,
  type TestRequest,
} from './plan.js';

const dir = useTempDir();
const FORK = 'browser/base/content/test/fork';

/** An engine with browser-chrome, xpcshell and reftest manifests, and a prefix-named sibling. */
async function engine(): Promise<string> {
  await writeTree(dir(), {
    [`${FORK}/browser.toml`]: [
      '[DEFAULT]',
      'support-files = ["head.js", "data/**"]',
      '',
      '["browser_a.js"]',
      '',
      '["browser_b.js"]',
      'support-files = ["helper_b.js"]',
      '',
    ].join('\n'),
    [`${FORK}/browser_a.js`]: '',
    [`${FORK}/browser_b.js`]: '',
    [`${FORK}/head.js`]: '',
    [`${FORK}/helper_b.js`]: '',
    [`${FORK}/browser_unlisted.js`]: '',
    [`${FORK}/data/fixture.json`]: '{}',
    [`${FORK}-two/browser.toml`]: '["browser_c.js"]\n',
    [`${FORK}-two/browser_c.js`]: '',
    'browser/modules/test/unit/xpcshell.toml':
      '[DEFAULT]\nhead = "head.js"\n\n["test_x.js"]\n["test_y.js"]\n',
    'browser/modules/test/unit/test_x.js': '',
    'browser/modules/test/unit/test_y.js': '',
    'browser/modules/test/unit/head.js': '',
    'layout/reftests/fork/reftest.list': '== a.html a-ref.html\n',
    'obj-fireforge/_tests/browser.toml': '["browser_built.js"]\n',
  });
  return dir();
}

describe('normalizeRequest, isGlob and globBase', () => {
  it('reads a request as the planner does', () => {
    expect(normalizeRequest('engine/browser/./tests//browser_a.js')).toBe(
      'browser/tests/browser_a.js'
    );
    expect(normalizeRequest('browser\\tests\\')).toBe('browser/tests');
    expect(() => normalizeRequest('browser/..')).toThrow('not an engine-relative path');
  });

  it('tells a glob from a path, and gives the directory it selects below', () => {
    expect(['a/b/test_*.js', 'a/?/x.js', 'a/b/c.js', 'a/b'].map(isGlob)).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(globBase('a/b/test_*.js')).toBe('a/b');
    expect(globBase('a/*/b/test_x.js')).toBe('a');
    expect(globBase('**/test_x.js')).toBe('');
    expect(globBase('a/b')).toBe('a/b');
  });
});

describe('resolveTests', () => {
  it('resolves files, directories, manifests and globs to listed tests with their suite', async () => {
    const root = await engine();
    expect(await resolveTests(root, [`${FORK}/browser_a.js`])).toEqual([
      { path: `${FORK}/browser_a.js`, suite: 'mochitest' },
    ]);
    expect(await resolveTests(root, [FORK])).toEqual([
      { path: `${FORK}/browser_a.js`, suite: 'mochitest' },
      { path: `${FORK}/browser_b.js`, suite: 'mochitest' },
    ]);
    expect(await resolveTests(root, ['browser/modules/test/unit/xpcshell.toml'])).toEqual([
      { path: 'browser/modules/test/unit/test_x.js', suite: 'xpcshell' },
      { path: 'browser/modules/test/unit/test_y.js', suite: 'xpcshell' },
    ]);
    expect(
      (await resolveTests(root, ['browser/base/content/test/fork*/browser_*.js'])).map(
        (test) => test.path
      )
    ).toEqual([`${FORK}-two/browser_c.js`, `${FORK}/browser_a.js`, `${FORK}/browser_b.js`]);
    expect(await resolveTests(root, ['layout/reftests/fork'])).toEqual([
      { path: 'layout/reftests/fork/reftest.list', suite: 'generic' },
    ]);
  });

  it('takes the tests a manifest above a directory lists inside it', async () => {
    const root = await engine();
    await writeTree(root, {
      [`${FORK}/browser.toml`]: '["browser_a.js"]\n["sub/browser_d.js"]\n',
      [`${FORK}/sub/browser_d.js`]: '',
      [`${FORK}/sub/browser.toml`]: '["browser_e.js"]\n',
      [`${FORK}/sub/browser_e.js`]: '',
    });
    expect((await resolveTests(root, [`${FORK}/sub`])).map((test) => test.path)).toEqual([
      `${FORK}/sub/browser_d.js`,
      `${FORK}/sub/browser_e.js`,
    ]);
  });

  it('never sweeps in a prefix-named sibling or a build output directory', async () => {
    const root = await engine();
    expect((await resolveTests(root, ['browser'])).map((test) => test.path)).toEqual([
      `${FORK}-two/browser_c.js`,
      `${FORK}/browser_a.js`,
      `${FORK}/browser_b.js`,
      'browser/modules/test/unit/test_x.js',
      'browser/modules/test/unit/test_y.js',
    ]);
  });

  it('refuses a support file naming the tests that read it, and an unlisted file', async () => {
    const root = await engine();
    await expect(resolveTests(root, [`${FORK}/head.js`])).rejects.toMatchObject({
      code: 'not-a-test',
      message: expect.stringContaining(
        `lists it for ${FORK}/browser_a.js, ${FORK}/browser_b.js`
      ) as string,
    });
    await expect(resolveTests(root, [`${FORK}/helper_b.js`])).rejects.toMatchObject({
      message: expect.stringContaining(`lists it for ${FORK}/browser_b.js.`) as string,
    });
    await expect(resolveTests(root, [`${FORK}/data/fixture.json`])).rejects.toMatchObject({
      code: 'not-a-test',
    });
    await expect(resolveTests(root, [`${FORK}/browser_unlisted.js`])).rejects.toMatchObject({
      code: 'not-a-test',
      message: expect.stringContaining('no test manifest beside it lists it') as string,
    });
  });

  it('refuses a missing path, a path outside the engine, and a selection that is empty', async () => {
    const root = await engine();
    await expect(resolveTests(root, ['browser/absent.js'])).rejects.toMatchObject({
      code: 'test-path-missing',
    });
    // A list the shell passed as one argument, short or longer than a file name can be.
    const list = `browser/a/browser_a.js browser/b/browser_b.js`;
    for (const joined of [list, Array.from({ length: 40 }, () => list).join(' ')]) {
      await expect(resolveTests(root, [joined])).rejects.toMatchObject({
        code: 'test-path-missing',
        message: expect.stringContaining('the shell did not split') as string,
      });
    }
    await expect(resolveTests(root, ['../outside'])).rejects.toMatchObject({
      code: 'invalid-argument',
    });
    await expect(resolveTests(root, [`${FORK}/data`])).rejects.toMatchObject({ code: 'no-tests' });
    await expect(resolveTests(root, ['browser/**/browser_zzz*.js'])).rejects.toMatchObject({
      code: 'no-tests',
    });
    await expect(resolveTests(root, [FORK], [`${FORK}/browser_*.js`])).rejects.toMatchObject({
      code: 'no-tests',
    });
  });

  it('fails on a manifest that is there and cannot be read, instead of resolving without it', async () => {
    const prefs = 'browser/components/preferences';
    await writeTree(dir(), {
      [`${prefs}/tests/eval.toml`]: '["browser_eval.js"]\n',
      [`${prefs}/tests/browser_eval.js`]: '',
    });
    // Only the moz.build above it can say that eval.toml is a test manifest.
    await mkdir(join(dir(), prefs, 'moz.build'));
    await expect(resolveTests(dir(), [`${prefs}/tests/browser_eval.js`])).rejects.toMatchObject({
      code: 'EISDIR',
    });
  });

  it('accepts an engine/ prefix and leaves out excluded paths and globs', async () => {
    const root = await engine();
    expect(
      (
        await resolveTests(
          root,
          [`engine/${FORK}/`, 'browser/modules/test/unit'],
          [`${FORK}/browser_b.js`, '**/test_y.js']
        )
      ).map((test) => test.path)
    ).toEqual([`${FORK}/browser_a.js`, 'browser/modules/test/unit/test_x.js']);
  });

  it('knows a manifest by a suffixed name or by the moz.build that lists it, and its suite by flavour', async () => {
    const prefs = 'browser/components/preferences';
    await writeTree(dir(), {
      [`${prefs}/moz.build`]:
        'BROWSER_CHROME_MANIFESTS += [\n    "tests/browser-srd.toml",\n    "tests/eval.toml",\n]\n',
      [`${prefs}/tests/browser-srd.toml`]: '["browser_srd.js"]\n',
      [`${prefs}/tests/browser_srd.js`]: '',
      [`${prefs}/tests/eval.toml`]: '["browser_eval.js"]\n',
      [`${prefs}/tests/browser_eval.js`]: '',
      [`${prefs}/tests/Cargo.toml`]: '["browser_cargo.js"]\n',
      [`${prefs}/tests/browser_cargo.js`]: '',
      'netwerk/test/unit/xpcshell-remote.toml': '["test_remote.js"]\n',
      'netwerk/test/unit/test_remote.js': '',
    });
    expect(await resolveTests(dir(), [`${prefs}/tests/browser-srd.toml`])).toEqual([
      { path: `${prefs}/tests/browser_srd.js`, suite: 'mochitest' },
    ]);
    expect((await resolveTests(dir(), [prefs])).map((test) => test.path)).toEqual([
      `${prefs}/tests/browser_eval.js`,
      `${prefs}/tests/browser_srd.js`,
    ]);
    expect(await resolveTests(dir(), [`${prefs}/tests/browser_eval.js`])).toEqual([
      { path: `${prefs}/tests/browser_eval.js`, suite: 'mochitest' },
    ]);
    await expect(resolveTests(dir(), [`${prefs}/tests/browser_cargo.js`])).rejects.toMatchObject({
      code: 'not-a-test',
    });
    expect(await resolveTests(dir(), ['netwerk/test/unit'])).toEqual([
      { path: 'netwerk/test/unit/test_remote.js', suite: 'xpcshell' },
    ]);
  });
});

describe('planDispatches', () => {
  const tests = [
    { path: 'a/browser_1.js', suite: 'mochitest' as const },
    { path: 'a/browser_2.js', suite: 'mochitest' as const },
    { path: 'b/test_1.js', suite: 'xpcshell' as const },
    { path: 'b/test_2.js', suite: 'xpcshell' as const },
  ];

  it('gives each mochitest file a browser of its own and xpcshell one invocation', () => {
    expect(planDispatches(tests, 'shards')).toEqual([
      { suite: 'mochitest', paths: ['a/browser_1.js'], restart: false },
      { suite: 'mochitest', paths: ['a/browser_2.js'], restart: false },
      { suite: 'xpcshell', paths: ['b/test_1.js', 'b/test_2.js'], restart: false },
    ]);
  });

  it('puts mochitest files in one browser, or runs each standalone in an invocation of its own', () => {
    expect(planDispatches(tests, 'one-browser')[0]).toEqual({
      suite: 'mochitest',
      paths: ['a/browser_1.js', 'a/browser_2.js'],
      restart: false,
    });
    // Standalone: an invocation per file, each telling the harness it runs standalone.
    expect(planDispatches(tests, 'standalone').slice(0, 2)).toEqual([
      { suite: 'mochitest', paths: ['a/browser_1.js'], restart: true },
      { suite: 'mochitest', paths: ['a/browser_2.js'], restart: true },
    ]);
    expect(planDispatches(tests, 'standalone')).toHaveLength(3);
  });

  it('splits runAlone mochitest files into dedicated single-file dispatches even under one-browser', () => {
    const withIsolated = [
      { path: 'a/browser_1.js', suite: 'mochitest' as const },
      { path: 'a/browser_perf.js', suite: 'mochitest' as const },
      { path: 'a/browser_2.js', suite: 'mochitest' as const },
    ];
    expect(planDispatches(withIsolated, 'one-browser', ['a/browser_perf.js'])).toEqual([
      { suite: 'mochitest', paths: ['a/browser_1.js', 'a/browser_2.js'], restart: false },
      { suite: 'mochitest', paths: ['a/browser_perf.js'], restart: false },
    ]);
    expect(planDispatches(withIsolated, 'one-browser', ['**/*_perf.js'])).toEqual([
      { suite: 'mochitest', paths: ['a/browser_1.js', 'a/browser_2.js'], restart: false },
      { suite: 'mochitest', paths: ['a/browser_perf.js'], restart: false },
    ]);
  });
});

describe('cutChunks', () => {
  const browser = (path: string): { path: string; suite: Suite } => ({ path, suite: 'mochitest' });
  const unit = (path: string): { path: string; suite: Suite } => ({ path, suite: 'xpcshell' });
  const files = (directory: string, count: number): { path: string; suite: Suite }[] =>
    Array.from({ length: count }, (_, index) => browser(`${directory}/browser_${index}.js`));
  const sizes = (chunks: readonly unknown[][]): number[] => chunks.map((chunk) => chunk.length);

  it('makes each file a chunk where each has a browser of its own, in plan order', () => {
    const tests = files('a', 7);
    for (const mode of ['shards', 'standalone'] as const) {
      const chunks = cutChunks(tests, mode, 3);
      expect(sizes(chunks)).toEqual([1, 1, 1, 1, 1, 1, 1]);
      expect(chunks.flat()).toEqual(tests);
    }
  });

  it('never splits a directory where one browser runs it', () => {
    const tests = [...files('a', 5), ...files('b', 2), ...files('c', 2), ...files('d', 1)];
    const chunks = cutChunks(tests, 'one-browser', 2);
    expect(sizes(chunks)).toEqual([5, 2, 2, 1]);
    for (const chunk of chunks) {
      for (const other of chunks) {
        if (chunk === other) continue;
        const directories = new Set(chunk.map((test) => test.path.split('/')[0]));
        expect(other.some((test) => directories.has(test.path.split('/')[0]))).toBe(false);
      }
    }
    // One directory is one browser, however many are allowed.
    expect(sizes(cutChunks(files('a', 9), 'one-browser', 4))).toEqual([9]);
  });

  it('keeps the xpcshell files together, and cuts nothing for one browser or beside a reftest list', () => {
    const tests = [...files('a', 2), unit('u/test_x.js'), unit('u/test_y.js'), unit('u/test_z.js')];
    expect(cutChunks(tests, 'shards', 4).map((chunk) => chunk.map((test) => test.suite))).toEqual([
      ['mochitest'],
      ['mochitest'],
      ['xpcshell', 'xpcshell', 'xpcshell'],
    ]);
    expect(sizes(cutChunks(tests, 'shards', 1))).toEqual([5]);
    const withList = [...tests, { path: 'layout/reftest.list', suite: 'generic' as const }];
    expect(sizes(cutChunks(withList, 'shards', 4))).toEqual([6]);
  });
});

describe('shuffled', () => {
  it('permutes deterministically by seed without changing its input', () => {
    const items = Array.from({ length: 12 }, (_, index) => index);
    expect(shuffled(items, 7)).toEqual(shuffled(items, 7));
    expect(shuffled(items, 7)).not.toEqual(items);
    expect(shuffled(items, 8)).not.toEqual(shuffled(items, 7));
    expect([...shuffled(items, 7)].sort((a, b) => a - b)).toEqual(items);
    expect(items[0]).toBe(0);
  });
});

describe('checkMachArgument', () => {
  it.each([
    '--setpref=focusmanager.testmode=true',
    '--setpref=layout.css.dpi=96',
    '--timeout=600',
    '--app-path=/abs/dist/bin/browser',
  ])('accepts %s', (arg) => {
    expect(() => {
      checkMachArgument(arg);
    }).not.toThrow();
  });

  it.each([
    '--setpref=marionette.port=2829',
    '--setpref=browser.download.dir=/tmp/x',
    '--log-raw=/tmp/x.jsonl',
    '--headless',
    '--restart-between-tests',
    '--app-path=relative/dir',
    '--profile=/tmp/p',
  ])('refuses %s', (arg) => {
    expect(() => {
      checkMachArgument(arg);
    }).toThrow(expect.objectContaining({ code: 'invalid-argument' }) as Error);
  });
});

describe('planTests', () => {
  it('builds the plan with its defaults', async () => {
    const root = await engine();
    const plan = await planTests(root, { paths: [FORK, 'browser/modules/test/unit'] });
    expect(plan).toMatchObject({ repeat: 1, headed: false });
    expect(plan.tests).toHaveLength(4);
    expect(plan.dispatches.map((entry) => entry.suite)).toEqual([
      'mochitest',
      'mochitest',
      'xpcshell',
    ]);
  });

  it('plans one browser unless more are asked for, and then chunks with their own invocations', async () => {
    const root = await engine();
    const request = { paths: [FORK, 'browser/modules/test/unit'] };
    expect((await planTests(root, request)).chunks).toBeUndefined();
    expect((await planTests(root, { ...request, browsers: 1 })).chunks).toBeUndefined();
    const plan = await planTests(root, { ...request, browsers: 2 });
    expect(plan.chunks?.map((chunk) => [chunk.index, chunk.tests.length])).toEqual([
      [1, 1],
      [2, 1],
      [3, 2],
    ]);
    expect(plan.chunks?.map((chunk) => chunk.dispatches.map((entry) => entry.suite))).toEqual([
      ['mochitest'],
      ['mochitest'],
      ['xpcshell'],
    ]);
    expect(plan.dispatches).toEqual(plan.chunks?.flatMap((chunk) => chunk.dispatches));
    expect(plan.tests).toEqual(plan.chunks?.flatMap((chunk) => chunk.tests));
  });

  it('weighs a chunk by what its files took, a file nobody measured as the median, and deals the weights out by a seed', async () => {
    const root = await engine();
    const request = { paths: [FORK, 'browser/modules/test/unit'], browsers: 2 };
    const weigh = async (more: Partial<TestRequest> = {}): Promise<number[] | undefined> =>
      (await planTests(root, { ...request, ...more })).chunks?.map(({ weight }) => weight);
    expect(await weigh()).toEqual([1, 1, 2]);
    const [first, , third] = (await planTests(root, request)).tests.map(({ path }) => path);
    const weights = new Map([
      [first ?? '', 9_000],
      [third ?? '', 2_000],
      ['gone.js', 3_000],
    ]);
    expect(await weigh({ weights })).toEqual([9_000, 3_000, 5_000]);
    // The seed gives the order the chunks go in, whatever they took: 9 s goes first, 3 s last.
    for (const shuffle of [1, 2, 3, 4]) {
      const order = [9_000, 5_000, 3_000];
      const dealt = shuffled([0, 1, 2], shuffle);
      const expected = [0, 1, 2].map((chunk) => order[dealt.indexOf(chunk)]);
      expect((await weigh({ weights, shuffle }))?.map(Math.round)).toEqual(expected);
    }
  });

  it('gives chunks that weigh the same the order of the seed', async () => {
    const root = await engine();
    const orders = new Set<string>();
    for (const shuffle of [1, 2, 3, 4, 5, 6]) {
      const { chunks = [] } = await planTests(root, { paths: [FORK], browsers: 2, shuffle });
      const order = chunks
        .map((_, at) => at)
        .toSorted((a, b) => (chunks[b]?.weight ?? 0) - (chunks[a]?.weight ?? 0));
      expect(order).toEqual(shuffled([...chunks.keys()], shuffle));
      orders.add(order.join());
    }
    expect(orders.size).toBeGreaterThan(1);
  });

  it('filters skip-if = ["headless"] tests out of multi-file headless sharded plans but keeps them headed', async () => {
    const root = await engine();
    await writeTree(root, {
      'browser/headless-mix/browser.toml': [
        '[DEFAULT]',
        '["browser_ok.js"]',
        '["browser_native_only.js"]',
        'skip-if = ["headless"]',
        '["browser_runif_headed.js"]',
        'run-if = ["!headless"]',
        '',
      ].join('\n'),
      'browser/headless-mix/browser_ok.js': '',
      'browser/headless-mix/browser_native_only.js': '',
      'browser/headless-mix/browser_runif_headed.js': '',
    });
    const headlessPlan = await planTests(root, {
      paths: ['browser/headless-mix'],
      dispatch: 'shards',
      headed: false,
    });
    expect(headlessPlan.tests.map((t) => t.path)).toEqual(['browser/headless-mix/browser_ok.js']);
    expect(headlessPlan.leftOut).toEqual([
      'browser/headless-mix/browser_native_only.js',
      'browser/headless-mix/browser_runif_headed.js',
    ]);
    const headedPlan = await planTests(root, {
      paths: ['browser/headless-mix'],
      dispatch: 'shards',
      headed: true,
    });
    expect(headedPlan.tests).toHaveLength(3);
    expect(headedPlan.leftOut).toBeUndefined();
    // The standalone mode hands each file over alone, too; one browser for all reads the manifest.
    const planned = async (dispatch: 'standalone' | 'one-browser'): Promise<number> =>
      (await planTests(root, { paths: ['browser/headless-mix'], dispatch })).tests.length;
    expect(await planned('standalone')).toBe(1);
    expect(await planned('one-browser')).toBe(3);
    // Of one browser for all, the files that get one of their own are handed over alone.
    const isolated = await planTests(root, {
      paths: ['browser/headless-mix'],
      dispatch: 'one-browser',
      runAlone: ['browser/headless-mix/browser_native_only.js'],
    });
    expect(isolated.leftOut).toEqual(['browser/headless-mix/browser_native_only.js']);
    expect(isolated.dispatches.map(({ paths }) => paths)).toEqual([
      ['browser/headless-mix/browser_ok.js', 'browser/headless-mix/browser_runif_headed.js'],
    ]);
    // So are those that are alone in their directory when several browsers share the directories.
    await writeTree(root, {
      'browser/many/browser.toml': '["browser_a.js"]\n["browser_b.js"]\n',
      'browser/many/browser_a.js': '',
      'browser/many/browser_b.js': '',
    });
    const lone = 'browser/headless-mix/browser_native_only.js';
    const shared = { paths: ['browser/many', lone], dispatch: 'one-browser' as const };
    expect((await planTests(root, { ...shared, browsers: 2 })).leftOut).toEqual([lone]);
    // With nothing else to run they are run: the harness runs a file it is given alone.
    const alone = await planTests(root, {
      paths: headlessPlan.leftOut ?? [],
      dispatch: 'shards',
      headed: false,
    });
    expect(alone.tests).toHaveLength(2);
    expect(alone.leftOut).toBeUndefined();
  });

  describe('files for another system', () => {
    const HERE = 'browser/systems/browser_here.js';
    const MAC = 'browser/systems/browser_mac.js';
    const NOT_LINUX = 'browser/systems/browser_not_linux.js';
    const VERSION = 'browser/systems/browser_version.js';
    const WINDOW = 'browser/systems/browser_window.js';
    const layOut = async (os: string): Promise<string> => {
      const root = await engine();
      await writeTree(root, {
        'obj-fireforge/mozinfo.json': JSON.stringify({ os, debug: false, crashreporter: true }),
        'browser/systems/browser.toml': [
          '["browser_here.js"]',
          'skip-if = ["crashreporter"]',
          '["browser_mac.js"]',
          'run-if = ["os == \'mac\'"]',
          '["browser_not_linux.js"]',
          'skip-if = ["debug", "os == \'linux\'"]',
          '["browser_version.js"]',
          'run-if = ["os_version == \'15.30\'"]',
          '["browser_window.js"]',
          'skip-if = ["headless"]',
          '',
        ].join('\n'),
        'browser/only-mac/browser.toml':
          '[DEFAULT]\nrun-if = ["os == \'mac\'"]\n\n["browser_lone.js"]\n',
        'browser/only-mac/browser_lone.js': '',
        ...Object.fromEntries([HERE, MAC, NOT_LINUX, VERSION, WINDOW].map((path) => [path, ''])),
      });
      return root;
    };
    const ran = (plan: { tests: { path: string }[] }): string[] =>
      plan.tests.map(({ path }) => path);

    it('leaves out what the manifest rules out here, and leaves to the harness what it cannot judge', async () => {
      const root = await layOut('linux');
      const headless = await planTests(root, { paths: ['browser/systems'] });
      expect(ran(headless)).toEqual([HERE, VERSION]);
      expect(headless.leftOut).toEqual([MAC, NOT_LINUX, WINDOW]);
      expect(headless.elsewhere).toEqual([MAC, NOT_LINUX]);
      const headed = await planTests(root, { paths: ['browser/systems'], headed: true });
      expect(ran(headed)).toEqual([HERE, VERSION, WINDOW]);
      expect(headed.leftOut).toEqual([MAC, NOT_LINUX]);
    });

    it('runs them where they belong', async () => {
      const plan = await planTests(await layOut('mac'), { paths: ['browser/systems'] });
      expect(ran(plan)).toEqual([HERE, MAC, NOT_LINUX, VERSION]);
      expect(plan.elsewhere).toBeUndefined();
    });

    it('runs a file that is only for headless runs, with others and alone', async () => {
      const root = await layOut('linux');
      const only = ['run-if.js', 'skip-if.js', 'either.js'].map((name) => `browser/only/${name}`);
      await writeTree(root, {
        'browser/only/browser.toml': [
          '["run-if.js"]',
          'run-if = ["headless"]',
          '["skip-if.js"]',
          'skip-if = ["os == \'linux\' && !headless"]',
          '["either.js"]',
          'run-if = ["os == \'mac\'", "headless"]',
          '',
        ].join('\n'),
        ...Object.fromEntries(only.map((path) => [path, ''])),
      });
      const alone = await planTests(root, { paths: ['browser/only'] });
      expect(ran(alone).sort()).toEqual([...only].sort());
      expect(alone.leftOut).toBeUndefined();
      const beside = await planTests(root, { paths: ['browser/only', HERE] });
      expect(beside.tests).toHaveLength(4);
    });

    it('refuses a directory that holds nothing else, and runs a file named by itself', async () => {
      const root = await layOut('linux');
      await expect(planTests(root, { paths: ['browser/only-mac'] })).rejects.toMatchObject({
        code: 'no-tests',
        message: expect.stringContaining('browser/only-mac/browser_lone.js') as string,
      });
      const lone = await planTests(root, { paths: ['browser/only-mac/browser_lone.js'] });
      expect(ran(lone)).toEqual(['browser/only-mac/browser_lone.js']);
      expect(lone.leftOut).toBeUndefined();
      const both = await planTests(root, { paths: [MAC, NOT_LINUX] });
      expect(ran(both)).toEqual([MAC, NOT_LINUX]);
      await writeTree(root, {
        'browser/only-mac/browser.toml':
          '[DEFAULT]\nrun-if = ["os == \'mac\'"]\n\n["browser_lone.js"]\n["browser_other.js"]\n',
        'browser/only-mac/browser_other.js': '',
      });
      const named = await planTests(root, {
        paths: ['browser/only-mac/browser_lone.js', 'browser/only-mac'],
      });
      expect(ran(named)).toEqual(['browser/only-mac/browser_lone.js']);
      expect(named.elsewhere).toEqual(['browser/only-mac/browser_other.js']);
    });
  });

  it('retains compound INI skip-if expressions and ORed multi-item run-if expressions in headless sharded plans', async () => {
    const root = await engine();
    await writeTree(root, {
      'browser/headless-compound/browser.ini': [
        '[browser_win_only.js]',
        "skip-if = os == 'win' && headless",
        '[browser_always_headed.js]',
        'skip-if = headless',
        '[browser_either.js]',
        'skip-if =',
        "  os == 'win' # not yet",
        '  headless',
        '',
      ].join('\n'),
      'browser/headless-compound/browser_win_only.js': '',
      'browser/headless-compound/browser_either.js': '',
      'browser/headless-compound/browser_always_headed.js': '',
      'browser/headless-or/browser.toml': [
        '[DEFAULT]',
        'run-if = ["!headless"]',
        '["browser_or_mac.js"]',
        'run-if = ["!headless", "os == \'mac\'"]',
        '["browser_inherited.js"]',
        '',
      ].join('\n'),
      'obj-fireforge/mozinfo.json': '{"os": "mac"}',
      'browser/headless-or/browser_or_mac.js': '',
      'browser/headless-or/browser_inherited.js': '',
    });
    const iniPlan = await planTests(root, {
      paths: ['browser/headless-compound'],
      dispatch: 'shards',
      headed: false,
    });
    expect(iniPlan.tests.map((t) => t.path)).toEqual([
      'browser/headless-compound/browser_win_only.js',
    ]);
    const tomlPlan = await planTests(root, {
      paths: ['browser/headless-or'],
      dispatch: 'shards',
      headed: false,
    });
    expect(tomlPlan.tests.map((t) => t.path)).toEqual(['browser/headless-or/browser_or_mac.js']);
  });

  it.each([
    [{ paths: [] }, 'at least one test path'],
    [{ paths: [FORK], env: { FIREFORGE_TEST_RUN: 'x' } }, 'cannot set FIREFORGE_TEST_RUN'],
    [{ paths: [FORK], env: { 'BAD-NAME': 'x' } }, 'cannot set BAD-NAME'],
    [{ paths: ['browser/modules/test/unit'], shuffle: 3 }, 'selects none'],
    [
      { paths: ['layout/reftests/fork'], coverageDir: '/tmp/cov' },
      'reftest manifests have no coverage',
    ],
    [{ paths: [FORK], machArgs: ['--headless'] }, 'is not accepted'],
    [{ paths: [FORK], browsers: 0 }, '--browsers must be at least 1'],
    [{ paths: [FORK], browsers: 2, headed: true }, 'needs headless runs'],
    [{ paths: [FORK], browsers: 2, coverageDir: '/tmp/cov' }, 'one browser at a time'],
  ])('refuses %j', async (request, message) => {
    const root = await engine();
    await expect(planTests(root, request)).rejects.toMatchObject({
      code: 'invalid-argument',
      message: expect.stringContaining(message) as string,
    });
  });
});
