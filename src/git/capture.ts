// SPDX-License-Identifier: EUPL-1.2
/**
 * Capture: a tree of the working tree's current state, written without moving
 * the repository's index, HEAD or branches.
 *
 * The default capture (everything, against HEAD) works in a capture index kept
 * inside the git directory, so a repository of hundreds of thousands of files
 * is not read in again for every capture: git compares the working tree with
 * the stat records the last capture left. Every other capture builds its own
 * index from the tree it is based on.
 */
import { join } from 'node:path';

import { duplicate, ensureDir, listDir, move, pathInfo, remove } from '../kernel/fs.js';
import { randomId } from '../kernel/hash.js';
import { emptyTree } from './objects.js';
import { gitDir, resolveRevision } from './repo.js';
import {
  git,
  gitBytes,
  gitFailure,
  gitResult,
  listPaths,
  nulFields,
  withPrivateIndex,
} from './run.js';

/** What {@link captureWorktree} captures. */
export interface CaptureOptions {
  /** Only these paths (files or directories); default everything. */
  paths?: readonly string[];
  /**
   * Tree-ish whose content stands for everything not captured, and against
   * which changes are found. Default `HEAD` (an empty tree when unborn);
   * `null` for an empty tree.
   */
  base?: string | null;
  /** Capture untracked files that ignore rules match, too. */
  includeIgnored?: boolean;
}

/** The files whose working-tree state differs from `base` under `paths`. */
async function changedFiles(
  cwd: string,
  base: string | undefined,
  options: CaptureOptions
): Promise<string[]> {
  const found = new Set<string>();
  const add = (paths: readonly string[]): void => {
    for (const path of paths) found.add(path);
  };
  const scope = options.paths;
  add(
    base === undefined
      ? await listPaths(['ls-files', '-z', '--cached'], scope, { cwd })
      : await listPaths(['diff', '--name-only', '--no-renames', '-z', base], scope, { cwd })
  );
  const others =
    options.includeIgnored === true ? ['--others'] : ['--others', '--exclude-standard'];
  add(await listPaths(['ls-files', '-z', ...others], scope, { cwd }));
  // A file named outright is captured even when ignore rules match it.
  for (const path of scope ?? []) {
    const kind = (await pathInfo(join(cwd, path)))?.kind;
    if (kind === 'file' || kind === 'symlink') found.add(path);
  }
  return [...found];
}

/**
 * The capture that reads the whole base tree into a new index, finds the
 * changed and untracked files through the repository's own index and records
 * them. It is what every capture with `paths`, `includeIgnored` or another
 * base does, and the answer the kept capture index must agree with.
 *
 * @param cwd - The repository
 * @param options - See {@link CaptureOptions}
 * @returns The tree's id
 */
export async function captureFresh(cwd: string, options: CaptureOptions = {}): Promise<string> {
  const base =
    options.base === undefined
      ? await resolveRevision(cwd, 'HEAD', 'tree')
      : (options.base ?? undefined);
  const files = await changedFiles(cwd, base, options);
  return withPrivateIndex(cwd, base, async (index) => {
    if (files.length > 0) {
      await git(['update-index', '--add', '--remove', '-z', '--stdin'], {
        cwd,
        index,
        input: files.map((path) => `${path}\0`).join(''),
      });
    }
    return (await git(['write-tree'], { cwd, index })).trim();
  });
}

/** Files of the capture directory: one index per base tree, and the copies captures work on. */
const KEPT_PREFIX = 'capture-index.';
const WORK_PREFIX = 'capture-work.';
/** A work file this old belongs to a capture that died. */
const STALE_WORK_MS = 60 * 60 * 1000;

/**
 * Paths of an index (the repository's own, without `index`) that `treeish`
 * lacks (`A`) or that the index lacks (`D`).
 */
async function indexDelta(
  cwd: string,
  treeish: string,
  index: string | undefined,
  filter: 'A' | 'D'
): Promise<string[]> {
  return nulFields(
    await gitBytes(
      [
        'diff-index',
        '--cached',
        '--name-only',
        '--no-renames',
        `--diff-filter=${filter}`,
        '-z',
        treeish,
      ],
      { cwd, ...(index !== undefined && { index }) }
    )
  );
}

/** Those of `paths` that ignore rules match, tracked or not. */
async function ignoredAmong(cwd: string, paths: readonly string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const args = ['check-ignore', '--no-index', '-z', '--stdin'];
  // The command takes no literal-pathspec setting; each path is one it names exactly.
  const result = await gitResult(args, {
    cwd,
    env: { GIT_LITERAL_PATHSPECS: undefined },
    input: paths.map((path) => `${path}\0`).join(''),
  });
  // 1: none of them is ignored.
  if (result.exitCode === 1) return new Set();
  if (result.exitCode !== 0) throw gitFailure(args, result, cwd);
  return new Set(nulFields(result.stdout));
}

/**
 * Brings a capture index in line with the working tree the way
 * {@link captureFresh} reads it: changed tracked files are updated and deleted
 * ones dropped (`git add --update`, which compares stat records and so reads
 * only what changed), untracked files that are not ignored are added, and
 * nested repositories are left out, as git leaves them out of `update-index`.
 * Three things a fresh capture does differently are put right. A file an
 * earlier capture added and that ignore rules match since is dropped, a
 * file staged in the repository's own index is taken even when ignore rules
 * match it, and a base file an earlier capture dropped is taken again when it
 * is back, ignored or not.
 *
 * @param cwd - The repository
 * @param base - The tree the index was built from, or undefined when unborn
 * @param index - The capture index to refresh and write a tree from
 * @returns The tree's id
 */
async function refreshCaptureIndex(
  cwd: string,
  base: string | undefined,
  index: string
): Promise<string> {
  await git(['add', '--update'], { cwd, index });
  const untracked = await listPaths(
    ['ls-files', '-z', '--others', '--exclude-standard'],
    undefined,
    {
      cwd,
      index,
    }
  );
  const treeish = base ?? (await emptyTree(cwd));
  const staged = await indexDelta(cwd, treeish, undefined, 'A');
  const stagedSet = new Set(staged);
  const added = await indexDelta(cwd, treeish, index, 'A');
  const ignored = await ignoredAmong(cwd, added);
  const dropped = added.filter((path) => ignored.has(path) && !stagedSet.has(path));
  const input = (paths: readonly string[]): string => paths.map((path) => `${path}\0`).join('');
  if (dropped.length > 0) {
    await git(['update-index', '--force-remove', '-z', '--stdin'], {
      cwd,
      index,
      input: input(dropped),
    });
  }
  const taken = [
    ...new Set([...untracked, ...staged, ...(await indexDelta(cwd, treeish, index, 'D'))]),
  ];
  if (taken.length > 0) {
    await git(['update-index', '--add', '--remove', '-z', '--stdin'], {
      cwd,
      index,
      input: input(taken),
    });
  }
  return (await git(['write-tree'], { cwd, index })).trim();
}

/**
 * Starts `work` as the repository's own index when that index holds exactly
 * `base`, so its stat records carry over. A repository whose index differs
 * (staged changes), flags entries (skip-worktree, assume-unchanged) or has no
 * readable index is not a seed.
 */
async function seedFromRepositoryIndex(
  cwd: string,
  gitDirectory: string,
  base: string,
  work: string
): Promise<boolean> {
  try {
    await duplicate(join(gitDirectory, 'index'), work);
    if ((await git(['write-tree'], { cwd, index: work })).trim() !== base) return false;
    const entries = await gitBytes(['ls-files', '-v', '-z'], { cwd, index: work });
    // `H` is a plain entry; `S`, `h`, `s` and the rest are flagged ones.
    for (let at = 0; at < entries.length;) {
      if (entries[at] !== 0x48) return false;
      at = entries.indexOf(0, at) + 1;
      if (at === 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Removes the capture indexes of other bases and the work files of captures that died. */
async function pruneCaptureDirectory(directory: string, keep: string): Promise<void> {
  for (const entry of await listDir(directory)) {
    const path = join(directory, entry.name);
    if (entry.name.startsWith(KEPT_PREFIX) && entry.name !== keep) await remove(path);
    if (entry.name.startsWith(WORK_PREFIX)) {
      const info = await pathInfo(path);
      if (info !== undefined && Date.now() - info.mtimeMs > STALE_WORK_MS) await remove(path);
    }
  }
}

/**
 * The tree of the default capture. The capture index of this base is copied,
 * refreshed against the working tree and written as a tree, and the copy
 * replaces the kept index; two captures at once each work on their own copy
 * and the later one's index stays. A kept index that is missing, belongs to
 * another base or that git cannot use is built again, and a capture that
 * fails leaves the kept index as it was.
 */
async function captureKept(cwd: string, base: string | undefined): Promise<string> {
  const gitDirectory = await gitDir(cwd);
  const directory = join(gitDirectory, 'fireforge');
  await ensureDir(directory);
  const keptName = `${KEPT_PREFIX}${base ?? 'empty'}`;
  const kept = join(directory, keptName);
  const work = join(directory, `${WORK_PREFIX}${process.pid}-${randomId()}`);
  const discard = async (): Promise<void> => {
    await remove(work);
    await remove(`${work}.lock`);
  };
  try {
    let tree: string | undefined;
    try {
      await duplicate(kept, work);
      tree = await refreshCaptureIndex(cwd, base, work);
    } catch {
      // Missing, truncated or unreadable: built again below.
    }
    let built = false;
    if (tree === undefined) {
      await discard();
      if (base === undefined) {
        await git(['read-tree', '--empty'], { cwd, index: work });
      } else if (!(await seedFromRepositoryIndex(cwd, gitDirectory, base, work))) {
        await discard();
        await git(['read-tree', base], { cwd, index: work });
      }
      built = true;
      try {
        tree = await refreshCaptureIndex(cwd, base, work);
      } catch {
        // Whatever the kept index could not do, a fresh capture can.
        return await captureFresh(cwd, { base: base ?? null });
      }
    }
    await move(work, kept);
    if (built) await pruneCaptureDirectory(directory, keptName);
    return tree;
  } finally {
    await discard();
  }
}

/**
 * Writes a tree of the working tree's current state: `base` with every
 * changed, added and deleted file under `paths` taken from the working
 * tree. Untracked files are included, ignored ones only when asked or named
 * outright. The repository's index, HEAD and branches do not move.
 *
 * @param cwd - The repository
 * @param options - See {@link CaptureOptions}
 * @returns The tree's id
 */
export async function captureWorktree(cwd: string, options: CaptureOptions = {}): Promise<string> {
  const everything =
    options.paths === undefined &&
    options.includeIgnored !== true &&
    (options.base === undefined || options.base === 'HEAD');
  if (!everything) return captureFresh(cwd, options);
  return captureKept(cwd, await resolveRevision(cwd, 'HEAD', 'tree'));
}
