// SPDX-License-Identifier: EUPL-1.2
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { GateScenes } from '../config/schema/gate.js';
import { parseJson, stringifyJson } from '../kernel/json.js';
import type { Project } from '../project/project.js';
import type { ScenesDocument } from '../scenes/compare.js';
import { storeScenes } from '../scenes/store.js';
import { useTempDir } from '../testing/temp.js';
import {
  compareLaneScenes,
  refreshScenes,
  type ReviewedScenes,
  reviewedScenes,
  scenesDifference,
  sceneSuffix,
  UNREADABLE_CAPTURE,
} from './gateScenes.js';
import { acceptancesSchema, type GateEntry } from './record.js';

const dir = useTempDir();

const reviewed = (fields: Partial<ReviewedScenes> = {}): ReviewedScenes => ({
  lane: 'captures',
  baseline: 'aaaaaaaaaaaaaaaa',
  changed: ['menu'],
  resized: [],
  added: ['new'],
  removed: ['old'],
  digests: { menu: 'm1', new: 'n1' },
  ...fields,
});

describe('scenesDifference', () => {
  it('holds for the same baseline, scenes and capture files', () => {
    expect(scenesDifference(reviewed(), reviewed())).toBeUndefined();
  });

  it('names a baseline that is another commit', () => {
    expect(scenesDifference(reviewed(), reviewed({ baseline: 'bbbbbbbbbbbbbbbb' }))).toContain(
      'made against aaaaaaaaaaaa, and the comparison is with bbbbbbbbbbbb'
    );
    expect(scenesDifference(reviewed({ baseline: null }), reviewed())).toContain('no baseline');
  });

  it('names the scenes that differ from the ones that were looked at', () => {
    const why = scenesDifference(reviewed(), reviewed({ changed: ['home', 'menu'], removed: [] }));
    expect(why).toContain('home (changed) now');
    expect(why).toContain('old (removed) no longer');
  });

  it('names a capture file that is not the one that was looked at', () => {
    const why = scenesDifference(reviewed(), reviewed({ digests: { menu: 'm2', new: 'n1' } }));
    expect(why).toBe('the capture file of menu is not the one that was looked at');
    expect(
      scenesDifference(reviewed(), reviewed({ digests: { menu: UNREADABLE_CAPTURE, new: 'n1' } }))
    ).toContain('menu');
  });

  it('does not take a record without digests as the capture files that are shown', () => {
    const bare: Partial<ReviewedScenes> = { ...reviewed() };
    delete bare.digests;
    expect(scenesDifference(bare, reviewed())).toContain('menu, new');
  });

  it('says nothing against a decision of nothing, and asks for one where something shows', () => {
    const nothing = reviewed({ baseline: null, changed: [], added: [], removed: [], digests: {} });
    expect(scenesDifference(undefined, nothing)).toBeUndefined();
    expect(scenesDifference(undefined, reviewed())).toContain('records no scenes');
  });
});

describe('a scene named __proto__', () => {
  const document = (after: string, added: string[]): ScenesDocument =>
    ({
      baseline: null,
      after,
      changed: [],
      resized: [],
      added,
      removed: [],
    }) as unknown as ScenesDocument;

  it('has a digest of its own, like any other name', async () => {
    await writeFile(join(dir(), '__proto__.png'), 'one');
    await writeFile(join(dir(), 'menu.png'), 'two');
    const reviewed = await reviewedScenes('captures', document(dir(), ['__proto__', 'menu']));
    expect(Object.keys(reviewed.digests).sort()).toEqual(['__proto__', 'menu']);
    expect(Object.hasOwn(reviewed.digests, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(reviewed.digests)).toBe(Object.prototype);
    expect(reviewed.digests['__proto__']).toMatch(/^[0-9a-f]{64}$/);
    const missing = await reviewedScenes('captures', document(dir(), ['__proto__', 'gone']));
    expect(missing.digests['gone']).toBe(UNREADABLE_CAPTURE);
  });

  it('survives the record of an acceptance, and binds the capture that was looked at', async () => {
    await writeFile(join(dir(), '__proto__.png'), 'one');
    const looked = await reviewedScenes('captures', document(dir(), ['__proto__']));
    const written = stringifyJson({
      visual: { by: 'a', at: 'b', note: 'c', commit: 'd', scenes: [looked] },
    });
    expect(written).toContain('"__proto__"');
    const read = acceptancesSchema.parse(parseJson(written, { source: 'test' }), {
      source: 'test',
    });
    const [recorded] = read['visual']?.scenes ?? [];
    expect(recorded?.digests && Object.hasOwn(recorded.digests, '__proto__')).toBe(true);
    expect(scenesDifference(recorded, looked)).toBeUndefined();

    // Another capture under that name is not the one that was looked at, nor is none recorded.
    await writeFile(join(dir(), '__proto__.png'), 'another');
    const now = await reviewedScenes('captures', document(dir(), ['__proto__']));
    expect(scenesDifference(recorded, now)).toBe(
      'the capture file of __proto__ is not the one that was looked at'
    );
    expect(scenesDifference({ ...recorded, digests: {} }, looked)).toBe(
      'the capture file of __proto__ is not the one that was looked at'
    );
  });
});

describe('refreshScenes', () => {
  /** A lane that passed for a commit, with one capture and a comparison that found no baseline. */
  async function uncompared(): Promise<{
    project: Project;
    head: { commit: string; tree: string };
  }> {
    const head = { commit: 'c'.repeat(40), tree: 't'.repeat(40) };
    const project = {
      config: { gate: { lanes: [{ id: 'captures', scenes: { dir: '{artifacts}/captures' } }] } },
      paths: { stateDir: dir() },
      host: { scenes: join(dir(), 'scenes') },
      checkout: { worktree: dir(), commonDir: join(dir(), '.git') },
    } as unknown as Project;
    const artifacts = join(dir(), 'gate', head.commit, 'lane-captures');
    await mkdir(join(artifacts, 'captures'), { recursive: true });
    await writeFile(join(artifacts, 'captures', 'menu.png'), 'one');
    await compareLaneScenes(
      project,
      {
        id: 'captures',
        scenes: { dir: '{artifacts}/captures', tolerance: { channel: 0, ratio: 0 } } as GateScenes,
      },
      artifacts,
      head
    );
    return { project, head };
  }
  const passed = (detail: string): GateEntry => ({
    id: 'lane:captures',
    status: 'pass',
    detail,
    durationMs: 1,
  });
  const NOTE = ', scenes-unsteady=1 (menu: changed once, then as in the baseline)';

  it('says so when the stored scenes cannot be read, and drops the note of a comparison it replaces', async () => {
    const { project, head } = await uncompared();
    const entry = passed(`1 test file(s), no scene baseline${NOTE}`);
    // The comparison still applies: the note stays with it.
    expect((await refreshScenes(project, head, [entry])).entries[0]?.detail).toBe(entry.detail);

    const { dir: stored } = await storeScenes(project.host, {
      repository: join(dir(), '.git'),
      commit: 'b'.repeat(40),
      lane: 'captures',
      from: join(dir(), 'gate', head.commit, 'lane-captures', 'captures'),
    });
    await writeFile(join(stored, 'set.json'), 'damaged');
    const { fresh, entries } = await refreshScenes(project, head, [entry]);
    expect(fresh.get('captures')?.error).toBeDefined();
    expect(entries[0]?.detail).toBe('1 test file(s), scenes not compared');
  });

  it('keeps captures that are gone from reading as removed scenes, on every retry', async () => {
    const head = { commit: 'c'.repeat(40), tree: 't'.repeat(40) };
    const project = {
      config: { gate: { lanes: [{ id: 'captures', scenes: { dir: '{artifacts}/captures' } }] } },
      paths: { stateDir: dir() },
      checkout: { worktree: dir(), commonDir: join(dir(), 'missing') },
    } as unknown as Project;
    const artifacts = join(dir(), 'gate', head.commit, 'lane-captures');
    await mkdir(join(artifacts, 'captures'), { recursive: true });
    const count = { before: 1, after: 1, same: 1, changed: 0, resized: 0, added: 0, removed: 0 };
    await writeFile(
      join(artifacts, 'scenes.json'),
      stringifyJson({
        schemaVersion: 1,
        lane: 'captures',
        ...head,
        baseline: 'b'.repeat(40),
        before: null,
        after: join(artifacts, 'captures'),
        tolerance: { channel: 0, ratio: 0 },
        counts: { ...count, volatile: 0 },
        differing: 0,
        changed: [],
        resized: [],
        added: [],
        removed: ['gone.png'],
        volatile: [],
        page: null,
      })
    );
    const detail = '1 test file(s), scenes-changed=0, scenes-renamed=1';
    const entry = { id: 'lane:captures', status: 'pass' as const, detail, durationMs: 1 };
    for (const retry of [1, 2]) {
      const { fresh, entries } = await refreshScenes(project, head, [entry]);
      expect(fresh.get('captures'), `retry ${retry}`).toMatchObject({
        error: 'the captures of the run are no longer there to compare again',
        removed: [],
      });
      expect(entries[0]?.detail).toBe('1 test file(s), scenes not compared');
    }
  });
});

describe('sceneSuffix', () => {
  it('counts renamed and small scenes apart from the ones that differ, and only when there are any', () => {
    const counts = { before: 3, after: 3, same: 1, changed: 1, resized: 0, added: 0, removed: 0 };
    const scenes = { baseline: 'b'.repeat(40), differing: 1 };
    expect(
      sceneSuffix({ ...scenes, counts: { ...counts, renamed: 0, small: 0, volatile: 0 } })
    ).toBe(', scenes-changed=1');
    expect(
      sceneSuffix({ ...scenes, counts: { ...counts, renamed: 2, small: 0, volatile: 0 } })
    ).toBe(', scenes-changed=1, scenes-renamed=2');
    expect(
      sceneSuffix({ ...scenes, counts: { ...counts, renamed: 0, small: 3, volatile: 0 } })
    ).toBe(', scenes-changed=1, scenes-small=3');
    expect(
      sceneSuffix({ ...scenes, counts: { ...counts, renamed: 2, small: 3, volatile: 0 } })
    ).toBe(', scenes-changed=1, scenes-renamed=2, scenes-small=3');
  });
});
