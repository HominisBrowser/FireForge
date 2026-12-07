// SPDX-License-Identifier: EUPL-1.2
/** Repositories as a whole: creating and copying them, revisions, configuration, worktrees. */
import { dirname, join, resolve } from 'node:path';

import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { ensureDir, exists, readTextIfExists } from '../kernel/fs.js';
import { escapeRegExp } from '../kernel/text.js';
import { git, gitBytes, gitFailure, gitResult, nulFields } from './run.js';

/**
 * Whether `directory` is itself a repository: a checkout's top level or a
 * bare repository. A subdirectory of a checkout is not.
 *
 * @param directory - The directory
 */
export async function isRepository(directory: string): Promise<boolean> {
  if (!(await exists(directory))) return false;
  return (await gitResult(['rev-parse', '--git-dir'], { cwd: directory })).exitCode === 0;
}

/** How {@link initRepository} creates a repository. */
export interface InitOptions {
  bare?: boolean;
  /** Default `sha1`. */
  objectFormat?: 'sha1' | 'sha256';
  /** The unborn branch HEAD names. Default `main`. */
  branch?: string;
}

/**
 * Creates an empty repository, and the directory if needed.
 *
 * @param directory - Where
 * @param options - See {@link InitOptions}
 */
export async function initRepository(directory: string, options: InitOptions = {}): Promise<void> {
  await ensureDir(directory);
  await git(
    [
      'init',
      '--quiet',
      ...(options.bare === true ? ['--bare'] : []),
      `--object-format=${options.objectFormat ?? 'sha1'}`,
      `--initial-branch=${options.branch ?? 'main'}`,
    ],
    { cwd: directory }
  );
}

/**
 * Clones a local repository. With `shared`, the clone borrows the source's
 * objects instead of copying them (`git clone --shared`), so it costs
 * almost nothing but must not outlive the source.
 *
 * @param source - The repository to clone
 * @param target - The new repository's directory; must not exist or be empty
 * @param options - `shared`, and `bare` for a clone without a worktree
 */
export async function cloneRepository(
  source: string,
  target: string,
  options: { shared?: boolean; bare?: boolean } = {}
): Promise<void> {
  await ensureDir(dirname(target));
  await git(
    [
      'clone',
      '--quiet',
      ...(options.shared === true ? ['--shared'] : []),
      ...(options.bare === true ? ['--bare'] : []),
      '--',
      source,
      target,
    ],
    { cwd: dirname(target) }
  );
}

/**
 * Fetches one commit and what it needs from another repository, without tags.
 * Point a ref at it afterwards ({@link updateRef}) or it may be collected.
 *
 * @param cwd - The receiving repository
 * @param source - A path or URL of the repository holding `commit`
 * @param commit - The full commit id
 * @param options - `depth` limits history (1: the commit alone)
 */
export async function fetchCommit(
  cwd: string,
  source: string,
  commit: string,
  options: { depth?: number } = {}
): Promise<void> {
  await git(
    [
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-write-fetch-head',
      ...(options.depth === undefined ? [] : [`--depth=${options.depth}`]),
      '--',
      source,
      commit,
    ],
    { cwd }
  );
}

/**
 * Resolves a revision to a full object id.
 *
 * @param cwd - The repository
 * @param revision - Any revision (`HEAD`, a ref, an id, `rev:path`)
 * @param type - Peel to this type (`HEAD` → its tree with `tree`); not for a `rev:path`
 * @returns The id, or undefined when the revision does not resolve (an unborn
 *   HEAD, a missing ref, a path absent at that revision)
 */
export async function resolveRevision(
  cwd: string,
  revision: string,
  type?: 'commit' | 'tree' | 'blob'
): Promise<string | undefined> {
  const spec = type === undefined ? revision : `${revision}^{${type}}`;
  const args = ['rev-parse', '--verify', '--quiet', '--end-of-options', spec];
  const result = await gitResult(args, { cwd });
  if (result.exitCode === 0) return result.stdout.toString('utf8').trim();
  if (result.exitCode === 1) return undefined;
  throw gitFailure(args, result, cwd);
}

/**
 * The repository's default branch as a local branch name: the branch the
 * remote `origin` names as its head when a local branch of that name exists,
 * else `main`, else `master`.
 *
 * @param cwd - The repository
 * @returns The branch name without `refs/heads/`, or undefined when none of them exists
 */
export async function defaultBranch(cwd: string): Promise<string | undefined> {
  const args = ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'];
  const result = await gitResult(args, { cwd });
  const remote =
    result.exitCode === 0
      ? result.stdout
          .toString('utf8')
          .trim()
          .replace(/^origin\//, '')
      : undefined;
  for (const name of [
    ...(remote === undefined || remote === '' ? [] : [remote]),
    'main',
    'master',
  ]) {
    if ((await resolveRevision(cwd, `refs/heads/${name}`, 'commit')) !== undefined) return name;
  }
  return undefined;
}

/**
 * How many commits `head` holds that `base` does not.
 *
 * @param cwd - The repository
 * @param base - A commit
 * @param head - A commit
 */
export async function countAhead(cwd: string, base: string, head: string): Promise<number> {
  const count = await git(['rev-list', '--count', '--end-of-options', `${base}..${head}`], { cwd });
  return Number(count.trim());
}

/**
 * Deletes a local branch, but only while it still points at `commit`: the
 * ref is removed in one transaction that compares the value, so a branch that
 * moved after it was judged stays. With `verify`, the same transaction also
 * checks that another branch (the one the judgement measured against) is still
 * at the commit that was read, so a branch is never deleted against a tip that
 * moved. Nothing is judged here (git's own `branch -d` would also accept a
 * branch merged into its upstream rather than into the default branch); the
 * caller establishes that `commit` is merged. A branch a worktree has checked
 * out, or one a rebase or a bisect of a worktree is using (which `git worktree
 * list` shows as a detached HEAD), is never deleted, and the branch's
 * configuration section goes with it.
 *
 * @param cwd - The repository or any of its worktrees
 * @param branch - The branch name without `refs/heads/`
 * @param commit - The commit the branch must be at
 * @param options - `verify`: a branch name and the commit it must be at
 * @throws `branch-in-use` when a worktree has it checked out or is rebasing
 *   or bisecting it, `git-failed` with the reason when it, or the verified
 *   branch, no longer points where it was read
 */
export async function deleteBranch(
  cwd: string,
  branch: string,
  commit: string,
  options: { verify?: { branch: string; commit: string } } = {}
): Promise<void> {
  const ref = `refs/heads/${branch}`;
  const user = await branchUser(cwd, branch);
  if (user !== undefined) {
    throw new FireForgeError(
      'branch-in-use',
      `Branch ${branch} is ${user}, so it was not deleted.`,
      { exitCode: ExitCode.GIT_ERROR }
    );
  }
  const { verify } = options;
  await git(['update-ref', '--stdin'], {
    cwd,
    input: [
      'start',
      ...(verify === undefined ? [] : [`verify refs/heads/${verify.branch} ${verify.commit}`]),
      `delete ${ref} ${commit}`,
      'prepare',
      'commit',
      '',
    ].join('\n'),
  });
  await removeConfigSection(cwd, `branch.${branch}`);
}

/** An operation of a worktree that is not finished, as {@link operationInProgress} reads it. */
export interface Operation {
  kind: 'rebase' | 'am' | 'bisect' | 'merge' | 'cherry-pick' | 'revert';
  /** The branch the operation works on, without `refs/heads/`, when its state names one. */
  branch?: string;
}

/**
 * The operation a worktree has under way, read from the state files in its
 * own git directory: a rebase or an `am` (`rebase-merge/`, `rebase-apply/`,
 * with the branch their `head-name` names), a bisect (`BISECT_START`, which
 * names the branch it started on), a merge, a cherry-pick or a revert. While
 * one is under way HEAD is often detached, so the worktree list does not show
 * the branch.
 *
 * @param cwd - The worktree
 * @returns The operation, or undefined when there is none
 */
export async function operationInProgress(cwd: string): Promise<Operation | undefined> {
  const dir = await gitDir(cwd);
  const read = async (name: string): Promise<string | undefined> =>
    (await readTextIfExists(join(dir, name)))?.trim();
  for (const state of ['rebase-merge', 'rebase-apply']) {
    if (!(await exists(join(dir, state)))) continue;
    const head = await read(join(state, 'head-name'));
    const branch = head?.startsWith('refs/heads/') === true ? head.slice(11) : undefined;
    const mailbox = state === 'rebase-apply' && (await exists(join(dir, state, 'applying')));
    return { kind: mailbox ? 'am' : 'rebase', ...(branch === undefined ? {} : { branch }) };
  }
  const start = await read('BISECT_START');
  if (start !== undefined) {
    return { kind: 'bisect', ...(start === '' ? {} : { branch: start }) };
  }
  for (const [file, kind] of [
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
  ] as const) {
    if (await exists(join(dir, file))) return { kind };
  }
  return undefined;
}

const OPERATION_NAMES: Readonly<Record<Operation['kind'], string>> = {
  rebase: 'a rebase',
  am: 'an "am"',
  bisect: 'a bisect',
  merge: 'a merge',
  'cherry-pick': 'a cherry-pick',
  revert: 'a revert',
};

/**
 * An operation for a sentence: "a rebase", or "a rebase of branch topic" when
 * its state names one.
 *
 * @param operation - See {@link operationInProgress}
 */
export function describeOperation(operation: Operation): string {
  const name = OPERATION_NAMES[operation.kind];
  return operation.branch === undefined ? name : `${name} of branch ${operation.branch}`;
}

/**
 * The branches that an unfinished operation of a worktree works on (see
 * {@link operationInProgress}), each with what uses it, in words.
 *
 * @param cwd - The repository or any of its worktrees
 * @returns The description by branch name, without `refs/heads/`
 */
export async function branchesInOperation(cwd: string): Promise<Map<string, string>> {
  const using = new Map<string, string>();
  for (const worktree of await listWorktrees(cwd)) {
    if (worktree.bare || worktree.prunable || !(await exists(worktree.path))) continue;
    const operation = await operationInProgress(worktree.path);
    if (operation?.branch === undefined) continue;
    using.set(
      operation.branch,
      `in use by ${describeOperation(operation)} in the worktree at ${worktree.path}`
    );
  }
  return using;
}

/** How a worktree uses a branch right now, in words, or undefined when none does. */
async function branchUser(cwd: string, branch: string): Promise<string | undefined> {
  const held = (await listWorktrees(cwd)).find(
    (worktree) => worktree.branch === `refs/heads/${branch}`
  );
  if (held !== undefined) return `checked out in the worktree at ${held.path}`;
  return (await branchesInOperation(cwd)).get(branch);
}

/**
 * The paths whose entry in the repository's own index differs from a commit:
 * what is staged against it (an unmerged entry counts). Nothing is written.
 *
 * @param cwd - The repository
 * @param commit - The commit to compare the index with
 */
export async function stagedAgainst(cwd: string, commit: string): Promise<string[]> {
  return nulFields(
    await gitBytes(['diff-index', '--cached', '--name-only', '--no-renames', '-z', commit], { cwd })
  );
}

/**
 * Whether `ancestor` is `descendant` or one of its ancestors.
 *
 * @param cwd - The repository
 * @param ancestor - A commit
 * @param descendant - A commit
 */
export async function isAncestor(
  cwd: string,
  ancestor: string,
  descendant: string
): Promise<boolean> {
  const args = ['merge-base', '--is-ancestor', ancestor, descendant];
  const result = await gitResult(args, { cwd });
  if (result.exitCode === 0 || result.exitCode === 1) return result.exitCode === 0;
  throw gitFailure(args, result, cwd);
}

/**
 * The best common ancestor of two commits.
 *
 * @param cwd - The repository
 * @param a - A commit
 * @param b - A commit
 * @returns Undefined when the two share no history
 */
export async function mergeBase(cwd: string, a: string, b: string): Promise<string | undefined> {
  const args = ['merge-base', '--end-of-options', a, b];
  const result = await gitResult(args, { cwd });
  if (result.exitCode === 0) return result.stdout.toString('utf8').trim();
  if (result.exitCode === 1) return undefined;
  throw gitFailure(args, result, cwd);
}

/**
 * The repository's object format, which fixes the length of its ids.
 *
 * @param cwd - The repository
 */
export async function objectFormat(cwd: string): Promise<'sha1' | 'sha256'> {
  const format = (await git(['rev-parse', '--show-object-format'], { cwd })).trim();
  return format === 'sha256' ? 'sha256' : 'sha1';
}

/**
 * The absolute path of the repository's git directory, or with `common` of
 * the directory a linked worktree shares with its main checkout.
 *
 * @param cwd - The repository
 * @param options - `common`
 */
export async function gitDir(cwd: string, options: { common?: boolean } = {}): Promise<string> {
  const which = options.common === true ? '--git-common-dir' : '--git-dir';
  // Git answers with forward slashes on every platform.
  return resolve((await git(['rev-parse', '--path-format=absolute', which], { cwd })).trim());
}

/**
 * Reads a setting from the repository's own configuration file.
 *
 * @param cwd - The repository
 * @param key - The key (`merge.fireforge.driver`)
 * @returns Its value, or undefined when unset
 */
export async function getConfig(cwd: string, key: string): Promise<string | undefined> {
  const args = ['config', '--local', '--get', key];
  const result = await gitResult(args, { cwd });
  if (result.exitCode === 0) return result.stdout.toString('utf8').replace(/\n$/, '');
  if (result.exitCode === 1) return undefined;
  throw gitFailure(args, result, cwd);
}

/**
 * `user.name` as git resolves it for a person in this repository: the user's
 * global configuration, over it the repository's own, over that a linked
 * worktree's. This call reads the user's configuration, for this key alone;
 * a configuration git cannot read answers as an unset name.
 *
 * @param cwd - The repository
 * @returns The name, or undefined when none is set
 */
export async function userName(cwd: string): Promise<string | undefined> {
  const result = await gitResult(['config', '--get', 'user.name'], {
    cwd,
    env: { GIT_CONFIG_GLOBAL: process.env['GIT_CONFIG_GLOBAL'] },
  });
  const name = result.exitCode === 0 ? result.stdout.toString('utf8').trim() : '';
  return name === '' ? undefined : name;
}

/**
 * Writes or removes a setting in the repository's own configuration file.
 *
 * @param cwd - The repository
 * @param key - The key
 * @param value - The value, or undefined to remove every value of the key
 */
export async function setConfig(
  cwd: string,
  key: string,
  value: string | undefined
): Promise<void> {
  if (value !== undefined) {
    await git(['config', '--local', key, value], { cwd });
    return;
  }
  const args = ['config', '--local', '--unset-all', key];
  const result = await gitResult(args, { cwd });
  // 5: the key was not set, which is the state asked for.
  if (result.exitCode !== 0 && result.exitCode !== 5) throw gitFailure(args, result, cwd);
}

/**
 * The settings of the repository's own configuration file whose key matches
 * a pattern.
 *
 * @param cwd - The repository
 * @param pattern - A regular expression over the whole key (`^merge\..*\.driver$`)
 * @returns Each key, lowercased but for a subsection name as git prints it, with its value
 */
export async function matchConfig(
  cwd: string,
  pattern: string
): Promise<{ key: string; value: string }[]> {
  const args = ['config', '--local', '-z', '--get-regexp', pattern];
  const result = await gitResult(args, { cwd });
  // 1: no key matches.
  if (result.exitCode === 1) return [];
  if (result.exitCode !== 0) throw gitFailure(args, result, cwd);
  return nulFields(result.stdout).map((field) => {
    const at = field.indexOf('\n');
    return at === -1
      ? { key: field, value: '' }
      : { key: field.slice(0, at), value: field.slice(at + 1) };
  });
}

/**
 * Removes a section of the repository's own configuration file with every
 * setting in it. A section that is not there is left as it is.
 *
 * @param cwd - The repository
 * @param section - The section (`merge.fireforge`)
 */
export async function removeConfigSection(cwd: string, section: string): Promise<void> {
  const args = ['config', '--local', '--remove-section', section];
  const result = await gitResult(args, { cwd });
  if (result.exitCode === 0) return;
  if ((await matchConfig(cwd, `^${escapeRegExp(section)}\\.`)).length > 0) {
    throw gitFailure(args, result, cwd);
  }
}

/**
 * Removes a linked worktree the way `git worktree remove` does without
 * `--force`: git refuses one that holds a modified, staged or untracked
 * file, one that is locked, and the main working tree. Files git ignores go
 * with the directory.
 *
 * @param cwd - The repository or any of its other worktrees
 * @param path - The worktree's directory
 * @param options - `excludesFile` names a file of ignore patterns read
 *   besides the repository's own, as {@link userExcludesFile} finds it
 * @throws `git-failed` with git's reason when it refuses
 */
export async function removeWorktree(
  cwd: string,
  path: string,
  options: { excludesFile?: string | undefined } = {}
): Promise<void> {
  await git(['worktree', 'remove', '--end-of-options', path], {
    cwd,
    ...(options.excludesFile === undefined
      ? {}
      : { config: { 'core.excludesFile': options.excludesFile } }),
  });
}

/** One worktree of a repository. */
export interface Worktree {
  path: string;
  /** The checked-out commit; absent for a bare repository or an unborn branch. */
  head?: string;
  /** The full ref of the checked-out branch; absent when detached. */
  branch?: string;
  bare: boolean;
  locked: boolean;
  /** Its directory is gone; `git worktree prune` would remove it. */
  prunable: boolean;
}

/**
 * The repository's worktrees, the main one first.
 *
 * @param cwd - The repository or any of its worktrees
 */
export async function listWorktrees(cwd: string): Promise<Worktree[]> {
  const fields = nulFields(await gitBytes(['worktree', 'list', '--porcelain', '-z'], { cwd }));
  const worktrees: Worktree[] = [];
  let current: Worktree | undefined;
  for (const field of fields) {
    const [key = '', value = ''] = field.split(/ (.*)/s);
    if (key === 'worktree') {
      current = { path: resolve(value), bare: false, locked: false, prunable: false };
      worktrees.push(current);
    } else if (current === undefined) continue;
    else if (key === 'HEAD') current.head = value;
    else if (key === 'branch') current.branch = value;
    else if (key === 'bare') current.bare = true;
    else if (key === 'locked') current.locked = true;
    else if (key === 'prunable') current.prunable = true;
  }
  return worktrees;
}
