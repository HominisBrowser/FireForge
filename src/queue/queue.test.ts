// SPDX-License-Identifier: EUPL-1.2
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createPatchProject, type PatchFixture } from '../testing/patch-project.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { loadQueue, readQueue, writeQueue } from './queue.js';

const dir = useTempDir();
const STAMP = { product: 'firefox-esr' as const, version: '140.9.0esr' };
const BODY = (path: string): string =>
  `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`;

async function threePatches(): Promise<PatchFixture> {
  const fixture = await createPatchProject(dir());
  await fixture.addPatch('ui-sidebar', { 'browser/sidebar.js': '// sidebar\n' });
  await fixture.addPatch('infra-ci', { 'browser/ci.js': '// ci\n' }, { order: 5 });
  await fixture.addPatch('branding-sidebar', { 'browser/branding.js': '// b\n' }, { order: 10 });
  return fixture;
}

describe('readQueue', () => {
  it('reads a missing queue as empty, and refuses patch files without a manifest', async () => {
    expect((await readQueue(join(dir(), 'patches'))).patches).toEqual([]);
    await writeTree(dir(), { 'patches/001-ui-a.patch': BODY('a') });
    await expect(readQueue(join(dir(), 'patches'))).rejects.toMatchObject({
      code: 'queue-manifest-missing',
    });
  });

  it('names every listed patch file that is missing', async () => {
    const fixture = await threePatches();
    const { rm } = await import('node:fs/promises');
    await rm(join(fixture.patches, '005-infra-ci.patch'));
    await expect(readQueue(fixture.patches)).rejects.toMatchObject({
      code: 'queue-patch-missing',
      message: expect.stringContaining('005-infra-ci.patch') as string,
    });
  });

  it('reads a version-1 queue', async () => {
    const fixture = await createPatchProject(dir());
    await writeTree(fixture.patches, {
      'patches.json': JSON.stringify({
        version: 1,
        patches: [
          {
            filename: '1-ui-a.patch',
            order: 1,
            category: 'ui',
            name: 'a',
            description: '',
            createdAt: 'x',
            sourceEsrVersion: '140.9.0esr',
            filesAffected: ['stale.js'],
          },
        ],
      }),
      '1-ui-a.patch': BODY('a.js'),
    });
    const project = await fixture.project();
    const queue = await loadQueue(project);
    expect(queue.patches.map((patch) => [patch.name, patch.category, patch.files])).toEqual([
      ['ui-a', 'ui', ['a.js']],
    ]);
  });
});

describe('writeQueue', () => {
  it('writes a complete queue into an empty directory and refuses a non-empty one', async () => {
    const target = join(dir(), 'out');
    const queue = await writeQueue(target, {
      source: { snapshot: 'deadbeef' },
      patches: [
        {
          order: 2,
          name: 'ui-b',
          description: 'B',
          firefox: STAMP,
          body: Buffer.from(BODY('b.js')),
        },
        {
          order: 1,
          name: 'ui-a',
          description: 'A',
          firefox: STAMP,
          body: Buffer.from(BODY('a.js')),
        },
      ],
    });
    expect(queue.patches.map((patch) => [patch.filename, patch.files])).toEqual([
      ['001-ui-a.patch', ['a.js']],
      ['002-ui-b.patch', ['b.js']],
    ]);
    expect(queue.source).toEqual({ snapshot: 'deadbeef' });
    await writeFile(join(dir(), 'other'), '');
    await expect(writeQueue(dir(), { patches: [] })).rejects.toMatchObject({
      code: 'queue-target-not-empty',
    });
  });
});
