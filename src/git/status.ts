// SPDX-License-Identifier: EUPL-1.2
/** The working tree: its status, which files git tracks or ignores, and putting paths back. */
import { homedir } from 'node:os';
import { isAbsolute, join, normalize } from 'node:path';

import { exists } from '../kernel/fs.js';
import { chunkPaths, git, gitBytes, gitResult, listPaths, nulFields } from './run.js';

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
      const named = configured.exitCode === 0 ? configured.stdout.toString('utf8').trim() : '';
      const base = selectors.XDG_CONFIG_HOME ?? join(selectors.HOME ?? homedir(), '.config');
      const file = named === '' ? join(base, 'git', 'ignore') : named;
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
 * @param options - `paths` limits the report; `untracked: false` leaves
 *   untracked files out; `excludesFile` names a file of ignore patterns read
 *   besides the repository's own (see {@link userExcludesFile})
 */
export async function status(
  cwd: string,
  options: {
    paths?: readonly string[];
    untracked?: boolean;
    excludesFile?: string | undefined;
  } = {}
): Promise<StatusEntry[]> {
  const args = [
    'status',
    '--porcelain=v1',
    '-z',
    '--no-renames',
    `--untracked-files=${options.untracked === false ? 'no' : 'all'}`,
  ];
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

/** Which files {@link listFiles} lists. */
export type FileSet = 'tracked' | 'untracked' | 'ignored';

const FILE_SET_ARGS: Readonly<Record<FileSet, readonly string[]>> = {
  tracked: ['--cached'],
  untracked: ['--others', '--exclude-standard'],
  ignored: ['--others', '--ignored', '--exclude-standard'],
};

/**
 * Lists files under `paths` (or the whole repository): tracked in the index,
 * untracked and not ignored, or untracked and ignored.
 *
 * @param cwd - The repository
 * @param options - `which` (default `tracked`) and `paths`
 */
export async function listFiles(
  cwd: string,
  options: { which?: FileSet; paths?: readonly string[] } = {}
): Promise<string[]> {
  const args = ['ls-files', '-z', ...FILE_SET_ARGS[options.which ?? 'tracked']];
  return (await listPaths(args, options.paths, { cwd })).sort();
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
 * Puts paths (files or directories) back as they are in `source`, in the
 * index and the working tree. A tracked path that `source` lacks is removed
 * from both. Untracked files are left alone; {@link cleanPaths} removes them.
 *
 * @param cwd - The repository
 * @param paths - Repository-relative paths
 * @param options - `source` (default `HEAD`)
 */
export async function restorePaths(
  cwd: string,
  paths: readonly string[],
  options: { source?: string } = {}
): Promise<void> {
  if (paths.length === 0) return;
  const source = options.source ?? 'HEAD';
  // `restore` refuses a pathspec that matches nothing, so name what exists.
  const known = new Set([
    ...(await listPaths(['ls-tree', '-r', '-z', '--name-only', '--full-tree', source], paths, {
      cwd,
    })),
    ...(await listPaths(['ls-files', '-z', '--cached'], paths, { cwd })),
  ]);
  if (known.size === 0) return;
  await git(
    [
      'restore',
      `--source=${source}`,
      '--staged',
      '--worktree',
      '--pathspec-from-file=-',
      '--pathspec-file-nul',
    ],
    { cwd, input: [...known].map((path) => `${path}\0`).join('') }
  );
}

/**
 * Deletes untracked files and directories under `paths` (or everywhere).
 *
 * @param cwd - The repository
 * @param options - `paths`; `ignored` deletes ignored files too
 */
export async function cleanPaths(
  cwd: string,
  options: { paths?: readonly string[]; ignored?: boolean } = {}
): Promise<void> {
  const args = ['clean', '-f', '-d', '-q', ...(options.ignored === true ? ['-x'] : [])];
  if (options.paths === undefined) {
    await git(args, { cwd });
    return;
  }
  for (const chunk of chunkPaths(options.paths)) await git([...args, '--', ...chunk], { cwd });
}

/**
 * Moves the current branch (or detached HEAD) to `commit` and makes the
 * index match it. `hard` also makes the working tree's tracked files match;
 * otherwise the working tree is untouched.
 *
 * @param cwd - The repository
 * @param commit - Default `HEAD`
 * @param mode - Default `hard`
 */
export async function reset(
  cwd: string,
  commit = 'HEAD',
  mode: 'hard' | 'mixed' = 'hard'
): Promise<void> {
  await git(['reset', '--quiet', `--${mode}`, commit, '--'], { cwd });
}
