// SPDX-License-Identifier: EUPL-1.2
/**
 * The isolation every git call of FireForge runs under: the operator's global
 * and system configuration, repository-selecting variables (`GIT_DIR`,
 * `GIT_WORK_TREE`, `GIT_INDEX_FILE`, …) and outer `git -c` settings are
 * dropped, and the settings below are pinned, so output and object ids are the
 * same on every host. The git runner and the host speed
 * probe share this one definition.
 */
import { dirname, resolve } from 'node:path';

/**
 * The empty file, as git spells it on every platform. Git for Windows maps
 * this name itself and refuses the native device path.
 */
export const GIT_NULL = '/dev/null';

const PINNED_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', GIT_NULL],
  ['core.attributesFile', GIT_NULL],
  ['core.excludesFile', GIT_NULL],
  ['core.autocrlf', 'false'],
  ['core.safecrlf', 'false'],
  ['core.quotePath', 'true'],
  ['diff.noprefix', 'false'],
  ['diff.mnemonicPrefix', 'false'],
  ['diff.renames', 'false'],
  ['diff.algorithm', 'myers'],
  ['diff.indentHeuristic', 'true'],
  ['diff.context', '3'],
  ['diff.interHunkContext', '0'],
  ['diff.suppressBlankEmpty', 'false'],
  ['merge.conflictStyle', 'merge'],
  ['color.ui', 'false'],
  ['commit.gpgsign', 'false'],
  ['tag.gpgsign', 'false'],
  // No background `gc --auto` detaching from a FireForge command.
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
];

/** Inherited `GIT_*` variables that select a transport or trace output, never a repository. */
const KEPT_GIT_VARIABLE =
  /^GIT_(?:EXEC_PATH|SSH|SSH_COMMAND|SSH_VARIANT|SSL_\w+|PROXY_\w+|ASKPASS|TRACE\w*|CURL_VERBOSE)$/;

/**
 * The environment overrides that make one git call hermetic, for the `env`
 * option of the process runner (an `undefined` value removes the variable).
 *
 * @param cwd - The repository the call runs in; git does not search above its parent
 * @returns The overrides to merge over the inherited environment
 */
export function isolatedGitEnvironment(cwd: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_') && !KEPT_GIT_VARIABLE.test(key)) env[key] = undefined;
  }
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: GIT_NULL,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_CEILING_DIRECTORIES: dirname(resolve(cwd)),
    // Messages are parsed (`git apply`'s rejects), so they must not be translated.
    LC_ALL: 'C',
    GIT_CONFIG_COUNT: String(PINNED_CONFIG.length),
  });
  for (const [index, [key, value]] of PINNED_CONFIG.entries()) {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  }
  return env;
}
