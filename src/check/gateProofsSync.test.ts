// SPDX-License-Identifier: EUPL-1.2
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { updateRef } from '../git/refs.js';
import { resolveRevision } from '../git/repo.js';
import { readControlProofs, shareControlProofs } from '../test/controlProofs.js';
import { createSourceFixture } from '../testing/source.js';
import { useTempDir } from '../testing/temp.js';
import { readDeepState, recordDeepFailure, recordDeepPass, redDeepRun } from './gateDeep.js';
import type { Head } from './gateHead.js';
import { passStore, readStoredPasses, readStoredReds, redStore } from './gatePasses.js';
import { exportGateProofs, importGateProofs } from './gateProofsSync.js';
import { DEEP_REF, readAcceptances, recordAcceptance, VERIFIED_REF } from './record.js';

const dir = useTempDir();
const STATE_REF = 'refs/fireforge/deep-state';
/** What a red says of how it was made. */
const MADE = { tool: '0.71.0', platform: process.platform, arch: process.arch };

describe('exportGateProofs and importGateProofs', () => {
  it('transfers lane passes, control proofs, acceptances, and optionally fast-forwards refs', async () => {
    const f = await createSourceFixture(dir());
    const commit1 = await f.commit('first commit');
    const tree1 = (await resolveRevision(f.root, `${commit1}^{tree}`, 'tree')) ?? '';
    await f.write({ 'docs/note.md': 'hello\n' });
    const commit2 = await f.commit('second commit');
    const tree2 = (await resolveRevision(f.root, `${commit2}^{tree}`, 'tree')) ?? '';

    await passStore.merge(f.root, {
      'lane:unit': [
        {
          commit: commit2,
          tree: tree2,
          tool: '0.71.0',
          pin: 'pin-1',
          platform: process.platform,
          arch: process.arch,
          declaration: 'decl-1',
          at: '2026-12-15T12:00:00.000Z',
          detail: '10 test file(s)',
        },
      ],
      'lane:scenes': [
        {
          commit: commit2,
          tree: tree2,
          tool: '0.71.0',
          pin: 'pin-1',
          platform: process.platform,
          arch: process.arch,
          declaration: 'decl-2',
          at: '2026-12-15T12:00:00.000Z',
          detail: '4 test file(s)',
          output: { dir: '/host-a/local/output', digest: 'abc123' },
        },
      ],
    });
    const red = { commit: commit1, tree: tree1, ...MADE, at: '2026-12-15T13:00:00.000Z' };
    await redStore.merge(f.root, { 'lane:unit': [red] });
    await shareControlProofs(f.root, {
      'ctl-a': [
        {
          diff: 'diff-hash',
          test: 'browser/test/browser_a.js',
          assertions: ['guard holds'],
          headed: false,
          tree: tree2,
          commit: commit2,
          tool: '0.71.0',
          pin: 'pin-1',
          at: '2026-12-15T12:01:00.000Z',
        },
      ],
    });
    await recordAcceptance(f.root, tree2, 'visual', {
      by: 'alice',
      at: '2026-12-15T12:02:00.000Z',
      note: 'looks good',
      commit: commit2,
    });
    await updateRef(f.root, VERIFIED_REF, commit2);
    await updateRef(f.root, DEEP_REF, commit1);

    const archive = join(dir(), 'proofs.json');
    const project = await f.load();
    const exported = await exportGateProofs(project, archive);
    expect(exported).toMatchObject({
      verified: commit2,
      deep: commit1,
      lanes: 2,
      passCount: 2,
      redCount: 1,
      controls: 1,
      controlProofCount: 1,
      acceptedTrees: 1,
    });

    // Simulate a second machine with the same commits by clearing local refs/fireforge/* first.
    await updateRef(f.root, VERIFIED_REF, commit1);
    await updateRef(f.root, DEEP_REF, null);
    await updateRef(f.root, 'refs/fireforge/passes', null);
    await updateRef(f.root, 'refs/fireforge/reds', null);
    await updateRef(f.root, 'refs/fireforge/controls', null);
    await updateRef(f.root, `refs/fireforge/accepted/${tree2}`, null);

    const imported = await importGateProofs(project, archive, { refs: true });
    expect(imported).toMatchObject({
      passesImported: 1,
      redsImported: 1,
      controlsImported: 1,
      acceptancesImported: 1,
      skippedMissingCommits: 0,
      verifiedMoved: commit2,
      deepMoved: commit1,
    });

    const restoredPasses = await readStoredPasses(f.root);
    expect(restoredPasses['lane:unit']?.[0]).toMatchObject({ commit: commit2, tree: tree2 });
    // Host-local output-bearing passes are skipped on import so they never clobber valid local outputs.
    expect(restoredPasses['lane:scenes']).toBeUndefined();
    // A pass travels with the red that outweighs it where it stands.
    expect(await readStoredReds(f.root)).toEqual({ 'lane:unit': [red] });
    const restoredControls = await readControlProofs(f.root);
    expect(restoredControls['ctl-a']?.[0]).toMatchObject({ commit: commit2, tree: tree2 });
    expect(await readAcceptances(f.root, tree2)).toMatchObject({
      visual: { by: 'alice', note: 'looks good' },
    });
    expect(await resolveRevision(f.root, VERIFIED_REF, 'commit')).toBe(commit2);
    expect(await resolveRevision(f.root, DEEP_REF, 'commit')).toBe(commit1);
  });

  it('moves the deep ref only once a commit that holds it is verified here', async () => {
    const f = await createSourceFixture(dir());
    const deep = await f.commit('first commit');
    const project = await f.load();
    await updateRef(f.root, DEEP_REF, deep);
    const archive = join(dir(), 'proofs.json');
    await exportGateProofs(project, archive);
    await updateRef(f.root, DEEP_REF, null);
    const moved = { verifiedMoved: null, deepMoved: null };
    expect(await importGateProofs(project, archive, { refs: true })).toMatchObject(moved);
    expect(await resolveRevision(f.root, DEEP_REF)).toBeUndefined();
    await updateRef(f.root, VERIFIED_REF, deep);
    expect(await importGateProofs(project, archive, { refs: true })).toMatchObject({
      deepMoved: deep,
    });
  });

  it('takes the red deep runs along, but for those a later deep pass here answers', async () => {
    const f = await createSourceFixture(dir());
    const head = async (message: string): Promise<Head> => {
      await f.write({ 'docs/note.md': `${message}\n` });
      const commit = await f.commit(message);
      const tree = (await resolveRevision(f.root, commit, 'tree')) ?? '';
      return { repository: f.root, commit, tree };
    };
    const first = await head('first');
    const second = await head('second');
    const archive = join(dir(), 'proofs.json');
    const project = await f.load();
    await updateRef(f.root, VERIFIED_REF, second.commit);
    const passedAt = '2026-12-15T12:00:00.000Z';
    await recordDeepPass(first, undefined, passedAt);
    await recordDeepFailure(second, ['lane:perf']);
    await exportGateProofs(project, archive);

    /** The repository as one that has recorded nothing, or what `there` records. */
    const elsewhere = async (there?: () => Promise<unknown>): Promise<void> => {
      await updateRef(f.root, STATE_REF, null);
      await updateRef(f.root, DEEP_REF, null);
      await there?.();
    };
    await elsewhere();
    await importGateProofs(project, archive);
    expect(await redDeepRun(second)).toContain('was red: lane:perf');
    expect(await resolveRevision(f.root, DEEP_REF)).toBeUndefined();

    // The deep ref moves with the time of its pass, which answers no later red.
    expect(await importGateProofs(project, archive, { refs: true })).toMatchObject({
      deepMoved: first.commit,
    });
    expect(await readDeepState(f.root)).toMatchObject({
      passed: { commit: first.commit, at: passedAt },
      failed: [{ commit: second.commit, entries: ['lane:perf'] }],
    });

    await elsewhere(() => recordDeepPass(second, undefined));
    await importGateProofs(project, archive);
    expect(await redDeepRun(second)).toBeUndefined();

    // A record that cannot be read may hold a red: it is never written over, nor by a pass alone.
    await elsewhere(() => recordDeepPass(first, undefined, passedAt));
    const passAlone = join(dir(), 'pass.json');
    await exportGateProofs(project, passAlone);
    await elsewhere(() => updateRef(f.root, STATE_REF, first.commit));
    for (const from of [archive, passAlone]) {
      await expect(importGateProofs(project, from, { refs: true })).rejects.toMatchObject({
        code: 'gate-deep-state-unreadable',
      });
    }
    expect(await resolveRevision(f.root, STATE_REF)).toBe(first.commit);
  });

  it('takes a red along whose commit is missing here, but none that names another tree than its commit', async () => {
    const f = await createSourceFixture(dir());
    const commit = await f.commit('first commit');
    const tree = (await resolveRevision(f.root, commit, 'tree')) ?? '';
    const at = '2026-12-15T13:00:00.000Z';
    // Made on the same tree at a commit that was reworded elsewhere: it counts by its tree. The
    // pass it names was made there as well, and answers nothing here.
    const reworded = { commit: 'a'.repeat(40), tree, ...MADE, at };
    await redStore.merge(f.root, {
      'lane:unit': [
        { ...reworded, passed: [commit] },
        { commit, tree: 'b'.repeat(40), ...MADE, at },
      ],
    });
    const archive = join(dir(), 'proofs.json');
    const project = await f.load();
    expect(await exportGateProofs(project, archive)).toMatchObject({ redCount: 2 });
    await updateRef(f.root, 'refs/fireforge/reds', null);
    expect(await importGateProofs(project, archive)).toMatchObject({ redsImported: 1 });
    expect(await readStoredReds(f.root)).toEqual({ 'lane:unit': [reworded] });
  });

  it('exports no pass while the reds that may outweigh it cannot be read', async () => {
    const f = await createSourceFixture(dir());
    await f.write({ 'docs/note.md': 'no record of reds\n' });
    const commit = await f.commit('first commit');
    const project = await f.load();
    const note = (await resolveRevision(f.root, `${commit}:docs/note.md`)) ?? '';
    await updateRef(f.root, 'refs/fireforge/reds', note);
    const archive = join(dir(), 'proofs.json');
    await expect(exportGateProofs(project, archive)).rejects.toMatchObject({
      code: 'gate-reds-unreadable',
    });
    await expect(readFile(archive)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses an archive that does not say which entries were red', async () => {
    const f = await createSourceFixture(dir());
    await f.commit('first commit');
    const archive = join(dir(), 'proofs.json');
    const project = await f.load();
    await exportGateProofs(project, archive);
    const written = JSON.parse(await readFile(archive, 'utf8')) as Record<string, unknown>;
    await writeFile(archive, JSON.stringify({ ...written, reds: undefined }));
    await expect(importGateProofs(project, archive)).rejects.toThrow(/reds/);
  });
});
