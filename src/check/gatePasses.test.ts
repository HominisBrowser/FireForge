// SPDX-License-Identifier: EUPL-1.2
/**
 * The pass recorder over a real repository: what it never writes, two
 * writers of `refs/fireforge/passes` at once, and which reds leave a pass
 * standing.
 */
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { configureLog } from '../kernel/log.js';
import { loadProject, type Project } from '../project/project.js';
import { makeEngineProject } from '../testing/engine.js';
import { commitAll, damageObject, git, gitBytes, initRepo } from '../testing/git.js';
import { TEST_PATHS } from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { declaredEntries } from './gateEntries.js';
import { type Head, headCommit } from './gateHead.js';
import {
  bringStanding,
  openPassRecorder,
  passStore,
  readStoredReds,
  redsSince,
  redStore,
  standingPasses,
} from './gatePasses.js';
import type { GateEntry } from './record.js';

const PASSES = 'refs/fireforge/passes';
const REDS = 'refs/fireforge/reds';

/** Runs once before the next move of its ref, as another gate writing in that moment would. */
const beforeMove = vi.hoisted(() => ({
  ref: 'refs/fireforge/passes',
  hook: undefined as (() => Promise<void>) | undefined,
}));
vi.mock('../git/refs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../git/refs.js')>();
  return {
    ...actual,
    updateRef: async (...args: Parameters<typeof actual.updateRef>) => {
      const hook = beforeMove.hook;
      if (hook !== undefined && args[1] === beforeMove.ref) {
        beforeMove.hook = undefined;
        await hook();
      }
      return actual.updateRef(...args);
    },
  };
});

/** The pairs git was asked about, an ancestor and a descendant each. */
const asked = vi.hoisted((): string[][] => []);
vi.mock('../git/repo.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../git/repo.js')>();
  return {
    ...actual,
    isAncestor: (...args: Parameters<typeof actual.isAncestor>) => {
      asked.push(args.slice(1));
      return actual.isAncestor(...args);
    },
  };
});

/** The rules this FireForge judges by. */
const rules = vi.hoisted(() => ({ tool: 'rules' }));
vi.mock('../cli/version.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cli/version.js')>()),
  proofSemanticsVersion: () => Promise.resolve(rules.tool),
}));

/** What a red says of how it was made, as this FireForge says it here. */
const alike = { tool: rules.tool, platform: process.platform, arch: process.arch };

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

  it('names an excused file in the gate that stands on the pass as well', async () => {
    const { project, head, root } = await fixture();
    const declared = declaredEntries(project);
    const recorder = openPassRecorder(project, head, declared, dir());
    await recorder.record(passed('lane:a', { flaky: [A] }));
    await recorder.record(passed('lane:b'));
    await git(root, ['commit', '--quiet', '--allow-empty', '-m', 'the same tree']);
    const next = await headCommit(project);
    const standing = await standingPasses(project, next, declared, {
      fresh: false,
      allLanes: false,
      deep: false,
      verified: undefined,
      deepRef: undefined,
      reds: new Map(),
    });
    const stood = await bringStanding(project, next, standing, dir());
    expect(stood.get('lane:a')).toMatchObject({ status: 'pass', flaky: [A] });
    expect(stood.get('lane:b')).not.toHaveProperty('flaky');
  });

  it('leaves what the comparison of the pass said of its scenes out of the gate that stands on it', async () => {
    const { project, head } = await fixture();
    const unsteady = 'scenes-unsteady=1 (menu: changed once, then as in the baseline)';
    const pass = {
      ...alike,
      commit: head.commit,
      tree: head.tree,
      pin: '',
      declaration: 'd',
      at: new Date().toISOString(),
      detail: `1 test file(s), scenes-changed=2, ${unsteady}`,
    };
    const standing = new Map([['lane:a', { id: 'lane:a', pass, why: 'unchanged', output: false }]]);
    const stood = await bringStanding(project, head, standing, dir());
    expect(stood.get('lane:a')?.detail).toBe('1 test file(s)');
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

  it('keeps the passes there are and says how to go on when git cannot read them', async () => {
    const { project, head, root } = await fixture();
    const recorder = openPassRecorder(project, head, declaredEntries(project), dir());
    await recorder.record(passed('lane:a'));
    const repair = await damageObject(root, PASSES);
    const logged: string[] = [];
    const previous = configureLog({ write: (text) => logged.push(text) });
    try {
      const standing = await standingPasses(project, head, declaredEntries(project), {
        fresh: false,
        allLanes: false,
        deep: false,
        verified: undefined,
        deepRef: undefined,
        reds: new Map(),
      });
      expect(standing.size).toBe(0);
      await recorder.record(passed('lane:b'));
    } finally {
      configureLog(previous);
    }
    const wayOut = `git update-ref -d ${PASSES}`;
    expect(logged.filter((text) => text.includes(wayOut))).toEqual([
      expect.stringContaining('so every entry runs'),
      expect.stringContaining('The pass of lane:b was not recorded'),
    ]);
    await repair();
    expect(await recordedIds(root)).toEqual(['lane:a']);
  });
});

describe('a red among the passes', () => {
  const at = (minute: number): string => `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`;
  const red = (id: string, minute: number): GateEntry =>
    passed(id, { status: 'fail', detail: 'failed', ranAt: at(minute) });
  const pass = (id: string, minute: number): GateEntry => passed(id, { ranAt: at(minute) });

  /** The fixture's project with what the tests ask of it: commits, records at them, and what stands. */
  async function history(): Promise<{
    root: string;
    first: Head;
    commit: (files: Record<string, string>) => Promise<Head>;
    record: (head: Head, ...entries: GateEntry[]) => Promise<void>;
    stands: (head: Head, verified?: string) => Promise<string[]>;
    reds: (head: Head) => Promise<string[]>;
  }> {
    const { project, head: first, root } = await fixture();
    const declared = declaredEntries(project);
    const redsOf = (head: Head): ReturnType<typeof redsSince> =>
      redsSince(head, declared, { deep: false });
    return {
      root,
      first,
      commit: async (files) => {
        await writeTree(root, files);
        await commitAll(root, Object.keys(files).join(', '));
        return headCommit(project);
      },
      record: async (head, ...entries) => {
        const recorder = openPassRecorder(project, head, declared, dir());
        for (const entry of entries) expect(await recorder.record(entry)).toBe(true);
      },
      stands: async (head, verified = first.commit) => {
        const scope = { fresh: false, allLanes: false, deep: false, deepRef: undefined };
        const reds = await redsOf(head);
        const found = await standingPasses(project, head, declared, { ...scope, verified, reds });
        return [...found.keys()].sort();
      },
      reds: async (head) => [...(await redsOf(head)).keys()].sort(),
    };
  }

  it('leaves nothing of the passes before it in its history, and costs the other entries nothing', async () => {
    const f = await history();
    const second = await f.commit({ 'docs/one.txt': '1\n' });
    await f.record(second, pass('lane:a', 1), pass('lane:b', 1));
    const third = await f.commit({ 'docs/two.txt': '2\n' });
    expect(await f.stands(third)).toEqual(['lane:a', 'lane:b']);
    await f.record(third, red('lane:a', 2));
    expect(await f.stands(third)).toEqual(['lane:b']);
    expect(await f.reds(third)).toEqual(['lane:a']);
    // One made later at the older commit does not say that the newer one is green.
    await f.record(second, pass('lane:a', 3));
    expect(await f.stands(third)).toEqual(['lane:b']);
    // Nor does a commit that changes nothing the lane is owed by settle it.
    const fourth = await f.commit({ 'docs/three.txt': '3\n' });
    expect(await f.stands(fourth)).toEqual(['lane:b']);
    expect(await f.reds(fourth)).toEqual(['lane:a']);
  });

  it('is outweighed by a later pass on its tree, and by one of a commit that descends from it', async () => {
    const f = await history();
    const second = await f.commit({ 'docs/one.txt': '1\n' });
    await f.record(second, red('lane:a', 1), red('lane:b', 1), pass('lane:a', 2));
    const third = await f.commit({ 'docs/two.txt': '2\n' });
    expect(await f.stands(third)).toEqual(['lane:a']);
    await f.record(third, pass('lane:b', 2));
    const fourth = await f.commit({ 'docs/three.txt': '3\n' });
    expect(await f.stands(fourth)).toEqual(['lane:a', 'lane:b']);
  });

  it('is answered by an earlier pass of newer code, but not by one of its own tree', async () => {
    const f = await history();
    const second = await f.commit({ 'docs/one.txt': '1\n' });
    const third = await f.commit({ 'docs/two.txt': '2\n' });
    await f.record(third, pass('lane:a', 1));
    // Someone runs the lane at the old commit again, after it passed at the newer one.
    await f.record(second, pass('lane:a', 1), red('lane:a', 2));
    expect(await f.reds(second)).toEqual(['lane:a']);
    expect(await f.reds(third)).toEqual([]);
    const fourth = await f.commit({ 'docs/three.txt': '3\n' });
    expect(await f.reds(fourth)).toEqual([]);
    expect(await f.stands(fourth)).toEqual(['lane:a']);
  });

  it('counts on another line of work with the same tree only', async () => {
    const f = await history();
    const second = await f.commit({ 'docs/one.txt': '1\n' });
    await f.record(second, pass('lane:a', 1), pass('lane:b', 1));
    const side = await f.commit({ 'docs/side.txt': 'side\n' });
    await f.record(side, red('lane:a', 2));
    await git(f.root, ['checkout', '-q', '--detach', second.commit]);
    const other = await f.commit({ 'docs/other.txt': 'other\n' });
    expect(await f.stands(other)).toEqual(['lane:a', 'lane:b']);
    expect(await f.reds(other)).toEqual([]);
    // The very tree the entry was red on, under another commit.
    await git(f.root, ['checkout', '-q', '--detach', side.commit]);
    await git(f.root, ['commit', '-q', '--amend', '-m', 'the same tree']);
    const same = { ...side, commit: (await git(f.root, ['rev-parse', 'HEAD'])).trim() };
    expect(await f.stands(same)).toEqual(['lane:b']);
    expect(await f.reds(same)).toEqual(['lane:a']);
  });

  it('leaves the record with a later pass on its tree, and stays answered without that pass', async () => {
    const f = await history();
    const second = await f.commit({ 'docs/one.txt': '1\n' });
    await f.record(
      second,
      red('lane:a', 1),
      red('lane:b', 2),
      pass('lane:a', 2),
      pass('lane:b', 1)
    );
    expect(Object.keys(await readStoredReds(f.root))).toEqual(['lane:b']);
    await git(f.root, ['update-ref', '-d', PASSES]);
    expect(await f.reds(second)).toEqual(['lane:b']);
  });

  it('stays answered without the pass for a commit that holds it, and for no other', async () => {
    const f = await history();
    const second = await f.commit({ 'docs/one.txt': '1\n' });
    await f.record(second, red('lane:a', 1));
    const third = await f.commit({ 'docs/two.txt': '2\n' });
    await f.record(third, pass('lane:a', 2));
    const fourth = await f.commit({ 'docs/three.txt': '3\n' });
    await f.record(fourth, pass('lane:a', 3));
    await git(f.root, ['update-ref', '-d', PASSES]);
    // The pass at the fourth says nothing the one before it does not.
    expect((await readStoredReds(f.root))['lane:a']).toMatchObject([{ passed: [third.commit] }]);
    expect(await f.reds(third)).toEqual([]);
    expect(await f.reds(fourth)).toEqual([]);
    expect(await f.reds(second)).toEqual(['lane:a']);
    await git(f.root, ['checkout', '-q', '--detach', second.commit]);
    expect(await f.reds(await f.commit({ 'docs/other.txt': 'other\n' }))).toEqual(['lane:a']);
  });

  it('stays when the lane was red once more while a pass takes the red before it out', async () => {
    const f = await history();
    const second = await f.commit({ 'docs/one.txt': '1\n' });
    await f.record(second, red('lane:a', 1));
    beforeMove.ref = REDS;
    beforeMove.hook = () => f.record(second, red('lane:a', 3));
    try {
      await f.record(second, pass('lane:a', 2));
      expect(beforeMove.hook).toBeUndefined();
    } finally {
      Object.assign(beforeMove, { ref: PASSES, hook: undefined });
    }
    expect(await f.reds(second)).toEqual(['lane:a']);
  });

  it('has git asked once about each commit, however many lanes and passes name it', async () => {
    const f = await history();
    const second = await f.commit({ 'docs/one.txt': '1\n' });
    await f.record(second, red('lane:a', 1), red('lane:b', 1));
    const third = await f.commit({ 'docs/two.txt': '2\n' });
    await f.record(third, pass('lane:a', 2), pass('lane:b', 2));
    const fourth = await f.commit({ 'docs/three.txt': '3\n' });
    asked.length = 0;
    expect(await f.reds(fourth)).toEqual([]);
    const ofHead = asked.filter(([, of]) => of === fourth.commit).map(([commit]) => commit);
    expect(ofHead.sort()).toEqual([second.commit, third.commit].sort());
  });

  it('stays while other lines of work add many newer ones', async () => {
    const f = await history();
    const second = await f.commit({ 'docs/one.txt': '1\n' });
    await f.record(second, red('lane:a', 1));
    const others = Array.from({ length: 100 }, (_, index) => {
      const id = String(index).padStart(40, '0');
      return { commit: id, tree: id, ...alike, at: at(2) };
    });
    expect(await redStore.merge(f.root, { 'lane:a': others })).toBe(true);
    expect(await f.reds(second)).toEqual(['lane:a']);
  });

  it('is answered by no pass outside the history, and on its own tree by a run of that tree alone', async () => {
    const f = await history();
    const second = await f.commit({ 'docs/one.txt': '1\n' });
    await f.record(second, red('lane:a', 1));
    const third = await f.commit({ 'docs/two.txt': '2\n' });
    await f.record(third, pass('lane:a', 2));
    expect(await f.reds(third)).toEqual([]);
    // Back to the content the lane was red on.
    await git(f.root, ['rm', '-q', 'docs/two.txt']);
    const back = await f.commit({ 'docs/one.txt': '1\n' });
    expect(back.tree).toBe(second.tree);
    expect(await f.reds(back)).toEqual(['lane:a']);
    // A branch that holds the red and not the pass.
    await git(f.root, ['checkout', '-q', '--detach', second.commit]);
    const other = await f.commit({ 'docs/other.txt': 'other\n' });
    expect(await f.reds(other)).toEqual(['lane:a']);
  });

  it('is answered by no pass of other rules or another platform', async () => {
    const f = await history();
    const second = await f.commit({ 'docs/one.txt': '1\n' });
    await f.record(second, red('lane:a', 1), pass('lane:b', 1));
    const [like] = (await passStore.read(f.root)).entries['lane:b'] ?? [];
    if (like === undefined) throw new Error('the pass to copy was not recorded');
    await passStore.merge(f.root, {
      'lane:a': [
        { ...like, at: at(2), tool: 'other' },
        { ...like, at: at(3), platform: 'other' },
      ],
    });
    expect(await f.reds(second)).toEqual(['lane:a']);
    await f.record(second, pass('lane:a', 4));
    expect(await f.reds(second)).toEqual([]);
  });

  it('is settled in the record for those alone who take the pass that answers it', async () => {
    const f = await history();
    const second = await f.commit({ 'docs/one.txt': '1\n' });
    await f.record(second, red('lane:a', 1), red('lane:b', 1));
    const third = await f.commit({ 'docs/two.txt': '2\n' });
    try {
      // A FireForge of other rules is red on the first as well, and passes both.
      rules.tool = 'other';
      await f.record(second, red('lane:a', 2), pass('lane:a', 3));
      await f.record(third, pass('lane:b', 3));
      expect(await f.reds(third)).toEqual([]);
      rules.tool = alike.tool;
      expect(await f.reds(second)).toEqual(['lane:a', 'lane:b']);
      expect(await f.reds(third)).toEqual(['lane:a', 'lane:b']);
      // This one's own passes settle them, and the other one goes by the passes that are kept.
      await f.record(third, pass('lane:a', 4), pass('lane:b', 4));
      await git(f.root, ['update-ref', '-d', PASSES]);
      expect(await f.reds(third)).toEqual([]);
      rules.tool = 'other';
      expect(await f.reds(third)).toEqual(['lane:a', 'lane:b']);
    } finally {
      rules.tool = alike.tool;
    }
  });

  it('lets nothing stand and every lane run while the reds cannot be read', async () => {
    const f = await history();
    const second = await f.commit({ 'docs/one.txt': '1\n' });
    await f.record(second, pass('lane:a', 1), red('lane:b', 1));
    const third = await f.commit({ 'docs/two.txt': '2\n' });
    const repair = await damageObject(f.root, REDS);
    expect(await f.stands(third)).toEqual([]);
    expect(await f.reds(third)).toEqual(['lane:a', 'lane:b']);
    await repair();
    expect(await f.stands(third)).toEqual(['lane:a']);
  });

  it.each([
    ['a blob that is no record', () => 'not json'],
    [
      'a red with a field it does not know',
      (red: object) =>
        JSON.stringify({ version: 1, reds: { 'lane:b': [{ ...red, since: 'a later build' }] } }),
    ],
  ])('runs every lane beside %s, and says how to go on', async (_what, content) => {
    const f = await history();
    const second = await f.commit({ 'docs/one.txt': '1\n' });
    await f.record(second, pass('lane:a', 1), pass('lane:b', 1));
    const third = await f.commit({ 'docs/two.txt': '2\n' });
    const { commit, tree } = second;
    const document = content({ commit, tree, ...alike, at: at(2) });
    const blob = await gitBytes(f.root, ['hash-object', '-w', '--stdin'], document);
    await git(f.root, ['update-ref', REDS, blob.toString().trim()]);
    const logged: string[] = [];
    const previous = configureLog({ write: (text) => logged.push(text) });
    try {
      expect(await f.reds(third)).toEqual(['lane:a', 'lane:b']);
      expect(await f.stands(third)).toEqual([]);
    } finally {
      configureLog(previous);
    }
    const wayOut = `git update-ref -d ${REDS}`;
    expect(logged.filter((text) => text.includes(wayOut))).toEqual([
      expect.stringContaining('so every lane runs'),
      expect.stringContaining('so every lane runs'),
      expect.stringContaining('so every entry runs'),
    ]);
    await git(f.root, ['update-ref', '-d', REDS]);
    expect(await f.stands(third)).toEqual(['lane:a', 'lane:b']);
  });
});
