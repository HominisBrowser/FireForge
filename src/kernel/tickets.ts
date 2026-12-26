// SPDX-License-Identifier: EUPL-1.2
/**
 * A line of waiting processes in arrival order: one file (a ticket) per
 * waiter in a directory.
 *
 * A ticket's name starts with the time its process began to wait, so every
 * reader sorts the line the same way. A waiter rewrites its ticket while it
 * waits. A ticket whose process is gone is removed; one that has merely
 * stopped being rewritten (a stopped process) is skipped, since its owner may
 * resume, and keeps its place for that moment.
 *
 * The line orders and nothing else: a ticket that cannot be written never
 * fails the wait, which then goes on without a place.
 */
import { join } from 'node:path';

import { toError } from './errors.js';
import { listDir, pathInfo, readTextIfExists, remove, writeFile } from './fs.js';
import { randomId } from './hash.js';
import { isRecord, parseJson } from './json.js';
import { verbose } from './log.js';
import { isIdentityAlive } from './process/identity.js';

const HEARTBEAT_MS = 5_000;
/** A ticket not rewritten for this long is skipped: six heartbeats of slack for a loaded host. */
const STALE_MS = 30_000;
const NAME = /^(\d+)-(\d+)-/;

/** A live waiter's ticket. */
export interface Ticket {
  /** The file's name, which orders the line. */
  name: string;
  /** What the waiter wrote, unchecked. */
  record: unknown;
}

/** A process's own place in a line. */
export interface HeldTicket {
  readonly name: string;
  /** Keeps the ticket fresh; call it on every poll. */
  heartbeat(): Promise<void>;
  /** Leaves the line. */
  leave(): Promise<void>;
}

/**
 * Whether ticket `a` arrived before ticket `b`: by the time the wait began,
 * then by name, so every reader agrees.
 *
 * @param a - A ticket's name
 * @param b - Another
 */
export function arrivedBefore(a: string, b: string): boolean {
  const [startA, startB] = [Number(NAME.exec(a)?.[1]), Number(NAME.exec(b)?.[1])];
  return startA === startB ? a < b : startA < startB;
}

/**
 * The live tickets of a line, in arrival order.
 *
 * @param dir - The line's directory
 * @param own - The reader's ticket, which is live whatever its age
 * @param reap - Whether the tickets of processes that are gone are removed
 */
export async function readTickets(dir: string, own?: string, reap = true): Promise<Ticket[]> {
  const now = Date.now();
  const live: Ticket[] = [];
  for (const { name } of await listDir(dir).catch(() => [])) {
    const pid = Number(NAME.exec(name)?.[2]);
    if (Number.isNaN(pid)) continue;
    const path = join(dir, name);
    try {
      const text = await readTextIfExists(path);
      const modified = (await pathInfo(path))?.mtimeMs;
      if (text === undefined || modified === undefined) continue;
      const record = parseJson(text);
      const start = isRecord(record) ? record['start'] : undefined;
      if (name === own) live.push({ name, record });
      else if (!isIdentityAlive({ pid, start: typeof start === 'string' ? start : undefined })) {
        if (reap) await remove(path);
      } else if (now - modified <= STALE_MS) live.push({ name, record });
    } catch {
      // The ticket left the line between the listing and this read, or is damaged.
    }
  }
  return live.sort((a, b) => (arrivedBefore(a.name, b.name) ? -1 : 1));
}

/**
 * Takes a place in a line.
 *
 * @param dir - The line's directory
 * @param startedAt - When the wait began, in epoch milliseconds
 * @param record - What the ticket says; `start` holds the process's start, which tells a reused pid
 * @returns The ticket, or undefined when it could not be written
 */
export async function takeTicket(
  dir: string,
  startedAt: number,
  record: object
): Promise<HeldTicket | undefined> {
  const name = `${startedAt}-${process.pid}-${randomId()}`;
  const path = join(dir, name);
  const content = JSON.stringify(record);
  const write = (): Promise<void> => writeFile(path, content, { durable: false });
  try {
    await write();
  } catch (error: unknown) {
    verbose(`Could not join the line in ${dir}: ${toError(error).message}`);
    return undefined;
  }
  let lastBeat = Date.now();
  return {
    name,
    async heartbeat() {
      if (Date.now() - lastBeat < HEARTBEAT_MS) return;
      lastBeat = Date.now();
      // A rewrite, not a touch: it also recreates a ticket removed while this
      // process was stopped long enough to look dead.
      await write().catch(() => undefined);
    },
    async leave() {
      await remove(path).catch(() => undefined);
    },
  };
}
