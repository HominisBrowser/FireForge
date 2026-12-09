// SPDX-License-Identifier: EUPL-1.2
/**
 * The identity of a gate as declared: what `fireforge.json` says under
 * `gate`, and what the files its entries read by name hold (the control
 * diffs and the console allow files). The tree does not speak for a file git
 * ignores, so a recorded result stands, a run is resumed and an acceptance
 * takes a run as evidence only while this is what it was when the run was
 * made.
 */
import { resolve } from 'node:path';

import { readBytesIfExists } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import type { Project } from '../project/project.js';
import { declarationHash } from './record.js';

/**
 * A hash of what the gate declares and of the files its entries read by name.
 *
 * @param project - The project
 */
export async function inputsHash(project: Project): Promise<string> {
  const gate = project.config.gate;
  const named = new Set([
    ...(gate?.controls ?? []).map((entry) => entry.diff),
    ...(gate?.runs ?? []).flatMap((entry) =>
      entry.consoleAllowFile === undefined ? [] : [entry.consoleAllowFile]
    ),
  ]);
  const files: Record<string, string | null> = {};
  for (const path of [...named].sort()) {
    const bytes = await readBytesIfExists(resolve(project.root, path)).catch(() => undefined);
    files[path] = bytes === undefined ? null : hash(bytes);
  }
  return declarationHash({ gate: gate ?? null, files });
}
