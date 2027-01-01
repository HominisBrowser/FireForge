// SPDX-License-Identifier: EUPL-1.2
/**
 * Test copies of a synthetic build: what goes into one, what keeps one from
 * being made, and whole runs from one with a stand-in for the harness's Python.
 */
import {
  chmod,
  lstat,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { forgetBuild } from '../engine/appRecords.js';
import { build } from '../engine/build.js';
import type { Workspace } from '../engine/workspace.js';
import { captureWorktree } from '../git/capture.js';
import { ExitCode } from '../kernel/errors.js';
import { exists, walkFiles } from '../kernel/fs.js';
import { isProcessAlive } from '../kernel/process/identity.js';
import { resetShutdown, runShutdown } from '../kernel/signals.js';
import { sleep } from '../kernel/time.js';
import { hostPaths } from '../project/project.js';
import { useMachSandbox } from '../testing/engine.js';
import { readMachLog } from '../testing/firefox.js';
import {
  DIRECT_ENGINE_FILES,
  directScript,
  harnessScript,
  layDirectHarness,
  makeTestWorkspace,
  TEST_PATHS,
} from '../testing/harness.js';
import { sourceUrl, type StartedProcess, startScript } from '../testing/script.js';
import { type FileTree, useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { readTestDurations, saveDispatchDurations } from './durations.js';
import { ENGINE_MARKER } from './host.js';
import { planDispatches, planTests, type TestPlan, type TestRequest } from './plan.js';
import { type RunOptions, runTests, type TestRunResult } from './run.js';
import { isRecordedGreen } from './runDirectory.js';
import {
  clearDeadCopies,
  copyRefusal,
  expectedMs,
  listTestCopies,
  makeTestCopy,
  type TestCopy,
  withTestCopy,
} from './testCopy.js';
import { runReport } from './verdict.js';

vi.mock('../engine/appRecords.js', async (importActual) => {
  const actual = await importActual<typeof import('../engine/appRecords.js')>();
  return { ...actual, forgetBuild: vi.fn(actual.forgetBuild) };
});
vi.mock('../git/capture.js', async (importActual) => {
  const actual = await importActual<typeof import('../git/capture.js')>();
  return { ...actual, captureWorktree: vi.fn(actual.captureWorktree) };
});

const dir = useTempDir();
const printed = useMachSandbox();

const { browserA: A, xpcshellDir: UNIT, xpcshellX: X, xpcshellY: Y } = TEST_PATHS;
const says = (): string => join(dir(), 'says');
const go = (): string => join(dir(), 'go');
/** The environment of the harness's Python. */
let environment = '';

/** A pool workspace with a build a copy can be made of; its harness plays green `files`. */
async function built(
  options: { config?: Record<string, unknown>; files?: FileTree; waits?: boolean } = {}
): Promise<Workspace> {
  const made = await makeTestWorkspace(dir(), options.config, {
    ...DIRECT_ENGINE_FILES,
    'browser/modules/xpcshell.toml': '',
    'browser/modules/other.sys.mjs': '',
    ...options.files,
  });
  const script = harnessScript([X, Y], {}, 'xpcshell');
  environment = await layDirectHarness(
    made.engineDir,
    directScript(script, { says: says(), ...(options.waits === true ? { go: go() } : {}) })
  );
  // The layout is a patch project's; what a copy looks at is that the workspace is one of the pool.
  return { ...made, kind: 'pool', name: 'w1', stateDir: join(dir(), 'pool', 'w1') };
}

const plan = (ws: Workspace, request: TestRequest = { paths: [UNIT] }): Promise<TestPlan> =>
  planTests(ws.engineDir, request);

const copiesDir = (ws: Workspace): string => ws.project.host.copies;
const copies = (ws: Workspace): Promise<string[]> => readdir(copiesDir(ws)).catch(() => []);

async function copyOf(ws: Workspace, ...plans: TestPlan[]): Promise<TestCopy | undefined> {
  const tree = await captureWorktree(ws.engineDir);
  return makeTestCopy(ws, plans.length === 0 ? [await plan(ws)] : plans, { tree, command: 'test' });
}

/** Makes both files take a minute each, so that a run of them is worth a copy. */
const slow = (ws: Workspace): Promise<void> =>
  saveDispatchDurations(ws.project, [
    { files: [X, Y].map((test) => ({ test, durationMs: 60_000 })) },
  ]);

describe.skipIf(process.platform !== 'darwin')('what a test copy holds', () => {
  it('has what the harness reads, with nothing that leads or points into the workspace', async () => {
    const ws = await built();
    const copy = await copyOf(ws, await plan(ws), await plan(ws, { paths: [A] }));
    expect(printed()).not.toContain('No test copy');
    if (copy === undefined) throw new Error('no copy was made');
    const { engineDir, objDir } = copy.workspace;
    expect(copy.workspace).toMatchObject({
      name: 'w1 (copy)',
      kind: 'pool',
      stateDir: ws.project.paths.stateDir,
      copy: {
        tree: await captureWorktree(ws.engineDir),
        workspace: { name: 'w1', engineDir: ws.engineDir },
      },
    });
    expect(copy.workspace.lease).toBeUndefined();
    // The same place for every copy of a host that has one at a time.
    expect(engineDir).toBe(join(copiesDir(ws), '1/engine'));

    // Links of the build are files of the copy; one that leads nowhere is not there.
    const contents = join(objDir, 'dist/Synthetic.app/Contents');
    expect((await lstat(join(contents, 'Resources/front.js'))).isFile()).toBe(true);
    expect(await exists(join(contents, 'Resources/unbuilt'))).toBe(false);
    expect((await lstat(join(objDir, '_tests/xpcshell', X))).isFile()).toBe(true);
    // The flat folder leads into the copy's own bundle.
    expect(await readlink(join(objDir, 'dist/bin/xpcshell'))).toBe(
      '../Synthetic.app/Contents/MacOS/xpcshell'
    );
    // A helper bundle is no link there: macOS registers none that is.
    const flat = join(objDir, 'dist/bin/helper.app');
    expect((await lstat(flat)).isDirectory()).toBe(true);
    expect(await readFile(join(flat, 'Contents/Info.plist'), 'utf8')).toBe(
      `<string>${engineDir}</string>\n`
    );
    expect(await exists(join(objDir, 'dist/bin/components/httpd.sys.mjs'))).toBe(true);
    // The tests' folders and the manifests above them, and nothing else of the source.
    expect((await readdir(join(engineDir, 'browser/modules'))).sort()).toEqual([
      'test',
      'xpcshell.toml',
    ]);
    expect(await exists(join(engineDir, UNIT, 'xpcshell.toml'))).toBe(true);
    expect(await exists(join(engineDir, 'browser/base/content/browser.js'))).toBe(false);
    // What only the environment's search path names.
    expect(await exists(join(engineDir, 'tools/search/found.py'))).toBe(true);
    // What the harness serves to a test by address, without what earlier runs left there.
    expect((await readdir(join(objDir, '_tests/testing/mochitest'))).sort()).toEqual([
      'browser',
      'runtests.py',
      'tests',
    ]);
    expect(
      await exists(join(objDir, '_virtualenvs/mach/lib/python3.12/site-packages/psutil'))
    ).toBe(true);

    const root = await realpath(dir());
    const seen = await walkFiles(join(engineDir, '..'));
    expect(seen.length).toBeGreaterThan(20);
    for (const path of seen) {
      const file = join(engineDir, '..', path);
      if ((await lstat(file)).isSymbolicLink()) {
        expect(await realpath(file)).toContain(join(root, 'home/copies'));
      } else {
        const text = await readFile(file, 'utf8');
        expect(text, path).not.toContain(ws.engineDir);
        expect(text, path).not.toContain(environment);
      }
    }
    const plist = await readFile(join(contents, 'Info.plist'), 'utf8');
    expect(plist).toBe(`<string>${engineDir}</string>\n`);

    await copy.remove();
    expect(await copies(ws)).toEqual([]);
    expect(await listTestCopies(ws.project.host)).toEqual([]);
  });

  it('is refused, with every run of its tests, when the engine or the build changed meanwhile', async () => {
    const ws = await built();
    const planned = await plan(ws);
    const tree = await captureWorktree(ws.engineDir);
    await writeTree(ws.engineDir, { 'browser/modules/other.sys.mjs': '// edited\n' });
    const moved = (what: string): object => ({
      code: 'engine-moved',
      exitCode: ExitCode.INCONCLUSIVE,
      message: expect.stringContaining(`The ${what} changed while a test copy`) as string,
    });
    await expect(makeTestCopy(ws, [planned], { tree, command: 'test' })).rejects.toMatchObject(
      moved('engine')
    );

    const now = await captureWorktree(ws.engineDir);
    vi.mocked(captureWorktree).mockImplementationOnce(async (engineDir) => {
      await build(ws);
      return captureWorktree(engineDir);
    });
    await expect(makeTestCopy(ws, [planned], { tree: now, command: 'test' })).rejects.toMatchObject(
      moved('build')
    );
    expect(await copies(ws)).toEqual([]);
  });

  it('leaves nothing when an interrupt arrives while it is made', async () => {
    const ws = await built();
    const [planned, tree] = [await plan(ws), await captureWorktree(ws.engineDir)];
    let interrupt: Promise<void> | undefined;
    vi.mocked(captureWorktree).mockImplementationOnce(async (engineDir) => {
      interrupt = runShutdown('SIGTERM');
      // What is under way when the signal comes still ends, some time after it.
      await sleep(300);
      await writeTree(join(copiesDir(ws), '1/engine'), { late: '' });
      return captureWorktree(engineDir);
    });
    try {
      await expect(makeTestCopy(ws, [planned], { tree, command: 'test' })).rejects.toMatchObject({
        code: 'interrupted',
      });
      await interrupt;
      expect(await copies(ws)).toEqual([]);
    } finally {
      resetShutdown();
    }
  });

  it.each<[string, (ws: Workspace) => Promise<void>, string]>([
    [
      'a file cannot be read',
      ({ objDir }) => chmod(join(objDir, 'mozinfo.json'), 0),
      'mozinfo.json: Permission denied',
    ],
    [
      'a planned test is not installed',
      ({ objDir }) => rm(join(objDir, '_tests/xpcshell', Y)),
      `_tests/xpcshell/${Y}`,
    ],
    [
      'the Python environment is laid out in another way',
      () => rm(join(environment, 'lib'), { recursive: true }),
      'has no mach.pth',
    ],
    [
      'the application is no bundle',
      ({ objDir }) => rm(join(objDir, 'dist/Synthetic.app'), { recursive: true }),
      'the build holds no application bundle',
    ],
  ])('is not made and leaves nothing when %s', async (_what, spoil, why) => {
    const ws = await built();
    await spoil(ws);
    expect(await copyOf(ws)).toBeUndefined();
    expect(printed()).toMatch(/No test copy could be made \(.*\); the tests run in workspace "w1"/);
    expect(printed()).toContain(why);
    expect(await copies(ws)).toEqual([]);
  });
});

describe('when a run is made from a copy', () => {
  const durations = new Map([
    ['a.js', 60_000],
    ['b.js', 20_000],
  ]);
  const expected = (
    suite: 'mochitest' | 'xpcshell',
    paths: string[],
    more: Partial<TestPlan> = {},
    host: Parameters<typeof expectedMs>[2] = { cpus: 4 }
  ): number => {
    const tests = paths.map((path) => ({ path, suite }));
    return expectedMs(
      { tests, dispatches: planDispatches(tests, 'shards'), repeat: 1, ...more },
      durations,
      host
    );
  };

  it('expects of browser tests what they took and a start of each browser, over the browsers the host has slots for', () => {
    // Five seconds for the file nobody measured, and six for each start.
    expect(expected('mochitest', ['a.js', 'b.js', 'new.js'])).toBe(103_000);
    expect(expected('mochitest', ['b.js'], { repeat: 3 })).toBe(78_000);
    const chunk = { index: 1, weight: 1, tests: [], dispatches: [] };
    const chunks = [chunk, chunk, chunk, chunk];
    expect(expected('mochitest', ['a.js', 'b.js'], { chunks })).toBe(23_000);
    expect(expected('mochitest', ['a.js', 'b.js'], { chunks }, { browserSlots: 2 })).toBe(46_000);
  });

  it('expects of xpcshell tests that they share the CPUs, and take no less than the longest', () => {
    expect(expected('xpcshell', ['a.js', 'b.js'])).toBe(60_000);
    expect(expected('xpcshell', ['b.js', 'c.js', 'd.js', 'e.js', 'f.js'])).toBe(20_000);
    const many = Array.from({ length: 40 }, (_, index) => `${index}.js`);
    expect(expected('xpcshell', many, { repeat: 2 })).toBe(100_000);
  });

  it.skipIf(process.platform !== 'darwin')('is worth it from 45 seconds on', async () => {
    const ws = await built();
    const planned = await plan(ws);
    const release = vi.fn(() => Promise.resolve(true));
    const lease = { tree: await captureWorktree(ws.engineDir), release };
    const body = vi.fn((copied: Workspace) => Promise.resolve(copied.name));
    const took = (ms: number): Promise<void> =>
      saveDispatchDurations(ws.project, [{ files: [{ test: X, durationMs: ms }] }]);
    await took(44_000);
    expect(await withTestCopy(ws, planned, lease, body)).toBeUndefined();
    expect(body).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    // The store takes two fifths of a new measurement.
    await took(47_000);
    expect(await withTestCopy(ws, planned, lease, body)).toBe('w1 (copy)');
    expect(release).toHaveBeenCalledOnce();
    expect(await copies(ws)).toEqual([]);
  });

  it.skipIf(process.platform !== 'darwin')(
    'names what keeps the tests in the workspace',
    async () => {
      const ws = await built();
      const planned = await plan(ws);
      const why = (change: Partial<TestPlan>, workspace = ws): Promise<string | undefined> =>
        copyRefusal(workspace, { ...planned, ...change });
      expect(await why({})).toBeUndefined();
      expect(await why({ machArgs: ['--setpref=a=b'], env: { TMPDIR: '/tmp/x' } })).toBeUndefined();
      expect(await why({ uploadDir: '/tmp/artifacts' })).toBeUndefined();

      expect(await why({}, { ...ws, kind: 'project' })).toContain('patch mode');
      const off = { ...ws.project.config, test: { directHarness: 'off' as const } };
      const project = { ...ws.project, config: { ...ws.project.config, ...off } };
      expect(await why({}, { ...ws, project } as Workspace)).toContain('test.directHarness');
      expect(await why({ headed: true })).toContain('window');
      expect(await why({ coverageDir: '/tmp/coverage' })).toContain('coverage');
      const generic = { suite: 'generic' as const, paths: ['a.list'], restart: false };
      expect(await why({ dispatches: [...planned.dispatches, generic] })).toContain('./mach test');
      expect(await why({ machArgs: ['--app-path=dist/bin'] })).toContain('application path');
      expect(await why({ env: { MOZ_UPLOAD_DIR: 'shots' } })).toContain('inside the engine');
      const named = 'names a path in the workspace';
      expect(await why({ env: { DATA: join(ws.engineDir, 'x') } })).toContain(named);
      expect(await why({ profileFiles: [join(ws.stateDir, 'prefs.js')] })).toContain(named);
      expect(await why({ machArgs: [`--setpref=a=${ws.objDir}`] })).toContain(named);
      const chunk = { index: 1, weight: 1, tests: [], dispatches: [], env: { DATA: ws.objDir } };
      expect(await why({ chunks: [chunk] })).toContain(named);
      vi.stubEnv('SOME_TOOL', join(ws.objDir, 'tool'));
      expect(await why({})).toContain(named);
      vi.unstubAllEnvs();
    }
  );
});

it.skipIf(process.platform !== 'darwin')(
  'a copy leaves no record of its applications, which go by its path while it is there',
  async () => {
    const ws = await built();
    const copy = await copyOf(ws);
    if (copy === undefined) throw new Error('no copy was made');
    const there: boolean[] = [];
    vi.mocked(forgetBuild).mockImplementationOnce(async (dist) => {
      there.push(await exists(join(dist, 'Synthetic.app')));
    });
    vi.mocked(forgetBuild).mockClear();
    await copy.remove();
    expect(vi.mocked(forgetBuild).mock.calls).toEqual([[join(copy.workspace.objDir, 'dist')]]);
    expect(there).toEqual([true]);
  }
);

describe('copies of killed commands', () => {
  let child: StartedProcess | undefined;
  afterEach(() => child?.kill('SIGKILL'));

  it('go with what still runs from them, and one in use by another process stays', async () => {
    const host = hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });
    const id = '1';
    const engineDir = join(host.copies, id, 'engine');
    await writeTree(engineDir, { 'obj-fireforge/dist/bin/file': '' });
    const holder = join(dir(), 'holder.mts');
    const lock = {
      groups: false,
      info: { command: 'test', checkout: '/work/other', workspace: 'w3' },
    };
    await writeFile(
      holder,
      `import { spawn } from 'node:child_process';
import { acquireLock } from ${JSON.stringify(sourceUrl('kernel/lock.ts'))};
const [engineDir = ''] = process.argv.slice(2);
await acquireLock(${JSON.stringify(join(host.locks, 'copy-1'))}, ${JSON.stringify(lock)});
const harness = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', engineDir], {
  detached: true, stdio: 'ignore', env: { ...process.env, ${ENGINE_MARKER}: engineDir },
});
console.log('held ' + harness.pid + ' end');
setInterval(() => {}, 1000);
`
    );
    child = startScript(holder, [engineDir], { cwd: dir() });
    const harness = Number(/held (\d+)/.exec(await child.waitForOutput(' end'))?.[1]);
    try {
      await clearDeadCopies(host);
      expect(await exists(engineDir)).toBe(true);
      expect(isProcessAlive(harness)).toBe(true);
      const holders = [expect.objectContaining({ pid: child.pid })];
      expect(await listTestCopies(host)).toEqual([
        { dir: join(host.copies, id), name: 'w3 (copy)', holders },
      ]);

      child.kill('SIGKILL');
      await child.result;
      expect(await listTestCopies(host)).toEqual([
        { dir: join(host.copies, id), name: id, holders: [] },
      ]);
      await clearDeadCopies(host);
      expect(await readdir(host.copies)).toEqual([]);
      expect(isProcessAlive(harness)).toBe(false);
      expect(printed()).toContain(`Removing the test copy ${join(host.copies, id)}`);
    } finally {
      if (isProcessAlive(harness)) process.kill(harness, 'SIGKILL');
    }
  });

  it('go when their folder was only half removed', async () => {
    const host = hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });
    child = startScript(await emptyScript(), [], { cwd: dir() });
    const { pid = 0 } = child;
    await child.result;
    const half = `.1.fireforge-tmp-${pid}-00000000-0000-4000-8000-000000000000`;
    await writeTree(host.copies, { [`${half}/engine/file`]: '' });
    await clearDeadCopies(host);
    expect(await readdir(host.copies)).toEqual([]);
  });
});

/** A script that ends at once, for the PID of a process that is gone. */
async function emptyScript(): Promise<string> {
  const path = join(dir(), 'empty.ts');
  await writeFile(path, '');
  return path;
}

describe.skipIf(process.platform !== 'darwin')('a run from a copy', () => {
  const release = vi.fn<(tree: string) => Promise<boolean>>();
  beforeEach(() => {
    release.mockReset().mockResolvedValue(true);
  });
  /** Runs the xpcshell folder, giving the workspace back when it can. */
  const runFolder = async (ws: Workspace, options: RunOptions = {}): Promise<TestRunResult> =>
    runTests(ws, await plan(ws), { release, ...options });

  it('goes on with the planned tests while the workspace is edited and built again', async () => {
    const ws = await built({ waits: true });
    await slow(ws);
    const tree = await captureWorktree(ws.engineDir);
    const pending = runFolder(ws);
    await waitUntil(() => exists(says()), 'the harness to start');
    expect(release).toHaveBeenCalledExactlyOnceWith(tree);
    expect(printed()).toContain(
      'The tests run from a copy of the build; workspace "w1" is free again.'
    );
    // Another command has the workspace: one test is gone, there is a new one, and it builds.
    await rm(join(ws.engineDir, X));
    await writeTree(ws.engineDir, {
      [`${UNIT}/test_new.js`]: '',
      [`${UNIT}/xpcshell.toml`]: '["test_y.js"]\n["test_new.js"]\n',
    });
    await build(ws);
    await writeFile(go(), '');
    const result = await pending;

    expect(result).toMatchObject({ pass: true, tree, copy: true });
    expect(result.engineMoved).toBeUndefined();
    const [where = '', ...args] = (await readFile(says(), 'utf8')).trim().split('\n');
    expect(where).toContain('/home/copies/1/');
    expect(args.slice(-2)).toEqual([X, Y]);
    expect(args.join('\n')).not.toContain(ws.engineDir);
    expect((await readMachLog(ws.engineDir)).map((call) => call.args[0])).not.toContain(
      'xpcshell-test'
    );
    expect(runReport(result).fields).toMatchObject({ copy: 'yes', log: result.log });

    // The copy is gone; what the run wrote is not, and what it took is known for the next one.
    expect(await copies(ws)).toEqual([]);
    expect(result.log).toContain(join(ws.project.paths.stateDir, 'test-runs'));
    expect(await readFile(result.log, 'utf8')).toContain(`TEST_START: ${X}`);
    expect((await readTestDurations(ws.project)).get(X)).toBeLessThan(60_000);
    // The workspace holds another command's engine: its green is not this run's to record.
    expect(await isRecordedGreen(ws, result.plan, tree)).toBe(false);
  });

  it('stays in the workspace, still held, when the copy cannot be made or the lease not given back', async () => {
    const ws = await built();
    await slow(ws);
    release.mockResolvedValue(false);
    const held = await runFolder(ws);
    expect(held).toMatchObject({ pass: true });
    expect(held.copy).toBeUndefined();
    expect(held.log).toContain(ws.stateDir);
    expect(await copies(ws)).toEqual([]);
    expect(await isRecordedGreen(ws, held.plan)).toBe(true);

    release.mockClear();
    await rm(join(environment, 'lib'), { recursive: true });
    const refused = await runFolder(ws);
    expect(refused).toMatchObject({ pass: true });
    expect(refused.copy).toBeUndefined();
    expect(release).not.toHaveBeenCalled();
  });

  it('tells its validator of no engine, since the copy holds a part of one', async () => {
    const ws = await built();
    await slow(ws);
    const accepts = 'process.exit(process.env.FIREFORGE_ENGINE === undefined ? 0 : 4)';
    const validate = { command: [process.execPath, '-e', accepts], cwd: dir() };
    const planned = await plan(ws, { paths: [UNIT], validate });
    expect(await runTests(ws, planned, { release })).toMatchObject({ pass: true, copy: true });
  });

  it('judges nothing when the copy lacks a test, and never takes mach', async () => {
    const ws = await built();
    await slow(ws);
    release.mockImplementation(async () => {
      const [id = ''] = await copies(ws);
      await rm(join(copiesDir(ws), id, 'engine/obj-fireforge/_tests/xpcshell', Y));
      return true;
    });
    await expect(runFolder(ws)).rejects.toMatchObject({
      code: 'test-copy-broken',
      exitCode: ExitCode.INCONCLUSIVE,
      message: expect.stringContaining(`_tests/xpcshell/${Y}`) as string,
    });
    expect(await exists(says())).toBe(false);
    expect(await copies(ws)).toEqual([]);
  });

  it.each([1, 0])(
    'judges nothing when its harness ends with exit %i before any test, and never takes mach',
    async (exitCode) => {
      const ws = await built();
      await slow(ws);
      const python = join(environment, 'bin/python3');
      await writeFile(
        python,
        `#!/bin/sh\necho "ImportError: No module named mozinfo"\nexit ${exitCode}\n`
      );
      const refused = await runFolder(ws).catch((error: unknown) => error);
      expect(refused).toMatchObject({
        code: 'test-copy-broken',
        exitCode: ExitCode.INCONCLUSIVE,
        hint: expect.stringContaining('"directHarness"') as string,
      });
      const log = /its output is in (\S+)\.$/.exec((refused as Error).message)?.[1] ?? '';
      expect(await readFile(log, 'utf8')).toContain('No module named mozinfo');
      expect((await readMachLog(ws.engineDir)).map((call) => call.args[0])).not.toContain(
        'xpcshell-test'
      );
    }
  );

  it('is removed on an interrupt', async () => {
    const ws = await built({ waits: true });
    await slow(ws);
    const pending = runFolder(ws).catch((error: unknown) => error);
    await waitUntil(() => exists(says()), 'the harness to start');
    expect(await copies(ws)).toHaveLength(1);
    try {
      await runShutdown('SIGTERM');
      expect(await copies(ws)).toEqual([]);
      expect(await pending).toMatchObject({ code: 'interrupted' });
    } finally {
      resetShutdown();
    }
  });
});
