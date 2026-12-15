// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { updateRef } from '../git/refs.js';
import { resolveRevision } from '../git/repo.js';
import { readControlProofs, shareControlProofs } from '../test/controlProofs.js';
import { createSourceFixture } from '../testing/source.js';
import { useTempDir } from '../testing/temp.js';
import { mergeStoredPasses, readStoredPasses } from './gatePasses.js';
import { exportGateProofs, importGateProofs } from './gateProofsSync.js';
import { DEEP_REF, readAcceptances, recordAcceptance, VERIFIED_REF } from './record.js';

const dir = useTempDir();

describe('exportGateProofs and importGateProofs', () => {
  it('transfers lane passes, control proofs, acceptances, and optionally fast-forwards refs', async () => {
    const f = await createSourceFixture(dir());
    const commit1 = await f.commit('first commit');
    const tree1 = (await resolveRevision(f.root, `${commit1}^{tree}`, 'tree')) ?? '';
    await f.write({ 'docs/note.md': 'hello\n' });
    const commit2 = await f.commit('second commit');
    const tree2 = (await resolveRevision(f.root, `${commit2}^{tree}`, 'tree')) ?? '';

    await mergeStoredPasses(f.root, {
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
      controls: 1,
      controlProofCount: 1,
      acceptedTrees: 1,
    });

    // Simulate a second machine with the same commits by clearing local refs/fireforge/* first.
    await updateRef(f.root, VERIFIED_REF, commit1);
    await updateRef(f.root, DEEP_REF, null);
    await updateRef(f.root, 'refs/fireforge/passes', null);
    await updateRef(f.root, 'refs/fireforge/controls', null);
    await updateRef(f.root, `refs/fireforge/accepted/${tree2}`, null);
    expect(tree1).not.toBe('');

    const imported = await importGateProofs(project, archive, { refs: true });
    expect(imported).toMatchObject({
      passesImported: 1,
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
    const restoredControls = await readControlProofs(f.root);
    expect(restoredControls['ctl-a']?.[0]).toMatchObject({ commit: commit2, tree: tree2 });
    expect(await readAcceptances(f.root, tree2)).toMatchObject({
      visual: { by: 'alice', note: 'looks good' },
    });
    expect(await resolveRevision(f.root, VERIFIED_REF, 'commit')).toBe(commit2);
    expect(await resolveRevision(f.root, DEEP_REF, 'commit')).toBe(commit1);
  });
});
