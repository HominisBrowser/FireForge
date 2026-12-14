// SPDX-License-Identifier: EUPL-1.2
/**
 * How a command comes by a pool workspace for its duration.
 *
 * A command says what it needs. One that builds, runs or tests needs a
 * build: it takes a built workspace before an unbuilt one, and never a
 * static one. One that only reads the source takes a static workspace
 * before an unbuilt one, and a built one last, so a check does not take a
 * warm build, or bring it to another checkout's source, while something
 * cheaper is free. Within each of those, a checkout returns to the workspace
 * it used last, then takes the one idle longest.
 *
 * When nothing a command can use is free it waits in arrival order with the
 * other commands on the same Firefox (`poolQueue.ts`): it takes a workspace
 * that came free only when no command that arrived earlier could use that
 * workspace. Reading the line and trying for a workspace are one turn that
 * one command at a time takes, so the order holds when several arrive at
 * once.
 *
 * A workspace whose record this FireForge cannot read is passed over, with
 * one warning per command that names it: another FireForge version on the
 * host probably wrote it. It is never the reason a new workspace is made: a
 * command that finds nothing it can use beside such a workspace stops and
 * says so, since making and building another would cost what the unreadable
 * one already holds.
 *
 * What a listing said about a workspace is checked again once its lease is
 * held: a workspace removed and created anew under the same name in between
 * may hold another Firefox, or be static.
 *
 * A command that reads only the source and comes by a built workspace
 * clones it into a static one, where the file system clones without using
 * space and the host allows another (`staticWorkspaces` in `host.json`), and
 * works in the clone. It holds the built workspace's lease from before the
 * copy until the clone is leased, and first undoes, under that lease, what
 * an earlier command left unfinished in the built workspace: a clone never
 * holds such a change, and never the journal that would undo it in the
 * workspace it was copied from.
 */
import { GIB } from '../kernel/disk.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { listDir, supportsClone } from '../kernel/fs.js';
import {
  COMMAND_WAIT_MS,
  type HeldLock,
  PROGRESS_EVERY_MS,
  PROGRESS_FIRST_MS,
  tryAcquireLock,
} from '../kernel/lock.js';
import { info, verbose, warn } from '../kernel/log.js';
import { formatDuration, sleep } from '../kernel/time.js';
import type { Project } from '../project/project.js';
import { updateState } from '../project/state.js';
import { readHostConfig } from './hostLocks.js';
import { pinKey } from './pin.js';
import {
  createWorkspace,
  describe,
  freeAtPool,
  listWorkspaces,
  pendingJournals,
  type Place,
  place,
  poolError,
  type PoolWorkspace,
  readPool,
  readWorkspace,
  recoverInterrupted,
  requireWorkspace,
  unreadableError,
  type UnreadableWorkspace,
  withPoolLock,
  workspaceRecord,
  workspaceUser,
} from './pool.js';
import {
  arrivedBefore,
  joinPoolQueue,
  type QueuedWaiter,
  type QueueTicket,
  readPoolQueue,
  withQueueTurn,
  type WorkspaceNeed,
} from './poolQueue.js';
import { renewOnDemand } from './poolRenew.js';
import { type LeaseHandle, type Workspace, workspaceAt, type WorkspaceWait } from './workspace.js';

/** How a command leases a pool workspace. */
export interface LeaseOptions extends WorkspaceWait {
  /** Lease this workspace rather than the best free one. */
  name?: string | undefined;
  /** What the command does in the workspace (default `build`). */
  needs?: WorkspaceNeed | undefined;
  /**
   * Brings the engine to the checkout's source, after the lease is taken and
   * before the command's work.
   */
  prepare?: ((workspace: Workspace) => Promise<unknown>) | undefined;
  /**
   * Lease only a workspace this accepts, among those the pool already holds:
   * none is created for a command that is this particular.
   */
  accept?: ((workspace: PoolWorkspace) => boolean) | undefined;
  /**
   * Says in the line that `accept` takes only a built workspace, so a free
   * unbuilt one goes to a command that began waiting later.
   */
  built?: boolean | undefined;
  /**
   * Workspaces never to take. Said in the line as well, so a free one of them
   * goes to a command that began waiting later.
   */
  except?: readonly string[] | undefined;
  /**
   * Lets the command give the lease back while it waits for a host lock and
   * take it again (`Workspace.lease`); `prepare` runs again on each retake.
   * Off unless asked for: a command whose work in the workspace outlives what
   * `prepare` makes holds its lease throughout.
   */
  giveBack?: boolean | undefined;
  /** Called once before the first sleep when no workspace is immediately free. */
  onWait?: (() => void) | undefined;
  /** When aborted, the wait ends cleanly without taking or preparing a workspace. */
  signal?: AbortSignal | undefined;
}

/** Sleeps for `ms` milliseconds, waking early if `signal` aborts. */
async function sleepUntil(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) {
    await sleep(ms);
    return;
  }
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Whether an optional abort signal has fired. */
const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

/** Error thrown when a lease wait ends early because its caller's signal aborted. */
const stoppedWait = (): FireForgeError =>
  new FireForgeError('lock-timeout', 'Stopped waiting for a free workspace.', {
    exitCode: ExitCode.LOCK_TIMEOUT,
  });

/** Whether a command with this need may work in the workspace: a static one is never built in. */
const serves = (workspace: Pick<PoolWorkspace, 'static'>, needs: WorkspaceNeed): boolean =>
  needs === 'source' || workspace.static !== true;

/** Where a workspace stands for a need; lower is taken first. */
function tier(workspace: PoolWorkspace, needs: WorkspaceNeed): number {
  if (needs === 'build') return workspace.built ? 0 : 1;
  return workspace.static === true ? 0 : workspace.built ? 2 : 1;
}

/**
 * The workspaces a command may lease, best first: by what it needs, then
 * the checkout's own last one, then the least recently used.
 */
function preference(
  candidates: readonly PoolWorkspace[],
  checkout: string,
  needs: WorkspaceNeed
): PoolWorkspace[] {
  const lastUsed = (workspace: PoolWorkspace): string => workspace.lessee?.at ?? '';
  return candidates
    .filter((workspace) => serves(workspace, needs))
    .sort((a, b) => {
      const [tierA, tierB] = [tier(a, needs), tier(b, needs)];
      if (tierA !== tierB) return tierA - tierB;
      const [mineA, mineB] = [a.lessee?.checkout === checkout, b.lessee?.checkout === checkout];
      if (mineA !== mineB) return mineA ? -1 : 1;
      return lastUsed(a) < lastUsed(b)
        ? -1
        : lastUsed(a) > lastUsed(b)
          ? 1
          : a.name < b.name
            ? -1
            : 1;
    });
}

/** The unreadable workspaces this process has warned about, so each is named once per command. */
const warned = new Set<string>();

/** Names, once, the workspaces a lease passes over because their record cannot be read. */
function warnUnreadable(unreadable: readonly UnreadableWorkspace[]): void {
  for (const workspace of unreadable) {
    if (warned.has(workspace.dir)) continue;
    warned.add(workspace.dir);
    warn(
      `Workspace "${workspace.name}" is passed over: this FireForge cannot read its record (${workspace.reason}). ` +
        'Another FireForge version probably wrote it; every checkout on this host should use the same version.'
    );
  }
}

async function candidates(project: Project, options: LeaseOptions): Promise<PoolWorkspace[]> {
  const key = pinKey(project.config.firefox);
  const needs = options.needs ?? 'build';
  if (options.name !== undefined) {
    const workspace = await requireWorkspace(project.host, options.name);
    if (workspace.pin !== key) {
      throw poolError(
        'workspace-pin-mismatch',
        `Workspace "${options.name}" holds ${workspace.pin}, and this project builds on ${key}`,
        'Lease a workspace on the project\'s Firefox, or add one with "fireforge workspace add".'
      );
    }
    if (!serves(workspace, needs)) {
      throw poolError(
        'workspace-static',
        `Workspace "${options.name}" is static: it is never built, and ${options.command ?? 'this command'} needs a build`,
        'Leave out --workspace, or name a workspace "fireforge workspace list" does not show as static.'
      );
    }
    return [workspace];
  }
  let unreadable: UnreadableWorkspace[] = [];
  const usable = async (): Promise<PoolWorkspace[]> => {
    const pool = await readPool(project.host);
    ({ unreadable } = pool);
    return preference(
      pool.workspaces.filter(
        (workspace) =>
          workspace.pin === key &&
          options.except?.includes(workspace.name) !== true &&
          options.accept?.(workspace) !== false
      ),
      project.checkout.key,
      needs
    );
  };
  const found = await usable();
  warnUnreadable(unreadable);
  if (found.length > 0 || options.accept !== undefined) return found;
  // A workspace this FireForge cannot read may be the very one the command
  // would use; making another beside it is not this command's to decide.
  if (unreadable.length > 0) throw unreadableError(unreadable);
  // The first workspace of a pin is always wanted; further ones cost tens of
  // gigabytes each once built, so those are the operator's decision. Two
  // commands that both find none agree under the pool lock on who creates it.
  return withPoolLock(
    project.host,
    async () => {
      const created = await usable();
      if (created.length > 0) return created;
      const taken = new Set((await listDir(project.host.workspaces)).map((entry) => entry.name));
      let index = 1;
      while (taken.has(`w${index}`)) index += 1;
      info(`The pool has no workspace for ${key}; creating "w${index}".`);
      return [await createWorkspace(project.host, `w${index}`, { pin: project.config.firefox })];
    },
    options.waitMs
  );
}

/** Whether a waiter could work in a workspace: it named none or this one and did not rule this one out, its need allows it, and it is built when the waiter takes only such. */
const couldUse = (waiter: QueuedWaiter, workspace: PoolWorkspace): boolean =>
  (waiter.workspace === undefined || waiter.workspace === workspace.name) &&
  waiter.except?.includes(workspace.name) !== true &&
  (waiter.built !== true || workspace.built) &&
  serves(workspace, waiter.needs);

function ordinal(position: number): string {
  const tens = position % 100;
  const suffix =
    tens >= 11 && tens <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][position % 10] ?? 'th');
  return `${position}${suffix}`;
}

/** Where a waiter stands among everyone waiting for a workspace of the pin. */
function describePosition(waiters: readonly QueuedWaiter[], own: string | undefined): string {
  const total = waiters.length + (own === undefined ? 1 : 0);
  if (total <= 1) return '';
  const position =
    own === undefined ? total : waiters.findIndex((waiter) => waiter.ticket === own) + 1;
  return `, ${ordinal(position)} of ${total} waiting`;
}

/**
 * Clones a built workspace this command holds into a static one, when the
 * host allows another and the file system clones without using space. What
 * an earlier command left unfinished in the built workspace is undone first,
 * under the lease the caller holds. Nothing here fails a lease: a clone that
 * cannot be made is not made, and the command works in the workspace it has.
 */
async function makeStatic(project: Project, from: PoolWorkspace): Promise<string | undefined> {
  const { host } = project;
  try {
    const { staticWorkspaces, minFreeGb } = await readHostConfig(host);
    const statics = async (): Promise<number> =>
      (await listWorkspaces(host)).filter(
        (workspace) => workspace.pin === from.pin && workspace.static === true
      ).length;
    if (staticWorkspaces === 0 || (await statics()) >= staticWorkspaces) return undefined;
    if (!(await supportsClone(host.workspaces))) return undefined;
    const free = await freeAtPool(host).catch(() => undefined);
    if (free !== undefined && free < minFreeGb * GIB) return undefined;
    // Before the decision to copy: a change that cannot be undone here (an
    // edited file) leaves the workspace to the command's own preparation,
    // which reports it with the repair.
    await recoverInterrupted(from.dir);
    // Another creation under way is not waited for: this command already holds a workspace.
    return await withPoolLock(
      host,
      async () => {
        if ((await statics()) >= staticWorkspaces) return undefined;
        const taken = new Set((await listDir(host.workspaces)).map((entry) => entry.name));
        let index = 1;
        while (taken.has(`s${index}`)) index += 1;
        info(
          `Cloning workspace "${from.name}" into the static workspace "s${index}", so commands that only read the source leave the built workspaces free. This is done once.`
        );
        const made = await createWorkspace(host, `s${index}`, {
          pin: project.config.firefox,
          from: from.name,
          fromHeld: true,
          static: true,
        });
        return made.name;
      },
      0
    );
  } catch (error: unknown) {
    verbose(`No static workspace was made from "${from.name}": ${toError(error).message}`);
    return undefined;
  }
}

/** One command's attempts at a lease. */
interface Taking {
  project: Project;
  options: LeaseOptions;
  needs: WorkspaceNeed;
  /** Whether this command already tried to make a static workspace. */
  staticTried: boolean;
}

type Taken = { workspace: PoolWorkspace; lock: HeldLock };

async function tryLease(taking: Taking, name: string): Promise<Taken | undefined> {
  const { project, options } = taking;
  const lock = await tryAcquireLock(place(project.host, name).lock, {
    info: {
      checkout: project.root,
      ...(options.command === undefined ? {} : { command: options.command }),
    },
  });
  if (lock === undefined) return undefined;
  try {
    // Between the listing and the lock it may have been removed, or removed
    // and created anew as something this command cannot use.
    const current = await readWorkspace(project.host, name);
    if (
      current !== undefined &&
      current.pin === pinKey(project.config.firefox) &&
      serves(current, taking.needs) &&
      options.accept?.(current) !== false
    ) {
      return { workspace: current, lock };
    }
  } catch (error: unknown) {
    await lock.release();
    throw error;
  }
  await lock.release();
  return undefined;
}

/**
 * Takes the first free workspace of `ordered` that no earlier waiter could
 * use.
 */
async function takeFree(
  taking: Taking,
  ordered: readonly PoolWorkspace[],
  ahead: readonly QueuedWaiter[]
): Promise<Taken | undefined> {
  for (const workspace of ordered) {
    if (ahead.some((waiter) => couldUse(waiter, workspace))) continue;
    const taken = await tryLease(taking, workspace.name);
    if (taken !== undefined) return taken;
  }
  return undefined;
}

/**
 * For a command that needs only the source and came by a built workspace:
 * a static clone of it to work in instead, when one can be made. The built
 * workspace stays leased until the clone is.
 */
async function preferStatic(taking: Taking, taken: Taken): Promise<Taken> {
  const wantsStatic =
    taking.needs === 'source' &&
    taking.options.name === undefined &&
    taken.workspace.built &&
    taken.workspace.static !== true &&
    !taking.staticTried;
  if (!wantsStatic) return taken;
  taking.staticTried = true;
  const made = await makeStatic(taking.project, taken.workspace);
  if (made === undefined) return taken;
  const clone = await tryLease(taking, made);
  if (clone === undefined) return taken;
  await taken.lock.release();
  return clone;
}

async function takeLease(project: Project, options: LeaseOptions): Promise<Taken> {
  const waitMs = options.waitMs ?? COMMAND_WAIT_MS;
  const key = pinKey(project.config.firefox);
  const taking: Taking = { project, options, needs: options.needs ?? 'build', staticTried: false };
  const startedAt = Date.now();
  let lastProgress = startedAt;
  let pollMs = 50;
  let ticket: QueueTicket | undefined;
  if (taking.needs === 'build' && options.name === undefined && options.accept === undefined) {
    await renewOnDemand(project);
  }
  const join = (): Promise<QueueTicket | undefined> =>
    joinPoolQueue(project.host, key, {
      startedAt,
      checkout: project.root,
      needs: taking.needs,
      ...(options.command === undefined ? {} : { command: options.command }),
      ...(options.name === undefined ? {} : { workspace: options.name }),
      ...(options.built === true ? { built: true } : {}),
      ...(options.except === undefined || options.except.length === 0
        ? {}
        : { except: [...options.except] }),
    });
  let notifiedWait = false;
  try {
    for (;;) {
      if (isAborted(options.signal)) throw stoppedWait();
      const remaining = Math.max(0, waitMs - (Date.now() - startedAt));
      const ordered = await candidates(project, { ...options, waitMs: remaining });
      const mayWait = Date.now() - startedAt < waitMs;
      // One turn: nobody else of this Firefox reads the line or tries for a
      // workspace between this command's reading and its ticket.
      const turn = await withQueueTurn(project.host, key, remaining, async () => {
        if (isAborted(options.signal)) return { taken: undefined, waiters: [] };
        // A waiter that was stopped has its place back from here on.
        await ticket?.heartbeat();
        let waiters = await readPoolQueue(project.host, key, ticket?.ticket);
        // A newcomer that finds others waiting lines up behind them instead of
        // racing them for the next workspace that comes free.
        if (ticket === undefined && waiters.length > 0) {
          ticket = await join();
          waiters = await readPoolQueue(project.host, key, ticket?.ticket);
        }
        if (isAborted(options.signal)) return { taken: undefined, waiters };
        const own = ticket?.ticket;
        const ahead =
          own === undefined ? [] : waiters.filter((waiter) => arrivedBefore(waiter.ticket, own));
        const taken = await takeFree(taking, ordered, ahead);
        // Coming away empty-handed and lining up are one step, so a command
        // that arrives next finds this one in the line.
        if (taken === undefined && ticket === undefined && mayWait && !isAborted(options.signal)) {
          ticket = await join();
          waiters = await readPoolQueue(project.host, key, ticket?.ticket);
        }
        return { taken, waiters };
      });
      if (turn.taken !== undefined) return await preferStatic(taking, turn.taken);
      if (isAborted(options.signal)) throw stoppedWait();
      const { waiters } = turn;
      const own = ticket?.ticket;

      const held = ordered
        .map((workspace) =>
          workspace.holders.length + workspace.unidentified > 0
            ? `"${workspace.name}" by ${describe(workspace.holders) || 'another command'}`
            : `"${workspace.name}" free for a command that asked earlier`
        )
        .join('; ');
      const position = describePosition(waiters, own);
      const waited = Date.now() - startedAt;
      // A pool that holds no workspace the command accepts has none to wait for.
      const none = ordered.length === 0;
      if (waited >= waitMs || none) {
        throw new FireForgeError(
          'lock-timeout',
          `${waitMs > 0 && !none ? `Timed out after ${formatDuration(waitMs)} waiting for` : 'Could not take'} a free workspace: ${none ? 'the pool holds none this command can use' : held}${position}`,
          {
            exitCode: ExitCode.LOCK_TIMEOUT,
            hint: 'Wait for those commands, allow a longer wait with --wait-lock <seconds>, or add a workspace with "fireforge workspace add <name>".',
          }
        );
      }
      if (!notifiedWait) {
        notifiedWait = true;
        options.onWait?.();
        if (isAborted(options.signal)) throw stoppedWait();
      }
      if (
        Date.now() - lastProgress >=
        (lastProgress === startedAt ? PROGRESS_FIRST_MS : PROGRESS_EVERY_MS)
      ) {
        lastProgress = Date.now();
        info(
          `Waiting for a free workspace (${held})${position}: ${formatDuration(waited)} of up to ${formatDuration(waitMs)}.`
        );
      }
      await sleepUntil(Math.max(1, Math.min(pollMs, 1_000, waitMs - waited)), options.signal);
      pollMs = Math.min(pollMs * 2, 1_000);
    }
  } finally {
    await ticket?.leave();
  }
}

/**
 * Runs `body` in a pool workspace leased for its duration: a free workspace
 * on the project's pin, chosen by what the command needs (see the module comment).
 * When none it can use is free it waits in arrival order, naming the holders
 * and its place in the line. A pin with no workspace yet gets its first one
 * created.
 *
 * @param project - The project; its pin selects the workspaces, its checkout is the lessee
 * @param options - See {@link LeaseOptions}
 * @param body - The command's work
 * @throws `lock-timeout` (exit code 15) when no workspace came free in time,
 *   `workspace-not-found`, `workspace-pin-mismatch` or `workspace-static` for
 *   a named one, `pristine-missing` when the first workspace cannot be created
 */
export async function leaseWorkspace<T>(
  project: Project,
  options: LeaseOptions,
  body: (workspace: Workspace) => Promise<T>
): Promise<T> {
  const first = await takeLease(project, options);
  // The lease as it stands: given back and taken again while the body runs.
  const held: { lock: HeldLock | undefined } = { lock: first.lock };
  const name = first.workspace.name;
  const at = place(project.host, name);
  try {
    const handle: LeaseHandle | undefined =
      options.giveBack === true
        ? {
            async giveBack() {
              const { lock } = held;
              if (lock === undefined) return true;
              const open = await pendingJournals(at.dir);
              if (open.length > 0) {
                verbose(`Workspace "${name}" is kept: it holds ${open.join(', ')}.`);
                return false;
              }
              held.lock = undefined;
              await lock.release();
              return true;
            },
            async retake(wait) {
              if (held.lock !== undefined) return true;
              const taking: Taking = {
                project,
                options,
                needs: options.needs ?? 'build',
                staticTried: true,
              };
              const taken = wait
                ? await takeLease(project, { ...options, name })
                : await tryLease(taking, name);
              if (taken === undefined) return false;
              held.lock = taken.lock;
              await claim(project, at);
              await options.prepare?.(workspace);
              return true;
            },
          }
        : undefined;
    if (isAborted(options.signal)) throw stoppedWait();
    await claim(project, at);
    const workspace = workspaceAt(project, {
      name,
      kind: 'pool',
      engineDir: at.engineDir,
      stateDir: at.dir,
      stateFile: at.paths.state,
      lease: handle,
    });
    if (isAborted(options.signal)) throw stoppedWait();
    await options.prepare?.(workspace);
    return await body(workspace);
  } finally {
    await held.lock?.release();
  }
}

/** Records the checkout as the workspace's lessee, and its repository as one the workspace served. */
async function claim(project: Project, at: Place): Promise<void> {
  await updateState(at, workspaceRecord, (record) =>
    record === undefined
      ? undefined
      : {
          ...record,
          lessee: {
            checkout: project.checkout.key,
            root: project.root,
            at: new Date().toISOString(),
          },
        }
  );
  const repository = project.checkout.commonDir;
  await updateState(
    at,
    workspaceUser,
    () => (repository === undefined ? undefined : { repository }),
    { replaceUnreadable: true }
  );
}
