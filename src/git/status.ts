// SPDX-License-Identifier: EUPL-1.2
/** The working tree: its status, which files git tracks or ignores, and putting paths back. */
import { homedir } from 'node:os';
import { isAbsolute, join, normalize } from 'node:path';

import { exists } from '../kernel/fs.js';
import { git, gitBytes, gitResult, listPaths, nulFields } from './run.js';

/** One `git status` entry. */
export interface StatusEntry {
  path: string;
  /** Index column of `git status --porcelain`: ` ` `M` `A` `D` `T` `U`, or `?` for untracked. */
  index: string;
  /** Worktree column, same letters. */
  worktree: string;
}

/** The excludes files already resolved, by the environment values that select them. */
const excludesFiles = new Map<string, Promise<string | undefined>>();

/**
 * The file of ignore patterns the user keeps for every repository: the
 * `core.excludesFile` of their global git configuration, else git's default
 * place for it (`$XDG_CONFIG_HOME/git/ignore`, or `~/.config/git/ignore`).
 * Nothing else of the global configuration is read, and the answer is
 * resolved once per process.
 *
 * @param cwd - A repository to run git in
 * @param env - Where `HOME`, `XDG_CONFIG_HOME` and `GIT_CONFIG_GLOBAL` are read (default this process)
 * @returns The file's absolute path, or undefined when the user has none
 */
export function userExcludesFile(
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<string | undefined> {
  const selectors = {
    HOME: env['HOME'],
    XDG_CONFIG_HOME: env['XDG_CONFIG_HOME'],
    GIT_CONFIG_GLOBAL: env['GIT_CONFIG_GLOBAL'],
  };
  const key = JSON.stringify(selectors);
  const known = excludesFiles.get(key);
  if (known !== undefined) return known;
  const resolved = (async (): Promise<string | undefined> => {
    try {
      // `--global` reads the user's file alone, whatever this call's environment pins.
      const configured = await gitResult(
        ['config', '--global', '--type=path', '--get', 'core.excludesFile'],
        { cwd, env: selectors }
      );
      // Set to nothing, the key switches the default place off. An empty XDG_CONFIG_HOME counts as unset.
      const base = selectors.XDG_CONFIG_HOME || join(selectors.HOME ?? homedir(), '.config');
      const file =
        configured.exitCode === 0
          ? configured.stdout.toString('utf8').trim()
          : join(base, 'git', 'ignore');
      // Git prints a configured path with slashes on every host; callers compare it with native paths.
      return isAbsolute(file) && (await exists(file)) ? normalize(file) : undefined;
    } catch {
      return undefined;
    }
  })();
  excludesFiles.set(key, resolved);
  return resolved;
}

/**
 * The working tree's changes against HEAD, rename detection off, untracked
 * files listed one by one rather than as directories.
 *
 * @param cwd - The repository
 * @param options - `paths` limits the report; `excludesFile` names a file of
 *   ignore patterns read besides the repository's own (see {@link userExcludesFile})
 */
export async function status(
  cwd: string,
  options: {
    paths?: readonly string[];
    excludesFile?: string | undefined;
  } = {}
): Promise<StatusEntry[]> {
  const args = ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'];
  const records = await listPaths(args, options.paths, {
    cwd,
    ...(options.excludesFile === undefined
      ? {}
      : { config: { 'core.excludesFile': options.excludesFile } }),
  });
  const entries = new Map<string, StatusEntry>();
  for (const record of records) {
    if (record.length < 4) continue;
    const entry = { path: record.slice(3), index: record.charAt(0), worktree: record.charAt(1) };
    entries.set(entry.path, entry);
  }
  return [...entries.values()];
}

const FILE_SET_ARGS = {
  tracked: ['--cached'],
  present: ['--cached', '--others', '--exclude-standard'],
  ignored: ['--others', '--ignored', '--exclude-standard'],
} as const;

/**
 * Lists files under `paths` (or the whole repository): tracked in the index,
 * tracked or untracked but not ignored (`present`), or untracked and ignored.
 *
 * @param cwd - The repository
 * @param options - `which` (default `tracked`) and `paths`
 */
export async function listFiles(
  cwd: string,
  options: { which?: keyof typeof FILE_SET_ARGS; paths?: readonly string[] } = {}
): Promise<string[]> {
  const args = ['ls-files', '-z', ...FILE_SET_ARGS[options.which ?? 'tracked']];
  return (await listPaths(args, options.paths, { cwd })).sort();
}

/**
 * The tracked files whose index entry has a flag, by which git was told not to
 * look at them (`skip-worktree`, `assume-unchanged`): {@link status} and every
 * diff with the working tree leave their edits out. Unmerged files are listed too.
 * `skipped` says whether `skip-worktree` is among the flags: the mark of what a
 * sparse checkout leaves out.
 *
 * @param cwd - The repository
 * @param index - The index to read instead of the repository's own
 */
export async function flaggedEntries(
  cwd: string,
  index?: string
): Promise<{ path: string; skipped: boolean }[]> {
  const args = ['ls-files', '-v', '-z'];
  const entries = await gitBytes(args, { cwd, ...(index !== undefined && { index }) });
  const flagged: { path: string; skipped: boolean }[] = [];
  // Each entry is a letter, a space and the path. `H` is a plain one; `S`, `h`, `s` and the rest are flagged.
  let at = 0;
  for (let end = entries.indexOf(0); end !== -1; end = entries.indexOf(0, at)) {
    const letter = entries.toString('latin1', at, at + 1);
    if (letter !== 'H') {
      const [path = ''] = nulFields(entries.subarray(at + 2, end));
      flagged.push({ path, skipped: letter.toUpperCase() === 'S' });
    }
    at = end + 1;
  }
  return flagged;
}

/**
 * Git attributes of each path: `set`, `unset`, `unspecified` or the value.
 *
 * @param cwd - The repository
 * @param paths - Repository-relative paths
 * @param names - Attribute names (`text`, `eol`, `filter`, `merge`)
 */
export async function checkAttributes(
  cwd: string,
  paths: readonly string[],
  names: readonly string[]
): Promise<Map<string, Readonly<Record<string, string>>>> {
  const attributes = new Map<string, Record<string, string>>();
  if (paths.length === 0 || names.length === 0) return attributes;
  const fields = nulFields(
    await gitBytes(['check-attr', '-z', '--stdin', ...names], {
      cwd,
      input: paths.map((path) => `${path}\0`).join(''),
    })
  );
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const path = fields[index] ?? '';
    const row = attributes.get(path) ?? {};
    row[fields[index + 1] ?? ''] = fields[index + 2] ?? '';
    attributes.set(path, row);
  }
  return attributes;
}

/**
 * Deletes the untracked files and directories that are not ignored.
 *
 * @param cwd - The repository
 */
export async function cleanWorktree(cwd: string): Promise<void> {
  await git(['clean', '-f', '-d', '-q'], { cwd });
}

/**
 * Moves the current branch (or detached HEAD) to `commit` and makes the
 * index and the working tree's tracked files match it.
 *
 * @param cwd - The repository
 * @param commit - Default `HEAD`
 */
export async function reset(cwd: string, commit = 'HEAD'): Promise<void> {
  await git(['reset', '--quiet', '--hard', commit, '--'], { cwd });
}
