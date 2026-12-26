// SPDX-License-Identifier: EUPL-1.2
/**
 * The engine files a project tracks. Patch mode reads and edits `engine/`
 * itself. Source mode edits the owned copy under the source root, read over
 * the pristine bytes.
 *
 * An upstream file is owned only behind an override record. The files
 * FireForge writes here itself (the generated typing files) are
 * registrations by definition, so their first touch of an upstream file
 * writes the record as `fireforge override <path>` would, classified
 * `registration`.
 */
import { join } from 'node:path';

import type { Pristine } from '../engine/pristine.js';
import { withEngineLock } from '../engine/workspace.js';
import { FireForgeError } from '../kernel/errors.js';
import { readTextIfExists, resolveContained } from '../kernel/fs.js';
import { transaction } from '../kernel/journal.js';
import type { Project, SourceProject, TrackedFiles } from '../project/project.js';
import { engineJournal } from '../queue/baseline.js';
import { changeSource, override, readSourceFile, writeSourceFile } from '../source/edit.js';
import { pinnedPristine } from './pristine.js';

function sourceFiles(project: SourceProject, pristine: Pristine): TrackedFiles {
  return {
    read: async (path) => (await readSourceFile(project, pristine, path))?.toString('utf8'),
    change: (change, body) => changeSource(project, change, body),
    async write(tx, path, content) {
      const write = (): Promise<void> =>
        writeSourceFile(project, pristine, path, Buffer.from(content, 'utf8'), tx);
      try {
        await write();
      } catch (error: unknown) {
        const undeclared =
          error instanceof FireForgeError && error.code === 'source-override-required';
        if (!undeclared) throw error;
        await override(project, pristine, path, { tx });
        await write();
      }
    },
    locate: (path) => join(project.paths.source, path),
  };
}

/**
 * The reader and writer for the engine files the project tracks.
 *
 * @param project - The project
 * @throws `pristine-missing` in source mode before `download`
 */
export async function trackedFiles(project: Project): Promise<TrackedFiles> {
  if (project.mode === 'source') return sourceFiles(project, await pinnedPristine(project));
  const { engine } = project.paths;
  return {
    read: (path) => readTextIfExists(join(engine, path)),
    change: ({ label, waitMs }, body) =>
      withEngineLock(project, { command: label, waitMs }, () =>
        transaction(engineJournal(project), label, body)
      ),
    write: async (tx, path, content) => tx.write(await resolveContained(engine, path), content),
    locate: (path) => join(engine, path),
  };
}
