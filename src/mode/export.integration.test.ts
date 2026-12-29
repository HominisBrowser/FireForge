// SPDX-License-Identifier: EUPL-1.2
import { readdir, readFile, readlink, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { makeSourceProject, useMachSandbox } from '../testing/engine.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { exportChanges } from './export.js';

const dir = useTempDir();
useMachSandbox();

describe('export in source mode', () => {
  it('replaces an earlier generated queue and refuses entries that are not part of it', async () => {
    const project = await makeSourceProject(dir(), {
      files: { 'src/browser/base/content/panel.mjs': 'export const panel = 1;\n' },
    });
    const first = await exportChanges(project);
    expect(first.patches.length).toBeGreaterThan(0);
    const out = project.paths.patches;
    const written = await readdir(out);
    expect(written).toContain('patches.json');

    await writeTree(out, { 'notes.txt': 'keep me\n' });
    await expect(exportChanges(project)).rejects.toMatchObject({
      code: 'export-target-has-other-files',
      exitCode: ExitCode.INVALID_ARGUMENT,
      message: expect.stringContaining('notes.txt') as unknown,
    });
    expect(await exists(join(out, 'notes.txt'))).toBe(true);
    expect((await readdir(out)).sort()).toEqual([...written, 'notes.txt'].sort());

    await rm(join(out, 'notes.txt'));
    await writeTree(project.root, {
      'src/browser/base/content/panel.mjs': 'export const panel = 2;\n',
    });
    const second = await exportChanges(project);
    const patch = await readFile(join(out, second.patches[0]?.filename ?? ''), 'utf8');
    expect(patch).toContain('+export const panel = 2;');
    expect((await readdir(project.root)).filter((name) => name.includes('fireforge-tmp'))).toEqual(
      []
    );
  });

  it('refuses a file or a link at the target, and keeps it', async () => {
    const project = await makeSourceProject(dir(), { files: { 'src/browser/new.js': 'A\n' } });
    const queue = join(dir(), 'queue');
    await exportChanges(project, { out: queue });
    const before = await readdir(queue);
    const file = join(dir(), 'notes.txt');
    const link = join(dir(), 'link');
    await writeTree(dir(), { 'notes.txt': 'keep me\n' });
    await symlink(queue, link);
    for (const out of [file, link]) {
      await expect(exportChanges(project, { out })).rejects.toMatchObject({
        code: 'export-target-not-generated',
        exitCode: ExitCode.INVALID_ARGUMENT,
      });
    }
    expect(await readFile(file, 'utf8')).toBe('keep me\n');
    expect(await readlink(link)).toBe(queue);
    expect(await readdir(queue)).toEqual(before);
  });
});

describe('export over a queue that holds a file named like a patch to come', () => {
  it('refuses, and keeps the file', async () => {
    const project = await makeSourceProject(dir(), { files: {} });
    const out = join(dir(), 'queue');
    await exportChanges(project, { out });
    await writeTree(project.root, {
      'src/browser/base/content/panel.mjs': 'export const panel = 1;\n',
    });
    const elsewhere = join(dir(), 'elsewhere');
    await exportChanges(project, { out: elsewhere });
    const before = await readdir(out);
    const coming = (await readdir(elsewhere)).filter((name) => !before.includes(name));
    expect(coming.length).toBeGreaterThan(0);

    await writeTree(out, { [coming[0] ?? '']: 'mine\n' });
    await expect(exportChanges(project, { out })).rejects.toMatchObject({
      exitCode: ExitCode.INVALID_ARGUMENT,
    });
    expect(await readFile(join(out, coming[0] ?? ''), 'utf8')).toBe('mine\n');
  });
});
