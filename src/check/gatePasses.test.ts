// SPDX-License-Identifier: EUPL-1.2
/**
 * The pass recorder over a real repository: what it never writes, and two
 * writers of `refs/fireforge/passes` at once.
 */
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { loadProject, type Project } from '../project/index.js';
import { makeEngineProject } from '../testing/engine.js';
import { git, initRepo } from '../testing/git.js';
import { TEST_PATHS } from '../testing/harness.js';
import { useTempDir } from '../testing/temp.js';
import { declaredEntries } from './gateEntries.js';
import { type Head, headCommit } from './gateHead.js';
import { openPassRecorder } from './gatePasses.js';
import type { GateEntry } from './record.js';

const PASSES = 'refs/fireforge/passes';

/** Runs once before the next move of the passes ref, as another gate writing in that moment would. */
const beforeMove = vi.hoisted(() => ({ hook: undefined as (() => Promise<void>) | undefined }));
vi.mock('../git/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../git/index.js')>();
  return {
    ...actual,
    updateRef: async (...args: Parameters<typeof actual.updateRef>) => {
      const hook = beforeMove.hook;
      if (hook !== undefined && args[1] === 'refs/fireforge/passes') {
        beforeMove.hook = undefined;
        await hook();
      }
      return actual.updateRef(...args);
    },
  };
});

const dir = useTempDir();
const { browserA: A, browserB: B } = TEST_PATHS;

/** A committed patch-mode project with two lanes that take part in the passes. */
async function fixture(): Promise<{ project: Project; head: Head; root: string }> {
  const made = await makeEngineProject(dir(), {
    config: {
      gate: {
        lanes: [
          { id: 'a', files: [A], paths: ['tools/a/**'] },
          { id: 'b', files: [B], paths: ['tools/b/**'] },
        ],
      },
    },
    files: { '.gitignore': 'engine/\n.fireforge/\n', 'tools/a/note.txt': 'a\n' },
  });
  await initRepo(made.root);
  const project = await loadProject(made.root, { FIREFORGE_HOME: join(dir(), 'home') });
  return { project, head: await headCommit(project), root: made.root };
}

const passed = (id: string, extra: Partial<GateEntry> = {}): GateEntry => ({
  id,
  status: 'pass',
  detail: 'passed',
  durationMs: 1,
  ranAt: new Date().toISOString(),
  ...extra,
});

const recordedIds = async (root: string): Promise<string[]> => {
  const blob = (
    await git(root, ['rev-parse', '--verify', '--quiet', PASSES]).catch(() => '')
  ).trim();
  if (blob === '') return [];
  const document = JSON.parse(await git(root, ['cat-file', 'blob', blob])) as {
    passes: Record<string, unknown[]>;
  };
  return Object.keys(document.passes).sort();
};

describe('openPassRecorder', () => {
  it('writes no pass of an entry the host disturbed, though its status reads pass', async () => {
    const { project, head, root } = await fixture();
    const recorder = openPassRecorder(project, head, declaredEntries(project), dir());
    await recorder.record(
      passed('lane:a', {
        blocked: 'host',
        disturbed: [{ kind: 'suspended', after: 1, seconds: 30 }],
      })
    );
    expect(await recordedIds(root)).toEqual([]);
    // The same recorder still writes an undisturbed pass.
    await recorder.record(passed('lane:b'));
    expect(await recordedIds(root)).toEqual(['lane:b']);
  });

  it('keeps both of two passes written at once', async () => {
    const { project, head, root } = await fixture();
    const declared = declaredEntries(project);
    const first = openPassRecorder(project, head, declared, dir());
    const second = openPassRecorder(project, head, declared, dir());
    let between = false;
    // The second gate writes after the first read the ref and before the first moves it.
    beforeMove.hook = async () => {
      await second.record(passed('lane:b'));
      between = true;
    };
    try {
      await first.record(passed('lane:a'));
    } finally {
      beforeMove.hook = undefined;
    }
    expect(between).toBe(true);
    expect(await recordedIds(root)).toEqual(['lane:a', 'lane:b']);
  });
});
