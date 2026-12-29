// SPDX-License-Identifier: EUPL-1.2
/**
 * Locks between FireForge processes: exclusive, shared, and shared with a limit on holders. A lock
 * is a directory of owner records; {@link GATE_FILE} lists its files.
 *
 * The gate is the one atomic step: whoever owns the highest generation `gate.<n>` holds it. A
 * generation is created complete, by a hard link, and never moved or removed until a higher one
 * exists, so nothing can delete a live claim. An exclusive holder keeps the gate; a shared one
 * passes through it and leaves a record, so an exclusive waiter is not starved.
 *
 * A holder is known by pid and process start. It stays one while a process group it started under
 * the lock still runs, or for a group of `helpersKeepLocks: false` while the group's leader does,
 * unless the lock was taken with `groups: false`. Locks are not reentrant.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { rmSync, writeFileSync } from 'node:fs';
import { link, utimes } from 'node:fs/promises';
import { join } from 'node:path';

import { errnoCode, ExitCode, FireForgeError, toError } from './errors.js';
import { ensureDir, listDir, pathInfo, readTextIfExists, remove, writeFile } from './fs.js';
import { randomId } from './hash.js';
import { isRecord, parseJson } from './json.js';
import { info, verbose, warn } from './log.js';
import {
  isIdentityAlive,
  isProcessAlive,
  isProcessGroupAlive,
  ownIdentity,
  processHasExited,
} from './process/identity.js';
import { onProcessGroup } from './process/spawn.js';
import { type Infer, s } from './schema.js';
import { onShutdown } from './signals.js';
import { arrivedBefore, type HeldTicket, readTickets, takeTicket } from './tickets.js';
import { formatDuration, sleep } from './time.js';

/** How a lock is held. */
export type LockMode = 'exclusive' | 'shared';

/** Priority for lock queue ordering: `high` (full landing/deep gates) waits ahead of `normal`. */
export type LockPriority = 'high' | 'normal';

/** How a lock is taken. */
export interface LockOptions {
  /** `exclusive` (default) or `shared`. */
  mode?: LockMode;
  /** Shared mode only: at most this many holders at once. Omit for no limit. */
  limit?: number;
  /** How long to wait for the lock, in milliseconds (default 30 000). Zero does not wait for a holder. */
  waitMs?: number;
  /** Names the lock in messages: "engine" reads as "the engine lock". */
  label?: string;
  /** Describes this holder to whoever waits on it, such as `{ command: 'build' }`. */
  info?: Readonly<Record<string, string>>;
  /**
   * Whether the process groups this process starts while it holds the lock keep
   * it held once the process is gone (default true). False for a lock that only
   * puts FireForge processes in order, such as a gate's turn to move a ref.
   */
  groups?: boolean;
}

/** A process holding a lock. */
export interface LockHolder {
  pid: number;
  /** Recorded kernel birth identity of the holder, when present on the lock record. */
  start?: string;
  mode: LockMode;
  /** ISO timestamp of when the holder asked for the lock. */
  requestedAt: string;
  info: Readonly<Record<string, string>>;
  /** Set when the process itself is gone: a process group it started, which still runs and keeps the lock. */
  group?: number;
}

/** Who holds a lock and how many wait for it. */
export interface LockStatus {
  holders: LockHolder[];
  /** Holders whose record could not be read. They count as holders. */
  unidentified: number;
  /** Live queued waiters. */
  waiting: number;
}

/** A lock this process holds. */
export interface HeldLock {
  /** Releases the lock. Safe to call more than once. */
  release(): Promise<void>;
}

/**
 * Who holds a lock. Processes of several FireForge versions meet on the
 * host's locks, so a field this version does not know is let through: the
 * holder is still told alive from gone by its pid and start. A record whose
 * known fields do not read stays a holder nobody can identify, and is never
 * reaped.
 */
const OwnerRecord = s.object(
  {
    pid: s.int({ min: 1 }),
    start: s.string().optional(),
    token: s.string({ min: 1 }),
    mode: s.enum(['exclusive', 'shared']),
    requestedAt: s.string(),
    info: s.record(s.string()),
  },
  { unknownKeys: 'keep' }
);
type OwnerRecord = Infer<typeof OwnerRecord>;
/** An owner that still has its lock; see {@link LockHolder} for `group`. */
type Owner = OwnerRecord & Pick<LockHolder, 'group'>;

const POLL_MIN_MS = 10;
const POLL_MAX_MS = 1_000;
/** The longest poll gap of the next two in line: a lock that was let go stands free for no longer. */
const POLL_NEXT_MS = 100;
/** Poll gap behind a shared taker that is only passing through the gate. */
const PASSING_POLL_MS = 5;
/** How long a taker that does not wait gives such a one all the same: it says nothing of whether the lock is free. */
const PASSING_GRACE_MS = 1_000;
/** A probe that may cost a `ps` runs this often; polls in between use the cheap check. */
const THOROUGH_PROBE_MS = 5_000;
/** A waiter's first progress line comes after this long, later ones at {@link PROGRESS_EVERY_MS}. */
const PROGRESS_FIRST_MS = 5_000;
export const PROGRESS_EVERY_MS = 60_000;

/** Says, each time it is asked, whether a wait that began at `startedAt` is due a progress line. */
export function progressDue(startedAt: number): () => boolean {
  let next = startedAt + PROGRESS_FIRST_MS;
  return () => {
    if (Date.now() < next) return false;
    next = Date.now() + PROGRESS_EVERY_MS;
    return true;
  };
}
/**
 * How long a command waits by default for something another command holds
 * (the engine, a workspace, the display, a build slot): long enough for the
 * build holding it to finish, since waiting is what a parallel session
 * wants. Interrupting the wait stops it.
 */
export const COMMAND_WAIT_MS = 2 * 60 * 60 * 1000;
const GATE_ATTEMPTS = 8;
/**
 * The files of a lock's directory; this matches the first two:
 *
 *     gate.<n>               owner record of generation n of the gate
 *     gate.<n>.free          generation n was released
 *                            (so is a `gate.<n>` whose modification time is the epoch)
 *     holder.<token>         owner record of a shared holder
 *     group.<token>.<pgid>   a process group that owner started while holding;
 *                            it says `leader` when only its leader keeps the lock
 *     waiters/<ticket>       a queued waiter
 *     proposal.<pid>.<token> an owner record waiting to be linked into place
 */
const GATE_FILE = /^gate\.(\d+)(\.free)?$/;
/**
 * A generation whose record carries a modification time at or before this
 * was released without its `.free` name. No record is written with one.
 */
const RELEASED_MTIME_MS = 1_000;

/** What the marker of a group says whose leader alone keeps the lock. */
const LEADER_ONLY = 'leader';

const gatePath = (dir: string, generation: number): string => join(dir, `gate.${generation}`);
const holderPath = (dir: string, token: string): string => join(dir, `holder.${token}`);
const waitersDir = (dir: string): string => join(dir, 'waiters');

async function names(dir: string): Promise<string[]> {
  return (await listDir(dir)).map((entry) => entry.name);
}

/** A record that exists but cannot be read says nothing about its owner, so it is never reaped. */
async function readRecord(path: string): Promise<OwnerRecord | 'absent' | 'unreadable'> {
  try {
    const text = await readTextIfExists(path);
    if (text === undefined) return 'absent';
    const parsed = OwnerRecord.validate(parseJson(text));
    return parsed.ok ? parsed.value : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

async function liveGroups(dir: string, token: string): Promise<number[]> {
  const prefix = `group.${token}.`;
  const live: number[] = [];
  for (const name of await names(dir)) {
    const pgid = Number(name.slice(prefix.length));
    if (!name.startsWith(prefix) || !Number.isSafeInteger(pgid) || !isProcessGroupAlive(pgid)) {
      continue;
    }
    const leaderOnly = (await readTextIfExists(join(dir, name))) === LEADER_ONLY;
    if (!leaderOnly || isProcessAlive(pgid)) live.push(pgid);
  }
  return live;
}

/** The owner while it keeps its lock, by living or by a group it left behind; undefined once it is gone. */
async function standing(
  dir: string,
  owner: OwnerRecord,
  thorough: boolean
): Promise<Owner | undefined> {
  const alive = thorough ? !(await processHasExited(owner)) : isIdentityAlive(owner);
  if (alive) return owner;
  const [group] = await liveGroups(dir, owner.token);
  return group === undefined ? undefined : { ...owner, group };
}

async function readGate(dir: string): Promise<{ top: number; free: boolean }> {
  let top = 0;
  const released = new Set<number>();
  for (const name of await names(dir)) {
    const match = GATE_FILE.exec(name);
    if (match === null) continue;
    const generation = Number(match[1]);
    top = Math.max(top, generation);
    if (match[2] !== undefined) released.add(generation);
  }
  if (top === 0 || released.has(top)) return { top, free: true };
  const modified = (await pathInfo(gatePath(dir, top)).catch(() => undefined))?.mtimeMs;
  return { top, free: modified !== undefined && modified <= RELEASED_MTIME_MS };
}

/**
 * Removes what a newer generation replaced, group markers no holder owns any
 * more, and proposals whose process is gone.
 */
async function retire(dir: string, generation: number, token: string): Promise<void> {
  const all = await names(dir);
  const owners = new Set([token]);
  for (const name of all) if (name.startsWith('holder.')) owners.add(name.slice('holder.'.length));
  for (const name of all) {
    const gate = GATE_FILE.exec(name);
    const [kind, field] = name.split('.');
    const stale =
      gate !== null
        ? Number(gate[1]) < generation
        : kind === 'group'
          ? !owners.has(field ?? '')
          : kind === 'proposal' && !isProcessAlive(Number(field));
    if (stale) await remove(join(dir, name));
  }
}

type GateAttempt = { generation: number } | { heldBy: Owner | 'unidentified' | 'contended' };

/** Takes the next generation of the gate, or reports who holds the current one. */
async function takeGate(attempt: Attempt, thorough: boolean): Promise<GateAttempt> {
  const { dir, token } = attempt;
  for (let round = 0; round < GATE_ATTEMPTS; round += 1) {
    const { top, free } = await readGate(dir);
    if (!free) {
      const owner = await readRecord(gatePath(dir, top));
      if (owner === 'absent') continue; // A newer generation replaced it.
      if (owner === 'unreadable') return { heldBy: 'unidentified' };
      const holder = await standing(dir, owner, thorough);
      if (holder !== undefined) return { heldBy: holder };
      verbose(`Taking over lock ${dir}: holder PID ${owner.pid} is gone.`);
    }
    const mine = top + 1;
    try {
      await link(attempt.proposal, gatePath(dir, mine));
    } catch (error: unknown) {
      if (errnoCode(error) === 'EEXIST') continue;
      if (errnoCode(error) !== 'ENOENT') throw error;
      // The last try gave the record away, or someone removed the lock directory by hand.
      await writeProposal(attempt);
      continue;
    }
    // Owned from the link on, so a failure below still releases it.
    attempt.gate = mine;
    // A contender working from an old listing can only link a number below
    // the current top; the claim that counts is the highest.
    if ((await readGate(dir)).top > mine) {
      attempt.gate = undefined;
      await remove(gatePath(dir, mine));
      continue;
    }
    await retire(dir, mine, token);
    return { generation: mine };
  }
  return { heldBy: 'contended' };
}

/**
 * Gives back the gate an acquisition holds. One that cannot be given back stays
 * the acquisition's: its next try goes on with it, and its release tries again.
 *
 * @returns Whether the time of its record says so, which holds for every name of that record
 */
async function releaseGate(attempt: Attempt): Promise<boolean> {
  const { dir, gate, token } = attempt;
  if (gate === undefined) return false;
  const held = gatePath(dir, gate);
  const stays = (why: string): false => {
    // Whoever waits takes over once this process is gone. A waiter comes here again at every poll.
    attempt.gate = gate;
    (attempt.warned === true ? verbose : warn)(
      `Could not release lock ${dir} (${why}); it is free again when this command ends.`
    );
    attempt.warned = true;
    return false;
  };
  const owner = (await readGate(dir)).top === gate ? await readRecord(held) : 'absent';
  if (owner === 'unreadable') return stays('its record cannot be read');
  attempt.gate = undefined;
  if (typeof owner === 'string' || owner.token !== token) {
    warn(`Lock ${dir} changed hands while this process held it; leaving it alone.`);
    return false;
  }
  // A second name for the same bytes: letting go needs no new data.
  try {
    await link(held, `${held}.free`);
    return false;
  } catch (error: unknown) {
    if (errnoCode(error) === 'EEXIST') return false;
    // A full disk refuses the new directory entry. The record's own
    // modification time needs none, and reads as released the same way.
    try {
      await utimes(held, 0, 0);
      verbose(`Released lock ${dir} by its record's time: ${toError(error).message}`);
      return true;
    } catch {
      return stays(toError(error).message);
    }
  }
}

/** The shared holders of a lock. With `reap`, records of holders that are gone are removed. */
async function sharedHolders(
  dir: string,
  options: { thorough: boolean; reap: boolean }
): Promise<{ holders: Owner[]; unidentified: number }> {
  const holders: Owner[] = [];
  let unidentified = 0;
  for (const name of await names(dir)) {
    if (!name.startsWith('holder.')) continue;
    const path = join(dir, name);
    const owner = await readRecord(path);
    if (owner === 'absent') continue;
    if (owner === 'unreadable') {
      unidentified += 1;
      continue;
    }
    const holder = await standing(dir, owner, options.thorough);
    if (holder !== undefined) holders.push(holder);
    else if (options.reap) {
      verbose(`Removing shared hold of PID ${owner.pid} on ${dir}: the process is gone.`);
      await remove(path);
    }
  }
  holders.sort((a, b) =>
    a.requestedAt < b.requestedAt ? -1 : a.requestedAt > b.requestedAt ? 1 : 0
  );
  return { holders, unidentified };
}

/** The place a waiter asks for its line's state from. */
interface Place {
  name: string;
  priority: LockPriority;
}

/**
 * The live queue: how many wait, and how many of them stand before `self`,
 * the high-priority waiters first and otherwise in arrival order.
 */
async function readQueue(
  dir: string,
  self?: Place,
  reap = true
): Promise<{ depth: number; ahead: number }> {
  const tickets = await readTickets(waitersDir(dir), self?.name, reap);
  if (self === undefined) return { depth: tickets.length, ahead: 0 };
  const others = tickets.filter((ticket) => ticket.name !== self.name);
  const ahead = others.filter(({ name, record }) => {
    const priority = isRecord(record) && record['priority'] === 'high' ? 'high' : 'normal';
    return priority === self.priority ? arrivedBefore(name, self.name) : priority === 'high';
  });
  return { depth: others.length + 1, ahead: ahead.length };
}

function describeHolders(status: { holders: readonly LockHolder[]; unidentified: number }): string {
  const { holders, unidentified } = status;
  const named = holders.map((holder) => {
    const details = Object.entries(holder.info).map(([key, value]) => `${key}=${value}`);
    const group =
      holder.group === undefined
        ? ''
        : `, which is gone while process group ${holder.group} it started still runs`;
    return `PID ${holder.pid}${details.length > 0 ? ` (${details.join(', ')})` : ''}${group}`;
  });
  if (unidentified > 0) named.push(`${unidentified} unidentified process(es)`);
  return named.length === 0 ? '' : ` held by ${named.join(', ')}`;
}

function describeQueue(queue: { depth: number; ahead: number }): string {
  if (queue.depth <= 1 && queue.ahead === 0) return '';
  const place = queue.ahead === 0 ? 'You are next' : `${queue.ahead} ahead of you`;
  return ` ${place} in a queue of ${queue.depth} (landing gates first, then in arrival order).`;
}

/** Locks this process holds, for the interrupt path and for process-group markers. */
const held = new Map<string, { dir: string; groups: boolean; release: () => Promise<void> }>();
let hooked = false;

function hookProcess(): void {
  if (hooked) return;
  hooked = true;
  // `finally` does not run across `process.exit`, so an interrupted command
  // releases here. A lock that still escapes is taken over once its holder is gone.
  onShutdown('release', async () => {
    for (const lock of [...held.values()]) await lock.release().catch(() => undefined);
  });
  // Synchronous on purpose: the marker must exist before the group can outlive this process.
  onProcessGroup({
    started(pgid, helpersKeepLocks) {
      for (const [token, lock] of held) {
        if (!lock.groups) continue;
        try {
          const says = helpersKeepLocks ? '' : LEADER_ONLY;
          writeFileSync(join(lock.dir, `group.${token}.${pgid}`), says);
        } catch (error: unknown) {
          verbose(
            `Could not record process group ${pgid} on ${lock.dir}: ${toError(error).message}`
          );
        }
      }
    },
    ended(pgid) {
      for (const [token, lock] of held) {
        try {
          rmSync(join(lock.dir, `group.${token}.${pgid}`), { force: true });
        } catch {
          // The marker goes with the lock's release at the latest.
        }
      }
    },
  });
}

async function removeGroupMarkers(dir: string, token: string): Promise<void> {
  for (const name of await names(dir)) {
    if (name.startsWith(`group.${token}.`)) await remove(join(dir, name));
  }
}

/** One acquisition in progress. */
interface Attempt {
  dir: string;
  token: string;
  /** Path of this acquisition's owner record, linked into place when it wins. */
  proposal: string;
  record: OwnerRecord;
  limit: number | undefined;
  /** The gate generation held right now, if any. */
  gate: number | undefined;
  /** A warning said that the gate could not be given back. */
  warned?: boolean;
}

async function writeProposal(attempt: Attempt): Promise<void> {
  for (let round = 0; ; round += 1) {
    try {
      await ensureDir(attempt.dir);
      await writeFile(attempt.proposal, JSON.stringify(attempt.record), { durable: false });
      return;
    } catch (error: unknown) {
      // A removal of the lock directory still under way took it away again,
      // under the write or under the creation of the directory itself. macOS
      // answers EINVAL for a file opened in a directory that is being removed.
      const code = errnoCode(error);
      if ((code !== 'ENOENT' && code !== 'EINVAL') || round >= GATE_ATTEMPTS) throw error;
    }
  }
}

/** What stands in the way of an acquisition. */
interface Blocked {
  holders: LockHolder[];
  unidentified: number;
  /** The obstacle is someone passing through the gate, gone in a moment. */
  passing?: boolean;
}

/** Until when a taker goes on in the face of what blocked it. */
const patience = (startedAt: number, waitMs: number, passing: boolean): number =>
  startedAt + (passing ? Math.max(waitMs, PASSING_GRACE_MS) : waitMs);

/** Tries once. Returns undefined when the lock is now held, otherwise what is in the way. */
async function attemptOnce(attempt: Attempt, thorough: boolean): Promise<Blocked | undefined> {
  const { dir, token } = attempt;
  if (attempt.gate === undefined) {
    const gate = await takeGate(attempt, thorough);
    if ('heldBy' in gate) {
      if (gate.heldBy === 'contended') return { holders: [], unidentified: 0, passing: true };
      if (gate.heldBy === 'unidentified') return { holders: [], unidentified: 1 };
      return { holders: [gate.heldBy], unidentified: 0, passing: gate.heldBy.mode === 'shared' };
    }
    attempt.gate = gate.generation;
  }
  const shared = await sharedHolders(dir, { thorough, reap: true });
  const count = shared.holders.length + shared.unidentified;
  if (attempt.record.mode === 'exclusive') {
    // Keep the gate while the shared holders finish: nobody new gets in.
    return count === 0 ? undefined : shared;
  }
  let spent: boolean;
  try {
    if (attempt.limit === undefined || count < attempt.limit) {
      await link(attempt.proposal, holderPath(dir, token));
      return undefined;
    }
  } finally {
    spent = await releaseGate(attempt);
  }
  // The proposal is that record by another name: a gate taken with it would read as released.
  if (spent) await remove(attempt.proposal);
  return shared;
}

function timeoutError(
  label: string,
  waitMs: number,
  blocked: Blocked,
  queue: { depth: number; ahead: number }
): FireForgeError {
  const waited =
    waitMs > 0 ? `Timed out after ${formatDuration(waitMs)} waiting for` : 'Could not take';
  return new FireForgeError(
    'lock-timeout',
    `${waited} the ${label} lock${describeHolders(blocked)}.${describeQueue(queue)}`,
    {
      exitCode: ExitCode.LOCK_TIMEOUT,
      hint: 'Wait for the other command to finish, or allow a longer wait with --wait-lock <seconds>.',
    }
  );
}

/** Ambient lock priority for nested acquisitions inside `withLockPriority`. */
const lockPriority = new AsyncLocalStorage<LockPriority>();

/** Runs `body` with default lock queue priority set to `priority`. */
export function withLockPriority<T>(priority: LockPriority, body: () => Promise<T>): Promise<T> {
  return lockPriority.run(priority, body);
}

/** The priority a lock asked for here waits with: the one of {@link withLockPriority}, or `normal` outside of it. */
export const currentLockPriority = (): LockPriority => lockPriority.getStore() ?? 'normal';

/** The time the work of {@link tallyingWaits} stood in the line of a lock, in milliseconds. */
const waits = new AsyncLocalStorage<{ ms: number }>();

/**
 * Counts a wait for a lock that began at `since` for the work it was part of.
 *
 * @param since - When the wait began, in milliseconds since the epoch
 */
export function countWait(since: number): void {
  const tally = waits.getStore();
  if (tally !== undefined) tally.ms += Date.now() - since;
}

/**
 * Captures the current wait tally so a parked turn invoked later from outside
 * this async context can both credit its parked duration (`record`) and run
 * its body inside the caller's {@link tallyingWaits} bucket (`enter`).
 */
export function captureWait(): {
  record: () => void;
  enter: <T>(body: () => Promise<T>) => Promise<T>;
} {
  const tally = waits.getStore();
  const since = Date.now();
  return {
    record: () => {
      if (tally !== undefined) tally.ms += Date.now() - since;
    },
    enter: <T>(body: () => Promise<T>): Promise<T> =>
      tally === undefined ? body() : waits.run(tally, body),
  };
}

/**
 * Runs `body` and tells how long it waited for locks that were not free when
 * it asked: the time it stood in their lines, which is none of its work.
 */
export async function tallyingWaits<T>(
  body: () => Promise<T>
): Promise<{ value: T; waitedMs: number }> {
  const tally = { ms: 0 };
  const value = await waits.run(tally, body);
  return { value, waitedMs: tally.ms };
}

/**
 * Polls until the lock is held or the wait is over. Returns the queue ticket
 * to give back. The tickets decide the grant: only the waiter with nobody
 * live ahead of it attempts the lock, so "you are next" is a promise. A queue
 * that cannot be written never fails an acquisition: the waiter then contends
 * without a place in line.
 */
async function waitUntilHeld(
  attempt: Attempt,
  wait: { startedAt: number; waitMs: number; label: string; priority: LockPriority }
): Promise<HeldTicket | undefined> {
  const { dir, record } = attempt;
  const { startedAt, waitMs, label, priority } = wait;
  const lineUp = async (): Promise<{ ticket: HeldTicket | undefined }> => ({
    ticket: await takeTicket(waitersDir(dir), startedAt, {
      pid: process.pid,
      start: record.start,
      ...(priority === 'high' ? { priority } : {}),
    }),
  });
  let queued: { ticket: HeldTicket | undefined } | undefined;
  let pollMs = POLL_MIN_MS;
  let lastThorough = Number.NEGATIVE_INFINITY;
  const dueProgress = progressDue(startedAt);
  try {
    for (;;) {
      const thorough = Date.now() - lastThorough >= THOROUGH_PROBE_MS;
      if (thorough) lastThorough = Date.now();
      // A newcomer without a ticket is judged by the place one would give it: it
      // does not race those already queued for the next free moment.
      const name = queued === undefined ? `${startedAt}-${process.pid}-` : queued.ticket?.name;
      const queue = await readQueue(dir, name === undefined ? undefined : { name, priority });
      // Only the head of the queue contends. Whoever already holds the gate
      // (an exclusive taker waiting out the shared holders) keeps going.
      const blocked =
        attempt.gate !== undefined || queue.ahead === 0
          ? await attemptOnce(attempt, thorough)
          : 'queued';
      if (blocked === undefined) {
        // Only a lock that was not free when it was asked for was waited for.
        if (queued !== undefined) countWait(startedAt);
        return queued?.ticket;
      }
      // A waiter further back did not look at the lock itself; look now, for the message.
      const inTheWay = async (): Promise<Blocked> =>
        blocked === 'queued' ? readLockStatus(dir) : blocked;
      const passing = blocked !== 'queued' && blocked.passing === true;
      const until = patience(startedAt, waitMs, passing);
      if (Date.now() >= until) throw timeoutError(label, waitMs, await inTheWay(), queue);
      // A taker that does not wait is none of the line: others like it would give up behind it.
      if (waitMs > 0) queued ??= await lineUp();
      await queued?.ticket?.heartbeat();
      if (dueProgress()) {
        info(
          `Waiting for the ${label} lock${describeHolders(await inTheWay())}: ` +
            `${formatDuration(Date.now() - startedAt)} of up to ${formatDuration(waitMs)}.` +
            describeQueue(queue)
        );
      }
      const gapMs = passing
        ? PASSING_POLL_MS
        : Math.min(pollMs, queue.ahead <= 1 ? POLL_NEXT_MS : POLL_MAX_MS);
      await sleep(Math.max(1, Math.min(gapMs, until - Date.now())));
      if (!passing) pollMs = Math.min(pollMs * 2, POLL_MAX_MS);
    }
  } catch (error: unknown) {
    await queued?.ticket?.leave();
    throw error;
  }
}

/**
 * Takes a lock, waiting behind the waiters of a higher priority and the earlier ones of its own.
 *
 * @param path - The lock directory, created if absent
 * @returns The held lock. The caller must release it
 * @throws A `lock-timeout` error (exit code 15) naming the holders when the wait expires
 */
export async function acquireLock(path: string, options: LockOptions = {}): Promise<HeldLock> {
  const token = randomId();
  const identity = await ownIdentity();
  const attempt: Attempt = {
    dir: path,
    token,
    proposal: join(path, `proposal.${process.pid}.${token}`),
    record: {
      pid: process.pid,
      ...(identity === undefined ? {} : { start: identity.start }),
      token,
      mode: options.mode ?? 'exclusive',
      requestedAt: new Date().toISOString(),
      info: { ...options.info },
    },
    limit: options.limit,
    gate: undefined,
  };
  /** Lets go of all that was taken, each part whatever becomes of the others. */
  const letGo = async (): Promise<void> => {
    const parts = await Promise.allSettled([
      remove(holderPath(path, token)),
      // A shared holder has the gate too when it could not give it back.
      releaseGate(attempt),
      removeGroupMarkers(path, token),
    ]);
    const failed = parts.find((part) => part.status === 'rejected');
    if (failed !== undefined) throw toError(failed.reason);
  };
  await writeProposal(attempt);
  hookProcess();
  let acquired = false;
  try {
    const waiter = await waitUntilHeld(attempt, {
      startedAt: Date.now(),
      waitMs: options.waitMs ?? 30_000,
      label: options.label ?? path,
      priority: currentLockPriority(),
    });
    acquired = true;
    await waiter?.leave();
  } finally {
    await remove(attempt.proposal).catch(() => undefined);
    // Nobody gets a handle to let go of what was taken.
    if (!acquired) await letGo().catch(() => undefined);
  }

  let released: Promise<void> | undefined;
  const lock: HeldLock = {
    release() {
      released ??= letGo().then(
        () => {
          // Not before: an interrupt waits for the releases of what is held.
          held.delete(token);
        },
        (error: unknown) => {
          released = undefined; // The next call, or an interrupt, tries again.
          throw error;
        }
      );
      return released;
    },
  };
  held.set(token, {
    dir: path,
    groups: options.groups !== false,
    release: () => lock.release(),
  });
  return lock;
}

/**
 * Takes a lock only if it is free right now.
 *
 * @param path - The lock directory
 * @param options - See {@link LockOptions}; `waitMs` is ignored
 * @returns The held lock, or undefined when someone else holds it
 */
export async function tryAcquireLock(
  path: string,
  options: LockOptions = {}
): Promise<HeldLock | undefined> {
  try {
    return await acquireLock(path, { ...options, waitMs: 0 });
  } catch (error: unknown) {
    if (error instanceof FireForgeError && error.code === 'lock-timeout') return undefined;
    throw error;
  }
}

/** Runs `body` while holding a lock, and releases it however `body` ends. */
export async function withLock<T>(
  path: string,
  options: LockOptions,
  body: () => Promise<T>
): Promise<T> {
  const lock = await acquireLock(path, options);
  try {
    return await body();
  } finally {
    await lock.release();
  }
}

/**
 * Reports who holds a lock and how many wait, without taking or changing anything.
 *
 * @param path - The lock directory; a missing one reads as free
 */
export async function readLockStatus(path: string): Promise<LockStatus> {
  const shared = await sharedHolders(path, { thorough: false, reap: false });
  const holders = [...shared.holders];
  let unidentified = shared.unidentified;
  const gate = await readGate(path);
  if (!gate.free) {
    const owner = await readRecord(gatePath(path, gate.top));
    if (owner === 'unreadable') unidentified += 1;
    // A shared holder is in the gate only for the instant it registers.
    else if (owner !== 'absent' && owner.mode === 'exclusive') {
      const holder = await standing(path, owner, false);
      if (holder !== undefined) holders.unshift(holder);
    }
  }
  return {
    holders: holders.map(({ pid, start, mode, requestedAt, info: details, group }) => ({
      pid,
      ...(start === undefined ? {} : { start }),
      mode,
      requestedAt,
      info: details,
      ...(group === undefined ? {} : { group }),
    })),
    unidentified,
    waiting: (await readQueue(path, undefined, false)).depth,
  };
}
