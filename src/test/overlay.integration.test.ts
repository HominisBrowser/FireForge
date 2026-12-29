// SPDX-License-Identifier: EUPL-1.2
/**
 * Negative controls laid over a clone of the built application. The stand-in
 * build installs engine files into its application as links and as copies,
 * and the stand-in harness goes red at a test unless the application it was
 * pointed at holds a text, so what a control's browser read is known from
 * its reds and from the mach log, never from elapsed time.
 */
import { readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { readHostLocks } from '../engine/hostLocks.js';
import type { Workspace } from '../engine/workspace.js';
import { captureWorktree } from '../git/capture.js';
import { FireForgeError } from '../kernel/errors.js';
import { listDir, pathInfo } from '../kernel/fs.js';
import { isProcessAlive } from '../kernel/process/identity.js';
import { useMachSandbox } from '../testing/engine.js';
import { installFile, type MachScript, readMachLog, scriptMach } from '../testing/firefox.js';
import { lineDiff } from '../testing/git.js';
import { calls, makeTestWorkspace, TEST_PATHS } from '../testing/harness.js';
import { countScans } from '../testing/scanner.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { controlSession, proveBaselines, runControl } from './control.js';
import { appArguments, planOverlay, withOverlay } from './overlay.js';
import { planTests, type TestPlan } from './plan.js';
import { runTests } from './run.js';
import { buildIdentity } from './runDirectory.js';

const dir = useTempDir();
const logged = useMachSandbox();

const { browserA: A, browserB: B, browserSupport: HEAD, xpcshellX: X } = TEST_PATHS;
const BROWSER_JS = 'browser/base/content/browser.js';
const SERVICE = 'toolkit/components/example/service.sys.mjs';
const PANEL = 'browser/base/content/panel.inc.xhtml';
const COMPILED = 'toolkit/components/example/Service.cpp';
const TWICE = 'toolkit/components/example/twice.sys.mjs';

/** Where the stand-in build puts the files, under `dist/bin` and the bundle's `Contents/Resources`. */
const AT = {
  browser: 'browser/chrome/browser/content/browser/browser.js',
  service: 'modules/service.sys.mjs',
  panel: 'browser/chrome/browser/content/browser/panel.xhtml',
  twice: 'modules/twice.sys.mjs',
  twiceAgain: 'browser/modules/twice.sys.mjs',
  head: 'modules/head.js',
};

const FILES = {
  [PANEL]: '<panel title="baseline"/>\n',
  [COMPILED]: 'int version = 1;\n',
  [TWICE]: 'export const twice = 1;\n',
  ...installFile({
    links: {
      [AT.browser]: BROWSER_JS,
      [AT.service]: SERVICE,
      [AT.twice]: TWICE,
      [AT.twiceAgain]: TWICE,
      [AT.head]: HEAD,
    },
    copies: { [AT.panel]: PANEL },
    tests: { 'browser/base/content/test/fork/head.js': HEAD },
  }),
};

const titleDiff = (to: string): string =>
  lineDiff(
    BROWSER_JS,
    'export const browserTitle = "baseline";',
    `export const browserTitle = "${to}";`
  );
const versionDiff = lineDiff(SERVICE, 'export const version = 1;', 'export const version = 2;');

/** The reds of the stand-in harness: a test fails unless the application holds the text. */
const READS = {
  title: { file: AT.browser, holds: '"baseline"', test: A, red: 'the title is the baseline' },
  version: { file: AT.service, holds: 'version = 1', test: B, red: 'the version is 1' },
  panel: { file: AT.panel, holds: '"baseline"', test: A, red: 'the panel is the baseline' },
  twice: { file: AT.twice, holds: 'twice = 1', test: A, red: 'the first copy holds 1' },
  twiceAgain: { file: AT.twiceAgain, holds: 'twice = 1', test: B, red: 'the second copy holds 1' },
};

const harness = (...reads: (typeof READS)[keyof typeof READS][]): MachScript => ({
  harness: { reads },
});

const GO = '.mach-state/go';

interface Fixture {
  ws: Workspace;
  /** Writes a diff and gives its path. */
  diff: (name: string, text: string) => Promise<string>;
}

async function fixture(
  script: MachScript,
  config: Readonly<Record<string, unknown>> = {}
): Promise<Fixture> {
  const ws = await makeTestWorkspace(dir(), config, FILES);
  await scriptMach(ws.engineDir, 'mochitest', script);
  return {
    ws,
    diff: async (name, text) => {
      const path = join(dir(), `${name}.diff`);
      await writeFile(path, text);
      return path;
    },
  };
}

/** The applications the harnesses of a workspace were pointed at, one per call that was. */
const pointedAt = async (ws: Workspace, command = 'mochitest'): Promise<string[]> =>
  (await calls(ws, command)).flatMap((args) =>
    args
      .filter((arg) => arg.startsWith('--appname=') || arg.startsWith('--xpcshell='))
      .map((arg) => dirname(dirname(dirname(arg.slice(arg.indexOf('=') + 1)))))
  );

const clones = async (ws: Workspace): Promise<string[]> =>
  (await listDir(join(ws.stateDir, 'overlays'))).map((entry) => entry.name);

const bundle = (ws: Workspace): string => join(ws.objDir, 'dist', 'Synthetic.app');

const plan = (ws: Workspace, ...paths: string[]): Promise<TestPlan> =>
  planTests(ws.engineDir, { paths });

describe.skipIf(process.platform !== 'darwin')(
  'a control laid over a clone of the application',
  () => {
    it('is caught without touching the engine or building, and leaves no clone', async () => {
      const { ws, diff } = await fixture(harness(READS.title));
      const tests = await plan(ws, A);
      const tree = await captureWorktree(ws.engineDir);
      const builds = (await calls(ws, 'build')).length;

      const result = await runControl(ws, tests, {
        diff: await diff('title', titleDiff('mutated')),
        expect: [READS.title.red],
        overlay: 'on',
      });

      expect(result).toMatchObject({ outcome: 'caught', via: 'overlay', targets: [BROWSER_JS] });
      expect(result.overlay).toBeUndefined();
      expect(result.restoreBuild).toBeUndefined();
      expect(result.mutated?.built).toBeUndefined();
      expect((await calls(ws, 'build')).length).toBe(builds);
      expect(await captureWorktree(ws.engineDir)).toBe(tree);
      expect(await pathInfo(join(ws.stateDir, 'journals', 'negative-control'))).toBeUndefined();
      // The unmutated run started the built application; the mutated one a clone under the workspace's state.
      const apps = await pointedAt(ws);
      expect(apps).toHaveLength(1);
      expect(apps[0]).toMatch(/overlays\/app-[^/]+\/Synthetic\.app$/);
      expect(dirname(dirname(apps[0] ?? ''))).toBe(join(ws.stateDir, 'overlays'));
      expect(await clones(ws)).toEqual([]);
      // The built application still links to the engine.
      expect(await readlink(join(bundle(ws), 'Contents', 'Resources', AT.browser))).toBe(
        join(ws.engineDir, BROWSER_JS)
      );
    });

    it('ends the browser of the clone when it outlived its harness', async () => {
      const { ws, diff } = await fixture({ harness: { reads: [READS.title], browser: true } });
      const result = await runControl(ws, await plan(ws, A), {
        diff: await diff('title', titleDiff('mutated')),
        expect: [READS.title.red],
        overlay: 'on',
      });
      const pids = (await readFile(join(ws.engineDir, '.mach-state', 'browsers'), 'utf8'))
        .trim()
        .split('\n')
        .map(Number);
      const alive = pids.filter(isProcessAlive);
      for (const pid of alive) process.kill(pid, 'SIGKILL');
      expect(result).toMatchObject({ outcome: 'caught', via: 'overlay' });
      // One browser of the built application, and one of the clone.
      expect(pids).toHaveLength(2);
      expect(alive).toEqual([]);
      // The browser ends with its content processes, before it can replace one of them.
      expect(logged()).not.toContain('Process cleanup is inconclusive');
    });

    it('looks at the engine once, and once more after each run of its tests', async () => {
      const { ws, diff } = await fixture(harness(READS.title));
      const tests = await plan(ws, A);
      const request = {
        diff: await diff('title', titleDiff('mutated')),
        expect: [READS.title.red],
        overlay: 'on' as const,
      };
      const scans = await countScans(dir());
      const first = await runControl(ws, tests, request);
      expect(first).toMatchObject({ outcome: 'caught', via: 'overlay', baseline: { pass: true } });
      expect(await scans()).toBe(3);
      const second = await runControl(ws, tests, request);
      expect(second).toMatchObject({ outcome: 'caught', via: 'overlay' });
      expect(second.baseline).toBeUndefined();
      expect(await scans()).toBe(2);
    });

    it('replaces every place the application holds the file at', async () => {
      const { ws, diff } = await fixture(harness(READS.twice, READS.twiceAgain));
      const result = await runControl(ws, await plan(ws, A, B), {
        diff: await diff(
          'twice',
          lineDiff(TWICE, 'export const twice = 1;', 'export const twice = 2;')
        ),
        expect: [READS.twice.red, READS.twiceAgain.red],
        overlay: 'on',
      });
      expect(result).toMatchObject({ outcome: 'caught', via: 'overlay' });
    });

    it('takes over the clone of the control before it without the mutation of that one', async () => {
      const { ws, diff } = await fixture(harness(READS.title));
      const tests = await plan(ws, A);
      const session = controlSession(ws);
      const control = async (name: string, text: string): ReturnType<typeof runControl> =>
        runControl(
          ws,
          tests,
          { diff: await diff(name, text), expect: [READS.title.red], overlay: 'on' },
          {},
          session
        );
      expect(await control('title', titleDiff('mutated'))).toMatchObject({ outcome: 'caught' });
      const [left = ''] = await clones(ws);
      // Nothing the test reads changes here, so only what the first control left could redden it.
      expect(await control('version', versionDiff)).toMatchObject({ outcome: 'missed' });
      expect(await clones(ws)).toEqual([left]);
      expect((await pointedAt(ws)).map((app) => basename(dirname(app)))).toEqual([left, left]);
      await session.overlayPool?.close();
      expect(await clones(ws)).toEqual([]);
    });

    it('clones the application anew once the engine was built again', async () => {
      const { ws, diff } = await fixture(harness(READS.title));
      const tests = await plan(ws, A);
      const session = controlSession(ws);
      const control = {
        diff: await diff('title', titleDiff('mutated')),
        expect: [READS.title.red],
        overlay: 'on' as const,
      };
      await runControl(ws, tests, control, {}, session);
      await writeTree(ws.engineDir, { [COMPILED]: 'int version = 2;\n' });
      const { tree } = await runTests(ws, tests, { build: true });
      session.engineTree = tree;
      expect(await runControl(ws, tests, control, {}, session)).toMatchObject({
        outcome: 'caught',
        via: 'overlay',
      });
      const [before, after] = await pointedAt(ws);
      expect(after).not.toBe(before);
      await session.overlayPool?.close();
    });

    it('runs two controls of one workspace at once, each seeing only its own mutation, each with a browser slot', async () => {
      const { ws, diff } = await fixture(harness(READS.title, READS.version));
      await writeTree(ws.project.host.root, { 'host.json': JSON.stringify({ browserSlots: 2 }) });
      const tests = await plan(ws, A, B);
      const session = controlSession();
      session.engineTurn = () => Promise.reject(new Error('a control asked for the engine'));
      await proveBaselines(ws, [tests], session);
      const tree = await captureWorktree(ws.engineDir);
      // From here every harness stays at work until the test lets it go.
      await scriptMach(ws.engineDir, 'mochitest', {
        ...harness(READS.title, READS.version),
        waitFor: GO,
      });

      const first = runControl(
        ws,
        tests,
        {
          diff: await diff('title', titleDiff('mutated')),
          expect: [READS.title.red],
          overlay: 'on',
        },
        {},
        session
      );
      const second = runControl(
        ws,
        tests,
        { diff: await diff('version', versionDiff), expect: [READS.version.red], overlay: 'on' },
        {},
        session
      );
      await vi.waitFor(
        async () => {
          expect(await pointedAt(ws)).toHaveLength(2);
        },
        { timeout: 30_000 }
      );
      const [one = '', two = ''] = await pointedAt(ws);
      expect(one).not.toBe(two);
      const held = async (app: string, place: string): Promise<string> =>
        readFile(join(app, 'Contents', 'Resources', place), 'utf8');
      const mutations = await Promise.all(
        [one, two].map(async (app) =>
          [await held(app, AT.browser), await held(app, AT.service)].join('')
        )
      );
      expect(mutations.sort()).toEqual(
        [
          'export const browserTitle = "baseline";\nexport const version = 2;\n',
          'export const browserTitle = "mutated";\nexport const version = 1;\n',
        ].sort()
      );
      expect(await captureWorktree(ws.engineDir)).toBe(tree);
      expect((await readHostLocks(ws.project.host)).browsers).toMatchObject({
        slots: 2,
        holders: [{ mode: 'shared' }, { mode: 'shared' }],
      });
      await writeTree(ws.engineDir, { [GO]: '' });

      expect(await first).toMatchObject({ outcome: 'caught', via: 'overlay' });
      expect(await second).toMatchObject({ outcome: 'caught', via: 'overlay' });
      expect((await readHostLocks(ws.project.host)).browsers.holders).toEqual([]);
      expect(await clones(ws)).toEqual([]);
      expect(await captureWorktree(ws.engineDir)).toBe(tree);
    });

    it('judges nothing when the engine changed while the clone was tested, and mutates the changed engine no second time', async () => {
      const { ws, diff } = await fixture(harness(READS.title));
      const tests = await plan(ws, A);
      const session = controlSession();
      session.engineTurn = () => Promise.reject(new Error('the control asked for the engine'));
      await proveBaselines(ws, [tests], session);
      const tree = await captureWorktree(ws.engineDir);
      await scriptMach(ws.engineDir, 'mochitest', { ...harness(READS.title), waitFor: GO });
      const control = {
        diff: await diff('title', titleDiff('mutated')),
        expect: [READS.title.red],
        overlay: 'on' as const,
      };
      const running = runControl(ws, tests, control, {}, session);
      await waitUntil(async () => (await pointedAt(ws)).length === 1, 'the harness over the clone');
      await writeTree(ws.engineDir, { [TWICE]: 'export const twice = 2;\n', [GO]: '' });

      const result = await running;
      expect(result).toMatchObject({ outcome: 'inconclusive', via: 'overlay', engine: tree });
      expect(result.why).toContain('the engine changed');
      // The next control of the session looks at the engine again instead of taking the tree it had.
      expect(session.engineTree).toBeUndefined();
      expect(session.buildFreshFor).toBeUndefined();
    });

    it('does not change an engine that changed while the control waited for its turn at it', async () => {
      const { ws, diff } = await fixture(harness(READS.panel));
      const tests = await plan(ws, A);
      const session = controlSession();
      session.engineTurn = async (change) => {
        await writeTree(ws.engineDir, { [TWICE]: 'export const twice = 2;\n' });
        return change();
      };
      await proveBaselines(ws, [tests], session);
      const tree = await captureWorktree(ws.engineDir);
      const calledBefore = (await readMachLog(ws.engineDir)).length;
      const control = {
        diff: await diff(
          'panel',
          lineDiff(PANEL, '<panel title="baseline"/>', '<panel title="mutated"/>')
        ),
        expect: [READS.panel.red],
        overlay: 'on' as const,
      };
      const result = await runControl(ws, tests, control, {}, session);
      expect(result).toMatchObject({ outcome: 'inconclusive', engine: tree });
      expect(result.why).toContain('while the control waited for its turn');
      expect(result.mutated).toBeUndefined();
      expect(await readMachLog(ws.engineDir)).toHaveLength(calledBefore);
      // The next control of the session looks at the engine again, and owes no build of it.
      expect(session.engineTree).toBeUndefined();
      expect(session.restoreOwed).toBe(false);
    });

    it('points an xpcshell harness at the clone`s own xpcshell', async () => {
      const { ws, diff } = await fixture({});
      await scriptMach(ws.engineDir, 'xpcshell-test', {
        harness: { reads: [{ ...READS.version, test: X }] },
      });
      const result = await runControl(ws, await plan(ws, X), {
        diff: await diff('version', versionDiff),
        expect: [READS.version.red],
        overlay: 'on',
      });
      expect(result).toMatchObject({ outcome: 'caught', via: 'overlay' });
      const shells = (await calls(ws, 'xpcshell-test'))
        .flat()
        .filter((arg) => arg.startsWith('--xpcshell='));
      expect(shells).toHaveLength(1);
      expect(shells[0]).toMatch(/overlays\/app-[^/]+\/Synthetic\.app\/Contents\/MacOS\/xpcshell$/);
    });

    it('takes only "caught" from a clone: a mutation the clone does not carry to the browser runs once more in the engine', async () => {
      const { ws, diff } = await fixture(harness({ ...READS.title, file: 'unlisted.js' }));
      // The application reads the file at a place no install manifest names.
      await symlink(
        join(ws.engineDir, BROWSER_JS),
        join(bundle(ws), 'Contents', 'Resources', 'unlisted.js')
      );
      const tests = await plan(ws, A);
      const session = controlSession();
      await proveBaselines(ws, [tests], session);
      const greens = async (): Promise<unknown> =>
        (JSON.parse(await readFile(ws.paths.state, 'utf8')) as { test: unknown }).test;
      const recorded = await greens();
      expect(recorded).toMatchObject({ greens: { runs: [{ tests: [A] }] } });
      const builds = (await calls(ws, 'build')).length;

      const result = await runControl(
        ws,
        tests,
        {
          diff: await diff('title', titleDiff('mutated')),
          expect: [READS.title.red],
          overlay: 'on',
        },
        {},
        session
      );

      expect(result).toMatchObject({ outcome: 'caught', via: 'engine' });
      expect(result.overlay).toMatch(/^over a clone of the application it read missed/);
      expect(await pointedAt(ws)).toHaveLength(1);
      // The application links to the file, so the engine's mutation needs no build either.
      expect((await calls(ws, 'build')).length).toBe(builds);
      expect(await clones(ws)).toEqual([]);
      // Green over the clone, red in the engine: both ran the mutation, and the engine's green stands.
      expect(await greens()).toEqual(recorded);
    });

    it.each([
      {
        name: 'a file the build copies or preprocesses',
        path: PANEL,
        text: lineDiff(PANEL, '<panel title="baseline"/>', '<panel title="mutated"/>'),
        reads: READS.panel,
        why: /the build copies or preprocesses browser\/base\/content\/panel\.inc\.xhtml/,
        outcome: 'caught',
      },
      {
        name: 'a compiled file',
        path: COMPILED,
        text: lineDiff(COMPILED, 'int version = 1;', 'int version = 2;'),
        reads: READS.title,
        why: /no install manifest of the build names toolkit\/components\/example\/Service\.cpp/,
        outcome: 'missed',
      },
      {
        name: 'a file the build also installs outside the application',
        path: HEAD,
        text: [
          `diff --git a/${HEAD} b/${HEAD}`,
          `--- a/${HEAD}`,
          `+++ b/${HEAD}`,
          '@@ -0,0 +1 @@',
          '+// mutated',
          '',
        ].join('\n'),
        reads: READS.title,
        why: /also installs browser\/base\/content\/test\/fork\/head\.js outside the application \(_tests\//,
        outcome: 'missed',
      },
      {
        name: 'a file the mutation adds',
        path: 'browser/base/content/added.js',
        text: [
          'diff --git a/browser/base/content/added.js b/browser/base/content/added.js',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/browser/base/content/added.js',
          '@@ -0,0 +1 @@',
          '+// added',
          '',
        ].join('\n'),
        reads: READS.title,
        why: /the mutation adds browser\/base\/content\/added\.js/,
        outcome: 'missed',
      },
    ])('runs $name in the engine', async ({ path, text, reads, why, outcome }) => {
      const { ws, diff } = await fixture(harness(reads));
      const builds = (await calls(ws, 'build')).length;
      const result = await runControl(ws, await plan(ws, A), {
        diff: await diff('engine', text),
        expect: [reads.red],
        overlay: 'on',
      });
      expect(result).toMatchObject({ outcome, via: 'engine', targets: [path] });
      expect(result.overlay).toMatch(/^not laid over a clone of the application: /);
      expect(result.overlay).toMatch(why);
      expect(await pointedAt(ws)).toEqual([]);
      // What the application holds as a copy reaches it through a build, as it always did.
      if (path === PANEL) expect((await calls(ws, 'build')).length).toBeGreaterThan(builds);
      expect(await pathInfo(join(ws.stateDir, 'overlays'))).toBeUndefined();
      expect(logged()).toContain('The control runs in the engine');
    });

    it('runs in the engine when one file of several cannot travel over a clone', async () => {
      const { ws, diff } = await fixture(harness(READS.title, { ...READS.panel, test: B }));
      const result = await runControl(ws, await plan(ws, A, B), {
        diff: await diff(
          'both',
          titleDiff('mutated') +
            lineDiff(PANEL, '<panel title="baseline"/>', '<panel title="mutated"/>')
        ),
        expect: [READS.title.red, READS.panel.red],
        overlay: 'on',
      });
      expect(result).toMatchObject({ outcome: 'caught', via: 'engine' });
      expect(await pointedAt(ws)).toEqual([]);
    });

    it('is not taken when the application holds a second copy that would stay without the mutation', async () => {
      const { ws, diff } = await fixture(harness(READS.twice));
      // One of the two places is no link to the engine file: a copy the clone could not mutate through the manifest alone.
      const second = join(bundle(ws), 'Contents', 'Resources', AT.twiceAgain);
      await rm(second);
      await writeFile(second, 'export const twice = 1;\n');
      const result = await runControl(ws, await plan(ws, A), {
        diff: await diff(
          'twice',
          lineDiff(TWICE, 'export const twice = 1;', 'export const twice = 2;')
        ),
        expect: [READS.twice.red],
        overlay: 'on',
      });
      expect(result).toMatchObject({ outcome: 'caught', via: 'engine' });
      expect(result.overlay).toMatch(
        /the application does not hold Contents\/Resources\/browser\/modules\/twice\.sys\.mjs as a link/
      );
      expect(await pointedAt(ws)).toEqual([]);
    });

    it('runs in the engine where the file system makes no clone, and copies nothing', async () => {
      const { ws, diff } = await fixture(harness(READS.title));
      const asked: string[] = [];
      const result = await runControl(ws, await plan(ws, A), {
        diff: await diff('title', titleDiff('mutated')),
        expect: [READS.title.red],
        overlay: 'on',
        clone: (source) => {
          asked.push(source);
          return Promise.reject(
            new FireForgeError(
              'clone-unsupported',
              'Cannot clone copy-on-write: not supported here'
            )
          );
        },
      });
      expect(asked).toEqual([bundle(ws)]);
      expect(result).toMatchObject({ outcome: 'caught', via: 'engine' });
      expect(result.overlay).toMatch(
        /the file system makes no copy-on-write clone of the application/
      );
      expect(await pointedAt(ws)).toEqual([]);
      expect(await clones(ws)).toEqual([]);
    });

    it('stays with the engine unless asked: the default never clones', async () => {
      const { ws, diff } = await fixture(harness(READS.title));
      const result = await runControl(ws, await plan(ws, A), {
        diff: await diff('title', titleDiff('mutated')),
        expect: [READS.title.red],
      });
      expect(result.outcome).toBe('caught');
      expect(result.via).toBeUndefined();
      expect(result.overlay).toBeUndefined();
      expect(await pointedAt(ws)).toEqual([]);
      expect(await pathInfo(join(ws.stateDir, 'overlays'))).toBeUndefined();
    });

    it('is not taken while the build still holds the mutation of an earlier control', async () => {
      const { ws, diff } = await fixture(harness(READS.title, READS.panel));
      const tests = await plan(ws, A);
      const session = controlSession();
      const panel = await runControl(
        ws,
        tests,
        {
          diff: await diff(
            'panel',
            lineDiff(PANEL, '<panel title="baseline"/>', '<panel title="mutated"/>')
          ),
          expect: [READS.panel.red],
          overlay: 'on',
        },
        {},
        session
      );
      expect(panel).toMatchObject({ outcome: 'caught', via: 'engine', restoreBuild: 'deferred' });
      expect(session.restoreOwed).toBe(true);
      const title = await runControl(
        ws,
        tests,
        {
          diff: await diff('title', titleDiff('mutated')),
          expect: [READS.title.red],
          overlay: 'on',
        },
        {},
        session
      );
      expect(title).toMatchObject({ outcome: 'caught', via: 'engine' });
      expect(title.overlay).toMatch(
        /the workspace's build still holds the mutation of an earlier control/
      );
      expect(await pointedAt(ws)).toEqual([]);
    });

    it('is not handed to a run that names its application directory itself', async () => {
      const { ws } = await fixture(harness(READS.title));
      const tests = await planTests(ws.engineDir, {
        paths: [A],
        machArgs: ['--app-path=/elsewhere/browser'],
      });
      const refusal = await planOverlay(
        ws,
        tests,
        [{ path: BROWSER_JS, original: Buffer.from('a'), mutated: Buffer.from('b') }],
        await buildIdentity(ws)
      );
      expect(refusal).toEqual({
        refused: 'the run names its application directory itself (--app-path=/elsewhere/browser)',
      });
    });
  }
);

describe.skipIf(process.platform !== 'darwin')('the clone of a control', () => {
  it('is removed when the run against it throws', async () => {
    const { ws } = await fixture(harness(READS.title));
    const files = [
      {
        path: BROWSER_JS,
        original: Buffer.from('export const browserTitle = "baseline";\n'),
        mutated: Buffer.from('export const browserTitle = "mutated";\n'),
      },
    ];
    const overlay = await planOverlay(ws, await plan(ws, A), files, await buildIdentity(ws));
    if ('refused' in overlay) throw new Error(overlay.refused);
    let seen = '';
    await expect(
      withOverlay(ws, overlay, files, async (app) => {
        seen = app.dir;
        expect(await readFile(join(app.dir, 'Contents', 'Resources', AT.browser), 'utf8')).toBe(
          'export const browserTitle = "mutated";\n'
        );
        // What the mutation does not name still links into the engine.
        expect(await readlink(join(app.dir, 'Contents', 'Resources', AT.service))).toBe(
          join(ws.engineDir, SERVICE)
        );
        throw new Error('the run was ended');
      })
    ).rejects.toThrow('the run was ended');
    expect(seen).not.toBe('');
    expect(await pathInfo(seen)).toBeUndefined();
    expect(await clones(ws)).toEqual([]);
    expect(await readFile(join(ws.engineDir, BROWSER_JS), 'utf8')).toBe(
      'export const browserTitle = "baseline";\n'
    );
  });

  it('is removed by the next run of the workspace when the command that made it was killed', async () => {
    const { ws } = await fixture(harness(READS.title));
    const left = join(ws.stateDir, 'overlays', 'app-killed');
    await writeTree(left, { 'Synthetic.app/Contents/Resources/x.js': 'left behind\n' });
    expect((await runTests(ws, await plan(ws, A))).pass).toBe(true);
    expect(await pathInfo(left)).toBeUndefined();
  });
});

describe('the arguments that point a harness at another application', () => {
  const app = {
    dir: '/state/overlays/app-1/Mine.app',
    built: '/obj/dist/Mine.app',
    binary: 'mine',
  };

  // The paths are built with the host's separator, as the harness receives them.
  it('name the browser binary for mochitest', () => {
    expect(appArguments(app, 'mochitest', [])).toEqual([
      `--appname=${join(app.dir, 'Contents', 'MacOS', 'mine')}`,
    ]);
  });

  it('name the xpcshell of the bundle, and move an application directory inside the built bundle into it', () => {
    const xpcshell = `--xpcshell=${join(app.dir, 'Contents', 'MacOS', 'xpcshell')}`;
    expect(
      appArguments(app, 'xpcshell', ['--app-path=/obj/dist/Mine.app/Contents/Resources/browser'])
    ).toEqual([xpcshell, `--app-path=${join(app.dir, 'Contents', 'Resources', 'browser')}`]);
    // One outside the bundle is what the caller's build has: it stays.
    expect(appArguments(app, 'xpcshell', ['--app-path=/obj/dist/bin/browser'])).toEqual([
      xpcshell,
      '--app-path=/obj/dist/bin/browser',
    ]);
  });
});

describe.skipIf(process.platform === 'darwin')(
  'where the build leaves no application bundle',
  () => {
    it('a control runs in the engine', async () => {
      const { ws, diff } = await fixture(harness(READS.title));
      const result = await runControl(ws, await plan(ws, A), {
        diff: await diff('title', titleDiff('mutated')),
        expect: [READS.title.red],
        overlay: 'on',
      });
      expect(result).toMatchObject({ via: 'engine' });
      expect(result.overlay).toMatch(/the build left no macOS application bundle to clone/);
    });
  }
);
