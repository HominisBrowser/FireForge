// SPDX-License-Identifier: EUPL-1.2
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { ExitCode, FireForgeError } from './errors.js';

/**
 * The directory of FireForge's per-host state: `FIREFORGE_HOME` when set,
 * else `~/.fireforge`.
 *
 * @param env - The environment to read `FIREFORGE_HOME` from
 * @throws `fireforge-home-invalid` (exit code 2) when it is set to a relative path
 */
export function hostRoot(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = env['FIREFORGE_HOME'];
  if (configured === undefined || configured === '') return join(homedir(), '.fireforge');
  if (isAbsolute(configured)) return configured;
  throw new FireForgeError(
    'fireforge-home-invalid',
    `FIREFORGE_HOME must be an absolute path (got "${configured}")`,
    { exitCode: ExitCode.CONFIG_ERROR, hint: 'Set it to an absolute directory, or unset it.' }
  );
}
