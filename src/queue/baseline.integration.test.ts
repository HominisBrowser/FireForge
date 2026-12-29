// SPDX-License-Identifier: EUPL-1.2
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { exists, tempPathFor } from '../kernel/fs.js';
import { transaction } from '../kernel/journal.js';
import { git } from '../testing/git.js';
import { createPatchProject, type PatchFixture } from '../testing/patch-project.js';
import { useTempDir } from '../testing/temp.js';
import { projectQueue, writeStates } from './baseline.js';
import { engineChanges, queueChanges } from './changes.js';
import { importQueue } from './import.js';
import { readQueue, writeQueue } from './queue.js';
import { queueStatus, verifyQueue } from './status.js';

const dir = useTempDir();
const BROWSER = 'browser/base/content/browser.js';
const SERVICE = 'toolkit/components/example/service.sys.mjs';
const MOZBUILD = 'browser/modules/moz.build';
const PNG = 'browser/branding/unofficial/default16.png';
const NEW = 'browser/new.js';

async function imported(): Promise<PatchFixture> {
  const fixture = await createPatchProject(dir());
  await fixture.addPatch('ui-title', { [BROWSER]: 'export const browserTitle = "patched";\n' });
  await fixture.addPatch('ui-new', { [NEW]: 'export const fresh = 1;\n' }, { tier: 'branding' });
  await fixture.addPatch(
    'ui-cleanup',
    { [SERVICE]: null },
    { lintIgnore: ['jsdoc', { rule: 'large-patch-files', max: 3, reason: 'one unit' }] }
  );
  await fixture.addPatch('infra-dirs', { [MOZBUILD]: 'DIRS += ["newtab"]\nDIRS += ["mine"]\n' });
  await fixture.addPatch('branding-icon', { [PNG]: Buffer.from([0, 1, 2, 3, 0]) });
  await fixture.addPatch('ui-new-more', { [NEW]: 'export const fresh = 2;\n' });
  return fixture;
}

describe('queueStatus', () => {
  it('classifies every queue path and every other changed path', async () => {
    const fixture = await imported();
    await fixture.edit({
      [BROWSER]: 'export const browserTitle = "edited";\n',
      [NEW]: null,
      [MOZBUILD]: null,
      'browser/moz.configure': 'changed\n',
      'browser/untracked.js': '// mine\n',
    });
    const status = await queueStatus(await fixture.project());
    expect(status.failure).toBeUndefined();
    expect(status.paths.map((path) => [path.path, path.state, path.owners])).toEqual([
      [BROWSER, 'modified', ['001-ui-title.patch']],
      [PNG, 'clean', ['005-branding-icon.patch']],
      [MOZBUILD, 'missing', ['004-infra-dirs.patch']],
      ['browser/moz.configure', 'unmanaged', []],
      [NEW, 'unapplied', ['002-ui-new.patch', '006-ui-new-more.patch']],
      ['browser/untracked.js', 'unmanaged', []],
      [SERVICE, 'clean', ['003-ui-cleanup.patch']],
    ]);
  });

  it('leaves out the staging file of a write that another command has under way', async () => {
    const fixture = await imported();
    const staged = tempPathFor(join(fixture.engine, 'mozconfig'));
    const nested = tempPathFor(join(fixture.engine, 'browser', 'moz.configure'));
    await writeFile(staged, 'half written\n');
    await writeFile(nested, 'half written\n');
    const status = await queueStatus(await fixture.project());
    expect(status.paths.filter((path) => path.state === 'unmanaged')).toEqual([]);
  });

  it('compares binary files by content, whatever bytes they hold', async () => {
    const fixture = await imported();
    const project = await fixture.project();
    const state = async (): Promise<string | undefined> =>
      (await queueStatus(project)).paths.find((path) => path.path === PNG)?.state;
    expect(await state()).toBe('clean');
    await fixture.edit({ [PNG]: Buffer.from([0, 1, 2, 3, 1]) });
    expect(await state()).toBe('modified');
    await fixture.edit({ [PNG]: 'no NUL byte here' });
    expect(await state()).toBe('modified');
    await fixture.edit({ [PNG]: Buffer.from([0, 1, 2, 3, 0]) });
    expect(await state()).toBe('clean');
  });

  it('reports the patch the queue stops applying at', async () => {
    const fixture = await imported();
    await fixture.upstream({ [MOZBUILD]: 'DIRS += ["upstream"]\n' });
    const status = await queueStatus(await fixture.project());
    expect(status.failure).toMatchObject({ patch: '004-infra-dirs.patch' });
  });
});

describe('projectQueue', () => {
  it('is cached by queue digest and engine commit', async () => {
    const fixture = await imported();
    const project = await fixture.project();
    const first = await projectQueue(project, await readQueue(project.paths.patches));
    const cache = join(fixture.root, '.fireforge/queue-projection.json');
    const stamp = await readFile(cache, 'utf8');
    const second = await projectQueue(project, await readQueue(project.paths.patches));
    expect(second.steps).toEqual(first.steps);
    expect(await readFile(cache, 'utf8')).toBe(stamp);
    const kept = (await readQueue(project.paths.patches)).patches.filter(
      (patch) => patch.name !== 'ui-new-more'
    );
    await rm(project.paths.patches, { recursive: true, force: true });
    await writeQueue(project.paths.patches, { patches: kept });
    const third = await projectQueue(project, await readQueue(project.paths.patches));
    expect(third.steps).toHaveLength(5);
  });

  it('is made again when the engine no longer holds its trees', async () => {
    const fixture = await createPatchProject(dir());
    // Nothing of what the queue touches is left, so its final tree is git's empty one.
    await fixture.addPatch('ui-cleanup', { [SERVICE]: null });
    const project = await fixture.project();
    const clean = [{ path: SERVICE, state: 'clean', owners: ['001-ui-cleanup.patch'] }];
    expect((await queueStatus(project)).paths).toEqual(clean);
    await rm(join(fixture.engine, '.git', 'fireforge'), { recursive: true, force: true });
    await git(fixture.engine, ['gc', '--quiet', '--prune=now']);
    expect((await queueStatus(project)).paths).toEqual(clean);
  });
});

describe('queueChanges', () => {
  it('gives one group per patch and one step per patch per path', async () => {
    const fixture = await imported();
    const set = await queueChanges(await fixture.project());
    expect(set.groups.map((group) => group.id)).toEqual([
      '001-ui-title.patch',
      '002-ui-new.patch',
      '003-ui-cleanup.patch',
      '004-infra-dirs.patch',
      '005-branding-icon.patch',
      '006-ui-new-more.patch',
    ]);
    expect(set.group('002-ui-new.patch')).toMatchObject({
      tier: 'branding',
    });
    expect(set.group('003-ui-cleanup.patch')).toMatchObject({
      lintIgnore: ['jsdoc', { rule: 'large-patch-files', max: 3 }],
    });
    expect(set.at(NEW).map((change) => [change.group, change.kind])).toEqual([
      ['002-ui-new.patch', 'create'],
      ['006-ui-new-more.patch', 'modify'],
    ]);
    const created = set.final(NEW);
    expect(created?.kind).toBe('create');
    if (created?.kind === 'create')
      expect(Buffer.from(await created.after()).toString()).toBe('export const fresh = 2;\n');
    expect(set.final(SERVICE)?.kind).toBe('delete');
    expect(set.final(PNG)?.binary).toBe(true);
    expect(set.final(BROWSER)?.binary).toBe(false);
    const step = set.inGroup('001-ui-title.patch')[0];
    expect(step === undefined ? '' : await set.diff?.(step)).toBe(
      await readFile(join(fixture.patches, '001-ui-title.patch'), 'utf8')
    );
    const net = set.final(NEW);
    expect(net === undefined ? '' : await set.diff?.(net)).toContain('+export const fresh = 2;');
  });

  it('refuses a queue that does not apply', async () => {
    const fixture = await imported();
    await fixture.upstream({ [MOZBUILD]: 'DIRS += ["upstream"]\n' });
    await expect(queueChanges(await fixture.project())).rejects.toMatchObject({
      code: 'queue-does-not-apply',
      hint: expect.stringContaining('export the queue again') as string,
    });
  });
});

describe('engineChanges', () => {
  it('shows exported work under its first patch and unexported edits without a group', async () => {
    const fixture = await imported();
    await fixture.edit({
      [BROWSER]: 'export const browserTitle = "edited";\n',
      'browser/untracked.js': '// mine\n',
    });
    const set = await engineChanges(await fixture.project());
    expect(set.net().map((change) => [change.path, change.kind, change.group])).toEqual([
      [BROWSER, 'modify', '001-ui-title.patch'],
      [PNG, 'modify', '005-branding-icon.patch'],
      [MOZBUILD, 'modify', '004-infra-dirs.patch'],
      [NEW, 'create', '002-ui-new.patch'],
      ['browser/untracked.js', 'create', undefined],
      [SERVICE, 'delete', '003-ui-cleanup.patch'],
    ]);
    expect(set.final(PNG)?.binary).toBe(true);
    const untracked = set.final('browser/untracked.js');
    expect(untracked === undefined ? '' : await set.diff?.(untracked)).toContain('+// mine');
  });
});

describe('verifyQueue', () => {
  it('passes a sound queue and names each kind of problem', async () => {
    const fixture = await imported();
    const project = await fixture.project();
    expect(await verifyQueue(project)).toEqual([]);

    await writeFile(join(fixture.patches, '099-ui-stray.patch'), '');
    await writeFile(
      join(fixture.patches, '006-ui-new-more.patch'),
      `diff --git a/${PNG} b/${PNG}\nindex 1111111..2222222 100644\nBinary files a/${PNG} and b/${PNG} differ\n`
    );
    const found = await verifyQueue(project);
    expect(found.map((problem) => [problem.code, problem.patch])).toEqual([
      ['stray-patch-file', '099-ui-stray.patch'],
      ['binary-stub', '006-ui-new-more.patch'],
      ['does-not-apply', '006-ui-new-more.patch'],
    ]);

    await rm(join(fixture.patches, '001-ui-title.patch'));
    expect(await verifyQueue(project)).toMatchObject([{ code: 'queue-patch-missing' }]);
  });

  it('flags a patch that creates a file upstream already has', async () => {
    const fixture = await createPatchProject(dir());
    await fixture.addPatch('ui-new', { [NEW]: 'mine\n' });
    await fixture.upstream({ [NEW]: 'upstream\n' });
    const project = await fixture.project();
    expect(await verifyQueue(project)).toMatchObject([
      { code: 'replaces-upstream-file', patch: '001-ui-new.patch' },
    ]);
    await importQueue(project, { force: true });
    expect(await fixture.read(NEW)).toBe('mine\n');
  });
});

describe('writeStates', () => {
  async function blob(engine: string, text: string): Promise<{ oid: string; mode: string }> {
    await writeFile(join(engine, '.blob'), text);
    const oid = (await git(engine, ['hash-object', '-w', '.blob'])).trim();
    await rm(join(engine, '.blob'));
    return { oid, mode: '100644' };
  }

  it('turns a directory into a file and a file into a directory, leaving siblings alone', async () => {
    const fixture = await createPatchProject(dir());
    const engine = join(fixture.root, 'engine');
    await mkdir(join(engine, 'dir'), { recursive: true });
    await mkdir(join(engine, 'deep/sub'), { recursive: true });
    await writeFile(join(engine, 'dir/inner.js'), 'inner\n');
    await writeFile(join(engine, 'dir/more.js'), 'more\n');
    await writeFile(join(engine, 'deep/sub/leaf.js'), 'leaf\n');
    await writeFile(join(engine, 'deep/keep.js'), 'keep\n');
    await writeFile(join(engine, 'flat'), 'was a file\n');
    await writeFile(join(engine, 'sibling.js'), 'sibling\n');
    const dirNow = await blob(engine, 'dir\n');
    const innerNow = await blob(engine, 'inner\n');
    const moreNow = await blob(engine, 'more\n');
    const flatNow = await blob(engine, 'was a file\n');
    const leafNow = await blob(engine, 'leaf\n');
    const nested = await blob(engine, 'now nested\n');
    const current = new Map([
      ['dir/inner.js', innerNow],
      ['dir/more.js', moreNow],
      ['flat', flatNow],
      ['deep/sub/leaf.js', leafNow],
    ]);
    const target = new Map([
      ['dir/inner.js', null],
      ['dir/more.js', null],
      ['dir', dirNow],
      ['flat', null],
      ['flat/inside.js', nested],
      ['deep/sub/leaf.js', null],
    ]);

    const changed = await transaction(
      join(fixture.root, '.fireforge/engine.journal'),
      'test',
      (tx) => writeStates(tx, engine, target, current)
    );

    expect(changed).toHaveLength(6);
    expect(await readFile(join(engine, 'dir'), 'utf8')).toBe('dir\n');
    expect(await readFile(join(engine, 'flat/inside.js'), 'utf8')).toBe('now nested\n');
    expect(await exists(join(engine, 'deep/sub'))).toBe(false);
    expect(await readFile(join(engine, 'deep/keep.js'), 'utf8')).toBe('keep\n');
    expect(await readFile(join(engine, 'sibling.js'), 'utf8')).toBe('sibling\n');
  });

  it.each([
    { what: 'case', link: 'browser/Link', directory: 'browser/link' },
    { what: 'accent', link: 'browser/cafe\u0301', directory: 'browser/caf\u00e9' },
  ])(
    'writes nothing through a link that differs from a directory only in $what',
    async ({ link, directory }) => {
      const fixture = await createPatchProject(dir());
      const engine = join(fixture.root, 'engine');
      const outside = join(dir(), 'outside');
      await mkdir(outside);
      const target = new Map([
        [link, { ...(await blob(engine, outside)), mode: '120000' }],
        [`${directory}/payload.sh`, await blob(engine, 'payload\n')],
      ]);
      // On a volume that keeps the two names apart, both are written where they belong.
      await writeFile(join(engine, link), '');
      const oneName = await exists(join(engine, directory));
      await rm(join(engine, link));

      const write = transaction(join(fixture.root, '.fireforge/engine.journal'), 'test', (tx) =>
        writeStates(tx, engine, target, new Map())
      );

      if (oneName) await expect(write).rejects.toMatchObject({ code: 'path-escape', exitCode: 8 });
      else expect(await write).toHaveLength(2);
      expect(await readdir(outside)).toEqual([]);
      expect(await exists(join(engine, link))).toBe(!oneName);
    }
  );
});
