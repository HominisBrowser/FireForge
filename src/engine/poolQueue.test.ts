// SPDX-License-Identifier: EUPL-1.2
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ownIdentity } from '../kernel/process/identity.js';
import { arrivedBefore } from '../kernel/tickets.js';
import { useTempDir } from '../testing/temp.js';
import { joinPoolQueue, readPoolQueue, readPoolWaiters } from './poolQueue.js';

const dir = useTempDir();
const host = (): { locks: string } => ({ locks: join(dir(), 'locks') });
const PIN = 'firefox-esr-140.9.0esr';
const queueDir = (): string => join(host().locks, `pool-queue-${PIN}`);

/** A pid that existed a moment ago and is certainly gone now. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await once(child, 'exit');
  return child.pid ?? 0;
}

const forge = async (ticket: string, pid: number): Promise<string> => {
  await mkdir(queueDir(), { recursive: true });
  const path = join(queueDir(), ticket);
  await writeFile(
    path,
    JSON.stringify({
      pid,
      checkout: '/work/forged',
      since: '2026-01-01T00:00:00.000Z',
      needs: 'build',
    })
  );
  return path;
};

describe('the line for a workspace', () => {
  it('orders tickets by when the wait began, then by name', () => {
    expect(arrivedBefore('100-7-b', '200-3-a')).toBe(true);
    expect(arrivedBefore('200-3-a', '100-7-b')).toBe(false);
    expect(arrivedBefore('100-7-a', '100-7-b')).toBe(true);
    expect(arrivedBefore('100-7-a', '100-7-a')).toBe(false);
  });

  it('lists the waiters in arrival order with what each asked for, and lets one leave', async () => {
    expect(await readPoolQueue(host(), PIN)).toEqual([]);
    const late = await joinPoolQueue(host(), PIN, {
      startedAt: 2_000,
      checkout: '/work/late',
      needs: 'source',
      command: 'check',
    });
    const early = await joinPoolQueue(host(), PIN, {
      startedAt: 1_000,
      checkout: '/work/early',
      needs: 'build',
      workspace: 'w1',
    });
    // A ticket records its writer's start where the platform has a process identity to read.
    const identity = await ownIdentity();
    expect(await readPoolQueue(host(), PIN)).toEqual([
      {
        ticket: early?.name,
        pin: PIN,
        pid: process.pid,
        ...(identity === undefined ? {} : { start: identity.start }),
        checkout: '/work/early',
        since: '1970-01-01T00:00:01.000Z',
        needs: 'build',
        workspace: 'w1',
      },
      expect.objectContaining({ ticket: late?.name, command: 'check', needs: 'source' }),
    ]);
    expect((await readPoolWaiters(host())).map((waiter) => waiter.checkout)).toEqual([
      '/work/early',
      '/work/late',
    ]);
    await early?.leave();
    expect((await readPoolQueue(host(), PIN)).map((waiter) => waiter.checkout)).toEqual([
      '/work/late',
    ]);
    await late?.leave();
    expect(await readPoolWaiters(host())).toEqual([]);
  });

  it('removes the ticket of a waiter that died', async () => {
    await forge(`1-${await deadPid()}-crashed`, await deadPid());
    expect(await readPoolQueue(host(), PIN)).toEqual([]);
    expect(await readdir(queueDir())).toEqual([]);
  });

  it('skips a live waiter that stopped refreshing its ticket, but never the reader itself', async () => {
    const ticket = `1-${process.pid}-stopped`;
    const path = await forge(ticket, process.pid);
    const old = new Date(Date.now() - 60_000);
    await utimes(path, old, old);
    expect(await readPoolQueue(host(), PIN)).toEqual([]);
    expect((await readPoolQueue(host(), PIN, ticket)).map((waiter) => waiter.ticket)).toEqual([
      ticket,
    ]);
    // It may resume, so its ticket stays.
    expect(await readdir(queueDir())).toEqual([ticket]);
  });

  it('ignores what is not a ticket, and a ticket that cannot be read', async () => {
    await mkdir(queueDir(), { recursive: true });
    await writeFile(join(queueDir(), 'notes.txt'), 'x');
    await writeFile(join(queueDir(), `5-${process.pid}-damaged`), '{');
    expect(await readPoolQueue(host(), PIN)).toEqual([]);
  });
});
