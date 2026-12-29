// SPDX-License-Identifier: EUPL-1.2
import { readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { exists } from '../kernel/fs.js';
import { transaction } from '../kernel/journal.js';
import { acquireLock } from '../kernel/lock.js';
import { JOURNALS, type SourceProject } from '../project/project.js';
import { failureCode } from '../testing/failure.js';
import { git } from '../testing/git.js';
import { createSourceFixture, leaveHalfDone, type SourceFixture } from '../testing/source.js';
import { useTempDir } from '../testing/temp.js';
import { verifySource } from './changes.js';
import { override, readSourceFiles, restore, updateOverride, writeSourceFile } from './edit.js';

const dir = useTempDir();
const MANIFEST = 'browser/manifest.txt';
const RECORD = `.fireforge-sources/overrides/${MANIFEST}.json`;

async function fixture(): Promise<SourceFixture> {
  return createSourceFixture(dir());
}

describe('override', () => {
  it('records the upstream identity and seeds the owned file with pristine bytes', async () => {
    const value = await fixture();
    const project = await value.load();
    const { record, driverInstalled } = await override(project, value.pristine, MANIFEST, {
      component: 'ui-sidebar',
    });
    expect(driverInstalled).toBe(true);
    const blob = (await git(value.pristine.repo, ['rev-parse', `HEAD:${MANIFEST}`])).trim();
    expect(record).toEqual({
      kind: 'override',
      base: { commit: value.pristine.commit, blob, mode: '100644' },
      component: 'ui-sidebar',
      classification: 'registration',
    });
    expect(JSON.parse(await readFile(join(value.root, RECORD), 'utf8'))).toEqual(record);
    expect(await readFile(join(value.root, 'src', MANIFEST), 'utf8')).toBe(
      'first\nsecond\nthird\nfourth\nfifth\n'
    );
    // Repeating the same declaration changes nothing; a different one is refused.
    await expect(
      override(project, value.pristine, MANIFEST, { component: 'ui-sidebar' })
    ).resolves.toEqual({ record, driverInstalled: false });
    expect(await failureCode(override(project, value.pristine, MANIFEST))).toBe(
      'source-override-exists'
    );
    expect(await verifySource(project, value.pristine)).toEqual([]);
    // Nor is one repeated whose owned file is gone.
    await rm(join(value.root, 'src', MANIFEST));
    await expect(
      override(project, value.pristine, MANIFEST, { component: 'ui-sidebar' })
    ).rejects.toThrow('has an override record but no owned file');
  });

  it('keeps the executable bit and installs the merge driver configuration', async () => {
    const value = await fixture();
    await override(await value.load(), value.pristine, 'browser/run.sh');
    // Windows has no executable bit.
    if (process.platform !== 'win32') {
      expect((await stat(join(value.root, 'src/browser/run.sh'))).mode & 0o111).not.toBe(0);
    }
    expect(await git(value.root, ['config', '--get', 'merge.fireforge.driver'])).toMatch(
      / %O %A %B %P %S\n$/
    );
  });

  it('refuses an existing undeclared edit, a path upstream lacks, and an exception without its ADR', async () => {
    const value = await fixture();
    const project = await value.load();
    await value.write({ [`src/${MANIFEST}`]: 'edited first\n' });
    expect(await failureCode(override(project, value.pristine, MANIFEST))).toBe(
      'source-undeclared-edit'
    );
    expect(await failureCode(override(project, value.pristine, 'browser/new.js'))).toBe(
      'source-not-upstream'
    );
    expect(
      await failureCode(
        override(project, value.pristine, 'browser/base/jar.mn', { classification: 'exception' })
      )
    ).toBe('source-adr-required');
    expect(
      await failureCode(
        override(project, value.pristine, 'browser/base/jar.mn', {
          classification: 'exception',
          adr: 'docs/adr/missing.md',
        })
      )
    ).toBe('source-adr-missing');
    expect(await failureCode(override(project, value.pristine, '../escape'))).toBe(
      'source-invalid-path'
    );
  });

  it('declares a deletion as a tombstone without an owned file', async () => {
    const value = await fixture();
    const project = await value.load();
    await value.write({ 'docs/adr/drop.md': 'Approved.\n' });
    const { record } = await override(project, value.pristine, MANIFEST, {
      delete: true,
      classification: 'exception',
      adr: 'docs/adr/drop.md',
    });
    expect(record.kind).toBe('delete');
    await expect(readFile(join(value.root, 'src', MANIFEST))).rejects.toThrow();
    expect((await readSourceFiles(project, value.pristine, [MANIFEST])).size).toBe(0);
  });

  it('declares and takes back the deletion of a file whose path holds created files', async () => {
    const value = await fixture();
    const project = await value.load();
    const inner = join(value.root, 'src', MANIFEST, 'inner.js');
    await value.write({ [`src/${MANIFEST}/inner.js`]: 'export {};\n' });
    expect(await failureCode(override(project, value.pristine, MANIFEST))).toBe(
      'source-undeclared-edit'
    );
    await override(project, value.pristine, MANIFEST, { delete: true });
    expect(await verifySource(project, value.pristine)).toEqual([]);
    expect((await readSourceFiles(project, value.pristine, [MANIFEST])).size).toBe(0);
    expect(await restore(project, MANIFEST)).toEqual({
      path: MANIFEST,
      wasDeletion: true,
      removedFile: false,
    });
    expect(await readFile(inner, 'utf8')).toBe('export {};\n');
  });

  it('names the default component after the top directory, spelled as a component name', async () => {
    const value = await createSourceFixture(dir(), { pristine: { '.c++ tools/a.js': 'a\n' } });
    const { record } = await override(await value.load(), value.pristine, '.c++ tools/a.js');
    expect(record.component).toBe('c-tools');
  });
});

describe('updateOverride', () => {
  it('changes the component and the classification and leaves the identity and the owned bytes', async () => {
    const value = await fixture();
    const project = await value.load();
    const declared = await override(project, value.pristine, MANIFEST, { component: 'browser' });
    await value.write({ [`src/${MANIFEST}`]: 'edited first\n', 'docs/adr/0051.md': 'Approved.\n' });
    const { previous, record } = await updateOverride(project, MANIFEST, {
      component: 'gfx-exception',
      classification: 'exception',
      adr: 'docs/adr/0051.md',
    });
    expect(previous).toEqual(declared.record);
    expect(record).toEqual({
      kind: 'override',
      base: declared.record.base,
      component: 'gfx-exception',
      classification: 'exception',
      adr: 'docs/adr/0051.md',
    });
    expect(JSON.parse(await readFile(join(value.root, RECORD), 'utf8'))).toEqual(record);
    expect(await readFile(join(value.root, 'src', MANIFEST), 'utf8')).toBe('edited first\n');
    // A key left out keeps its value, and a record made a registration drops its decision record.
    const renamed = await updateOverride(project, MANIFEST, { component: 'gfx' });
    expect(renamed.record).toEqual({ ...record, component: 'gfx' });
    const plain = await updateOverride(project, MANIFEST, { classification: 'registration' });
    expect(plain.record).toEqual({
      kind: 'override',
      base: declared.record.base,
      component: 'gfx',
      classification: 'registration',
    });
    expect(await verifySource(project, value.pristine)).toEqual([]);
  });

  it('keeps a tombstone a tombstone', async () => {
    const value = await fixture();
    const project = await value.load();
    await override(project, value.pristine, MANIFEST, { delete: true });
    const { record } = await updateOverride(project, MANIFEST, { component: 'cleanup' });
    expect(record).toMatchObject({ kind: 'delete', component: 'cleanup' });
    await expect(readFile(join(value.root, 'src', MANIFEST))).rejects.toThrow();
  });

  it('refuses a path without a record, an update that changes nothing, and values a declaration refuses', async () => {
    const value = await fixture();
    const project = await value.load();
    expect(await failureCode(updateOverride(project, MANIFEST, { component: 'ui' }))).toBe(
      'source-not-overridden'
    );
    await override(project, value.pristine, MANIFEST, { component: 'ui' });
    const before = await readFile(join(value.root, RECORD), 'utf8');
    expect(await failureCode(updateOverride(project, MANIFEST, {}))).toBe(
      'source-override-unchanged'
    );
    expect(await failureCode(updateOverride(project, MANIFEST, { component: 'ui' }))).toBe(
      'source-override-unchanged'
    );
    expect(await failureCode(updateOverride(project, MANIFEST, { component: '-ui' }))).toBe(
      'source-invalid-component'
    );
    expect(
      await failureCode(updateOverride(project, MANIFEST, { classification: 'exception' }))
    ).toBe('source-adr-required');
    expect(
      await failureCode(
        updateOverride(project, MANIFEST, { classification: 'exception', adr: 'docs/none.md' })
      )
    ).toBe('source-adr-missing');
    expect(await readFile(join(value.root, RECORD), 'utf8')).toBe(before);
  });
});

describe('restore', () => {
  it('refuses uncommitted edits, but not seeded or committed bytes', async () => {
    const value = await fixture();
    const project = await value.load();
    await override(project, value.pristine, MANIFEST);
    await expect(restore(project, MANIFEST)).resolves.toMatchObject({ removedFile: true });
    await override(project, value.pristine, MANIFEST);
    await value.write({ [`src/${MANIFEST}`]: 'committed edit\n' });
    await value.commit();
    await restore(project, MANIFEST);
    await override(project, value.pristine, MANIFEST);
    await value.write({ [`src/${MANIFEST}`]: 'uncommitted edit\n' });
    expect(await failureCode(restore(project, MANIFEST))).toBe('source-uncommitted-edit');
    expect(await readFile(join(value.root, 'src', MANIFEST), 'utf8')).toBe('uncommitted edit\n');
    await restore(project, MANIFEST, { discard: true });
    await expect(readFile(join(value.root, 'src', MANIFEST))).rejects.toThrow();
    await expect(readFile(join(value.root, RECORD))).rejects.toThrow();
    await expect(restore(project, MANIFEST)).rejects.toMatchObject({
      code: 'source-not-overridden',
      hint: expect.stringContaining('fireforge status --json') as unknown,
    });
  });

  it('waits for another writer of the checkout no longer than it is told to', async () => {
    const value = await fixture();
    const project = await value.load();
    await override(project, value.pristine, MANIFEST);
    const other = await acquireLock(join(project.paths.stateDir, 'source.lock'));
    try {
      expect(await failureCode(restore(project, MANIFEST, { waitMs: 0 }))).toBe('lock-timeout');
      expect(await failureCode(updateOverride(project, MANIFEST, { waitMs: 0 }))).toBe(
        'lock-timeout'
      );
    } finally {
      await other.release();
    }
  });

  it('points an unreadable record at the record file, not back at restore', async () => {
    const value = await fixture();
    const project = await value.load();
    await override(project, value.pristine, MANIFEST);
    await value.write({ [RECORD]: '{' });
    const { hint } = (await restore(project, MANIFEST).catch((error: unknown) => error)) as {
      hint: string;
    };
    expect(hint).toContain(join(value.root, RECORD));
    expect(hint).not.toContain('fireforge restore');
  });
});

describe('a change of owned files that a killed command left half done', () => {
  const OWNED = `src/${MANIFEST}`;

  async function overridden(): Promise<{ value: SourceFixture; project: SourceProject }> {
    const value = await fixture();
    const project = await value.load();
    await override(project, value.pristine, MANIFEST);
    return { value, project };
  }

  it('is undone by the next override, which leaves the record and the owned file', async () => {
    const { value, project } = await overridden();
    const record = await readFile(join(value.root, RECORD), 'utf8');
    await restore(project, MANIFEST);
    await leaveHalfDone(project, { [RECORD]: record });
    expect(await exists(join(value.root, OWNED))).toBe(false);
    await override(project, value.pristine, MANIFEST);
    expect(await readFile(join(value.root, RECORD), 'utf8')).toBe(record);
    expect(await readFile(join(value.root, OWNED), 'utf8')).toBe(
      'first\nsecond\nthird\nfourth\nfifth\n'
    );
    expect(await exists(join(project.paths.stateDir, 'source.journal'))).toBe(false);
  });

  it('is undone also when the journal is the one of the typing files', async () => {
    const { value, project } = await overridden();
    const record = await readFile(join(value.root, RECORD), 'utf8');
    await restore(project, MANIFEST);
    await leaveHalfDone(project, { [RECORD]: record }, JOURNALS.furnaceEdit);
    expect(await failureCode(restore(project, MANIFEST))).toBe('source-not-overridden');
    expect(await exists(join(value.root, RECORD))).toBe(false);
    expect(await exists(join(project.paths.stateDir, JOURNALS.furnaceEdit))).toBe(false);
  });

  it('is undone by the next restore, which refuses the uncommitted edit that comes back', async () => {
    const { value, project } = await overridden();
    await value.write({ [OWNED]: 'uncommitted edit\n' });
    await leaveHalfDone(project, { [OWNED]: null });
    expect(await failureCode(restore(project, MANIFEST))).toBe('source-uncommitted-edit');
    expect(await readFile(join(value.root, OWNED), 'utf8')).toBe('uncommitted edit\n');
    await leaveHalfDone(project, { [OWNED]: null, [RECORD]: null });
    await expect(restore(project, MANIFEST, { discard: true })).resolves.toMatchObject({
      removedFile: true,
    });
    for (const path of [OWNED, RECORD]) expect(await exists(join(value.root, path))).toBe(false);
  });

  it('is undone by the next update of the record', async () => {
    const { value, project } = await overridden();
    const before = await readFile(join(value.root, RECORD), 'utf8');
    await leaveHalfDone(project, { [RECORD]: before.replace('"browser"', '"killed"') });
    const { previous } = await updateOverride(project, MANIFEST, { component: 'killed' });
    expect(previous.component).toBe('browser');
  });
});

describe('writeSourceFile', () => {
  it('needs a current override for an upstream path, and creates any other', async () => {
    const value = await fixture();
    const project = await value.load();
    const write = (path: string, content: string): Promise<void> =>
      transaction(join(project.paths.stateDir, 'test.journal'), 'a test edit', (tx) =>
        writeSourceFile(project, value.pristine, path, Buffer.from(content), tx)
      );
    const jar = 'browser/base/jar.mn';
    const next = 'browser.jar:\n  content/browser/ours.js (content/ours.js)\n';
    expect(await failureCode(write(jar, next))).toBe('source-override-required');
    await override(project, value.pristine, jar);
    await write(jar, next);
    expect(await readFile(join(value.root, 'src', jar), 'utf8')).toBe(next);
    await write('browser/new.js', 'new\n');
    expect(await readSourceFiles(project, value.pristine, ['browser/new.js'])).toEqual(
      new Map([['browser/new.js', Buffer.from('new\n')]])
    );
  });

  it('serialises competing first declarations instead of letting one replace the other', async () => {
    const value = await fixture();
    const project = await value.load();
    const outcomes = await Promise.all(
      ['ui-a', 'ui-b'].map((component) =>
        failureCode(override(project, value.pristine, MANIFEST, { component }))
      )
    );
    expect(outcomes.sort()).toEqual(['none', 'source-override-exists']);
  });
});
