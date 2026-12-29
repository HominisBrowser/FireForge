// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { writeBlobs } from '../git/objects.js';
import { updateRef } from '../git/refs.js';
import { configureLog } from '../kernel/log.js';
import { damageObject, git, initRepo } from '../testing/git.js';
import { useTempDir } from '../testing/temp.js';
import {
  type ControlProof,
  CONTROLS_REF,
  readControlProofs,
  shareControlProofs,
} from './controlProofs.js';

const dir = useTempDir();

const proof = (tree: string, at: string, extra: Partial<ControlProof> = {}): ControlProof => ({
  diff: 'd'.repeat(64),
  test: 'browser/a.js',
  assertions: ['A holds'],
  headed: false,
  tree,
  tool: '1.0.0',
  pin: 'firefox-esr-140.9.0esr',
  at,
  ...extra,
});

/** Points the ref at a blob holding `text`. */
async function pointAt(root: string, text: string): Promise<void> {
  const [blob] = await writeBlobs(root, [Buffer.from(text)]);
  await updateRef(root, CONTROLS_REF, blob ?? '');
}

describe('shared control proofs', () => {
  it('reads none from a repository that has none, and what was shared after', async () => {
    const root = dir();
    await initRepo(root);
    expect(await readControlProofs(root)).toEqual({});
    expect(await shareControlProofs(root, {})).toBe(true);
    expect(await shareControlProofs(root, { a: [proof('t1', '2026-01-01T00:00:00.000Z')] })).toBe(
      true
    );
    expect(await readControlProofs(root)).toEqual({
      a: [proof('t1', '2026-01-01T00:00:00.000Z')],
    });
  });

  it('adds to what others shared, keeps the newest of the same proof, and bounds each control', async () => {
    const root = dir();
    await initRepo(root);
    await shareControlProofs(root, { a: [proof('t1', '2026-01-01T00:00:00.000Z')] });
    await shareControlProofs(root, {
      a: [proof('t1', '2026-01-02T00:00:00.000Z')],
      b: [proof('t9', '2026-01-02T00:00:00.000Z')],
    });
    expect(await readControlProofs(root)).toEqual({
      a: [proof('t1', '2026-01-02T00:00:00.000Z')],
      b: [proof('t9', '2026-01-02T00:00:00.000Z')],
    });
    for (const day of [3, 4, 5, 6, 7]) {
      await shareControlProofs(root, { a: [proof(`t${day}`, `2026-01-0${day}T00:00:00.000Z`)] });
    }
    const { a } = await readControlProofs(root);
    expect(a?.map((entry) => entry.tree)).toEqual(['t7', 't6', 't5', 't4']);
  });

  it.each<[string, Partial<ControlProof>]>([
    ['allowed labels', { allowed: ['B holds'] }],
    ['commit, as after an amend of the message', { commit: 'c2' }],
    ['lane', { lane: 'l2' }],
  ])('keeps proofs that differ only in their %s apart', async (_name, extra) => {
    const root = dir();
    await initRepo(root);
    const strict = proof('t1', '2026-01-01T00:00:00.000Z', { commit: 'c1' });
    const lenient = proof('t1', '2026-01-02T00:00:00.000Z', { commit: 'c1', ...extra });
    await shareControlProofs(root, { a: [strict] });
    await shareControlProofs(root, { a: [lenient] });
    expect((await readControlProofs(root))['a']).toEqual([lenient, strict]);
  });

  it('shares the proofs of a control named like an inherited property', async () => {
    const root = dir();
    await initRepo(root);
    const first = proof('t1', '2026-01-01T00:00:00.000Z');
    const proofs = Object.fromEntries([['constructor', [first]]]);
    expect(await shareControlProofs(root, proofs)).toBe(true);
    expect((await readControlProofs(root))['constructor']).toEqual([first]);
  });

  it('replaces a ref it cannot read, and leaves one a newer format wrote', async () => {
    const root = dir();
    await initRepo(root);
    await pointAt(root, '{ not json');
    expect(await readControlProofs(root)).toEqual({});
    expect(await shareControlProofs(root, { a: [proof('t1', '2026-01-01T00:00:00.000Z')] })).toBe(
      true
    );
    expect(Object.keys(await readControlProofs(root))).toEqual(['a']);

    await pointAt(root, JSON.stringify({ version: 99, controls: [{ id: 'a' }] }));
    const newer = (await git(root, ['rev-parse', CONTROLS_REF])).trim();
    expect(await shareControlProofs(root, { a: [proof('t2', '2026-01-02T00:00:00.000Z')] })).toBe(
      false
    );
    expect((await git(root, ['rev-parse', CONTROLS_REF])).trim()).toBe(newer);
    expect(await readControlProofs(root)).toEqual({});
  });

  it('reads none, with a warning, while git cannot read what the ref names', async () => {
    const root = dir();
    await initRepo(root);
    await shareControlProofs(root, { a: [proof('t1', '2026-01-01T00:00:00.000Z')] });
    await damageObject(root, CONTROLS_REF);
    const logged: string[] = [];
    const previous = configureLog({ write: (text) => logged.push(text) });
    try {
      expect(await readControlProofs(root)).toEqual({});
    } finally {
      configureLog(previous);
    }
    expect(logged.join('')).toContain(`git update-ref -d ${CONTROLS_REF}`);
  });
});
