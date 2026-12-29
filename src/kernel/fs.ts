// SPDX-License-Identifier: EUPL-1.2
/**
 * The file primitives the rest of the tree uses instead of `node:fs`. Writes
 * replace their target atomically (temp file in the same directory, then
 * rename), so a reader never sees a half-written file and a write never goes
 * through a symlink or truncates a shared hard link.
 */
import { constants as fsConstants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import {
  appendFile,
  chmod,
  copyFile as copyFileRaw,
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  utimes,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { errnoCode, ExitCode, FireForgeError, toError } from './errors.js';
import { randomId } from './hash.js';
import { info, verbose, warn } from './log.js';
import { isProcessAlive } from './process/identity.js';
import { run } from './process/spawn.js';
import { tailLines } from './text.js';
import { mapLimit, sleep } from './time.js';

/** What a path is, without following a final symlink. */
export type PathKind = 'file' | 'directory' | 'symlink' | 'other';

/** The facts about a path that callers branch on. */
export interface PathInfo {
  kind: PathKind;
  size: number;
  /** Permission bits only (`0o755`). */
  mode: number;
  mtimeMs: number;
  /** When the inode last changed: a write, a rename onto it, a mode change. */
  ctimeMs: number;
  /** The inode number; a file replaced by another has a different one. */
  ino: number;
}

/** One directory entry. */
export interface DirEntry {
  name: string;
  kind: PathKind;
}

const ABSENT = new Set(['ENOENT', 'ENOTDIR']);

function kindOf(entry: {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}): PathKind {
  if (entry.isSymbolicLink()) return 'symlink';
  if (entry.isFile()) return 'file';
  return entry.isDirectory() ? 'directory' : 'other';
}

/**
 * Describes a path, or returns undefined when nothing is there. A symlink is
 * reported as a symlink, never followed.
 */
export async function pathInfo(path: string): Promise<PathInfo | undefined> {
  try {
    const stat = await lstat(path);
    return {
      kind: kindOf(stat),
      size: stat.size,
      mode: stat.mode & 0o7777,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino,
    };
  } catch (error: unknown) {
    if (ABSENT.has(errnoCode(error) ?? '')) return undefined;
    throw error;
  }
}

/**
 * Whether something exists at `path` (a dangling symlink counts). Any failure
 * other than absence is thrown, so a permission problem never reads as "no".
 */
export async function exists(path: string): Promise<boolean> {
  return (await pathInfo(path)) !== undefined;
}

/** Reads a file as UTF-8. */
export function readText(path: string): Promise<string> {
  return readFile(path, 'utf8');
}

/** Reads a file's bytes. */
export function readBytes(path: string): Promise<Buffer> {
  return readFile(path);
}

async function absentAsUndefined<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error: unknown) {
    if (ABSENT.has(errnoCode(error) ?? '')) return undefined;
    throw error;
  }
}

/** Reads a file as UTF-8, or returns undefined when it does not exist. */
export function readTextIfExists(path: string): Promise<string | undefined> {
  return absentAsUndefined(readFile(path, 'utf8'));
}

/** Reads a file's bytes, or returns undefined when it does not exist. */
export function readBytesIfExists(path: string): Promise<Buffer | undefined> {
  return absentAsUndefined(readFile(path));
}

/** Creates a directory and its parents. */
export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

const RETRIABLE = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM', 'EACCES']);

async function withRetries<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error: unknown) {
      if (attempt >= 5 || !RETRIABLE.has(errnoCode(error) ?? '')) throw error;
      await sleep(40 * attempt);
    }
  }
}

/** Removes a file or a whole directory tree. Absence is not an error. */
export async function remove(path: string): Promise<void> {
  await withRetries(() => rm(path, { recursive: true, force: true }));
}

/**
 * Removes a directory that holds nothing. One that holds something, or is
 * not there, is left as it is.
 */
export async function removeIfEmpty(path: string): Promise<void> {
  try {
    await rmdir(path);
  } catch (error: unknown) {
    if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(errnoCode(error) ?? '')) throw error;
  }
}

/**
 * Renames a path, retrying the transient sharing violations some platforms
 * report while another process briefly holds the target.
 *
 * @param from - The existing path
 * @param to - The new path, replaced if it exists
 */
export async function move(from: string, to: string): Promise<void> {
  await withRetries(() => rename(from, to));
}

const TEMP_MARKER = '.fireforge-tmp-';

/**
 * Matches the temp files atomic writes create, anywhere in a forward-slash
 * path, so a listing can leave out a write that is mid-flight.
 */
export const TEMP_PATH_PATTERN = /(^|\/)\.[^/]+\.fireforge-tmp-(\d+)-[0-9a-f-]{36}$/i;

/**
 * A unique sibling path for staging a replacement of `target`. The same
 * directory keeps the final rename atomic.
 */
export function tempPathFor(target: string): string {
  return join(dirname(target), `.${basename(target)}${TEMP_MARKER}${process.pid}-${randomId()}`);
}

/**
 * The name of the file a temp file was to replace, or undefined for a name
 * that is no temp file's.
 *
 * @param name - A name in a directory
 */
export function tempTargetOf(name: string): string | undefined {
  return TEMP_PATH_PATTERN.test(name) ? name.slice(1, name.lastIndexOf(TEMP_MARKER)) : undefined;
}

/**
 * Removes what {@link tempPathFor} named in a directory for a process that
 * has ended: a replacement it was staging, or what it had moved out of sight
 * to delete. Best effort: what cannot be removed stays for the next call.
 */
export async function removeAbandoned(dir: string): Promise<void> {
  for (const { name } of await listDir(dir)) {
    const pid = Number(TEMP_PATH_PATTERN.exec(name)?.[2] ?? process.pid);
    if (isProcessAlive(pid)) continue;
    const left = join(dir, name);
    info(`Removing ${left}, which a killed command left behind.`);
    await remove(left).catch((error: unknown) => {
      verbose(`${left} stays: ${toError(error).message}`);
    });
  }
}

/**
 * Puts a staged directory in place of `target`. The previous one is moved
 * aside next to it first and removed only after the new one is in place; if
 * the new one cannot be moved in, the previous one is put back.
 *
 * @param staging - The finished replacement, on the same filesystem as `target`
 * @param target - The directory to replace
 */
export async function replaceDirectory(staging: string, target: string): Promise<void> {
  if (!(await exists(target))) {
    await move(staging, target);
    return;
  }
  const aside = tempPathFor(target);
  await move(target, aside);
  try {
    await move(staging, target);
  } catch (error: unknown) {
    await move(aside, target).catch(() => {
      warn(`The previous ${target} was left at ${aside}.`);
    });
    throw error;
  }
  await remove(aside).catch(() => {
    warn(`The previous ${target} could not be removed from ${aside}.`);
  });
}

/**
 * Creates a fresh temporary directory.
 *
 * @param prefix - Name prefix
 * @param parent - Where to create it; the system temp directory by default
 */
export async function makeTempDir(prefix: string, parent: string = tmpdir()): Promise<string> {
  await ensureDir(parent);
  return mkdtemp(join(parent, prefix));
}

async function syncDirectory(path: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, 'r');
    await handle.sync();
  } catch {
    // Not every filesystem can open or sync a directory. The write stands.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Flushes asked for at once: as many as Node hands to the system side by side. */
const FLUSH_CONCURRENCY = 4;

/**
 * Flushes paths to stable storage: each existing file's content, and each
 * directory's entries (so a rename or removal inside it survives a power
 * loss). Absent paths are skipped. A file that cannot be flushed is an error;
 * a directory the filesystem cannot sync is not.
 */
export async function syncToDisk(
  files: Iterable<string>,
  directories: Iterable<string>
): Promise<void> {
  await mapLimit([...new Set(files)], FLUSH_CONCURRENCY, async (path) => {
    if ((await pathInfo(path))?.kind !== 'file') return;
    // Windows flushes only through a handle that may write.
    const handle = await open(path, process.platform === 'win32' ? 'r+' : 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  });
  await mapLimit([...new Set(directories)], FLUSH_CONCURRENCY, syncDirectory);
}

/** How {@link writeFile} publishes its content. */
export interface WriteOptions {
  /** Permission bits. Default: the replaced file's, or the process default for a new file. */
  mode?: number;
  /**
   * Flush to stable storage before the rename (default true). Pass false for
   * bulk output that can be regenerated, where a sync per file only costs time.
   */
  durable?: boolean;
}

/** The permission bits of a write to `target`: the ones asked for, or those of the file it replaces. */
async function modeFor(target: string, asked: number | undefined): Promise<number | undefined> {
  if (asked !== undefined) return asked;
  const replaced = await pathInfo(target);
  // A symlink's own bits say nothing about a file.
  return replaced?.kind === 'file' ? replaced.mode : undefined;
}

async function publish(
  target: string,
  fill: (temp: string) => Promise<void>,
  options: WriteOptions
): Promise<void> {
  await ensureDir(dirname(target));
  const mode = await modeFor(target, options.mode);
  const temp = tempPathFor(target);
  try {
    await fill(temp);
    if (mode !== undefined) await chmod(temp, mode);
    await move(temp, target);
  } catch (error: unknown) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  if (options.durable !== false) await syncDirectory(dirname(target));
}

/**
 * Writes a file atomically, creating its parent directories.
 *
 * @param path - The file
 * @param content - Text (as UTF-8) or bytes
 * @param options - See {@link WriteOptions}
 */
export async function writeFile(
  path: string,
  content: string | Uint8Array,
  options: WriteOptions = {}
): Promise<void> {
  await publish(
    path,
    async (temp) => {
      const handle = await open(temp, 'wx');
      try {
        await handle.writeFile(content);
        if (options.durable !== false) await handle.sync();
      } finally {
        await handle.close();
      }
    },
    options
  );
}

/** One file of {@link writeFiles}. */
export interface FileWrite {
  path: string;
  /** Text (as UTF-8) or bytes. */
  content: string | Uint8Array;
  /** Permission bits, as for {@link writeFile}. */
  mode?: number;
}

/**
 * Writes several files, each replaced atomically, with their content on
 * stable storage before the first of them is replaced. A file costs a flush
 * of its own once it has been renamed, and next to none before that when
 * others are flushed with it, so all are staged and flushed and then renamed.
 * The caller flushes the directories ({@link syncToDisk}).
 */
export async function writeFiles(files: readonly FileWrite[]): Promise<void> {
  const staged: { temp: string; path: string }[] = [];
  try {
    for (const { path, content, mode } of files) {
      await ensureDir(dirname(path));
      const bits = await modeFor(path, mode);
      const temp = tempPathFor(path);
      staged.push({ temp, path });
      const handle = await open(temp, 'wx');
      try {
        await handle.writeFile(content);
        if (bits !== undefined) await handle.chmod(bits);
      } finally {
        await handle.close();
      }
    }
    await syncToDisk(
      staged.map(({ temp }) => temp),
      []
    );
    for (const { temp, path } of staged) await move(temp, path);
  } catch (error: unknown) {
    for (const { temp } of staged) await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Writes a file only when its content would change, so an unchanged output
 * keeps its mtime and triggers no rebuild.
 *
 * @param path - The file
 * @param content - Text (as UTF-8) or bytes
 * @param options - See {@link WriteOptions}
 * @returns Whether the file was written
 */
export async function writeFileIfChanged(
  path: string,
  content: string | Uint8Array,
  options: WriteOptions = {}
): Promise<boolean> {
  const current = await readBytesIfExists(path);
  if (current?.equals(typeof content === 'string' ? Buffer.from(content) : content) === true) {
    return false;
  }
  await writeFile(path, content, options);
  return true;
}

/**
 * Writes every byte of `chunk` at the handle's current position. A single
 * `write` may take fewer bytes than it is given, so this repeats for the
 * remainder.
 *
 * @returns The number of bytes written, which is the chunk's length
 */
export async function writeAll(
  handle: Pick<FileHandle, 'write'>,
  chunk: Uint8Array
): Promise<number> {
  let written = 0;
  while (written < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, written, chunk.byteLength - written);
    if (bytesWritten <= 0) {
      throw new FireForgeError('write-stalled', 'The file system accepted no more bytes.');
    }
    written += bytesWritten;
  }
  return written;
}

/**
 * Writes a stream of chunks to a file that may stay incomplete: what was
 * written before the stream failed stays, flushed, so a later call can
 * continue it. The caller owns the file and decides when it is whole.
 *
 * @param path - The file
 * @param chunks - The content
 * @param options - `restart` empties the file first; otherwise the chunks are appended
 * @returns The number of bytes written by this call
 */
export async function appendFileFromStream(
  path: string,
  chunks: AsyncIterable<Uint8Array>,
  options: { restart: boolean }
): Promise<number> {
  await ensureDir(dirname(path));
  const handle = await open(path, options.restart ? 'w' : 'a');
  let bytes = 0;
  try {
    for await (const chunk of chunks) {
      bytes += await writeAll(handle, chunk);
    }
  } finally {
    await handle.sync().catch(() => undefined);
    await handle.close();
  }
  return bytes;
}

/** Appends text to a file, creating it and its parent directories. */
export async function appendText(path: string, text: string): Promise<void> {
  await ensureDir(dirname(path));
  await appendFile(path, text, 'utf8');
}

/** Creates a symbolic link at `path` pointing to `target`, ensuring parent directories exist. */
export async function createSymlink(target: string, path: string): Promise<void> {
  await ensureDir(dirname(path));
  await symlink(target, path);
}

/** Sets a path's permission bits. */
export async function setMode(path: string, mode: number): Promise<void> {
  await chmod(path, mode);
}

/**
 * Copies one file atomically, as a copy-on-write clone where the filesystem
 * offers one.
 *
 * @param source - The file to copy
 * @param target - Where the copy goes
 * @param options - `mode` sets the copy's permission bits (default: the source's)
 */
export async function copyFile(
  source: string,
  target: string,
  options: { mode?: number } = {}
): Promise<void> {
  const mode = options.mode ?? (await stat(source)).mode & 0o7777;
  await publish(target, (temp) => copyFileRaw(source, temp, fsConstants.COPYFILE_FICLONE), {
    mode,
    durable: false,
  });
}

/**
 * Makes `target` a second name for the content of `source` that keeps its
 * modification time: a hard link, or where the filesystem has none a copy
 * whose time is set to just before the source's. Writing a replacement of
 * either name (a temp file renamed over it) leaves the other as it was.
 * A file that records timestamps of other files (a git index) keeps meaning
 * what it meant: a copy stamped later than the files it describes would make
 * a change made after it was written look older than it.
 *
 * @param source - The file; absent is an error (`ENOENT`)
 * @param target - The new name; must not exist
 */
export async function duplicate(source: string, target: string): Promise<void> {
  try {
    await link(source, target);
    return;
  } catch (error: unknown) {
    if (ABSENT.has(errnoCode(error) ?? '')) throw error;
  }
  const info = await lstat(source);
  await copyFileRaw(source, target, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
  // Earlier than the source, never later: an entry looks racy, not clean, then.
  const mtime = (Math.floor(info.mtimeMs) - 1) / 1000;
  await utimes(target, mtime, mtime);
}

/** Updates an existing file's access and modification timestamps to `at` (default now). */
export async function touchFile(path: string, at: Date = new Date()): Promise<void> {
  await utimes(path, at, at);
}

/** The target of a symlink, exactly as stored (it may be relative). */
export function readLink(path: string): Promise<string> {
  return readlink(path);
}

/**
 * Creates a symlink, replacing whatever file or link is at `path` atomically.
 *
 * @param path - Where the link goes
 * @param target - What it points at, stored as given
 */
export async function writeLink(path: string, target: string): Promise<void> {
  await ensureDir(dirname(path));
  const temp = tempPathFor(path);
  try {
    await symlink(target, temp);
    await move(temp, path);
  } catch (error: unknown) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Lists a directory, sorted by name. A missing directory lists as empty. */
export async function listDir(path: string): Promise<DirEntry[]> {
  const entries = await absentAsUndefined(readdir(path, { withFileTypes: true }));
  return (entries ?? [])
    .map((entry) => ({ name: entry.name, kind: kindOf(entry) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Lists every file under a directory as sorted forward-slash relative paths.
 * Symlinks are listed, never followed, so the walk cannot leave the tree.
 *
 * @param root - The directory; a missing one lists as empty
 * @param skip - Returns true for a relative path (file or directory) to leave out
 */
export async function walkFiles(
  root: string,
  skip: (relativePath: string, kind: PathKind) => boolean = () => false
): Promise<string[]> {
  const found: string[] = [];
  const visit = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of await listDir(directory)) {
      const path = `${prefix}${entry.name}`;
      if (skip(path, entry.kind)) continue;
      if (entry.kind === 'directory') await visit(join(directory, entry.name), `${path}/`);
      else found.push(path);
    }
  };
  await visit(root, '');
  return found;
}

/**
 * Clones a file or directory tree with the filesystem's copy-on-write support
 * (APFS clones, reflinks), so a multi-gigabyte tree costs neither time nor
 * space until it diverges. Symlinks and permissions are preserved.
 *
 * @param source - What to clone
 * @param target - Where the clone goes; must not exist
 * @param options - `allowCopy` falls back to a full physical copy where the
 *   filesystem cannot clone. Without it that case is refused.
 * @returns How the tree was produced
 */
export async function cloneTree(
  source: string,
  target: string,
  options: { allowCopy?: boolean } = {}
): Promise<'clone' | 'copy'> {
  if (await exists(target)) {
    throw new FireForgeError('clone-target-exists', `Cannot clone onto existing path ${target}`);
  }
  const parent = dirname(target);
  await ensureDir(parent);
  const cloneArgs =
    process.platform === 'darwin'
      ? ['-c', '-R', '-p']
      : process.platform === 'linux'
        ? ['--reflink=always', '-a']
        : undefined;
  let refusal = 'this platform has no copy-on-write clone';
  if (process.platform === 'darwin' && !(await clonesOnto(source, parent))) {
    refusal = `${parent} is on another disk, or on one without clones`;
  } else if (cloneArgs !== undefined) {
    const cloned = await run('cp', [...cloneArgs, source, target]);
    if (cloned.exitCode === 0) return 'clone';
    refusal = tailLines(cloned.stderr, 1)[0] ?? `cp exited ${cloned.exitCode}`;
    await remove(target);
  }
  if (options.allowCopy !== true) {
    throw new FireForgeError(
      'clone-unsupported',
      `Cannot clone ${source} copy-on-write: ${refusal}`,
      { hint: 'Use a filesystem with clone support (APFS, Btrfs, XFS), or allow a full copy.' }
    );
  }
  // Windows has no `cp`. Elsewhere `cp` is kept: it carries ownership, times
  // and special files the way a clone would.
  const failure =
    process.platform === 'win32'
      ? await cp(source, target, {
          recursive: true,
          preserveTimestamps: true,
          verbatimSymlinks: true,
          errorOnExist: true,
          force: false,
        }).then(
          () => undefined,
          (error: unknown) => toError(error).message
        )
      : await run('cp', [
          ...(process.platform === 'darwin' ? ['-R', '-p'] : ['-a']),
          source,
          target,
        ]).then((copied) => (copied.exitCode === 0 ? undefined : copied.stderr.trim()));
  if (failure !== undefined) {
    await remove(target);
    throw new FireForgeError('copy-failed', `Copying ${source} failed: ${failure}`);
  }
  return 'copy';
}

/**
 * Whether a macOS directory lies on APFS, the one filesystem there that
 * clones. The system is asked for the name: the number `statfs` gives a
 * filesystem is dealt out when it is registered and differs between machines,
 * Node cannot make a clone or fail there, and `cp -c` copies without a word
 * where it cannot clone.
 */
async function onApfs(directory: string): Promise<boolean> {
  const listed = await run('df', ['-P', directory]);
  const [device] = listed.stdout.trim().split('\n').at(-1)?.split(' ') ?? [];
  if (listed.exitCode !== 0 || device === undefined || device === '') return false;
  const mounts = await run('mount', ['-t', 'apfs']);
  return mounts.stdout.split('\n').some((line) => line.startsWith(`${device} on `));
}

/** What {@link onApfs} said of each device: cloning a workspace asks once per entry. */
const cloningDevices = new Map<number, boolean>();

/**
 * Whether macOS can clone `source` into `directory`: `cp -c` would copy
 * without a word. A link counts as itself, wherever it leads.
 */
async function clonesOnto(source: string, directory: string): Promise<boolean> {
  const { dev } = await stat(directory);
  if ((await lstat(source)).dev !== dev) return false;
  const known = cloningDevices.get(dev) ?? (await onApfs(directory));
  cloningDevices.set(dev, known);
  return known;
}

/**
 * Whether the filesystem holding a directory makes copy-on-write clones, so
 * {@link cloneTree} there costs no space. macOS says so by the filesystem's
 * name; Linux by cloning a probe file. Other platforms do not.
 *
 * @param directory - An existing directory on the filesystem
 */
export async function supportsClone(directory: string): Promise<boolean> {
  try {
    if (process.platform === 'darwin') return await onApfs(directory);
    if (process.platform !== 'linux') return false;
  } catch {
    return false;
  }
  const probe = tempPathFor(join(directory, 'clone-probe'));
  try {
    await writeFile(probe, 'probe', { durable: false });
    await copyFileRaw(probe, `${probe}.clone`, fsConstants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch {
    return false;
  } finally {
    await remove(probe).catch(() => undefined);
    await remove(`${probe}.clone`).catch(() => undefined);
  }
}

/**
 * Whether two existing paths lie on one volume: a copy-on-write clone shares
 * blocks, so it can only be made beside its source. A path that cannot be
 * read is on no volume.
 *
 * @param a - An existing path
 * @param b - Another existing path
 */
export async function sameVolume(a: string, b: string): Promise<boolean> {
  try {
    return (await stat(a)).dev === (await stat(b)).dev;
  } catch {
    return false;
  }
}

/**
 * Resolves every symlink in a path.
 *
 * @param path - An existing path
 */
export function realPath(path: string): Promise<string> {
  return realpath(path);
}

/** {@link realPath}, or the path as given when it cannot be resolved. */
export function realPathIfExists(path: string): Promise<string> {
  return realpath(path).catch(() => path);
}

/** A path as given, and as the file system has it when that differs: a command line may name either. */
export async function pathSpellings(path: string): Promise<string[]> {
  return [...new Set([path, await realPathIfExists(path)])];
}

/** Converts a platform path to forward slashes. */
export function toPosixPath(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/');
}

/**
 * Whether `candidate` (absolute, or relative to `root`) lies at or under
 * `root`. Lexical: it resolves `..` but reads nothing from disk.
 */
export function isInside(root: string, candidate: string): boolean {
  if (candidate.includes('\0')) return false;
  const base = resolve(root);
  const offset = relative(base, resolve(base, candidate));
  return (
    offset === '' || (offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset))
  );
}

function escapeError(root: string, candidate: string, why: string): FireForgeError {
  return new FireForgeError('path-escape', `Path "${candidate}" ${why} ${root}`, {
    exitCode: ExitCode.INVALID_ARGUMENT,
  });
}

/**
 * Resolves `candidate` against `root`, refusing a path that leaves it.
 * Lexical only; use {@link resolveContained} before writing through a path
 * that came from outside.
 *
 * @param root - The containing directory
 * @param candidate - Absolute, or relative to `root`
 * @returns The absolute path
 */
export function resolveInside(root: string, candidate: string): string {
  if (!isInside(root, candidate)) throw escapeError(root, candidate, 'is outside');
  return resolve(root, candidate);
}

/**
 * {@link resolveInside}, and additionally refuses a path any existing
 * component of which, below `root`, is a symlink. A link could point outside
 * the root or alias another path inside it, and either makes a write land
 * somewhere other than the path names.
 *
 * @param root - The containing directory
 * @param candidate - Absolute, or relative to `root`
 * @returns The absolute path, which need not exist
 */
export async function resolveContained(root: string, candidate: string): Promise<string> {
  const target = resolveInside(root, candidate);
  let current = resolve(root);
  for (const segment of relative(current, target).split(sep).filter(Boolean)) {
    current = join(current, segment);
    const info = await pathInfo(current);
    if (info === undefined) break;
    if (info.kind === 'symlink') throw escapeError(root, candidate, 'passes through a symlink in');
  }
  return target;
}
