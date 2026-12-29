// SPDX-License-Identifier: EUPL-1.2
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { hash } from '../kernel/hash.js';
import { useMachSandbox } from '../testing/engine.js';
import { git } from '../testing/git.js';
import { createSourceFixture } from '../testing/source.js';
import { useTempDir } from '../testing/temp.js';
import type { ControlResult } from './control.js';
import { readControlProofs } from './controlProofs.js';
import { cleanCheckout, recordControlRun } from './controlRecord.js';
import { DEFAULT_GTEST_TIMEOUT_MS, type GtestControlResult, type GtestPlan } from './gtest.js';
import type { TestPlan } from './plan.js';

const dir = useTempDir();
const logged = useMachSandbox();

const DIFF_TEXT = '--- a/browser/a.js\n+++ b/browser/a.js\n@@ -1 +1 @@\n-old\n+new\n';
const DIFF_HASH = hash(Buffer.from(DIFF_TEXT));
const TEST_FILE = 'browser/base/content/test/a/browser_a.js';

const browserResult = (planOverrides: Partial<TestPlan> = {}): ControlResult => ({
  outcome: 'caught',
  targets: ['browser/a.js'],
  diff: DIFF_HASH,
  red: ['A holds'],
  unexpected: [],
  mutated: {
    pass: false,
    reason: 'test-failures',
    log: '/tmp/out.log',
    tree: 'engine-tree',
    reaped: 0,
    plan: {
      paths: [TEST_FILE],
      tests: [{ path: TEST_FILE, suite: 'mochitest' }],
      dispatches: [{ suite: 'mochitest', paths: [TEST_FILE], restart: false }],
      repeat: 1,
      headed: false,
      dispatch: 'shards',
      ...planOverrides,
    },
    dispatches: [],
  },
});

const gtestResult = (planOverrides: Partial<GtestPlan> = {}): GtestControlResult => ({
  outcome: 'caught',
  targets: ['browser/a.js'],
  diff: DIFF_HASH,
  red: ['Suite.Case'],
  unexpected: [],
  mutated: {
    pass: false,
    reason: 'test-failures',
    log: '/tmp/gtest.log',
    tree: 'engine-tree',
    reaped: 0,
    plan: {
      filter: 'Suite.*',
      repeat: 1,
      timeoutMs: DEFAULT_GTEST_TIMEOUT_MS,
      env: {},
      ...planOverrides,
    },
    runs: [],
  },
});

describe('cleanCheckout', () => {
  it('is nothing while git hides an edit, so a control run there proves nothing', async () => {
    const made = await createSourceFixture(dir());
    await made.write({ 'controls/a.diff': DIFF_TEXT });
    await made.commit('add control diff');
    const project = await made.load();
    await git(made.root, ['update-index', '--assume-unchanged', 'controls/a.diff']);
    expect(await cleanCheckout(project)).toBeDefined();
    await made.write({ 'controls/a.diff': `${DIFF_TEXT}\n` });
    expect(await git(made.root, ['status', '--porcelain'])).toBe('');
    expect(await cleanCheckout(project)).toBeUndefined();
  });
});

describe('recordControlRun crediting', () => {
  it('credits all matching declared controls on a clean tree, supports single-file one-browser, and skips headed/lane mismatches or dirty trees', async () => {
    const made = await createSourceFixture(dir(), {
      config: {
        gate: {
          lanes: [{ id: 'custom', files: [TEST_FILE] }],
          controls: [
            { id: 'c1', diff: 'controls/a.diff', test: TEST_FILE, assertions: ['A holds'] },
            // Named like an inherited property of an object.
            {
              id: 'constructor',
              diff: 'controls/a.diff',
              test: TEST_FILE,
              assertions: ['A holds'],
            },
            {
              id: 'c-headed',
              diff: 'controls/a.diff',
              test: TEST_FILE,
              assertions: ['A holds'],
              headed: true,
            },
            {
              id: 'c-lane',
              diff: 'controls/a.diff',
              test: TEST_FILE,
              assertions: ['A holds'],
              lane: 'custom',
            },
          ],
        },
      },
    });
    await made.write({ 'controls/a.diff': DIFF_TEXT });
    await made.commit('add control diff');
    const project = await made.load();
    const against = await cleanCheckout(project);
    expect(against).toBeDefined();

    // Single-file one-browser dispatch counts as plain and credits both c1 and constructor, but not c-headed or c-lane.
    await recordControlRun(project, {
      source: 'test',
      diff: 'controls/a.diff',
      tests: [TEST_FILE],
      expect: ['A holds'],
      result: browserResult({ dispatch: 'one-browser' }),
      against,
    });
    const shared = await readControlProofs(made.root);
    expect(Object.keys(shared).sort()).toEqual(['c1', 'constructor']);
    expect(shared['c1']?.[0]?.test).toBe(TEST_FILE);
    expect(logged()).toContain('Recorded shared proof for declared control(s): c1, constructor.');

    // Dirty tree records locally without sharing new proofs.
    await writeFile(join(made.root, 'dirty.txt'), 'uncommitted\n');
    await recordControlRun(project, {
      source: 'test',
      diff: 'controls/a.diff',
      tests: [TEST_FILE],
      expect: ['A holds'],
      result: browserResult({ headed: true }),
      against: await cleanCheckout(project),
    });
    expect(Object.keys(await readControlProofs(made.root)).sort()).toEqual(['c1', 'constructor']);
    expect(logged()).toContain('Control proof was not shared for declared control(s) (c-headed)');
  });

  it('credits plain gtest control runs and rejects gtest runs with custom env or non-default timeout', async () => {
    const made = await createSourceFixture(dir(), {
      config: {
        gate: {
          controls: [
            { id: 'g1', diff: 'controls/a.diff', gtest: 'Suite.*', assertions: ['Suite.Case'] },
          ],
        },
      },
    });
    await made.write({ 'controls/a.diff': DIFF_TEXT });
    await made.commit('add gtest control diff');
    const project = await made.load();
    const against = await cleanCheckout(project);
    expect(against).toBeDefined();

    // Non-plain gtest (custom env or non-default timeout) must NOT share a proof.
    await recordControlRun(project, {
      source: 'test',
      diff: 'controls/a.diff',
      tests: ['gtest:Suite.*'],
      expect: ['Suite.Case'],
      result: gtestResult({ env: { FOO: '1' } }),
      against,
    });
    await recordControlRun(project, {
      source: 'test',
      diff: 'controls/a.diff',
      tests: ['gtest:Suite.*'],
      expect: ['Suite.Case'],
      result: gtestResult({ timeoutMs: DEFAULT_GTEST_TIMEOUT_MS + 1000 }),
      against,
    });
    expect(await readControlProofs(made.root)).toEqual({});

    // Plain gtest run shares the proof for g1.
    await recordControlRun(project, {
      source: 'test',
      diff: 'controls/a.diff',
      tests: ['gtest:Suite.*'],
      expect: ['Suite.Case'],
      result: gtestResult(),
      against,
    });
    const shared = await readControlProofs(made.root);
    expect(Object.keys(shared)).toEqual(['g1']);
    expect(shared['g1']?.[0]?.test).toBe('gtest:Suite.*');
  });
});
