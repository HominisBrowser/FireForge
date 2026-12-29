// SPDX-License-Identifier: EUPL-1.2
/**
 * Transactions over files: change several paths and end with all of the old state or all of the
 * new.
 *
 * The journal records what was at each path, with copies of the files in `<journal>.d`, and reaches
 * stable storage before the path is touched. Deleting the journal is the commit. An error or a
 * signal puts the old state back; after a crash the next transaction on the same journal path, or
 * {@link recoverJournal}, does.
 *
 * Recovery refuses to overwrite a file edited after the crash. The one exception is a crash inside
 * a `change`, whose result is not known yet: its before-image is restored whatever the file holds.
 * Paths are absolute. One journal path serves one transaction at a time, and the caller holds the
 * lock that makes that true.
 */
import { constants as fsConstants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { chmod, copyFile as copyFileRaw, mkdir, open, readlink, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';

import { FireForgeError, invariant, toError } from './errors.js';
import {
  copyFile,
  type FileWrite,
  listDir,
  pathInfo,
  readTextIfExists,
  remove,
  removeIfEmpty,
  syncToDisk,
  tempTargetOf,
  walkFiles,
  writeFiles,
  writeLink,
} from './fs.js';
import { hash, hashFile } from './hash.js';
import { parseJson } from './json.js';
import { verbose, warn } from './log.js';
import { ownIdentity, processHasExited } from './process/identity.js';
import { type Infer, s } from './schema.js';
import { interruptedError, isShuttingDown, onShutdown } from './signals.js';

/** What a transaction body may do. Every method takes absolute paths. */
export interface Transaction {
  /**
   * Replaces (or creates) a file, atomically, creating parent directories.
   *
   * @param path - The file
   * @param content - Text (as UTF-8) or bytes
   * @param options - `mode` sets the permission bits; default keeps the replaced file's
   */
  write(path: string, content: string | Uint8Array, options?: { mode?: number }): Promise<void>;
  /**
   * As {@link write} for several files, recorded together: every before-image
   * and every expected content reach stable storage in one go, before the
   * first file is touched, so the files share the flushes that each of them
   * written alone has to itself.
   */
  writeFiles(files: readonly FileWrite[]): Promise<void>;
  /** Removes a file, symlink or whole directory tree. Absence is not an error. */
  remove(path: string): Promise<void>;
  /**
   * Runs `mutate`, which may change exactly `paths` by any means: its own
   * writes, or a program it runs. Each path may be a file, a symlink, a
   * directory tree, or absent. A listed directory is saved whole, so list
   * the paths that change, not a large tree around them. A file `mutate`
   * adds inside a listed directory is not removed by a rollback unless it is
   * listed too.
   *
   * What a path holds afterwards is recorded only once `mutate` has returned.
   * A crash before that is recovered by restoring the before-images, so an
   * edit made to such a path between the crash and the recovery is lost. A
   * listed directory is never compared at all.
   */
  change(paths: readonly string[], mutate: () => Promise<void>): Promise<void>;
}

/**
 * Removes, inside a transaction, the directories that removals left empty, up to `root`.
 *
 * @param tx - The transaction that made the removals
 * @param root - The directory that stays, whatever it holds
 * @param removed - What was removed, relative to `root`
 */
export async function removeEmptied(
  tx: Transaction,
  root: string,
  removed: readonly string[]
): Promise<void> {
  const gone = new Set<string>();
  for (const path of removed) {
    for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) {
      if (gone.has(parent)) continue;
      if ((await listDir(join(root, parent))).length > 0) break;
      await tx.remove(join(root, parent));
      gone.add(parent);
    }
  }
}

/**
 * What was at a path: nothing (null), a file (its bytes in the copy named
 * `copy` in the journal's directory), a symlink, or a directory.
 */
const Image = s.union(
  s.literal(null),
  s.object({ kind: s.literal('file'), copy: s.string(), mode: s.int(), hash: s.string() }),
  s.object({ kind: s.literal('symlink'), target: s.string() }),
  s.object({ kind: s.literal('directory'), mode: s.int() })
);
type Image = Infer<typeof Image>;

/**
 * One note of the journal. `save` is a before-image. `mkdir` is a directory the
 * transaction created on the way to a path, removed on undo if empty.
 * `expect` is what stands at a path once its change is complete (see
 * {@link identityOf}), which lets recovery notice a later edit. `unsettled`
 * voids the `expect` of a path while an external mutation is changing it.
 */
const Entry = s.union(
  s.object({ op: s.literal('save'), path: s.string(), before: Image }),
  s.object({ op: s.literal('mkdir'), path: s.string() }),
  s.object({
    op: s.literal('expect'),
    path: s.string(),
    hash: s.union(s.string(), s.literal(null)),
  }),
  s.object({ op: s.literal('unsettled'), path: s.string() })
);
type Entry = Infer<typeof Entry>;

/**
 * One journal line: all notes of one step, so that a line the crash cut off
 * leaves none of them. A step whose notes have a line each is read as well.
 */
const Line = s.union(s.array(Entry), Entry);

/** The first journal line: who is making the change. */
const Header = s.object({
  journal: s.literal(1),
  label: s.string(),
  pid: s.int(),
  start: s.string().optional(),
  startedAt: s.string(),
});
type Header = Infer<typeof Header>;

/**
 * Bound on the interrupt pipeline's undo. Generous on purpose: an undo cut
 * short leaves the journal for the next run, and the pipeline then keeps
 * every lock until the process is gone.
 */
const ROLLBACK_TIMEOUT_MS = 120_000;

/** The directory holding a journal's file copies. */
function copiesOf(journalPath: string): string {
  return `${journalPath}.d`;
}

/** Files and directories a transaction or an undo wrote, to flush before the journal goes. */
class Touched {
  readonly files = new Set<string>();
  readonly directories = new Set<string>();

  add(path: string): void {
    this.files.add(path);
    this.directories.add(dirname(path));
  }

  async addTree(path: string): Promise<void> {
    this.add(path);
    if ((await pathInfo(path))?.kind !== 'directory') return;
    this.directories.add(path);
    for (const file of await walkFiles(path)) this.add(join(path, file));
  }

  flush(): Promise<void> {
    return syncToDisk(this.files, this.directories);
  }
}

/**
 * What tells one image from another: a file's hash, a link's target, null
 * for nothing. A directory is told by its kind alone.
 */
function identityOfImage(image: Image): string | null {
  if (image?.kind === 'file') return image.hash;
  return image?.kind === 'symlink' ? `symlink:${image.target}` : (image?.kind ?? null);
}

/** What stands at a path now, as {@link identityOfImage} tells it of an image. */
async function identityOf(path: string): Promise<string | null> {
  const kind = (await pathInfo(path))?.kind;
  if (kind === 'file') return hashFile(path);
  return kind === 'symlink' ? `symlink:${await readlink(path)}` : (kind ?? null);
}

/** The before-image of a path, and of everything under it when it is a directory. */
async function capture(
  path: string,
  into: Entry[],
  copy: (file: string) => Promise<{ copy: string; hash: string }>
): Promise<void> {
  const found = await pathInfo(path);
  if (found === undefined) {
    into.push({ op: 'save', path, before: null });
  } else if (found.kind === 'symlink') {
    into.push({ op: 'save', path, before: { kind: 'symlink', target: await readlink(path) } });
  } else if (found.kind === 'directory') {
    into.push({ op: 'save', path, before: { kind: 'directory', mode: found.mode } });
    for (const entry of await listDir(path)) await capture(join(path, entry.name), into, copy);
  } else {
    if (found.kind !== 'file') {
      throw new FireForgeError('journal-unsupported', `${path} is not a file`);
    }
    into.push({
      op: 'save',
      path,
      before: { kind: 'file', mode: found.mode, ...(await copy(path)) },
    });
  }
}

/**
 * Removes whatever non-directory now stands where the transaction had a
 * directory above `path`, outermost first, so nothing is restored through a
 * symlink. Only ancestors the journal recorded are examined: anything above
 * them was never the transaction's to change.
 */
async function clearTheWay(path: string, recorded: ReadonlySet<string>): Promise<void> {
  const ancestors: string[] = [];
  for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
    if (recorded.has(parent)) ancestors.unshift(parent);
  }
  for (const ancestor of ancestors) {
    const kind = (await pathInfo(ancestor))?.kind;
    if (kind !== undefined && kind !== 'directory') await rm(ancestor, { force: true });
  }
}

async function restore(
  entry: Entry,
  context: { copies: string; recorded: ReadonlySet<string>; touched: Touched }
): Promise<void> {
  if (entry.op === 'expect' || entry.op === 'unsettled') return;
  if (entry.op === 'mkdir') {
    await removeIfEmpty(entry.path);
    context.touched.directories.add(dirname(entry.path));
    return;
  }
  const { path, before } = entry;
  await clearTheWay(path, context.recorded);
  context.touched.add(path);
  if (before === null) {
    await remove(path);
    return;
  }
  const now = await pathInfo(path);
  if (now !== undefined && (now.kind === 'directory') !== (before.kind === 'directory')) {
    await remove(path);
  }
  if (before.kind === 'directory') {
    await mkdir(path, { recursive: true });
    await chmod(path, before.mode);
    context.touched.directories.add(path);
  } else if (before.kind === 'symlink') {
    await writeLink(path, before.target);
  } else {
    await copyFile(join(context.copies, before.copy), path, { mode: before.mode });
  }
}

/**
 * Puts every before-image back, newest first, and flushes what it wrote.
 * Continues past a failure and reports them all.
 */
async function restoreAll(entries: readonly Entry[], label: string, copies: string): Promise<void> {
  const context = {
    copies,
    recorded: new Set(entries.map((entry) => entry.path)),
    touched: new Touched(),
  };
  const failures: string[] = [];
  for (const entry of [...entries].reverse()) {
    try {
      await restore(entry, context);
    } catch (error: unknown) {
      failures.push(`${entry.path}: ${toError(error).message}`);
    }
  }
  if (failures.length > 0) {
    throw new FireForgeError(
      'rollback-failed',
      `Could not undo ${label}; ${failures.length} path(s) were not restored:\n  ${failures.join('\n  ')}`,
      { hint: 'Run "fireforge doctor --recover" to retry the undo.' }
    );
  }
  await context.touched.flush();
}

/** Deletes a journal (the commit point, or the end of an undo) and then its copies. */
async function discardJournal(journalPath: string): Promise<void> {
  await rm(journalPath, { force: true });
  await syncToDisk([], [dirname(journalPath)]);
  await remove(copiesOf(journalPath));
}

const active = new Set<Journal>();
let hooked = false;

class Journal implements Transaction {
  private readonly entries: Entry[] = [];
  /** Paths whose before-image is recorded. */
  private readonly saved = new Set<string>();
  /** Directories recorded as created, which therefore did not exist before. */
  private readonly created = new Set<string>();
  /** Paths with a recorded expected content. */
  private readonly expected = new Set<string>();
  private readonly touched = new Touched();
  private copies = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private state: 'open' | 'committing' | 'closing' | 'closed' = 'open';
  private undone: Promise<void> | undefined;

  constructor(
    private readonly file: string,
    private readonly label: string,
    private readonly handle: FileHandle
  ) {}

  write(
    path: string,
    content: string | Uint8Array,
    options: { mode?: number } = {}
  ): Promise<void> {
    return this.writeFiles([{ path, content, ...options }]);
  }

  writeFiles(files: readonly FileWrite[]): Promise<void> {
    const results = files.map((file) => ({ path: file.path, result: hash(file.content) }));
    return this.step(results, async () => {
      await writeFiles(files);
      for (const { path } of files) this.touched.directories.add(dirname(path));
    });
  }

  remove(path: string): Promise<void> {
    return this.step([{ path, result: null }], async () => {
      await remove(path);
      this.touched.directories.add(dirname(path));
    });
  }

  change(paths: readonly string[], mutate: () => Promise<void>): Promise<void> {
    const unknown = paths.map((path) => ({ path, result: undefined }));
    return this.step(unknown, async () => {
      await mutate();
      for (const path of paths) await this.touched.addTree(path);
      const outcomes = await this.outcomes(paths);
      if (outcomes.length > 0) await this.record(outcomes);
    });
  }

  isAt(file: string): boolean {
    return this.file === file;
  }

  /** Flushes every change, then deletes the journal: from here the new state is the state. */
  commit(): Promise<void> {
    return this.enqueue(async () => {
      this.state = 'committing';
      try {
        for (const directory of this.created) this.touched.directories.add(dirname(directory));
        await this.touched.flush();
        await rm(this.file, { force: true });
      } catch (error: unknown) {
        this.state = 'open';
        throw error;
      }
      this.state = 'closed';
      active.delete(this);
      await this.handle.close().catch(() => undefined);
      await syncToDisk([], [dirname(this.file)]).catch(() => undefined);
      await remove(copiesOf(this.file)).catch(() => undefined);
    });
  }

  /**
   * Puts the before-images back. An error path and the interrupt path can
   * both get here, so the claim is made synchronously and the second caller
   * joins the first. A transaction that committed, or whose commit is under
   * way and succeeds, is left alone.
   */
  rollback(): Promise<void> {
    this.undone ??= (async (): Promise<void> => {
      if (this.state === 'open') this.state = 'closing';
      await this.tail; // An operation already running finishes before its effect is undone.
      if (this.state === 'closed') return;
      this.state = 'closing';
      try {
        await this.handle.close().catch(() => undefined);
        await restoreAll(this.entries, this.label, copiesOf(this.file));
        await discardJournal(this.file);
        this.state = 'closed';
      } finally {
        active.delete(this);
      }
    })();
    return this.undone;
  }

  /**
   * Operations and the rollback run one at a time, so an undo never
   * interleaves with a write. Once an interrupt has arrived nothing new starts.
   */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.tail.then(() => {
      if (this.state !== 'open' || isShuttingDown()) {
        throw interruptedError(`${this.label} was interrupted and rolled back.`);
      }
      return operation();
    });
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Copies a file's current bytes into the journal's directory: the copy's name and hash. */
  private async copy(path: string): Promise<{ copy: string; hash: string }> {
    const directory = copiesOf(this.file);
    if (this.copies === 0) {
      await mkdir(directory, { recursive: true });
      await syncToDisk([], [dirname(directory)]);
    }
    const name = String(this.copies++);
    const copy = join(directory, name);
    // Written in place: nothing reads a copy before the journal names it, and a renamed file is dearer to flush.
    await copyFileRaw(path, copy, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
    return { copy: name, hash: await hashFile(copy) };
  }

  /**
   * Records what `changes` are about to change, then runs `mutate`. `result`
   * is the content hash a path will have, null when it will be gone, and
   * undefined when only `mutate` decides it.
   */
  private step(
    changes: readonly { path: string; result: string | null | undefined }[],
    mutate: () => Promise<void>
  ): Promise<void> {
    return this.enqueue(async () => {
      const fresh: Entry[] = [];
      const reclaimed: string[] = [];
      for (const { path, result } of changes) {
        invariant(isAbsolute(path), () => `journaled path is absolute (got "${path}")`);
        if (this.created.has(path)) {
          reclaimed.push(path);
          fresh.push({ op: 'save', path, before: null });
        } else if (!this.saved.has(path) && !fresh.some((entry) => entry.path === path)) {
          await this.missingParents(path, fresh);
          await capture(path, fresh, (file) => this.copy(file));
        }
        if (result !== undefined) fresh.push({ op: 'expect', path, hash: result });
        else if (this.expected.has(path)) fresh.push({ op: 'unsettled', path });
        if (typeof result === 'string') continue;
        // What was written under a directory goes, or changes, with it.
        for (const below of this.expected) {
          if (!below.startsWith(path + sep)) continue;
          fresh.push(
            result === null
              ? { op: 'expect', path: below, hash: null }
              : { op: 'unsettled', path: below }
          );
        }
      }
      if (fresh.length > 0) await this.record(fresh);
      for (const path of reclaimed) this.created.delete(path);
      await mutate();
    });
  }

  /** Makes the records (and the copies they name) durable, then adopts them. */
  private async record(fresh: Entry[]): Promise<void> {
    const copies = copiesOf(this.file);
    const named = fresh.flatMap((entry) =>
      entry.op === 'save' && entry.before?.kind === 'file' ? [join(copies, entry.before.copy)] : []
    );
    await syncToDisk(named, named.length > 0 ? [copies] : []);
    await this.handle.appendFile(`${JSON.stringify(fresh)}\n`);
    await this.handle.sync();
    for (const entry of fresh) {
      if (entry.op === 'mkdir') this.created.add(entry.path);
      else if (entry.op === 'save') this.saved.add(entry.path);
      else if (entry.op === 'expect') this.expected.add(entry.path);
      else this.expected.delete(entry.path);
    }
    this.entries.push(...fresh);
  }

  /** What stands at each listed path after an external mutation; directories are left out. */
  private async outcomes(paths: readonly string[]): Promise<Entry[]> {
    const found: Entry[] = [];
    for (const path of new Set(paths)) {
      const held = await identityOf(path);
      if (held !== 'directory') found.push({ op: 'expect', path, hash: held });
    }
    return found;
  }

  /**
   * Records the directories that do not exist yet above `path`, outermost
   * first. One that comes where the transaction removed something is expected there.
   */
  private async missingParents(path: string, into: Entry[]): Promise<void> {
    const missing: string[] = [];
    const known = (parent: string): boolean =>
      this.saved.has(parent) ||
      this.created.has(parent) ||
      into.some((entry) => entry.path === parent);
    let parent = dirname(path);
    for (; !known(parent); parent = dirname(parent)) {
      if ((await pathInfo(parent)) !== undefined || parent === dirname(parent)) break;
      missing.unshift(parent);
    }
    if (this.saved.has(parent) && (await pathInfo(parent)) === undefined) {
      into.push({ op: 'expect', path: parent, hash: 'directory' });
    }
    for (const directory of missing) into.push({ op: 'mkdir', path: directory });
  }
}

/** A journal a previous run left behind. */
export interface PendingJournal {
  /** What the interrupted transaction was doing. */
  label: string;
  pid: number;
  /** Whether the process that wrote it is still running. */
  ownerAlive: boolean;
  /** The paths it had recorded before-images for. */
  paths: string[];
}

interface Parsed {
  header: Header;
  entries: Entry[];
}

/** Reads a journal. A final line without its newline is the write the crash interrupted, made before its change. */
async function parse(journalPath: string): Promise<Parsed | undefined> {
  const text = await readTextIfExists(journalPath);
  if (text === undefined) return undefined;
  const lines = text.split('\n');
  const damaged = (index: number, cause?: unknown): FireForgeError =>
    new FireForgeError('journal-corrupt', `${journalPath} is damaged at line ${index + 1}`, {
      hint: 'Inspect that file and the paths it names, then delete it to continue.',
      cause,
    });
  let header: Header | undefined;
  const entries: Entry[] = [];
  for (const [index, line] of lines.entries()) {
    if (line === '') continue;
    let record: unknown;
    try {
      record = parseJson(line, { source: journalPath });
    } catch (error: unknown) {
      if (index === lines.length - 1) break;
      throw damaged(index, error);
    }
    if (index === 0) {
      const checked = Header.validate(record);
      if (!checked.ok) throw damaged(index);
      header = checked.value;
    } else {
      const checked = Line.validate(record);
      if (!checked.ok) throw damaged(index);
      entries.push(...[checked.value].flat());
    }
  }
  // No header means the crash came before anything was recorded, so nothing changed.
  return {
    header: header ?? { journal: 1, label: 'an unrecorded change', pid: 0, startedAt: '' },
    entries,
  };
}

/** Alive unless provably gone: a reused pid with another start time is gone. */
async function ownerAlive(header: Header): Promise<boolean> {
  return header.pid > 0 && !(await processHasExited({ pid: header.pid, start: header.start }));
}

/**
 * Describes the journal an interrupted transaction left behind, without
 * changing anything.
 *
 * @param journalPath - The journal file
 * @returns The pending journal, or undefined when there is none
 */
export async function inspectJournal(journalPath: string): Promise<PendingJournal | undefined> {
  const parsed = await parse(journalPath);
  if (parsed === undefined) return undefined;
  const { header, entries } = parsed;
  return {
    label: header.label,
    pid: header.pid,
    ownerAlive: await ownerAlive(header),
    paths: entries.flatMap((entry) => (entry.op === 'save' ? [entry.path] : [])),
  };
}

/**
 * Removes the temp files a killed process left beside the paths it was
 * writing. The journal does not name them, and one of them would keep a
 * directory the transaction had created from going again.
 */
async function removeStaged(entries: readonly Entry[]): Promise<void> {
  const saved = new Set(entries.flatMap((entry) => (entry.op === 'save' ? [entry.path] : [])));
  for (const directory of new Set([...saved].map((path) => dirname(path)))) {
    for (const { name } of await listDir(directory)) {
      const target = tempTargetOf(name);
      if (target !== undefined && saved.has(join(directory, target))) {
        await remove(join(directory, name));
      }
    }
  }
}

/**
 * Paths whose content is neither what the transaction found nor anything it
 * wrote. A write is recorded before it is made, so after a crash a path that
 * was written twice may still hold the first of the two. Files that somebody
 * added to a directory it put in the place of something else count too.
 */
async function driftedPaths(entries: readonly Entry[]): Promise<string[]> {
  const before = new Map<string, string | null>();
  const written = new Map<string, (string | null)[]>();
  for (const entry of entries) {
    if (entry.op === 'expect') {
      written.set(entry.path, [...(written.get(entry.path) ?? []), entry.hash]);
    } else if (entry.op === 'unsettled') written.delete(entry.path);
    else if (entry.op === 'save' && !before.has(entry.path)) {
      before.set(entry.path, identityOfImage(entry.before));
    }
  }
  const drifted: string[] = [];
  for (const [path, contents] of written) {
    const current = await identityOf(path);
    if (current === before.get(path)) continue;
    if (!contents.includes(current)) drifted.push(path);
    else if (current === 'directory') {
      // The undo deletes this directory with all that is in it.
      const added = await walkFiles(path, (file) => before.has(join(path, file)));
      drifted.push(...added.map((file) => join(path, file)));
    }
  }
  return drifted;
}

/**
 * Undoes the transaction an earlier process left unfinished, restoring every
 * path it had recorded.
 *
 * A path the transaction wrote itself is checked first: if it now holds
 * neither the old content nor the new, someone edited it after the crash, and
 * recovery refuses rather than overwrite that edit.
 *
 * @param journalPath - The journal file
 * @returns Whether there was a journal to recover
 * @throws `journal-busy` when its writer is still running, `journal-conflict` on an edit
 */
export async function recoverJournal(journalPath: string): Promise<boolean> {
  const parsed = await parse(journalPath);
  if (parsed === undefined) {
    // A commit deletes the journal before its copies; finish that.
    await remove(copiesOf(journalPath));
    return false;
  }
  const { header, entries } = parsed;
  invariant(
    ![...active].some((journal) => journal.isAt(journalPath)),
    () => `one transaction at a time uses ${journalPath}`
  );
  if (header.pid !== process.pid && (await ownerAlive(header))) {
    throw new FireForgeError(
      'journal-busy',
      `PID ${header.pid} is still running ${header.label}; its changes are not complete.`,
      { hint: 'Wait for that command to finish and retry.' }
    );
  }
  await removeStaged(entries);
  const drifted = await driftedPaths(entries);
  if (drifted.length > 0) {
    throw new FireForgeError(
      'journal-conflict',
      `An interrupted run of ${header.label} left changes to undo, but ${drifted.length} of its ` +
        `file(s) were edited since:\n  ${drifted.join('\n  ')}`,
      {
        hint:
          `To keep every file as it is now, delete ${journalPath}. To undo the run instead, ` +
          'save those edits elsewhere, put the listed files back as the run left them, and run ' +
          '"fireforge doctor --recover".',
      }
    );
  }
  await restoreAll(entries, header.label, copiesOf(journalPath));
  await discardJournal(journalPath);
  const restored = entries.filter((entry) => entry.op === 'save').length;
  if (restored > 0) {
    warn(`Undid an interrupted run of ${header.label}: restored ${restored} path(s).`);
  }
  return true;
}

/**
 * Runs `body` as one transaction.
 *
 * @param journalPath - Where the undo journal lives while the transaction
 *   runs: an absolute path in state the project owns, not inside any
 *   directory the body changes
 * @param label - What is being done, for messages: "the patch queue update"
 * @param body - Makes its changes through the {@link Transaction} it is given
 * @returns What `body` returned, once its changes are committed
 */
export function transaction<T>(
  journalPath: string,
  label: string,
  body: (tx: Transaction) => Promise<T>
): Promise<T> {
  return journaled(journalPath, label, body, true);
}

/**
 * Runs `body` as one transaction whose changes are undone however it ends:
 * on success as on a failure or an interrupt, every path it changed gets its
 * bytes, mode, link and absence back, and directories it created go again.
 *
 * @param journalPath - As for {@link transaction}
 * @param label - As for {@link transaction}
 * @param body - Makes its changes through the {@link Transaction} it is given
 * @returns What `body` returned, once its changes are undone
 * @throws `rollback-failed` when the undo after a success fails; the journal stays for the next run
 */
export function temporaryTransaction<T>(
  journalPath: string,
  label: string,
  body: (tx: Transaction) => Promise<T>
): Promise<T> {
  return journaled(journalPath, label, body, false);
}

async function journaled<T>(
  journalPath: string,
  label: string,
  body: (tx: Transaction) => Promise<T>,
  keep: boolean
): Promise<T> {
  await recoverJournal(journalPath);
  if (!hooked) {
    hooked = true;
    onShutdown(
      'rollback',
      async () => {
        // Every undo settles before the phase ends: one failing must not let
        // the locks go while another is still restoring.
        const results = await Promise.allSettled([...active].map((journal) => journal.rollback()));
        const failures = results.flatMap((result) =>
          result.status === 'rejected' ? [toError(result.reason).message] : []
        );
        if (failures.length > 0) throw new FireForgeError('rollback-failed', failures.join('\n'));
      },
      { timeoutMs: ROLLBACK_TIMEOUT_MS }
    );
  }
  const identity = await ownIdentity();
  const header: Header = {
    journal: 1,
    label,
    pid: process.pid,
    ...(identity === undefined ? {} : { start: identity.start }),
    startedAt: new Date().toISOString(),
  };
  await mkdir(dirname(journalPath), { recursive: true });
  const handle = await open(journalPath, 'wx');
  const journal = new Journal(journalPath, label, handle);
  let result: T;
  try {
    await handle.appendFile(`${JSON.stringify(header)}\n`);
    await handle.sync();
    await syncToDisk([], [dirname(journalPath)]);
    active.add(journal);
    result = await body(journal);
    if (keep) await journal.commit();
    // The interrupt may have undone the changes under the body, as it does before a commit.
    else if (isShuttingDown()) throw interruptedError(`${label} was interrupted and rolled back.`);
  } catch (error: unknown) {
    try {
      await journal.rollback();
      verbose(`Rolled back ${label} after a failure.`);
    } catch (rollbackError: unknown) {
      // The body's error is what the operator needs to see. The journal stays
      // on disk, so the next run retries the undo.
      warn(`${toError(rollbackError).message}\nThe journal is kept at ${journalPath}.`);
    }
    throw error;
  }
  if (!keep) await journal.rollback();
  return result;
}
