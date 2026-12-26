// SPDX-License-Identifier: EUPL-1.2
/**
 * The line of commands waiting for a pool workspace of one Firefox, in
 * arrival order. A workspace lease is one lock per workspace, and a command
 * may be able to use several of them, so the order cannot live in any one of
 * those locks: it lives here, as one ticket per waiter in a directory of the
 * host's `locks/` ({@link readTickets}). A waiter that was stopped keeps its
 * place: the others pass it while it does not run, and from the moment it
 * rewrites its ticket again it stands before everyone who arrived after it.
 *
 * Reading the line, deciding by it and trying for a workspace are one step
 * that one command at a time takes ({@link withQueueTurn}), and a command
 * that comes away empty-handed publishes its ticket inside that same step.
 * So nobody decides on a line that another command is about to join from
 * further ahead. The step is a few file operations; nothing that waits,
 * sleeps or copies happens inside it.
 *
 * The line orders the waiters and nothing else: a ticket that cannot be
 * written, or a turn that cannot be taken, never fails a lease; the waiter
 * then contends without it.
 */
import { join } from 'node:path';

import { FireForgeError } from '../kernel/errors.js';
import { listDir } from '../kernel/fs.js';
import { acquireLock, type HeldLock } from '../kernel/lock.js';
import { verbose } from '../kernel/log.js';
import { ownIdentity } from '../kernel/process/identity.js';
import { type Infer, s } from '../kernel/schema.js';
import { type HeldTicket, readTickets, takeTicket } from '../kernel/tickets.js';
import type { HostPaths } from '../project/project.js';

/** What a waiter asks for: any workspace it can build in, or only the source. */
export type WorkspaceNeed = 'build' | 'source';

/**
 * A ticket in the line. Commands of several FireForge versions wait in one
 * line, so a field this version does not know is let through; a ticket whose
 * known fields do not read is passed over.
 */
const WaiterRecord = s.object(
  {
    pid: s.int({ min: 1 }),
    start: s.string().optional(),
    /** The project directory the command runs in. */
    checkout: s.string(),
    command: s.string().optional(),
    /** ISO timestamp of when the command began to wait. */
    since: s.string(),
    needs: s.enum(['build', 'source']),
    /** The one workspace the command asked for by name. */
    workspace: s.string().optional(),
    /** The command takes only a workspace that is built. */
    built: s.boolean().optional(),
    /** Workspaces the command does not take, so nobody behind it waits on its account for one of them. */
    except: s.array(s.string()).optional(),
  },
  { unknownKeys: 'keep' }
);

/** A command waiting for a workspace. */
export type PoolWaiter = Infer<typeof WaiterRecord>;

/** A waiter with its place in the line. */
export interface QueuedWaiter extends PoolWaiter {
  /** The ticket's name, which orders the line. */
  ticket: string;
  /** The pin key of the Firefox it waits for a workspace of. */
  pin: string;
}

const QUEUE_PREFIX = 'pool-queue-';
const TURN_PREFIX = 'pool-turn-';
/** How long a command waits for its turn at the line, which others hold for a few file operations. */
const TURN_WAIT_MS = 15_000;

const queueDir = (host: Pick<HostPaths, 'locks'>, pin: string): string =>
  join(host.locks, `${QUEUE_PREFIX}${pin}`);

/**
 * The live waiters for a workspace of a Firefox, in arrival order. Tickets
 * of processes that are gone are removed.
 *
 * @param host - The host locations
 * @param pin - The pin key
 * @param own - The reader's ticket, which is live whatever its age
 */
export async function readPoolQueue(
  host: Pick<HostPaths, 'locks'>,
  pin: string,
  own?: string
): Promise<QueuedWaiter[]> {
  return (await readTickets(queueDir(host, pin), own)).flatMap(({ name, record }) => {
    const waiter = WaiterRecord.validate(record);
    return waiter.ok ? [{ ...waiter.value, ticket: name, pin }] : [];
  });
}

/**
 * Everyone waiting for a workspace on this host, in arrival order per Firefox.
 * Reading changes nothing but the tickets of processes that are gone.
 *
 * @param host - The host locations
 */
export async function readPoolWaiters(host: Pick<HostPaths, 'locks'>): Promise<QueuedWaiter[]> {
  const waiters: QueuedWaiter[] = [];
  const entries = await listDir(host.locks).catch(() => []);
  for (const { name, kind } of entries) {
    if (kind !== 'directory' || !name.startsWith(QUEUE_PREFIX)) continue;
    waiters.push(...(await readPoolQueue(host, name.slice(QUEUE_PREFIX.length))));
  }
  return waiters;
}

/**
 * Runs `body` as the one command of a Firefox that reads the line, decides
 * by it and tries for a workspace right now. Keep the body short: no wait,
 * no sleep, no copy.
 *
 * @param host - The host locations
 * @param pin - The pin key
 * @param waitMs - The caller's own remaining wait, which caps the wait for the turn
 * @param body - The step
 * @returns What `body` returned; it also runs when the turn could not be taken in time
 */
export async function withQueueTurn<T>(
  host: Pick<HostPaths, 'locks'>,
  pin: string,
  waitMs: number,
  body: () => Promise<T>
): Promise<T> {
  let turn: HeldLock | undefined;
  try {
    turn = await acquireLock(join(host.locks, `${TURN_PREFIX}${pin}`), {
      label: 'workspace line',
      waitMs: Math.min(TURN_WAIT_MS, waitMs),
    });
  } catch (error: unknown) {
    if (!(error instanceof FireForgeError) || error.code !== 'lock-timeout') throw error;
    verbose(`The turn at the line for a workspace of ${pin} did not come; contending without it.`);
  }
  try {
    return await body();
  } finally {
    await turn?.release();
  }
}

/**
 * Takes a place in the line.
 *
 * @param host - The host locations
 * @param pin - The pin key
 * @param waiter - Who waits, for what, since when
 * @returns The ticket, or undefined when the line could not be written
 */
export async function joinPoolQueue(
  host: Pick<HostPaths, 'locks'>,
  pin: string,
  waiter: Omit<PoolWaiter, 'pid' | 'start' | 'since'> & { startedAt: number }
): Promise<HeldTicket | undefined> {
  const { startedAt, ...asked } = waiter;
  const identity = await ownIdentity();
  const record: PoolWaiter = {
    pid: process.pid,
    ...(identity === undefined ? {} : { start: identity.start }),
    ...asked,
    since: new Date(startedAt).toISOString(),
  };
  return takeTicket(queueDir(host, pin), startedAt, record);
}
