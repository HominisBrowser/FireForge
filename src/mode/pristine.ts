// SPDX-License-Identifier: EUPL-1.2
import {
  type EngineInstall,
  ensurePristine,
  installProjectEngine,
  type Pristine,
  requirePristine,
} from '../engine/pristine.js';
import type { Project } from '../project/project.js';

/**
 * The pristine repository of the project's pin, from the host store. A
 * source-mode project also pins the commit, and a store that imported the
 * archive as another commit is refused.
 *
 * @throws `pristine-missing` (exit code 3) when the host never downloaded the pin,
 *   `pristine-commit-mismatch` (exit code 2)
 */
export async function pinnedPristine(project: Project): Promise<Pristine> {
  const { firefox, source } = project.config;
  return requirePristine(project.host, firefox, source?.pristineCommit);
}

/**
 * Fetches the pinned Firefox: imports it into the host pristine store when
 * the host lacks it and, in patch mode, makes `engine/` a checkout of it.
 * A source-mode project needs no engine of its own; its workspaces are
 * checked out of the store when leased.
 *
 * @param project - The project
 * @param options - `force` replaces an existing `engine/`; `waitMs` is for the engine lock
 * @returns The pristine repository, and the engine install in patch mode
 */
export async function download(
  project: Project,
  options: {
    force?: boolean | undefined;
    waitMs?: number | undefined;
    onProgress?: (message: string) => void;
  } = {}
): Promise<{ pristine: Pristine; engine?: EngineInstall }> {
  const pristine = await ensurePristine(project.host, project.config.firefox, {
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    expectCommit: project.config.source?.pristineCommit,
  });
  if (project.mode === 'source') return { pristine };
  const engine = await installProjectEngine(project, pristine, {
    force: options.force === true,
    waitMs: options.waitMs,
  });
  return { pristine, engine };
}
