// SPDX-License-Identifier: EUPL-1.2
import { chmod, lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { exists } from '../kernel/fs.js';
import { acquireLock, readLockStatus } from '../kernel/lock.js';
import { s } from '../kernel/schema.js';
import { JOURNALS } from '../project/project.js';
import { defineStateSection, readState, updateState } from '../project/state.js';
import { git } from '../testing/git.js';
import { createPatchProject, type PatchFixture } from '../testing/patch-project.js';
import { sourceUrl, startScript } from '../testing/script.js';
import { leaveHalfDone } from '../testing/source.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { importQueue } from './import.js';
import { writeQueue } from './queue.js';
import { queueStatus } from './status.js';

const dir = useTempDir();
const BROWSER = 'browser/base/content/browser.js';
const SERVICE = 'toolkit/components/example/service.sys.mjs';
const MOZBUILD = 'browser/modules/moz.build';

async function twoPatches(): Promise<PatchFixture> {
  const fixture = await createPatchProject(dir());
  await fixture.addPatch('ui-title', { [BROWSER]: 'export const browserTitle = "patched";\n' });
  await fixture.addPatch('infra-dirs', { [MOZBUILD]: 'DIRS += ["newtab"]\nDIRS += ["mine"]\n' });
  await fixture.resetEngine();
  return fixture;
}

describe('importQueue', () => {
  it('applies the queue in order and writes only the files it touches', async () => {
    const fixture = await twoPatches();
    const run = await importQueue(await fixture.project());
    expect(run.patches.map((patch) => [patch.patch, patch.status])).toEqual([
      ['001-ui-title.patch', 'applied-clean'],
      ['002-infra-dirs.patch', 'applied-clean'],
    ]);
    expect(run.written).toEqual([BROWSER, MOZBUILD]);
    expect(await fixture.read(BROWSER)).toBe('export const browserTitle = "patched";\n');
    expect(await fixture.read(MOZBUILD)).toBe('DIRS += ["newtab"]\nDIRS += ["mine"]\n');
    expect((await git(fixture.engine, ['diff', '--cached', '--name-only'])).trim()).toBe('');
  });

  it('changes nothing when imported twice', async () => {
    const fixture = await twoPatches();
    const project = await fixture.project();
    await importQueue(project);
    const again = await importQueue(project);
    expect(again.written).toEqual([]);
    expect(await fixture.read(BROWSER)).toBe('export const browserTitle = "patched";\n');
  });

  it.each([
    { what: 'a component deployment', journal: JOURNALS.furnaceDeploy },
    { what: 'a negative control', journal: 'journals/negative-control' },
  ])('undoes $what cut short before it looks at the engine', async ({ journal }) => {
    const fixture = await twoPatches();
    const project = await fixture.project();
    await leaveHalfDone(project, { [`engine/${BROWSER}`]: 'half done\n' }, journal);
    expect((await importQueue(project)).written).toEqual([BROWSER, MOZBUILD]);
    expect(await exists(join(project.paths.stateDir, journal))).toBe(false);
  });

  it('puts a directory back where a dropped patch had left a link', async () => {
    const fixture = await createPatchProject(dir());
    const modules = join(fixture.engine, 'browser/modules');
    const before = await readdir(modules);
    const outside = join(dir(), 'outside');
    await mkdir(outside);
    await rm(modules, { recursive: true });
    await symlink(outside, modules);
    await git(fixture.engine, ['add', '-A']);
    const body = await git(fixture.engine, ['diff', '--cached', '--binary', '--no-renames']);
    await fixture.resetEngine();
    const project = await fixture.project();
    const patch = {
      order: 1,
      name: 'ui-link',
      description: '',
      firefox: { product: 'firefox-esr' as const, version: '140.9.0esr' },
      body: Buffer.from(body),
    };
    await writeQueue(project.paths.patches, { patches: [patch] });
    await importQueue(project);
    expect((await lstat(modules)).isSymbolicLink()).toBe(true);

    await rm(project.paths.patches, { recursive: true });
    await importQueue(project);
    expect((await lstat(modules)).isDirectory()).toBe(true);
    expect(await readdir(modules)).toEqual(before);
    expect(await readdir(outside)).toEqual([]);
  });

  it('takes back nothing of the project state that was written after it was killed waiting for it', async () => {
    const fixture = await twoPatches();
    const project = await fixture.project();
    const { root, stateDir } = project.paths;
    await writeTree(stateDir, {
      'killed.mts': `import { loadProject } from '${sourceUrl('project/project.ts')}';
import { importQueue } from '${sourceUrl('queue/import.ts')}';
await importQueue(await loadProject(process.cwd()));
`,
    });
    const lock = join(stateDir, 'state.lock');
    const other = await acquireLock(lock);
    const killed = startScript(join(stateDir, 'killed.mts'), [], { cwd: root });
    await waitUntil(
      async () => (await readLockStatus(lock)).waiting === 1,
      'the import to wait for the project state'
    );
    killed.kill('SIGKILL');
    await killed.result;
    await other.release();

    const build = defineStateSection('build', s.object({ count: s.int() }));
    await updateState(project, build, () => ({ count: 1 }));
    expect((await importQueue(project)).written).toEqual([BROWSER, MOZBUILD]);
    expect(await readState(project, build)).toEqual({ count: 1 });
  });

  it('keeps edits to files the queue does not touch', async () => {
    const fixture = await twoPatches();
    await fixture.edit({ [SERVICE]: 'export const version = 2;\n', 'browser/new.js': '// mine\n' });
    await importQueue(await fixture.project());
    expect(await fixture.read(SERVICE)).toBe('export const version = 2;\n');
    expect(await fixture.read('browser/new.js')).toBe('// mine\n');
  });

  it('refuses to overwrite an unexported edit in a queue file, and --force keeps it in a snapshot', async () => {
    const fixture = await twoPatches();
    await fixture.edit({ [BROWSER]: 'export const browserTitle = "my edit";\n' });
    const project = await fixture.project();
    await expect(importQueue(project)).rejects.toMatchObject({
      code: 'engine-unexported-edits',
      message: expect.stringContaining(BROWSER) as string,
    });
    expect(await fixture.read(BROWSER)).toBe('export const browserTitle = "my edit";\n');

    await importQueue(project, { force: true });
    expect(await fixture.read(BROWSER)).toBe('export const browserTitle = "patched";\n');
    const refs = await git(fixture.engine, [
      'for-each-ref',
      '--format=%(refname)',
      'refs/fireforge/recovery/',
    ]);
    const ref = refs.trim().split('\n')[0] ?? '';
    expect(await git(fixture.engine, ['show', `${ref}:${BROWSER}`])).toBe(
      'export const browserTitle = "my edit";\n'
    );
  });

  it('applies overlapping patches to one file in sequence', async () => {
    const fixture = await createPatchProject(dir());
    await fixture.addPatch('ui-title', { [BROWSER]: 'export const browserTitle = "patched";\n' });
    await fixture.addPatch('ui-more', {
      [BROWSER]: 'export const browserTitle = "patched";\nexport const more = true;\n',
    });
    await fixture.resetEngine();
    await importQueue(await fixture.project());
    expect(await fixture.read(BROWSER)).toBe(
      'export const browserTitle = "patched";\nexport const more = true;\n'
    );
  });

  it('creates, deletes and replaces binary files', async () => {
    const fixture = await createPatchProject(dir());
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0xff]);
    await fixture.addPatch('branding-assets', {
      'browser/branding/mine/icon.png': png,
      'browser/branding/unofficial/default16.png': Buffer.from([0, 0, 0, 7]),
      [SERVICE]: null,
    });
    await fixture.resetEngine();
    await importQueue(await fixture.project());
    expect(await readFile(join(fixture.engine, 'browser/branding/mine/icon.png'))).toEqual(png);
    expect(
      await readFile(join(fixture.engine, 'browser/branding/unofficial/default16.png'))
    ).toEqual(Buffer.from([0, 0, 0, 7]));
    expect(await fixture.read(SERVICE)).toBeUndefined();
  });

  it('refuses a damaged manifest or non-applying patch and leaves the engine alone', async () => {
    const fixture = await twoPatches();
    const project = await fixture.project();
    const first = join(fixture.patches, '001-ui-title.patch');
    const original = await readFile(first, 'utf8');
    await writeFile(first, original.replace('"baseline"', '"drifted"'));
    await expect(importQueue(project)).rejects.toMatchObject({
      code: 'patch-failed',
      message: expect.stringContaining('001-ui-title.patch') as string,
    });
    expect(await fixture.read(BROWSER)).toBe('export const browserTitle = "baseline";\n');

    await writeFile(join(fixture.patches, 'patches.json'), '{ "version": 2, "patches": [ ');
    await expect(importQueue(project)).rejects.toMatchObject({ code: 'json-invalid' });
  });

  it('brings the engine up to date after a pulled patch and restores dropped patches', async () => {
    const fixture = await twoPatches();
    const project = await fixture.project();
    await importQueue(project);
    const first = join(fixture.patches, '001-ui-title.patch');
    await writeFile(first, (await readFile(first, 'utf8')).replaceAll('"patched"', '"v2"'));
    expect((await queueStatus(project)).paths.find((p) => p.path === BROWSER)?.state).toBe(
      'outdated'
    );
    await importQueue(project);
    expect(await fixture.read(BROWSER)).toBe('export const browserTitle = "v2";\n');

    await rm(project.paths.patches, { recursive: true, force: true });
    await writeQueue(project.paths.patches, { patches: [] });
    await fixture.edit({ [MOZBUILD]: 'DIRS += ["mine, edited"]\n' });
    await importQueue(project);
    expect(await fixture.read(BROWSER)).toBe('export const browserTitle = "baseline";\n');
    expect(await fixture.read(MOZBUILD)).toBe('DIRS += ["mine, edited"]\n');
  });

  it.skipIf(process.getuid?.() === 0)(
    'leaves the engine as it was when a write fails half-way',
    async () => {
      const fixture = await twoPatches();
      const project = await fixture.project();
      await chmod(join(fixture.engine, 'browser/modules'), 0o500);
      try {
        await expect(importQueue(project)).rejects.toThrow();
      } finally {
        await chmod(join(fixture.engine, 'browser/modules'), 0o755);
      }
      expect(await fixture.read(BROWSER)).toBe('export const browserTitle = "baseline";\n');
      expect(await fixture.read(MOZBUILD)).toBe('DIRS += ["newtab"]\n');
    }
  );
});
