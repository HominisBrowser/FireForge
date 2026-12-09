// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { makeEngineProject, makeProjectEngine, useMachSandbox } from '../testing/engine.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { resolveDirectHarness } from './directHarness.js';
import { readTestDurations, saveDispatchDurations } from './durations.js';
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

    // Populate objdir venv + runners + binary + installed tests.
    await writeTree(workspace.objDir, {
      '_virtualenvs/common/bin/python3': '#!/bin/sh\n',
      '_tests/testing/mochitest/runtests.py': '# runner\n',
      [`_tests/testing/mochitest/browser/${testPath}`]: '// test\n',
      '_tests/xpcshell/runxpcshelltests.py': '# xpc\n',
      [`_tests/xpcshell/${xpcPath}`]: '// xpc\n',
      'dist/bin/testbrowser': '#!/bin/sh\n',
      'dist/bin/xpcshell': '#!/bin/sh\n',
    });
    await writeTree(workspace.engineDir, {
      'build/pgo/certs/cert9.db': '',
      'testing/mozbase/mozlog/__init__.py': '',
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
    expect(mochi?.args).toContain('--marionette-port=2829');
    expect(mochi?.args).toContain('--testrun-manifest-file=tests-1.json');

    const xpc = await resolveDirectHarness(
      workspace,
      plan,
      { suite: 'xpcshell', paths: [xpcPath], restart: false },
      { rawLog: '/tmp/xpc.log', marionetteArgs: [] }
    );
    expect(xpc).toBeDefined();
    expect(xpc?.args[0]).toBe(join(workspace.objDir, '_tests/xpcshell/runxpcshelltests.py'));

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
});

describe('duration-weighted chunking', () => {
  it('records rolling durations and balances chunks by expected run time instead of file count', async () => {
    const host = { root: join(dir(), 'home') };
    await saveDispatchDurations(host, 'repo-a', [
      {
        files: [
          { test: 'a.js', durationMs: 10_000 },
          { test: 'b.js', durationMs: 1_000 },
          { test: 'c.js', durationMs: 1_000 },
          { test: 'd.js', durationMs: 1_000 },
        ],
      },
    ]);
    const weights = await readTestDurations(host, 'repo-a');
    expect(weights.get('a.js')).toBe(10_000);
    expect(weights.get('c.js')).toBe(1_000);

    // Without weights: 4 files across 2 browsers split 2 + 2.
    // With weights [10s, 1s, 1s, 1s]: optimal time-balanced split is [a.js] (10s) + [b.js, c.js, d.js] (3s).
    const tests = ['a.js', 'b.js', 'c.js', 'd.js'].map((path) => ({
      path,
      suite: 'mochitest' as const,
    }));
    const unweighted = cutChunks(tests, 'shards', 2);
    expect(unweighted.map((c) => c.length)).toEqual([2, 2]);
    const weighted = cutChunks(tests, 'shards', 2, weights);
    expect(weighted.map((c) => c.map((t) => t.path))).toEqual([['a.js'], ['b.js', 'c.js', 'd.js']]);
  });
});
