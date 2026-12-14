// SPDX-License-Identifier: EUPL-1.2
import { chmod, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { build } from '../engine/build.js';
import { sleep } from '../kernel/time.js';
import { hostPaths } from '../project/project.js';
import { makeSourceProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { watch } from './watch.js';
import { withWorkspace } from './workspace.js';

const dir = useTempDir();
const logged = useMachSandbox();

const PANEL = 'browser/base/content/panel.mjs';
/** The stand-in watch stays up until this file appears in the engine, so no test races its end. */
const DONE = '.mach-state/watch-done';
const endWatch = (engineDir: string): Promise<void> => writeFile(join(engineDir, DONE), '');

describe.skipIf(process.platform === 'win32')('watch in source mode', () => {
  it('brings owned files edited during the watch into the leased engine', async () => {
    await seedPristine(hostPaths({ FIREFORGE_HOME: join(dir(), 'home') }), {
      '.mach-state/script-watch.json': JSON.stringify({ stdout: ['watching'], waitFor: DONE }),
    });
    const project = await makeSourceProject(dir(), {
      files: { [`src/${PANEL}`]: 'export const panel = "first";\n' },
    });
    const bin = join(dir(), 'watchman-bin');
    await writeTree(bin, { watchman: '#!/bin/sh\necho 2026.01.01.00\n' });
    await chmod(join(bin, 'watchman'), 0o755);
    const env = { PATH: [bin, process.env['PATH'] ?? ''].join(delimiter) };

    await withWorkspace(project, { command: 'watch' }, async (workspace) => {
      await build(workspace);
      const engineFile = (path: string): Promise<string> =>
        readFile(join(workspace.engineDir, path), 'utf8');
      const watching = watch(workspace, { env, pollMs: 50 });
      try {
        await sleep(200);
        await writeTree(project.root, {
          [`src/${PANEL}`]: 'export const panel = "second, edited";\n',
          'src/browser/base/content/added.mjs': 'export {};\n',
        });
        // A busy host follows an edit late: the wait is on the engine files, not on a time.
        await waitUntil(
          async () =>
            (await engineFile(PANEL)).includes('"second, edited"') &&
            (await engineFile('browser/base/content/added.mjs').catch(() => '')) === 'export {};\n',
          'both edits to reach the engine',
          8_000
        );
        await rm(join(project.root, 'src/browser/base/content/added.mjs'));
        await waitUntil(
          async () =>
            (await engineFile('browser/base/content/added.mjs').catch(() => undefined)) ===
            undefined,
          'the removal to reach the engine',
          8_000
        );
        await endWatch(workspace.engineDir);
        await watching;
        const brought = [
          ...logged().matchAll(/Brought (\d+) changed file\(s\) into workspace "w1"\./g),
        ].reduce((sum, match) => sum + Number(match[1]), 0);
        expect(brought).toBeGreaterThanOrEqual(3);
      } finally {
        await endWatch(workspace.engineDir).catch(() => undefined);
        await watching.catch(() => undefined);
      }
    });
  }, 60_000);

  it('brings in an edit made after the workspace was leased and before the watch began', async () => {
    await seedPristine(hostPaths({ FIREFORGE_HOME: join(dir(), 'home') }), {
      '.mach-state/script-watch.json': JSON.stringify({ stdout: ['watching'], waitFor: DONE }),
    });
    const project = await makeSourceProject(dir(), {
      files: { [`src/${PANEL}`]: 'export const panel = "first";\n' },
    });
    const bin = join(dir(), 'watchman-bin');
    await writeTree(bin, { watchman: '#!/bin/sh\necho 2026.01.01.00\n' });
    await chmod(join(bin, 'watchman'), 0o755);
    const env = { PATH: [bin, process.env['PATH'] ?? ''].join(delimiter) };

    await withWorkspace(project, { command: 'watch' }, async (workspace) => {
      await build(workspace);
      await writeTree(project.root, { [`src/${PANEL}`]: 'export const panel = "early edit";\n' });
      const watching = watch(workspace, { env, pollMs: 50 });
      try {
        await waitUntil(
          async () =>
            (await readFile(join(workspace.engineDir, PANEL), 'utf8')).includes('early edit'),
          'the early edit to reach the engine',
          8_000
        );
        await endWatch(workspace.engineDir);
        await watching;
      } finally {
        await endWatch(workspace.engineDir).catch(() => undefined);
        await watching.catch(() => undefined);
      }
    });
  }, 60_000);

  it('tries a refresh that failed again without another edit, and follows a mode change', async () => {
    await seedPristine(hostPaths({ FIREFORGE_HOME: join(dir(), 'home') }), {
      '.mach-state/script-watch.json': JSON.stringify({ stdout: ['watching'], waitFor: DONE }),
    });
    const project = await makeSourceProject(dir(), {
      files: { [`src/${PANEL}`]: 'export const panel = "first";\n' },
    });
    const bin = join(dir(), 'watchman-bin');
    await writeTree(bin, { watchman: '#!/bin/sh\necho 2026.01.01.00\n' });
    await chmod(join(bin, 'watchman'), 0o755);
    const env = { PATH: [bin, process.env['PATH'] ?? ''].join(delimiter) };

    await withWorkspace(project, { command: 'watch' }, async (workspace) => {
      await build(workspace);
      const enginePath = join(workspace.engineDir, PANEL);
      const watching = watch(workspace, { env, pollMs: 50 });
      try {
        await sleep(200);
        // Someone edits the engine file by hand, so the next refresh stops on it.
        await writeFile(enginePath, 'export const panel = "by hand";\n');
        await writeTree(project.root, { [`src/${PANEL}`]: 'export const panel = "second";\n' });
        await waitUntil(
          () => logged().includes('The workspace was not updated'),
          'the failed refresh to be logged',
          8_000
        );
        expect(await readFile(enginePath, 'utf8')).toContain('by hand');
        // The engine file is as the last refresh left it: the same input now goes through.
        await writeFile(enginePath, 'export const panel = "first";\n');
        await waitUntil(
          async () => (await readFile(enginePath, 'utf8')).includes('"second"'),
          'the second edit to reach the engine',
          8_000
        );
        // One warning per failing state, not one per retry: the edit can be seen
        // half-written, which is a second state.
        const warnings = logged().match(/The workspace was not updated/g) ?? [];
        expect(warnings.length).toBeGreaterThanOrEqual(1);
        expect(warnings.length).toBeLessThanOrEqual(2);

        if (process.platform !== 'win32') {
          await chmod(join(project.root, `src/${PANEL}`), 0o755);
          await waitUntil(
            async () => ((await stat(enginePath)).mode & 0o111) !== 0,
            'the mode change to reach the engine',
            8_000
          );
        }
        await endWatch(workspace.engineDir);
        await watching;
      } finally {
        await endWatch(workspace.engineDir).catch(() => undefined);
        await watching.catch(() => undefined);
      }
    });
  }, 60_000);
});
