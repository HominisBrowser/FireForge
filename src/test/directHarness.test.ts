// SPDX-License-Identifier: EUPL-1.2
import { cp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { supportsClone } from '../kernel/fs.js';
import { hostPaths } from '../project/project.js';
import { makeEngineProject, makeProjectEngine, useMachSandbox } from '../testing/engine.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { resolveDirectHarness } from './directHarness.js';
import { readTestDurations, saveDispatchDurations } from './durations.js';
import { createOverlayPool } from './overlay.js';
import { cutChunks, type TestPlan } from './plan.js';

const dir = useTempDir();
useMachSandbox();

describe('resolveDirectHarness', () => {
  it('resolves direct mochitest and xpcshell commands when objdir runners and tests exist, and respects off', async () => {
    const project = await makeEngineProject(dir());
    const workspace = await makeProjectEngine(project);
    const testPath = 'browser/base/content/test/browser_a.js';
    const xpcPath = 'toolkit/components/test/test_unit.js';
    const dispatch = { suite: 'mochitest' as const, paths: [testPath], restart: false };
    const plan: TestPlan = {
      paths: [testPath],
      tests: [{ path: testPath, suite: 'mochitest' }],
      dispatches: [dispatch],
      repeat: 1,
      headed: false,
    };

    // Without venv python / runner, falls back to mach.
    expect(
      await resolveDirectHarness(workspace, plan, dispatch, {
        rawLog: '/tmp/raw.log',
        marionetteArgs: ['--marionette-port=2829'],
      })
    ).toBeUndefined();

    // Populate objdir venv + runners + manifests + binary + installed tests.
    await writeTree(workspace.objDir, {
      '_virtualenvs/common/bin/python3': '#!/bin/sh\n',
      '_tests/testing/mochitest/runtests.py': '# runner\n',
      [`_tests/testing/mochitest/browser/${testPath}`]: '// test\n',
      '_tests/xpcshell/xpcshell.toml': '[DEFAULT]\n',
      [`_tests/xpcshell/${xpcPath}`]: '// xpc\n',
      '_tests/modules/TestModule.sys.mjs': '// mod\n',
      'mozinfo.json': '{}',
      'dist/bin/testbrowser': '#!/bin/sh\n',
      'dist/bin/xpcshell': '#!/bin/sh\n',
    });
    await writeTree(workspace.engineDir, {
      'build/pgo/certs/cert9.db': '',
      'testing/mozbase/mozlog/__init__.py': '',
      'testing/xpcshell/runxpcshelltests.py': '# xpc\n',
    });

    const mochi = await resolveDirectHarness(workspace, plan, dispatch, {
      rawLog: '/tmp/raw.log',
      marionetteArgs: ['--marionette-port=2829'],
      testListFile: 'tests-1.json',
    });
    expect(mochi).toBeDefined();
    expect(mochi?.python).toBe(join(workspace.objDir, '_virtualenvs/common/bin/python3'));
    expect(mochi?.args).toContain('--flavor=browser');
    expect(mochi?.args).toContain('--headless');
    expect(mochi?.args).toContain('--log-mach=-');
    expect(mochi?.args).toContain('--marionette-port=2829');
    expect(mochi?.args).toContain('--testrun-manifest-file=tests-1.json');
    expect(mochi?.args).toContain(testPath);

    const xpc = await resolveDirectHarness(
      workspace,
      plan,
      { suite: 'xpcshell', paths: [xpcPath], restart: false },
      {
        rawLog: '/tmp/xpc.log',
        marionetteArgs: [],
        xpcshellAppArgs: ['--app-path=/tmp/app/browser'],
      }
    );
    expect(xpc).toBeDefined();
    expect(xpc?.args[0]).toBe(join(workspace.engineDir, 'testing/xpcshell/runxpcshelltests.py'));
    expect(xpc?.args).toContain('--log-mach=-');
    expect(xpc?.args).toContain(`--xpcshell=${join(workspace.objDir, 'dist/bin/xpcshell')}`);
    expect(xpc?.args).toContain(
      `--manifest=${join(workspace.objDir, '_tests/xpcshell/xpcshell.toml')}`
    );
    expect(xpc?.args).toContain(`--build-info-json=${join(workspace.objDir, 'mozinfo.json')}`);
    expect(xpc?.args).toContain('--app-path=/tmp/app/browser');
    expect(xpc?.args).toContain(
      `--testing-modules-dir=${join(workspace.objDir, '_tests/modules')}`
    );
    expect(xpc?.args).toContain(xpcPath);
    expect(xpc?.args).not.toContain(join(workspace.objDir, 'dist/bin/xpcshell'));
    expect(xpc?.env['MOZ_HEADLESS']).toBe('1');

    // A file by itself logs its assertions, as through mach; several do not.
    expect(xpc?.args).toContain('--verbose');
    const several = await resolveDirectHarness(
      workspace,
      plan,
      { suite: 'xpcshell', paths: [xpcPath, xpcPath], restart: false },
      { rawLog: '/tmp/xpc.log', marionetteArgs: [] }
    );
    expect(several?.args).not.toContain('--verbose');

    const xpcHeaded = await resolveDirectHarness(
      workspace,
      { ...plan, headed: true },
      { suite: 'xpcshell', paths: [xpcPath], restart: false },
      { rawLog: '/tmp/xpc.log', marionetteArgs: [] }
    );
    expect(xpcHeaded?.env['MOZ_HEADLESS']).toBeUndefined();

    // A link of the environment whose interpreter is gone starts nothing: mach runs the tests.
    const python = join(workspace.objDir, '_virtualenvs/common/bin/python3');
    await rm(python);
    await symlink(join(dir(), 'removed-python'), python);
    expect(
      await resolveDirectHarness(workspace, plan, dispatch, {
        rawLog: '/tmp/raw.log',
        marionetteArgs: [],
      })
    ).toBeUndefined();
    await rm(python);
    await writeTree(workspace.objDir, { '_virtualenvs/common/bin/python3': '#!/bin/sh\n' });

    // Respects test.directHarness = 'off'.
    const offProject = await makeEngineProject(join(dir(), 'off'), {
      config: { test: { directHarness: 'off' } },
    });
    const offWorkspace = { ...workspace, project: offProject };
    expect(
      await resolveDirectHarness(offWorkspace, plan, dispatch, {
        rawLog: '/tmp/raw.log',
        marionetteArgs: [],
      })
    ).toBeUndefined();
  });

  it('uses the dedicated server-port bootstrap when serverPorts are provided and auto-installs missing test symlinks', async () => {
    const project = await makeEngineProject(join(dir(), 'ports-proj'));
    const workspace = await makeProjectEngine(project);
    const suiteDir = 'browser/base/content/test/focus';
    const testPath = `${suiteDir}/browser_focus.js`;
    const supportPath = `${suiteDir}/head_overlays.js`;
    const dispatch = { suite: 'mochitest' as const, paths: [testPath], restart: false };
    const plan: TestPlan = {
      paths: [testPath],
      tests: [{ path: testPath, suite: 'mochitest' }],
      dispatches: [dispatch],
      repeat: 1,
      headed: false,
    };
    const SEP = '\x1f';
    await writeTree(workspace.engineDir, {
      'build/pgo/certs/cert9.db': '',
      'testing/mozbase/mozlog/__init__.py': '',
      [testPath]: '// test\n',
      [supportPath]: '// support\n',
    });
    await writeTree(workspace.objDir, {
      '_virtualenvs/common/bin/python3': '#!/bin/sh\n',
      '_tests/testing/mochitest/runtests.py': '# runner\n',
      'mozinfo.json': '{}',
      'dist/bin/testbrowser': '#!/bin/sh\n',
      '_build_manifests/install/_test_files': [
        '5',
        ['1', `testing/mochitest/browser/${testPath}`, join(workspace.engineDir, testPath)].join(
          SEP
        ),
        [
          '1',
          `testing/mochitest/browser/${supportPath}`,
          join(workspace.engineDir, supportPath),
        ].join(SEP),
        '',
      ].join('\n'),
    });

    const mochi = await resolveDirectHarness(workspace, plan, dispatch, {
      rawLog: '/tmp/raw.log',
      marionetteArgs: ['--marionette-port=2829'],
      serverPorts: { http: 28710, ssl: 28711, ws: 28712 },
    });
    expect(mochi).toBeDefined();
    expect(mochi?.args[0]).toBe('-c');
    expect(mochi?.args[2]).toBe(join(workspace.objDir, '_tests/testing/mochitest/runtests.py'));
    expect(mochi?.env['FIREFORGE_HTTP_PORT']).toBe('28710');
    expect(mochi?.env['FIREFORGE_SSL_PORT']).toBe('28711');
    expect(mochi?.env['FIREFORGE_WS_PORT']).toBe('28712');

    // A missing non-symlink entry (type 2 = copy) falls back to mach.
    await writeTree(workspace.objDir, {
      '_build_manifests/install/_test_files': [
        '5',
        ['1', `testing/mochitest/browser/${testPath}`, join(workspace.engineDir, testPath)].join(
          SEP
        ),
        [
          '2',
          `testing/mochitest/browser/${suiteDir}/generated.html`,
          join(workspace.engineDir, suiteDir, 'generated.html'),
        ].join(SEP),
        '',
      ].join('\n'),
    });
    expect(
      await resolveDirectHarness(workspace, plan, dispatch, {
        rawLog: '/tmp/raw.log',
        marionetteArgs: [],
      })
    ).toBeUndefined();
  });
});

describe('duration-weighted chunking', () => {
  /** A checkout of the repository whose shared git directory is `commonDir`. */
  const checkout = (commonDir: string, key = 'main'): Parameters<typeof readTestDurations>[0] => ({
    host: hostPaths({ FIREFORGE_HOME: join(dir(), 'home') }),
    checkout: { worktree: undefined, gitDir: undefined, commonDir, key },
  });

  it('records rolling durations and balances chunks by expected run time instead of file count', async () => {
    const project = checkout('/repo-a/.git');
    await saveDispatchDurations(project, [
      {
        files: [
          { test: 'a.js', durationMs: 5_000 },
          { test: 'b.js', durationMs: 1_000 },
          { test: 'c.js', durationMs: 1_000 },
          { test: 'd.js', durationMs: 1_000 },
        ],
      },
    ]);
    await saveDispatchDurations(project, [{ files: [{ test: 'a.js', durationMs: 10_000 }] }]);
    const weights = await readTestDurations(project);
    expect(weights.get('a.js')).toBe(7_000);
    expect(weights.get('c.js')).toBe(1_000);

    // Without weights: 4 files across 2 browsers split 2 + 2.
    // With weights [7s, 1s, 1s, 1s]: optimal time-balanced split is [a.js] (7s) + [b.js, c.js, d.js] (3s).
    const tests = ['a.js', 'b.js', 'c.js', 'd.js'].map((path) => ({
      path,
      suite: 'mochitest' as const,
    }));
    const unweighted = cutChunks(tests, 'shards', 2);
    expect(unweighted.map((c) => c.length)).toEqual([2, 2]);
    const weighted = cutChunks(tests, 'shards', 2, weights);
    expect(weighted.map((c) => c.map((t) => t.path))).toEqual([['a.js'], ['b.js', 'c.js', 'd.js']]);
  });

  it('are shared by the worktrees of a repository and by no other one, and lose no update to a run beside', async () => {
    const main = checkout('/repo-b/.git');
    const linked = checkout('/repo-b/.git', 'linked');
    await Promise.all([
      saveDispatchDurations(main, [{ files: [{ test: 'a.js', durationMs: 2_000 }] }]),
      saveDispatchDurations(linked, [{ files: [{ test: 'b.js', durationMs: 3_000 }] }]),
      saveDispatchDurations(main, [{ files: [{ test: 'c.js', durationMs: 4_000 }] }]),
    ]);
    const merged = await readTestDurations(linked);
    expect([...merged.entries()].sort()).toEqual([
      ['a.js', 2_000],
      ['b.js', 3_000],
      ['c.js', 4_000],
    ]);
    expect(await readTestDurations(checkout('/repo-c/.git'))).toEqual(new Map());

    // One damaged entry costs the others nothing.
    const [store = '', ...further] = await readdir(join(main.host.root, 'durations'));
    expect(further).toEqual([]);
    await writeFile(
      join(main.host.root, 'durations', store),
      JSON.stringify({ version: 1, files: { 'a.js': 2_000, 'bad.js': 'oops', 'zero.js': 0 } })
    );
    expect(await readTestDurations(main)).toEqual(new Map([['a.js', 2_000]]));
  });
});

describe('OverlayPool build-identity keying', () => {
  it('reuses a clone for the same build identity and allocates a fresh clone when build changes', async ({
    skip,
  }) => {
    skip(!(await supportsClone(dir())), 'the file system makes no clones');
    const project = await makeEngineProject(dir());
    const workspace = await makeProjectEngine(project);
    const built = join(workspace.objDir, 'dist', 'App.app');
    await writeTree(built, { 'Contents/MacOS/app': '#!/bin/sh\n' });
    let cloneCalls = 0;
    const cloner = async (source: string, target: string): Promise<void> => {
      cloneCalls += 1;
      await cp(source, target, { recursive: true });
    };
    const pool = createOverlayPool(workspace);
    try {
      const first = await pool.acquire(built, 'build-1', cloner);
      if ('refused' in first) throw new Error(first.refused);
      await pool.release(first, built, 'build-1', true);
      const reused = await pool.acquire(built, 'build-1', cloner);
      if ('refused' in reused) throw new Error(reused.refused);
      expect(reused.appDir).toBe(first.appDir);
      expect(cloneCalls).toBe(1);
      await pool.release(reused, built, 'build-1', true);

      // Build identity changed: must NOT reuse the stale clone from build-1.
      const rebuilt = await pool.acquire(built, 'build-2', cloner);
      if ('refused' in rebuilt) throw new Error(rebuilt.refused);
      expect(rebuilt.appDir).not.toBe(first.appDir);
      expect(cloneCalls).toBe(2);
      await pool.release(rebuilt, built, 'build-2', true);
    } finally {
      await pool.close();
    }
  });
});
