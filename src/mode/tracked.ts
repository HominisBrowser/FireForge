// SPDX-License-Identifier: EUPL-1.2
/**
 * The engine files a project tracks, for the commands that edit them
 * (`register`, `wire`, `token`, `furnace`). Patch mode edits `engine/`
 * itself. Source mode edits the owned copy under the source root, read over
 * the pristine bytes.
 *
 * An upstream file is owned only behind an override record. The helpers
 * whose edits are registrations by definition (build manifests, wiring,
 * component registration) pass `declare`, and their first touch of an
 * upstream file writes the record as `fireforge override <path>` would,
 * classified `registration`. Without `declare` such a write is refused
 * with that command as the hint.
 */
import { join } from 'node:path';

import { listPristineTree, type Pristine } from '../engine/pristine.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { exists, readTextIfExists, resolveContained } from '../kernel/fs.js';
import type { Project, SourceProject, TrackedFiles } from '../project/project.js';
import { override, readSourceFile, writeSourceFile } from '../source/edit.js';
import { pinnedPristine } from './pristine.js';

/** The refusal of a write over a file that changed after the edit was planned. */
function movedSinceRead(what: string): FireForgeError {
  return new FireForgeError('tracked-file-moved', what, {
    hint: 'Another command or an editor changed it while this command ran; run the command again.',
  });
}

function sourceFiles(project: SourceProject, pristine: Pristine, declare: boolean): TrackedFiles {
  const read = (path: string): Promise<Buffer | undefined> =>
    readSourceFile(project, pristine, path);
  return {
    read: async (path) => (await read(path))?.toString('utf8'),
    exists: async (path) => (await read(path)) !== undefined,
    async write(tx, path, content, options = {}) {
      const bytes = Buffer.from(content, 'utf8');
      const { expected } = options;
      const preImage =
        expected === undefined
          ? {}
          : { expected: expected === null ? null : Buffer.from(expected) };
      const write = (): Promise<void> =>
        writeSourceFile(project, pristine, path, bytes, { tx, ...preImage }).catch(
          (error: unknown) => {
            throw error instanceof FireForgeError && error.code === 'source-file-moved'
              ? movedSinceRead(error.message)
              : error;
          }
        );
      try {
        await write();
      } catch (error: unknown) {
        const undeclared =
          error instanceof FireForgeError && error.code === 'source-override-required';
        if (!undeclared || !declare) throw error;
        await override(project, pristine, path, { tx });
        await write();
      }
    },
    async remove(tx, path) {
      if ((await listPristineTree(pristine, [path])).some((entry) => entry.path === path)) {
        throw new FireForgeError(
          'source-upstream-file',
          `${path} is an upstream file; removing it is a declared deletion.`,
          {
            exitCode: ExitCode.INVALID_ARGUMENT,
            hint: `Run "fireforge override --delete ${path}", or "fireforge restore ${path}" to give an override back.`,
          }
        );
      }
      await tx.remove(join(project.paths.source, path));
    },
    locate: (path) => join(project.paths.source, path),
  };
}

/**
 * The writer for the engine files the project tracks.
 *
 * @param project - The project
 * @param options - `declare`: in source mode, declare the first touch of an
 *   upstream file as a registration instead of refusing it
 * @throws `pristine-missing` in source mode before `download`
 */
export async function trackedFiles(
  project: Project,
  options: { declare?: boolean } = {}
): Promise<TrackedFiles> {
  if (project.mode === 'source') {
    return sourceFiles(project, await pinnedPristine(project), options.declare === true);
  }
  const engine = project.paths.engine;
  return {
    read: (path) => readTextIfExists(join(engine, path)),
    exists: (path) => exists(join(engine, path)),
    write: async (tx, path, content, options = {}) => {
      const file = await resolveContained(engine, path);
      if (options.expected !== undefined) {
        const current = (await readTextIfExists(file)) ?? null;
        if (current !== options.expected) {
          throw movedSinceRead(`${path} changed since it was read.`);
        }
      }
      await tx.write(file, content);
    },
    remove: async (tx, path) => tx.remove(await resolveContained(engine, path)),
    locate: (path) => join(engine, path),
  };
}
