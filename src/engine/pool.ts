// SPDX-License-Identifier: EUPL-1.2
/**
 * The host workspace pool: `workspaces/<name>/` holds `engine/` (a checkout
 * of a pin's pristine commit, with its object directory inside),
 * `workspace.json`, and whatever else modules record about that engine's
 * content (what was materialized and deployed into it, their journals, test
 * runs). A command leases one workspace for its duration; the lease is a
 * lock under the host's `locks/`, so a command that dies gives its workspace
 * back by dying.
 *
 * Everything in a workspace directory describes its engine. A repair keeps
 * only the engine (reset), the release build and the identity and build
 * sections of `workspace.json` ({@link resetWorkspaceState}). A clone copies
 * all of it but what is built: an object directory belongs to the path it
 * was configured at (`objdir.ts`), so the clone starts unbuilt.
 *
 * A static workspace is one that is never built: commands that only read the
 * source work in it, so they leave the built ones to the commands that need
 * a build. How a command comes by a workspace is `poolLease.ts`.
 *
 * Every checkout on the host reads the pool, each with the FireForge it
 * pins. A workspace whose record this FireForge cannot read (a later version
 * wrote a key this one does not know, or the file is damaged) is left out of
 * every listing a command chooses from: it is never leased, cloned or
 * counted, and is reported beside the others ({@link readPool}).
 * One such record never fails a command that did not name it.
 */
import { dirname, join, sep } from 'node:path';

import { gitResult } from '../git/run.js';
import { cleanPaths, reset } from '../git/status.js';
import { diskReader, GIB, gib } from '../kernel/disk.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { cloneTree, exists, listDir, move, remove, tempPathFor } from '../kernel/fs.js';
import { recoverJournal } from '../kernel/journal.js';
import { isRecord, readJsonIfExists, writeJson } from '../kernel/json.js';
import {
  type HeldLock,
  type LockHolder,
  readLockStatus,
  tryAcquireLock,
  withLock,
} from '../kernel/lock.js';
import { listProcesses } from '../kernel/process/identity.js';
import { run } from '../kernel/process/spawn.js';
import { type Infer, s } from '../kernel/schema.js';
import type { HostPaths } from '../project/project.js';
import {
  defineStateSection,
  isUnreadableState,
  readState,
  readStateIfReadable,
  updateState,
} from '../project/state.js';
import { readHostConfig } from './hostLocks.js';
import { type FirefoxPin, pinKey } from './pin.js';
import { checkoutPristine, findPristine } from './pristine.js';
import { type BuildKind, readBuildBaseline } from './staleness.js';
import { OBJDIR_NAME } from './workspace.js';

const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

/** Refuses a workspace name, before any path is built from it, that the pool would not create. */
function checkName(name: string): string {
  if (NAME.test(name)) return name;
  throw new FireForgeError(
    'invalid-argument',
    `"${name}" is not a workspace name: use lowercase letters, digits, ".", "_" and "-"`,
    { exitCode: ExitCode.INVALID_ARGUMENT }
  );
}

/** The section of `workspace.json` that says what the workspace is. */
export const workspaceRecord = defineStateSection(
  'workspace',
  s.object({
    /** The pin key of the Firefox the engine holds. */
    pin: s.string({ min: 1 }),
    /** The pristine commit the engine is a checkout of. */
    commit: s.string({ min: 1 }),
    createdAt: s.string(),
    /** The workspace this one was cloned from. */
    clonedFrom: s.string().optional(),
    /** A workspace that is never built: only commands that read the source lease it. */
    static: s.boolean().optional(),
    /** Who asked for the workspace, as `workspace add --for` was told. */
    for: s.string().optional(),
    /** Who leased it last: its object directory is warm for that checkout's source. */
    lessee: s.object({ checkout: s.string(), root: s.string(), at: s.string() }).optional(),
  }),
  'fireforge workspace remove <name>'
);
type WorkspaceRecord = Infer<typeof workspaceRecord.schema>;

/**
 * The section of `workspace.json` naming the repository whose checkout
 * leased the workspace last, by its git directory. A workspace on a Firefox
 * a project left is that project's to replace only when it served that
 * project: another project of the host may still build on it. The section
 * is safe to lose; without it the last lessee's directory is what is known.
 */
export const workspaceUser = defineStateSection(
  'usedBy',
  s.object({ repository: s.string({ min: 1 }) }, { unknownKeys: 'keep' }),
  'fireforge workspace repair <name>'
);

/** The section of `workspace.json` holding the build baseline. */
const BUILD_SECTION = 'build';

/** The section marking a build that started and was never recorded as successful. */
const BUILDING_SECTION = 'building';

/** The sections that describe the build the object directory holds. */
const BUILD_SECTIONS: readonly string[] = [BUILD_SECTION, BUILDING_SECTION];

/** The entry of a workspace directory holding the release build. */
const RELEASE_ENTRY = 'release';

/** Sections of `workspace.json` that describe the workspace and its build rather than the engine's content. */
const KEPT_ON_REPAIR = ['workspace', workspaceUser.key, ...BUILD_SECTIONS];

/** Entries of a workspace directory a repair keeps besides `workspace.json`: the engine and the release build. */
const KEPT_ENTRIES = new Set(['engine', RELEASE_ENTRY, 'workspace.json']);

/** The entry of a workspace directory holding the journals of changes a command promised to take back. */
const JOURNALS_ENTRY = 'journals';

/**
 * Whether an entry of a workspace directory belongs to a journal: the
 * journal of a change, the before-images beside it, or the directory of
 * journals. A journal names the absolute paths of the workspace it was
 * written in, so none of it is ever copied into another workspace.
 */
const isJournalEntry = (name: string): boolean =>
  name === JOURNALS_ENTRY || name.endsWith('.journal') || name.endsWith('.journal.d');

/** How long a pool workspace may wait to be created, which checks out a whole Firefox. */
const CREATE_WAIT_MS = 60 * 60 * 1000;

/** What a full build is taken to need when no workspace of the pin holds one to measure. */
const BUILD_ESTIMATE_BYTES = 20 * GIB;
/** How long measuring one object directory may take. */
const MEASURE_TIMEOUT_MS = 120_000;

/** What a built workspace's last successful build was made from. */
export interface WorkspaceBuild {
  kind: BuildKind;
  builtAt: string;
  /** The engine's working tree as that build read it, as a commit in the engine's repository. */
  tree: string;
  /** The project directory whose source the engine held; absent when the build did not record it. */
  checkout?: string;
}

/** One workspace of the pool, as `workspace list` shows it. */
export interface PoolWorkspace extends WorkspaceRecord {
  name: string;
  /** `workspaces/<name>/`. */
  dir: string;
  engineDir: string;
  /** Whether a build has configured its object directory. */
  built: boolean;
  /** The last successful build, for a built workspace that recorded one. */
  build?: WorkspaceBuild;
  /** The commands holding it right now; empty when it is free. */
  holders: LockHolder[];
  /** Holders that left no readable record; they also keep the workspace leased. */
  unidentified: number;
  /** The git directory of the repository whose checkout leased it last, when that was recorded. */
  repository?: string;
}

/** A pool workspace whose record this FireForge cannot read. */
export interface UnreadableWorkspace {
  name: string;
  /** `workspaces/<name>/`. */
  dir: string;
  /** What the reader said. */
  reason: string;
}

/** The locations of one pool workspace. */
export interface Place {
  dir: string;
  engineDir: string;
  paths: { state: string; stateDir: string };
  lock: string;
}

/**
 * Where the lease of a pool workspace lives: the lock every command holds
 * while it works in that workspace.
 *
 * @param host - The host locations
 * @param name - The workspace
 * @throws `invalid-argument` for a name the pool would not create
 */
export function workspaceLockPath(host: Pick<HostPaths, 'locks'>, name: string): string {
  return join(host.locks, `workspace-${checkName(name)}`);
}

/**
 * Where a pool workspace keeps everything.
 *
 * @param host - The host locations
 * @param name - The workspace
 * @throws `invalid-argument` for a name the pool would not create
 */
export function place(host: HostPaths, name: string): Place {
  const dir = join(host.workspaces, checkName(name));
  return {
    dir,
    engineDir: join(dir, 'engine'),
    paths: { state: join(dir, 'workspace.json'), stateDir: dir },
    lock: workspaceLockPath(host, name),
  };
}

/**
 * A refusal of the pool, exit code 1.
 *
 * @param code - The stable code
 * @param message - What is refused
 * @param hint - What to do next
 */
export function poolError(code: string, message: string, hint?: string): FireForgeError {
  return new FireForgeError(code, message, {
    exitCode: ExitCode.GENERAL_ERROR,
    ...(hint === undefined ? {} : { hint }),
  });
}

/**
 * The holders of a lease, for a message: "PID 41822 (checkout=..., command=build)".
 *
 * @param holders - From the workspace's lock
 */
export function describe(holders: readonly LockHolder[]): string {
  return holders
    .map((holder) => {
      const details = Object.entries(holder.info).map(([key, value]) => `${key}=${value}`);
      return `PID ${holder.pid}${details.length > 0 ? ` (${details.join(', ')})` : ''}`;
    })
    .join(', ');
}

const isUnreadable = (
  found: PoolWorkspace | UnreadableWorkspace | undefined
): found is UnreadableWorkspace => found !== undefined && 'reason' in found;

/**
 * One directory of the pool as it is right now: the workspace, the reason
 * its record cannot be read, or undefined when there is no workspace of that
 * name.
 */
async function inspectWorkspace(
  host: HostPaths,
  name: string
): Promise<PoolWorkspace | UnreadableWorkspace | undefined> {
  const at = place(host, name);
  let record: WorkspaceRecord | undefined;
  try {
    record = await readState(at, workspaceRecord);
  } catch (error: unknown) {
    if (!isUnreadableState(error)) throw error;
    return { name, dir: at.dir, reason: error.message };
  }
  if (record === undefined) return undefined;
  const lease = await readLockStatus(at.lock);
  const built = await exists(join(at.engineDir, OBJDIR_NAME, 'config.status'));
  const baseline = built ? await readBuildBaseline(at).catch(() => undefined) : undefined;
  const user = await readStateIfReadable(at, workspaceUser);
  return {
    ...record,
    name,
    dir: at.dir,
    engineDir: at.engineDir,
    built,
    ...(baseline === undefined
      ? {}
      : {
          build: {
            kind: baseline.kind,
            builtAt: baseline.builtAt,
            tree: baseline.tree,
            ...(baseline.checkout === undefined ? {} : { checkout: baseline.checkout }),
          },
        }),
    holders: lease.holders,
    unidentified: lease.unidentified,
    ...(user === undefined ? {} : { repository: user.repository }),
  };
}

/**
 * One workspace of the pool as it is right now, or undefined when there is
 * none of that name this FireForge can read.
 *
 * @param host - The host locations
 * @param name - The workspace
 */
export async function readWorkspace(
  host: HostPaths,
  name: string
): Promise<PoolWorkspace | undefined> {
  const found = await inspectWorkspace(host, name);
  return isUnreadable(found) ? undefined : found;
}

/** Every directory of the pool that holds a workspace record, read or not. */
async function inspectPool(host: HostPaths): Promise<(PoolWorkspace | UnreadableWorkspace)[]> {
  const found: (PoolWorkspace | UnreadableWorkspace)[] = [];
  for (const entry of await listDir(host.workspaces)) {
    // A name the pool would not create holds no workspace; a dot-name is one being created or removed.
    if (entry.kind !== 'directory' || !NAME.test(entry.name)) continue;
    const workspace = await inspectWorkspace(host, entry.name);
    if (workspace !== undefined) found.push(workspace);
  }
  return found;
}

/**
 * The pool in one reading: the workspaces this FireForge can read, among
 * which a command chooses, and the ones whose record it cannot read, each
 * with the reason. Both by name.
 *
 * @param host - The host locations
 */
export async function readPool(
  host: HostPaths
): Promise<{ workspaces: PoolWorkspace[]; unreadable: UnreadableWorkspace[] }> {
  const all = await inspectPool(host);
  return {
    workspaces: all.filter((found): found is PoolWorkspace => !isUnreadable(found)),
    unreadable: all.filter(isUnreadable),
  };
}

/**
 * The workspaces of the pool this FireForge can read, by name. A command
 * chooses only among these.
 *
 * @param host - The host locations
 */
export async function listWorkspaces(host: HostPaths): Promise<PoolWorkspace[]> {
  return (await readPool(host)).workspaces;
}

/**
 * The refusal of a command that needs a workspace whose record cannot be read.
 *
 * @param unreadable - The workspace, or several
 */
export function unreadableError(unreadable: readonly UnreadableWorkspace[]): FireForgeError {
  const [first] = unreadable;
  const names = unreadable.map((entry) => `"${entry.name}"`).join(', ');
  return poolError(
    'workspace-unreadable',
    unreadable.length === 1
      ? `This FireForge cannot read the record of workspace ${names}: ${first?.reason ?? ''}`
      : `This FireForge cannot read the records of the workspaces ${names}: ${first?.reason ?? ''}`,
    'Another FireForge version probably wrote it: every checkout on this host should use the same FireForge version. ' +
      '"fireforge workspace remove <name>" deletes such a workspace with its build; "fireforge workspace repair <name>" keeps the build and drops what this version cannot read.'
  );
}

/**
 * A workspace that must exist.
 *
 * @param host - The host locations
 * @param name - The workspace
 * @throws `workspace-not-found` naming the pool's workspaces, or
 *   `workspace-unreadable` for one whose record this FireForge cannot read
 */
export async function requireWorkspace(host: HostPaths, name: string): Promise<PoolWorkspace> {
  const workspace = await inspectWorkspace(host, name);
  if (isUnreadable(workspace)) throw unreadableError([workspace]);
  if (workspace !== undefined) return workspace;
  throw notFound(name, await listWorkspaces(host));
}

function notFound(name: string, pool: readonly PoolWorkspace[]): FireForgeError {
  const names = pool.map((entry) => entry.name);
  return poolError(
    'workspace-not-found',
    `There is no workspace "${name}"`,
    names.length > 0
      ? `The pool has: ${names.join(', ')}.`
      : 'The pool is empty; create one with "fireforge workspace add <name>".'
  );
}

/**
 * The journals a workspace directory holds, as paths relative to it. Each is
 * a change of the engine, or of what is recorded about it, that the command
 * that made it did not finish: one beside `workspace.json`
 * (`<name>.journal`), or one under `journals/` (a negative control's
 * mutation).
 *
 * @param dir - `workspaces/<name>/`
 */
export async function pendingJournals(dir: string): Promise<string[]> {
  const beside = (await listDir(dir))
    .filter((entry) => entry.name.endsWith('.journal'))
    .map((entry) => entry.name);
  const under = (await listDir(join(dir, JOURNALS_ENTRY)))
    .filter((entry) => entry.kind === 'file')
    .map((entry) => `${JOURNALS_ENTRY}/${entry.name}`);
  return [...beside, ...under];
}

/**
 * Undoes every change an earlier command left unfinished in a workspace.
 * Call it only while holding the workspace's lease: no live command then
 * owns a journal in it.
 *
 * @param dir - `workspaces/<name>/`
 * @throws `journal-conflict` when a file such a change wrote was edited since
 */
export async function recoverInterrupted(dir: string): Promise<void> {
  for (const journal of await pendingJournals(dir)) await recoverJournal(join(dir, journal));
}

/** Takes a workspace's lease only if it is free, for an operation on the workspace itself. */
async function holdFree(host: HostPaths, name: string, doing: string): Promise<HeldLock> {
  const lock = await tryAcquireLock(place(host, name).lock, { info: { command: doing } });
  if (lock !== undefined) return lock;
  const { holders } = await readLockStatus(place(host, name).lock);
  throw poolError(
    'workspace-busy',
    `Workspace "${name}" is leased by ${describe(holders) || 'another command'}`,
    'Wait for that command to finish.'
  );
}

/** How {@link addWorkspace} creates a workspace. */
export interface AddWorkspaceOptions {
  /** The Firefox the workspace holds. */
  pin: FirefoxPin;
  /** Clone this workspace's engine copy-on-write, without its builds, instead of a fresh checkout. */
  from?: string | undefined;
  /** A workspace that is never built. */
  static?: boolean | undefined;
  /** Who asks for the workspace. */
  for?: string | undefined;
  /** The caller builds the workspace next: the host must have the space a build takes. */
  build?: boolean | undefined;
  /** The caller holds the lease of `from`, so it is not taken again. */
  fromHeld?: boolean | undefined;
  /** How long to wait for another command creating a workspace (default an hour). */
  waitMs?: number | undefined;
}

/**
 * Creates a pool workspace: a fresh checkout of the pin's pristine commit, or
 * with `from` a copy-on-write clone of another workspace's engine on the same
 * pin, with everything recorded about the engine's content. Either way the
 * new workspace is unbuilt: the object directory and the release build of
 * `from` stay behind, because a build cannot be moved to another path.
 *
 * A workspace that can be built counts against `maxWorkspaces` of
 * `host.json`, and one the caller is about to build needs the room a build
 * takes above `minFreeGb`. A static workspace is held to neither.
 *
 * @param host - The host locations
 * @param name - The new workspace's name
 * @param options - See {@link AddWorkspaceOptions}
 * @throws `invalid-argument` for a bad name, `workspace-exists`,
 *   `workspace-limit`, `disk-low`, `pristine-missing` when the pin was never
 *   downloaded, `workspace-busy` when `from` is leased,
 *   `workspace-interrupted` when `from` holds an unfinished change,
 *   `clone-unsupported` when the filesystem cannot clone
 */
export async function addWorkspace(
  host: HostPaths,
  name: string,
  options: AddWorkspaceOptions
): Promise<PoolWorkspace> {
  checkName(name);
  return withPoolLock(host, () => createWorkspace(host, name, options), options.waitMs);
}

/**
 * Runs `body` as the one command creating workspaces on this host.
 *
 * @param host - The host locations
 * @param body - The creation
 * @param waitMs - How long to wait for another creation (default an hour, which a checkout of Firefox can take)
 */
export function withPoolLock<T>(
  host: HostPaths,
  body: () => Promise<T>,
  waitMs: number = CREATE_WAIT_MS
): Promise<T> {
  return withLock(join(host.locks, 'pool'), { label: 'workspace pool', waitMs }, body);
}

/** The size of a directory tree in bytes, or undefined when it could not be measured. */
async function treeBytes(path: string): Promise<number | undefined> {
  try {
    const measured = await run('du', ['-sk', path], {
      timeoutMs: MEASURE_TIMEOUT_MS,
      timeoutIsResult: true,
    });
    const kilobytes = /^(\d+)\s/.exec(measured.stdout)?.[1];
    return measured.timedOut || kilobytes === undefined ? undefined : Number(kilobytes) * 1024;
  } catch {
    return undefined;
  }
}

/**
 * The free space where the pool's workspaces live or will live: of the
 * nearest directory at or above the pool that exists.
 */
export async function freeAtPool(host: Pick<HostPaths, 'workspaces'>): Promise<number | undefined> {
  for (let path = host.workspaces; ; path = dirname(path)) {
    if (await exists(path)) return diskReader.free(path);
    if (dirname(path) === path) return undefined;
  }
}

/**
 * Refuses a workspace the host's limits do not allow: more workspaces of the
 * pin that can be built than `maxWorkspaces`, or, for one about to be built,
 * less free space than a build takes above `minFreeGb`. A build is taken to
 * need what the largest object directory of the pin holds.
 */
async function requireCapacity(
  host: HostPaths,
  key: string,
  options: AddWorkspaceOptions
): Promise<void> {
  const { maxWorkspaces, minFreeGb } = await readHostConfig(host);
  const buildable = (await listWorkspaces(host)).filter(
    (workspace) => workspace.pin === key && workspace.static !== true
  );
  if (maxWorkspaces !== undefined && buildable.length >= maxWorkspaces) {
    throw poolError(
      'workspace-limit',
      `This host allows ${maxWorkspaces} workspace(s) of ${key} that can be built, and has ${buildable.length}: ${buildable.map((workspace) => workspace.name).join(', ')}`,
      'Remove one with "fireforge workspace remove <name>", or raise "maxWorkspaces" in host.json.'
    );
  }
  if (options.build !== true) return;
  const free = await freeAtPool(host).catch(() => undefined);
  if (free === undefined) return;
  let needed = 0;
  for (const workspace of buildable.filter((entry) => entry.built)) {
    needed = Math.max(needed, (await treeBytes(join(workspace.engineDir, OBJDIR_NAME))) ?? 0);
  }
  if (needed === 0) needed = BUILD_ESTIMATE_BYTES;
  if (free - needed < minFreeGb * GIB) {
    throw poolError(
      'disk-low',
      `A build of another workspace takes about ${gib(needed)} GB and ${gib(free)} GB are free at ${host.workspaces}; ` +
        `this host keeps ${minFreeGb} GB free`,
      'Free space, remove a workspace that is not needed ("fireforge workspace renew" removes the ones on a Firefox the project left), or lower "minFreeGb" in host.json.'
    );
  }
}

/**
 * Creates a workspace; the caller holds the pool lock.
 *
 * @param host - The host locations
 * @param name - The new workspace's name
 * @param options - See {@link AddWorkspaceOptions}
 */
export async function createWorkspace(
  host: HostPaths,
  name: string,
  options: AddWorkspaceOptions
): Promise<PoolWorkspace> {
  const at = place(host, name);
  const key = pinKey(options.pin);
  if (await exists(at.dir)) throw poolError('workspace-exists', `Workspace "${name}" exists`);
  if (options.static !== true) await requireCapacity(host, key, options);
  const kind = {
    ...(options.static === true ? { static: true } : {}),
    ...(options.for === undefined ? {} : { for: options.for }),
  };
  const staging = tempPathFor(at.dir);
  const staged = { state: join(staging, 'workspace.json'), stateDir: staging };
  try {
    if (options.from === undefined) {
      const pristine = await findPristine(host, options.pin);
      if (pristine === undefined) {
        throw poolError(
          'pristine-missing',
          `This host has no pristine source for ${key}`,
          'Run "fireforge download" in the project first.'
        );
      }
      await checkoutPristine(pristine, join(staging, 'engine'));
      await updateState({ paths: staged }, workspaceRecord, () => ({
        pin: key,
        commit: pristine.commit,
        createdAt: new Date().toISOString(),
        ...kind,
      }));
    } else {
      await cloneWorkspace(host, { from: options.from, held: options.fromHeld === true }, key, {
        staging,
        kind,
      });
    }
    await move(staging, at.dir);
  } finally {
    await remove(staging);
  }
  return requireWorkspace(host, name);
}

/**
 * Clones the entries of `source` into `target`, each copy-on-write, leaving
 * out the one named `except`.
 */
async function cloneEntries(source: string, target: string, except: string): Promise<void> {
  for (const entry of await listDir(source)) {
    if (entry.name !== except) await cloneTree(join(source, entry.name), join(target, entry.name));
  }
}

/** Rewrites a workspace's state document with only the sections `keep` accepts, and `replaced` in place of what it held for them. */
async function keepSections(
  statePath: string,
  keep: (section: string) => boolean,
  replaced: Readonly<Record<string, unknown>> = {}
): Promise<void> {
  const document = (await readJsonIfExists(statePath, s.record(s.unknown()))) ?? {};
  await writeJson(statePath, {
    ...Object.fromEntries(Object.entries(document).filter(([key]) => keep(key))),
    ...replaced,
  });
}

/**
 * Copies a workspace's engine and everything recorded about the engine's
 * content, so the clone holds the source the original held for whichever
 * checkout leases it next. Its builds are left out with their baseline.
 *
 * A workspace that holds an unfinished change is not cloned: the clone would
 * hold the change, and its journal names the original's paths, so undoing it
 * from the clone would write into the original. The caller that holds the
 * original's lease undoes such changes first ({@link recoverInterrupted});
 * nothing of a journal is copied either way.
 */
async function cloneWorkspace(
  host: HostPaths,
  origin: { from: string; held: boolean },
  key: string,
  target: { staging: string; kind: { static?: boolean; for?: string } }
): Promise<void> {
  const { from } = origin;
  const { staging } = target;
  const source = await requireWorkspace(host, from);
  if (source.pin !== key) {
    throw poolError(
      'workspace-pin-mismatch',
      `Workspace "${from}" holds ${source.pin}, not ${key}`,
      'Clone a workspace on the same Firefox, or add a fresh one without --from.'
    );
  }
  const lease = origin.held ? undefined : await holdFree(host, source.name, 'workspace add');
  try {
    const pending = await pendingJournals(source.dir);
    if (pending.length > 0) {
      throw poolError(
        'workspace-interrupted',
        `Workspace "${from}" holds an interrupted change (${pending.join(', ')})`,
        `Run a command in it first, such as "fireforge build --workspace ${from}", which completes the undo, or repair it with "fireforge workspace repair ${from}".`
      );
    }
    const engineDir = join(staging, 'engine');
    for (const entry of await listDir(source.dir)) {
      if (entry.name === RELEASE_ENTRY || isJournalEntry(entry.name)) continue;
      const [origin, target] = [join(source.dir, entry.name), join(staging, entry.name)];
      if (entry.name === 'engine') await cloneEntries(origin, target, OBJDIR_NAME);
      else await cloneTree(origin, target);
    }
    await keepSections(
      join(staging, 'workspace.json'),
      (section) => !BUILD_SECTIONS.includes(section)
    );
    await remove(join(engineDir, '.git', 'index.lock'));
    // Every file is a new inode, so git would re-read each one on every
    // status until the index knows them. Exit 1 only reports real changes.
    await gitResult(['update-index', '-q', '--refresh'], { cwd: engineDir });
    await updateState(
      { paths: { state: join(staging, 'workspace.json'), stateDir: staging } },
      workspaceRecord,
      () => ({
        pin: key,
        commit: source.commit,
        createdAt: new Date().toISOString(),
        clonedFrom: from,
        ...target.kind,
      })
    );
  } finally {
    await lease?.release();
  }
}

/**
 * Removes a workspace and everything built in it. The lease's lock
 * directory is kept, released, for whichever workspace takes the name next.
 * A workspace whose record cannot be read, or is missing, is removed the
 * same way: removal goes by the name and needs nothing the record says.
 *
 * @param host - The host locations
 * @param name - The workspace
 * @param confirm - Judges the workspace as it is under the exclusive lease,
 *   read again: what it returns is why the workspace stays, or undefined to
 *   remove it. With it, a record that cannot be read keeps the workspace.
 * @throws `invalid-argument` for a bad name, `workspace-not-found`, `workspace-busy` while a command leases
 *   it or a process (a browser left running) was started from inside it, or
 *   `workspace-kept` with `confirm`'s reason
 */
export async function removeWorkspace(
  host: HostPaths,
  name: string,
  confirm?: (current: PoolWorkspace) => Promise<string | undefined>
): Promise<void> {
  const workspace = place(host, name);
  // A directory without its record is a removal or creation that was cut short.
  if (!(await exists(workspace.dir))) throw notFound(name, await listWorkspaces(host));
  const lease = await holdFree(host, name, 'workspace remove');
  try {
    if (confirm !== undefined) {
      // Between the caller's reading and the lease the workspace may have
      // been removed, or removed and created anew, or leased by another project.
      const current = await inspectWorkspace(host, name);
      if (current === undefined) throw notFound(name, await listWorkspaces(host));
      const why = isUnreadable(current)
        ? `its record cannot be read: ${current.reason}`
        : await confirm(current);
      if (why !== undefined) throw poolError('workspace-kept', why);
    }
    const inside = (await listProcesses(['pid', 'command'])).filter((row) =>
      row.command.includes(workspace.dir + sep)
    );
    if (inside.length > 0) {
      throw poolError(
        'workspace-busy',
        `Workspace "${name}" still has running processes: PID ${inside.map((row) => row.pid).join(', ')}`,
        'Close the browser or build started from it, then retry.'
      );
    }
    // Out of every listing before the slow part, which a kill can cut short.
    const doomed = tempPathFor(workspace.dir);
    await move(workspace.dir, doomed);
    await remove(doomed);
  } finally {
    await lease.release();
  }
  // The lock's directory stays: a workspace created under the same name, and
  // leased, before this point would otherwise lose the lock it is held by.
}

/**
 * Removes every workspace that was added for `label` and that nobody uses.
 *
 * @param host - The host locations
 * @param label - What `workspace add --for` was told
 * @returns The workspaces removed, and the ones a command or a process still uses; one
 *   removed, or added again for another label, since the listing is in neither
 */
export async function removeWorkspacesFor(
  host: HostPaths,
  label: string
): Promise<{ removed: string[]; busy: string[] }> {
  const removed: string[] = [];
  const busy: string[] = [];
  for (const workspace of await listWorkspaces(host)) {
    if (workspace.for !== label) continue;
    try {
      // The name may have been taken by another workspace since the listing.
      await removeWorkspace(host, workspace.name, (current) =>
        Promise.resolve(current.for === label ? undefined : 'it was added for another label')
      );
      removed.push(workspace.name);
    } catch (error: unknown) {
      if (!(error instanceof FireForgeError)) throw error;
      if (error.code === 'workspace-busy') busy.push(workspace.name);
      else if (error.code !== 'workspace-kept' && error.code !== 'workspace-not-found') throw error;
    }
  }
  return { removed, busy };
}

/** The keys of a workspace record a workspace can be without. */
const OPTIONAL_KEYS = ['clonedFrom', 'static', 'for', 'lessee'] as const;

/**
 * What this FireForge keeps of a workspace record it cannot read as a whole:
 * the Firefox and the pristine commit, without which nothing can be done
 * with the engine, and every other key it knows whose value it accepts.
 *
 * @returns The record, and the keys left out; undefined when the file or the
 *   two keys cannot be read
 */
async function salvageRecord(
  at: Place
): Promise<{ record: WorkspaceRecord; dropped: string[] } | undefined> {
  let document: Record<string, unknown> | undefined;
  try {
    document = await readJsonIfExists(at.paths.state, s.record(s.unknown()));
  } catch {
    return undefined;
  }
  const raw = document?.[workspaceRecord.key];
  if (!isRecord(raw)) return undefined;
  const core = workspaceRecord.schema.validate({
    pin: raw['pin'],
    commit: raw['commit'],
    createdAt: typeof raw['createdAt'] === 'string' ? raw['createdAt'] : new Date().toISOString(),
  });
  if (!core.ok) return undefined;
  let record = core.value;
  for (const key of OPTIONAL_KEYS) {
    if (raw[key] === undefined) continue;
    const next = workspaceRecord.schema.validate({ ...record, [key]: raw[key] });
    if (next.ok) record = next.value;
  }
  const kept: Record<string, unknown> = record;
  return { record, dropped: Object.keys(raw).filter((key) => !Object.hasOwn(kept, key)) };
}

/**
 * Puts a workspace's engine back to the pristine commit: every tracked file
 * restored, every untracked source file removed. The object directory and
 * the build record stay; what other modules recorded about the engine's
 * content is dropped, so the next lease materializes the source afresh.
 *
 * A workspace whose record this FireForge cannot read is repaired into one
 * it can: the record keeps the Firefox, the pristine commit and the keys this
 * version knows, and loses the rest, and a build record this version cannot
 * read goes too, so the next build of the workspace is a full one. Whatever
 * a later FireForge meant by a key that was dropped no longer holds for the
 * workspace.
 *
 * @param host - The host locations
 * @param name - The workspace
 * @returns The keys of the workspace's record that were dropped, and whether its build record was
 * @throws `invalid-argument` for a bad name; `workspace-not-found`; `workspace-busy` while a command leases it;
 *   `workspace-unreadable` when the record does not even say which Firefox
 *   commit the engine holds
 */
export async function repairWorkspace(
  host: HostPaths,
  name: string
): Promise<{ dropped: string[]; buildDropped: boolean }> {
  const at = place(host, name);
  const lease = await holdFree(host, name, 'workspace repair');
  try {
    const found = await inspectWorkspace(host, name);
    if (found === undefined) throw notFound(name, await listWorkspaces(host));
    const salvaged = isUnreadable(found) ? await salvageRecord(at) : undefined;
    if (isUnreadable(found) && salvaged === undefined) {
      throw poolError(
        'workspace-unreadable',
        `The record of workspace "${name}" does not say which Firefox commit its engine holds, so it cannot be repaired: ${found.reason}`,
        `Remove it with "fireforge workspace remove ${name}".`
      );
    }
    const commit = isUnreadable(found) ? (salvaged?.record.commit ?? '') : found.commit;
    await remove(join(at.engineDir, '.git', 'index.lock'));
    await reset(at.engineDir, commit, 'hard');
    await cleanPaths(at.engineDir);
    let buildUnreadable = false;
    await readBuildBaseline(at, () => {
      buildUnreadable = true;
    });
    await resetWorkspaceState(at, {
      ...(salvaged === undefined ? {} : { record: salvaged.record }),
      dropBuild: buildUnreadable,
    });
    return { dropped: salvaged?.dropped ?? [], buildDropped: buildUnreadable };
  } finally {
    await lease.release();
  }
}

/**
 * Forgets what was recorded about a workspace engine's content, for an
 * engine just put back to pristine: every entry of the workspace directory
 * but the engine and the release build goes (ledgers, deployment records,
 * their journals, test runs), and `workspace.json` keeps only the
 * workspace's identity and its build baseline. A `record` replaces the
 * identity the document holds, and `dropBuild` leaves the baseline out.
 */
async function resetWorkspaceState(
  at: Place,
  change: { record?: WorkspaceRecord; dropBuild?: boolean } = {}
): Promise<void> {
  for (const entry of await listDir(at.dir)) {
    if (!KEPT_ENTRIES.has(entry.name)) await remove(join(at.dir, entry.name));
  }
  await keepSections(
    at.paths.state,
    (section) =>
      KEPT_ON_REPAIR.includes(section) &&
      !(change.dropBuild === true && BUILD_SECTIONS.includes(section)),
    change.record === undefined ? {} : { [workspaceRecord.key]: change.record }
  );
}
