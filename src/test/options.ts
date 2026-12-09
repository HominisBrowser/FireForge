// SPDX-License-Identifier: EUPL-1.2
/**
 * What `test --throttle` and `test --profile-file` need checked before a
 * workspace is leased: neither depends on the engine.
 */
import { basename, join, resolve } from 'node:path';

import { usageError } from '../cli/command.js';
import { isInside, listDir, pathInfo, realPath } from '../kernel/fs.js';
import { backgroundCommand } from '../kernel/process/priority.js';

/**
 * Refuses `--throttle` on a platform that cannot run a program at
 * background priority.
 *
 * @param platform - `process.platform` (default this one)
 * @throws `invalid-argument`
 */
export function requireThrottle(platform: NodeJS.Platform = process.platform): void {
  if (backgroundCommand('mach', [], platform) !== undefined) return;
  throw usageError(
    '--throttle is not available on this platform',
    'It runs the harness under "taskpolicy -b" on macOS and "nice -n 19" on Linux.'
  );
}

/** The first symbolic link under a directory, as a path relative to it; the harness would copy what it points at. */
async function linkInside(directory: string, prefix = ''): Promise<string | undefined> {
  for (const entry of await listDir(directory)) {
    const path = `${prefix}${entry.name}`;
    if (entry.kind === 'symlink') return path;
    if (entry.kind === 'directory') {
      const found = await linkInside(join(directory, entry.name), `${path}/`);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * The files and directories `--profile-file` names, absolute. Each must
 * exist inside the project, and no two may land on the same name in the
 * profile, where each is copied under its base name.
 *
 * Inside is judged on the physical path: a directory on the way that is a
 * symbolic link is followed first, so a path cannot leave the project
 * through one, and neither a named path nor anything in a named directory
 * may itself be a link.
 *
 * @param root - The project directory
 * @param cwd - What a relative path is relative to
 * @param given - The option's values
 * @throws `invalid-argument` for a path outside the project, a missing one, a link, or a repeated base name
 */
export async function resolveProfileFiles(
  root: string,
  cwd: string,
  given: readonly string[]
): Promise<string[]> {
  const files: string[] = [];
  const names = new Set<string>();
  for (const path of given) {
    const absolute = resolve(cwd, path);
    if (!isInside(root, absolute) || absolute === resolve(root)) {
      throw usageError(
        `--profile-file ${path} is not inside the project`,
        `Name a file or directory under ${root}.`
      );
    }
    const kind = (await pathInfo(absolute))?.kind;
    if (kind !== 'file' && kind !== 'directory') {
      throw usageError(`--profile-file ${path} is not a file or a directory`);
    }
    const [physicalRoot, physical] = [await realPath(root), await realPath(absolute)];
    if (!isInside(physicalRoot, physical) || physical === physicalRoot) {
      throw usageError(
        `--profile-file ${path} is not inside the project: it resolves to ${physical}`,
        `Name a file or directory that lies under ${root} without passing through a symbolic link out of it.`
      );
    }
    const link = kind === 'directory' ? await linkInside(absolute) : undefined;
    if (link !== undefined) {
      throw usageError(
        `--profile-file ${path} holds the symbolic link ${link}`,
        'The harness copies what a link points at; name a directory without links.'
      );
    }
    const name = basename(absolute);
    if (names.has(name)) {
      throw usageError(
        `--profile-file names "${name}" twice`,
        'Each is copied into the profile under its base name.'
      );
    }
    names.add(name);
    files.push(absolute);
  }
  return files;
}
