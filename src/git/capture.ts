// SPDX-License-Identifier: EUPL-1.2
/**
 * Capture: a tree of the working tree's current state, written without moving
 * the repository's index, HEAD or branches.
 *
 * The default capture (everything, against HEAD) works in a capture index kept
 * inside the git directory, so a repository of hundreds of thousands of files
 * is not read in again for every capture: only what changed since the last one
 * is. On macOS a scanner of FireForge's own finds what changed; everywhere
 * else, and whenever the scanner leaves a doubt, git compares every file with
 * the stat records in the index. Both give the same tree, and a gate checks
 * that they do. Every other capture builds its own index from the tree it is
 * based on.
 */
import { basename, join } from 'node:path';

import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import {
  type DirEntry,
  duplicate,
  ensureDir,
  listDir,
  move,
  pathInfo,
  readTextIfExists,
  remove,
  writeFile,
} from '../kernel/fs.js';
import { hash, randomId } from '../kernel/hash.js';
import { readJsonIfExists, stringifyJson } from '../kernel/json.js';
import { verbose } from '../kernel/log.js';
import { isProcessAlive } from '../kernel/process/identity.js';
import { type Infer, s } from '../kernel/schema.js';
import { changedPaths } from './diff.js';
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
import { findScanner, type ScannedChange, scanWorktree } from './scan.js';
import { flaggedFiles } from './status.js';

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
  const there = await onDisk(cwd, files);
  const absent = (path: string): boolean => there.get(path) === 'absent';
  return withPrivateIndex(cwd, base, async (index) => {
    await updateIndex(cwd, index, '--force-remove', files.filter(absent));
    await updateIndex(
      cwd,
      index,
      '--remove',
      files.filter((path) => !absent(path))
    );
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

/**
 * Takes `paths` out of an index, or with `--remove` takes them as they are on
 * disk: only those that are gone leave it. With `--add` alone one that is gone
 * is an error.
 */
async function updateIndex(
  cwd: string,
  index: string,
  option: '--add' | '--remove' | '--force-remove',
  paths: readonly string[]
): Promise<void> {
  if (paths.length === 0) return;
  await git(['update-index', '--add', option, '-z', '--stdin'], {
    cwd,
    index,
    input: paths.map((path) => `${path}\0`).join(''),
  });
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
 * How each of `paths` is on disk: as a file or link under this very name
 * (`exact`), under a name the file system and git take for it (`renamed`), or
 * not (`absent`: nothing, a directory, or a path that leads through a link).
 * A path below a directory that cannot be read is left out.
 */
async function onDisk(
  cwd: string,
  paths: readonly string[]
): Promise<Map<string, 'exact' | 'renamed' | 'absent'>> {
  const folded = (name: string): string => name.normalize('NFC').toLowerCase();
  const read = async (directory: string): Promise<Map<string, DirEntry>> => {
    const entries = new Map<string, DirEntry>();
    for (const entry of await listDir(join(cwd, directory))) {
      entries.set(entry.name, entry);
      if (!entries.has(folded(entry.name))) entries.set(folded(entry.name), entry);
    }
    return entries;
  };
  const listings = new Map<string, Promise<Map<string, DirEntry> | undefined>>();
  const look = async (path: string): Promise<'exact' | 'renamed' | 'absent' | undefined> => {
    const names = path.split('/');
    let exact = true;
    for (const [at, name] of names.entries()) {
      const directory = names.slice(0, at).join('/');
      const listing = listings.get(directory) ?? read(directory).catch(() => undefined);
      listings.set(directory, listing);
      const entries = await listing;
      if (entries === undefined) return undefined;
      const entry = entries.get(name) ?? entries.get(folded(name));
      const wanted = at < names.length - 1 ? ['directory'] : ['file', 'symlink'];
      if (entry === undefined || !wanted.includes(entry.kind)) return 'absent';
      if (entry.name !== name) exact = false;
    }
    return exact ? 'exact' : 'renamed';
  };
  const found = new Map<string, 'exact' | 'renamed' | 'absent'>();
  for (const path of paths) {
    const how = await look(path);
    if (how !== undefined) found.set(path, how);
  }
  return found;
}

/**
 * Brings a capture index in line with the working tree the way
 * {@link captureFresh} reads it: changed tracked files are updated and deleted
 * ones dropped (`git add --update`, which compares stat records and so reads
 * only what changed), untracked files that are not ignored are added, and
 * nested repositories are left out, as git leaves them out of `update-index`.
 * Three things a fresh capture does differently are put right. A file an
 * earlier capture added is dropped when ignore rules match it since or its
 * name has another spelling, a file staged in the repository's own index is
 * taken even when ignore rules match it, and a base file an earlier capture
 * dropped is taken again when it is back, ignored or not. All that comes
 * before the search for untracked files, which leaves out a file the index
 * has under any spelling.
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
  const treeish = base ?? (await emptyTree(cwd));
  const staged = new Set(await indexDelta(cwd, treeish, undefined, 'A'));
  const added = (await indexDelta(cwd, treeish, index, 'A')).filter((path) => !staged.has(path));
  const ignored = await ignoredAmong(cwd, added);
  const back = new Set([...staged, ...(await indexDelta(cwd, treeish, index, 'D'))]);
  const there = await onDisk(cwd, [...added, ...back]);
  await updateIndex(
    cwd,
    index,
    '--force-remove',
    added.filter((path) => ignored.has(path) || there.get(path) === 'renamed')
  );
  await updateIndex(
    cwd,
    index,
    '--remove',
    [...back].filter((path) => there.get(path) !== 'absent')
  );
  const others = ['ls-files', '-z', '--others', '--exclude-standard'];
  await updateIndex(cwd, index, '--remove', await listPaths(others, undefined, { cwd, index }));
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
    return (await flaggedFiles(cwd, work)).length === 0;
  } catch {
    return false;
  }
}

/** Where captures keep their files, in the git directory of the working tree. A copy of the tree does without them. */
export const CAPTURE_DIRECTORY = 'fireforge';

/** What a capture works with inside the git directory. */
interface CaptureFiles {
  gitDirectory: string;
  directory: string;
  /** The capture index of the base the capture is against. */
  index: string;
  /** What the scanner saw last, and the record that says what it belongs to. */
  snapshot: string;
  record: string;
  /** Prefix of the files this capture works on; they are removed when it ends. */
  work: string;
}

async function captureFiles(cwd: string, base: string | undefined): Promise<CaptureFiles> {
  const gitDirectory = await gitDir(cwd);
  const directory = join(gitDirectory, CAPTURE_DIRECTORY);
  await ensureDir(directory);
  return {
    gitDirectory,
    directory,
    index: join(directory, `${KEPT_PREFIX}${base ?? 'empty'}`),
    snapshot: join(directory, 'scan.snapshot'),
    record: join(directory, 'scan.json'),
    work: join(directory, `${WORK_PREFIX}${process.pid}-${randomId()}`),
  };
}

/** Removes the capture indexes of other bases. */
async function pruneIndexes({ directory, index }: CaptureFiles): Promise<void> {
  for (const { name } of await listDir(directory)) {
    if (name.startsWith(KEPT_PREFIX) && join(directory, name) !== index) {
      await remove(join(directory, name));
    }
  }
}

/** Removes the files of captures that died: their process is gone, or they are older than any capture. */
async function pruneWork(directory: string): Promise<void> {
  for (const { name } of await listDir(directory)) {
    if (!name.startsWith(WORK_PREFIX)) continue;
    const path = join(directory, name);
    const pid = Number.parseInt(name.slice(WORK_PREFIX.length), 10);
    // The change time: a work file starts as a second name of a kept one, whose content may be old.
    const made = (await pathInfo(path))?.ctimeMs;
    if (made === undefined) continue;
    if (!(pid > 0 && isProcessAlive(pid)) || Date.now() - made > STALE_WORK_MS) await remove(path);
  }
}

/** Which file a path names, and which content it has: a file written in its place is another one. */
async function identity(path: string): Promise<string> {
  const info = await pathInfo(path);
  return info === undefined ? 'absent' : `${info.ino}:${info.size}:${info.mtimeMs}`;
}

/** A tree a capture wrote, and the identity of the kept index it was written from, when there is one. */
interface Captured {
  tree: string;
  index?: string;
}

/**
 * The default capture as git makes it: git looks at every file. The capture
 * index of this base is copied, refreshed against the working tree and
 * written as a tree, and the copy replaces the kept index; two captures at
 * once each work on their own copy and the later one's index stays. A kept
 * index that is missing, belongs to another base or that git cannot use is
 * built again, and a capture that fails leaves the kept index as it was.
 */
async function captureByGit(
  cwd: string,
  base: string | undefined,
  files: CaptureFiles
): Promise<Captured> {
  const { work } = files;
  const discard = async (): Promise<void> => {
    await remove(work);
    await remove(`${work}.lock`);
  };
  try {
    let tree: string | undefined;
    try {
      await duplicate(files.index, work);
      tree = await refreshCaptureIndex(cwd, base, work);
    } catch {
      // Missing, truncated or unreadable: built again below.
    }
    let built = false;
    if (tree === undefined) {
      await discard();
      if (base === undefined) {
        await git(['read-tree', '--empty'], { cwd, index: work });
      } else if (!(await seedFromRepositoryIndex(cwd, files.gitDirectory, base, work))) {
        await discard();
        await git(['read-tree', base], { cwd, index: work });
      }
      built = true;
      try {
        tree = await refreshCaptureIndex(cwd, base, work);
      } catch {
        // Whatever the kept index could not do, a fresh capture can.
        return { tree: await captureFresh(cwd, { base: base ?? null }) };
      }
    }
    const index = await identity(work);
    await move(work, files.index);
    if (built) await pruneIndexes(files);
    return { tree, index };
  } finally {
    await discard();
  }
}

/**
 * What the scanner's snapshot belongs to. The snapshot says which files
 * changed since; that answer stands for a look by git only as long as
 * everything else that decides a capture is what it was: the base, the ignore
 * rules and settings outside the tree, the files staged in the repository's
 * own index, and the kept index the snapshot was taken for.
 */
const ScanRecord = s.object({
  base: s.string(),
  /** Hash of the repository's `info/exclude` and configuration. */
  rules: s.string(),
  /** Identity of the repository's own index, and the files staged there that the base lacks. */
  own: s.string(),
  staged: s.array(s.string()),
  /** The directories the scan leaves out. */
  skip: s.array(s.string()),
  /** Identities of the kept index and of the snapshot. */
  index: s.string(),
  snapshot: s.string(),
  tree: s.string(),
});
type ScanRecord = Infer<typeof ScanRecord>;
type Surroundings = Pick<ScanRecord, 'base' | 'rules' | 'own' | 'staged'>;

/** The scan record, or undefined when there is none that can be read. */
async function readRecord(files: CaptureFiles): Promise<ScanRecord | undefined> {
  return readJsonIfExists(files.record, ScanRecord).catch(() => undefined);
}

/** Reads what decides a capture besides the files of the tree. */
async function readSurroundings(
  cwd: string,
  base: string,
  files: CaptureFiles,
  before: ScanRecord | undefined
): Promise<Surroundings> {
  const common = await gitDir(cwd, { common: true });
  const rules = await Promise.all(
    [
      join(common, 'info', 'exclude'),
      join(common, 'config'),
      join(files.gitDirectory, 'config.worktree'),
    ].map((path) => readTextIfExists(path))
  );
  const own = await identity(join(files.gitDirectory, 'index'));
  const staged =
    before?.base === base && before.own === own
      ? before.staged
      : await indexDelta(cwd, base, undefined, 'A');
  return { base, rules: hash(JSON.stringify(rules)), own, staged };
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, at) => value === b[at]);

/**
 * The directories at the top of the tree that a scan can leave out: ignore
 * rules match them and neither the base nor the repository's own index has a
 * file in them, so nothing below them is ever captured. The object directory
 * is one, with more files than some checkouts.
 */
async function ignoredDirectories(cwd: string, around: Surroundings): Promise<string[]> {
  const directories = (await listDir(cwd))
    .filter(({ name, kind }) => kind === 'directory' && name !== '.git' && PLAIN_NAME.test(name))
    .map(({ name }) => name);
  const held = new Set(
    [
      ...nulFields(await gitBytes(['ls-tree', '-z', '--name-only', around.base], { cwd })),
      ...around.staged.map((path) => path.split('/', 1)[0] ?? ''),
    ].map((name) => name.toLowerCase())
  );
  const ignored = await ignoredAmong(cwd, directories);
  return directories.filter((name) => ignored.has(name) && !held.has(name.toLowerCase()));
}

/** Names whose spelling the file system and git agree on, but for case. */
const PLAIN_NAME = /^[\x20-\x7e]+$/;

/** More changes than this are left to git, which then costs less than asking about each. */
const MAX_APPLIED = 500;

/**
 * Brings `index`, which has every change up to the last scan, up to date with
 * what changed since, the way {@link refreshCaptureIndex} would, and writes
 * its tree.
 *
 * @returns The tree's id, or undefined when git has to look: the changes are
 *   many, an ignore file is among them, or a file goes by a name that is
 *   spelled another way in the index or on disk
 */
async function applyChanges(
  cwd: string,
  index: string,
  record: ScanRecord,
  changes: readonly ScannedChange[]
): Promise<string | undefined> {
  const paths = (some: readonly ScannedChange[]): string[] => some.map(({ path }) => path);
  if (changes.length > MAX_APPLIED) return undefined;
  if (
    changes.some(
      ({ path }) => !PLAIN_NAME.test(path) || basename(path).toLowerCase() === '.gitignore'
    )
  ) {
    return undefined;
  }
  const tracked = await listPaths(
    ['ls-files', '-z', '--cached'],
    changes.map(({ path }) => `:(icase,literal)${path}`),
    { cwd, index, env: { GIT_LITERAL_PATHSPECS: undefined } }
  );
  const known = new Set([
    ...tracked,
    ...record.staged,
    ...(await indexDelta(cwd, record.base, index, 'D')),
  ]);
  const spellings = new Set([...known].map((path) => path.toLowerCase()));
  const unknown = changes.filter(({ path }) => !known.has(path));
  if (unknown.some(({ path }) => spellings.has(path.toLowerCase()))) return undefined;

  const inIndex = new Set(tracked);
  const old = changes.filter(({ path }) => inIndex.has(path));
  const gone = paths(old.filter((change) => change.gone));
  const there = await onDisk(cwd, gone);
  // One that is there after all goes by another spelling, or was made again meanwhile.
  if (gone.some((path) => there.get(path) !== 'absent')) return undefined;
  const ignored = await ignoredAmong(cwd, paths(unknown.filter((change) => !change.gone)));
  const taken = changes.filter((change) => !change.gone && !ignored.has(change.path));
  if (old.length + taken.length === 0) return record.tree;
  // All of them leave the index first. A file may have become a directory, or a directory a file;
  // and git reads a file again only when it is new or differs by a whole second or its size.
  await updateIndex(cwd, index, '--force-remove', paths(old));
  // The scan saw these. One that is away now may be back at the next scan with the same facts.
  await updateIndex(cwd, index, '--add', paths(taken));
  return (await git(['write-tree'], { cwd, index })).trim();
}

/**
 * The default capture with the search for changed files done by the scanner
 * (`scan.ts`). A file whose size, times, inode and mode are those of the last
 * scan is one the kept index already has right, so git is given the others
 * alone. Every scan is taken before git reads a file: what changes after it
 * differs from the snapshot and is found by the next one. That does not hold
 * for a file that came after the scan and is gone before the next one, or was
 * away in between: git may have read the tree with it or without it. So the
 * snapshot for a look by git is kept only when a second scan finds that
 * nothing moved while git looked.
 *
 * Git looks at every file when the record does not hold (see
 * {@link ScanRecord}), when the scanner could not see everything and when
 * {@link applyChanges} leaves it to git. The capture then leaves a new record.
 *
 * All files are used under names of this capture, so another one that
 * replaces them meanwhile is not mixed in.
 */
async function captureByScan(
  cwd: string,
  base: string,
  files: CaptureFiles
): Promise<{ tree: string; by: 'git' | 'scan' }> {
  const before = `${files.work}.before`;
  const after = `${files.work}.after`;
  const later = `${files.work}.later`;
  const record = await readRecord(files);
  const around = await readSurroundings(cwd, base, files, record);
  const write = (next: ScanRecord): Promise<void> =>
    writeFile(files.record, stringifyJson(next), { durable: false });
  // A record that cannot be written costs the next capture its time; the tree of this one stands.
  const save = async (skip: string[], captured: Required<Captured>): Promise<void> => {
    try {
      const snapshot = await identity(after);
      await move(after, files.snapshot);
      await write({ ...around, skip, ...captured, snapshot });
    } catch (error: unknown) {
      verbose(`What the engine scanner saw in ${cwd} is not kept: ${toError(error).message}`);
    }
  };
  try {
    let changes: ScannedChange[] | undefined;
    if (record !== undefined && record.base === base && record.rules === around.rules) {
      await duplicate(files.index, files.work).catch(() => undefined);
      await duplicate(files.snapshot, before).catch(() => undefined);
      if (
        sameList(record.staged, around.staged) &&
        (await identity(files.work)) === record.index &&
        (await identity(before)) === record.snapshot &&
        (await resolveRevision(cwd, record.tree, 'tree')) !== undefined
      ) {
        changes = (await scanWorktree(cwd, { skip: record.skip, before, after }))?.files;
        if (changes?.length === 0) {
          if (around.own !== record.own) {
            await write({ ...record, own: around.own }).catch(() => undefined);
          }
          return { tree: record.tree, by: 'scan' };
        }
        const tree =
          changes === undefined
            ? undefined
            : await applyChanges(cwd, files.work, record, changes).catch(() => undefined);
        if (tree !== undefined) {
          const index = await identity(files.work);
          await move(files.work, files.index);
          await save(record.skip, { tree, index });
          return { tree, by: 'scan' };
        }
      }
      await remove(files.work);
    }
    const skip = await ignoredDirectories(cwd, around);
    let scanned = changes !== undefined && sameList(skip, record?.skip ?? []);
    if (!scanned) {
      await remove(after);
      scanned = (await scanWorktree(cwd, { skip, after })) !== undefined;
    }
    const { tree, index } = await captureByGit(cwd, base, files);
    if (scanned && index !== undefined) {
      if ((await scanWorktree(cwd, { skip, before: after, after: later }))?.still === true) {
        await save(skip, { tree, index });
      } else {
        verbose(`${cwd} changed while git looked at it, so git looks again for the next capture.`);
      }
    }
    return { tree, by: 'git' };
  } finally {
    for (const path of [files.work, `${files.work}.lock`, before, after, later]) await remove(path);
  }
}

/** The tree of the default capture, and whether git looked at every file for it. */
async function captureDefault(cwd: string): Promise<{ tree: string; by: 'git' | 'scan' }> {
  const base = await resolveRevision(cwd, 'HEAD', 'tree');
  const files = await captureFiles(cwd, base);
  await pruneWork(files.directory);
  if (base !== undefined && 'program' in (await findScanner())) {
    return captureByScan(cwd, base, files);
  }
  return { tree: (await captureByGit(cwd, base, files)).tree, by: 'git' };
}

/** Per working tree, the end of the default capture at work in this process, and the one that waits for it. */
const atWork = new Map<string, Promise<void>>();
const waiting = new Map<string, ReturnType<typeof captureDefault>>();

/**
 * {@link captureDefault}, one at a time: two at once would each replace the
 * record the other goes by. A capture asked for while another one waits to
 * start is that one.
 */
function captureInTurn(cwd: string): ReturnType<typeof captureDefault> {
  const next = waiting.get(cwd);
  if (next !== undefined) return next;
  const turn = (atWork.get(cwd) ?? Promise.resolve()).then(() => {
    waiting.delete(cwd);
    return captureDefault(cwd);
  });
  waiting.set(cwd, turn);
  const ended = turn
    .then(
      () => undefined,
      () => undefined
    )
    .then(() => {
      if (atWork.get(cwd) === ended) atWork.delete(cwd);
    });
  atWork.set(cwd, ended);
  return turn;
}

/** How often {@link auditCapture} compares before it says that the tree does not hold still. */
const AUDIT_ROUNDS = 4;

/**
 * Has git look at every file once and compares its tree with the scanner's.
 * What rests on captures may move a ref, so a scanner that misses a change
 * must not go unnoticed. Does nothing when the default capture is git's own.
 *
 * The two looks are at one state of the tree or prove nothing: a difference
 * counts when a second pair of looks finds the same one.
 *
 * @param cwd - The repository
 * @throws `engine-scan-differs` (exit code 14) when the scanner misses a
 *   change; its record is removed, so git looks for the next capture.
 *   `engine-not-still` (exit code 14) when the tree changes all the time
 */
export async function auditCapture(cwd: string): Promise<void> {
  let last = '';
  for (let round = 0; round < AUDIT_ROUNDS; round += 1) {
    const { tree, by } = await captureInTurn(cwd);
    if (by === 'git') return;
    const base = await resolveRevision(cwd, 'HEAD', 'tree');
    const files = await captureFiles(cwd, base);
    let actual: string;
    try {
      await duplicate(files.index, files.work);
      actual = await refreshCaptureIndex(cwd, base, files.work);
    } finally {
      await remove(files.work);
      await remove(`${files.work}.lock`);
    }
    if (actual === tree) return;
    if (last === `${tree} ${actual}`) {
      await remove(files.record);
      const missed = await changedPaths(cwd, tree, actual);
      const shown = missed.slice(0, 5).join(', ');
      throw new FireForgeError(
        'engine-scan-differs',
        `The engine scanner missed ${missed.length} change(s) in ${cwd} that git finds: ${shown}${missed.length > 5 ? ', ...' : ''}`,
        {
          exitCode: ExitCode.INCONCLUSIVE,
          hint: 'Nothing that rests on its scans can be trusted. Its record is removed: run the command again, and git looks at every file.',
        }
      );
    }
    last = `${tree} ${actual}`;
  }
  throw new FireForgeError(
    'engine-not-still',
    `${cwd} changed during each of ${AUDIT_ROUNDS} looks at it.`,
    {
      exitCode: ExitCode.INCONCLUSIVE,
      hint: 'Stop what writes into the engine, and run the command again.',
    }
  );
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
  return (await captureInTurn(cwd)).tree;
}
