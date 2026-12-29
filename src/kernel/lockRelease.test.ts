// SPDX-License-Identifier: EUPL-1.2
/** Releasing a lock on a disk that takes no new directory entry, and in a process with too many files open. */
import { readdir, utimes } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTempDir } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import type { HeldLock } from './lock.js';
import type { LogConfig } from './log.js';

const full = vi.hoisted(() => ({ link: false, utimes: false, refused: 0 }));
/** Runs once, right before a shared taker that is in the gate leaves its record. */
const inGate = vi.hoisted(() => ({ hook: undefined as (() => Promise<void>) | undefined }));
/** What fails once, with the error of a process that has too many files open, after a shared taker left its record. */
const next = vi.hoisted(() => ({ armed: [] as string[], failing: new Set<string>() }));

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  const noSpace = (): Error =>
    Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  const tooMany = (what: string): void => {
    if (next.failing.delete(what)) {
      throw Object.assign(new Error(`EMFILE: too many open files, ${what}`), { code: 'EMFILE' });
    }
  };
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (typeof args[0] === 'string' && args[0].includes('gate.')) tooMany('readFile');
      return actual.readFile(...args);
    },
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      if (String(args[0]).endsWith('engine.lock')) tooMany('readdir');
      return actual.readdir(...args);
    },
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (String(args[0]).includes('holder.')) tooMany('rm');
      await actual.rm(...args);
    },
    link: async (from: string, to: string) => {
      if (full.link && to.endsWith('.free')) {
        full.refused += 1;
        throw noSpace();
      }
      if (to.includes('holder.')) {
        const { hook } = inGate;
        inGate.hook = undefined;
        await hook?.();
      }
      await actual.link(from, to);
      if (to.includes('holder.')) for (const what of next.armed.splice(0)) next.failing.add(what);
    },
    utimes: (...args: Parameters<typeof actual.utimes>) =>
      full.utimes ? Promise.reject(noSpace()) : actual.utimes(...args),
  };
});

// The shared test setup loads the lock module before this file's mock exists.
vi.resetModules();
const { acquireLock, readLockStatus, tryAcquireLock, withLockPriority } = await import('./lock.js');
const log = await import('./log.js');

const dir = useTempDir();
const lockPath = (): string => join(dir(), 'locks', 'engine.lock');
const logged: string[] = [];
let previousLog: LogConfig = {};

beforeEach(() => {
  logged.length = 0;
  previousLog = log.configureLog({ write: (text) => logged.push(text) });
});

afterEach(() => {
  full.link = false;
  full.utimes = false;
  full.refused = 0;
  inGate.hook = undefined;
  next.armed.length = 0;
  next.failing.clear();
  log.configureLog(previousLog);
});

describe('releasing a lock on a full disk', () => {
  it('lets the next taker in while the releasing process lives, without the new directory entry', async () => {
    const first = await acquireLock(lockPath());
    full.link = true;
    await expect(first.release()).resolves.toBeUndefined();
    expect(await readdir(lockPath())).toEqual(['gate.1']);
    expect(await readLockStatus(lockPath())).toMatchObject({ holders: [], unidentified: 0 });
    full.link = false;
    const second = await tryAcquireLock(lockPath());
    expect(second).toBeDefined();
    await second?.release();
    expect(logged.join('')).toBe('');
  });

  it('releases a shared hold the same way', async () => {
    full.link = true;
    const shared = await acquireLock(lockPath(), { mode: 'shared' });
    await shared.release();
    full.link = false;
    const exclusive = await tryAcquireLock(lockPath());
    expect(exclusive).toBeDefined();
    await exclusive?.release();
  });

  it('keeps the gate of a waiter that let go of it that way before to the waiter alone', async () => {
    const limited = { mode: 'shared', limit: 1, waitMs: 10_000 } as const;
    const first = await acquireLock(lockPath(), limited);
    full.link = true;
    const waiting = acquireLock(lockPath(), limited);
    await waitUntil(() => full.refused > 0, 'the waiter to let go of the gate');
    full.link = false;
    let exclusive: HeldLock | undefined;
    inGate.hook = async () => {
      exclusive = await withLockPriority('high', () => tryAcquireLock(lockPath()));
    };
    await first.release();
    const second = await waiting;
    expect(exclusive).toBeUndefined();
    expect((await readLockStatus(lockPath())).holders.map((holder) => holder.mode)).toEqual([
      'shared',
    ]);
    await second.release();
  });

  it('warns instead of failing when even the record cannot be marked, and stays held until the process ends', async () => {
    const first = await acquireLock(lockPath());
    full.link = true;
    full.utimes = true;
    await expect(first.release()).resolves.toBeUndefined();
    expect(logged.join('')).toContain('Could not release lock');
    expect(logged.join('')).toContain('it is free again when this command ends');
    full.link = false;
    full.utimes = false;
    expect(await tryAcquireLock(lockPath())).toBeUndefined();
  });

  it('lets a waiter that could not even mark its record go on with the gate it still holds', async () => {
    const limited = { mode: 'shared', limit: 1, waitMs: 10_000 } as const;
    const first = await acquireLock(lockPath(), limited);
    full.link = true;
    full.utimes = true;
    const waiting = acquireLock(lockPath(), limited);
    await waitUntil(() => full.refused > 2, 'the waiter to try again', 5_000);
    full.link = false;
    full.utimes = false;
    await first.release();
    const second = await waiting;
    expect(logged.join('').match(/Could not release lock/g)).toHaveLength(1);
    await second.release();
    const exclusive = await tryAcquireLock(lockPath());
    expect(exclusive).toBeDefined();
    await exclusive?.release();
  });

  it('lets such a waiter go on with its gate also when a landing gate came to stand before it', async () => {
    const limited = { mode: 'shared', limit: 1, waitMs: 3_000 } as const;
    const first = await acquireLock(lockPath(), limited);
    full.link = true;
    full.utimes = true;
    const waiting = acquireLock(lockPath(), limited);
    await waitUntil(() => full.refused > 2, 'the waiter to try again');
    const landing = withLockPriority('high', () => acquireLock(lockPath(), limited));
    await waitUntil(
      async () => (await readLockStatus(lockPath())).waiting === 2,
      'the landing gate to line up'
    );
    full.link = false;
    full.utimes = false;
    await first.release();
    const release = (lock: HeldLock): Promise<void> => lock.release();
    await Promise.all([waiting.then(release), landing.then(release)]);
  });

  it('gives back the gate a shared holder kept, once the disk has room again', async () => {
    full.link = true;
    full.utimes = true;
    const shared = await acquireLock(lockPath(), { mode: 'shared' });
    expect(logged.join('')).toContain('Could not release lock');
    full.link = false;
    full.utimes = false;
    await shared.release();
    const exclusive = await tryAcquireLock(lockPath());
    expect(exclusive).toBeDefined();
    await exclusive?.release();
  });

  it('gives that gate back also when the record of the holder cannot be removed, which its next release does', async () => {
    full.link = true;
    full.utimes = true;
    const shared = await acquireLock(lockPath(), { mode: 'shared' });
    full.link = false;
    full.utimes = false;
    next.failing.add('rm');
    await expect(shared.release()).rejects.toThrow('EMFILE');
    const another = await tryAcquireLock(lockPath(), { mode: 'shared' });
    expect(another).toBeDefined();
    await another?.release();
    await shared.release();
    expect((await readLockStatus(lockPath())).holders).toEqual([]);
  });

  it('gives back the gate of a taker whose record found no room', async () => {
    full.link = true;
    full.utimes = true;
    inGate.hook = () => Promise.reject(new Error('no room for the record'));
    // The disk has room again right after the first try to give the gate back.
    log.configureLog({
      write: () => {
        full.link = false;
        full.utimes = false;
      },
    });
    await expect(acquireLock(lockPath(), { mode: 'shared' })).rejects.toThrow('no room');
    const exclusive = await tryAcquireLock(lockPath());
    expect(exclusive).toBeDefined();
    await exclusive?.release();
  });

  it('reads a record whose time is the epoch as released', async () => {
    const first = await acquireLock(lockPath());
    expect(await tryAcquireLock(lockPath())).toBeUndefined();
    await utimes(join(lockPath(), 'gate.1'), 0, 0);
    const second = await tryAcquireLock(lockPath());
    expect(second).toBeDefined();
    await second?.release();
    await first.release();
  });
});

describe('a shared taker that fails once it left its record', () => {
  it('holds nothing any more, so an exclusive one gets in', async () => {
    next.armed.push('readdir');
    await expect(acquireLock(lockPath(), { mode: 'shared' })).rejects.toThrow('readdir');
    expect(await readLockStatus(lockPath())).toMatchObject({ holders: [], unidentified: 0 });
    const exclusive = await tryAcquireLock(lockPath());
    expect(exclusive).toBeDefined();
    await exclusive?.release();
  });

  it('gives back the gate also when its record cannot be removed', async () => {
    next.armed.push('readdir', 'rm');
    await expect(acquireLock(lockPath(), { mode: 'shared' })).rejects.toThrow('readdir');
    const another = await tryAcquireLock(lockPath(), { mode: 'shared' });
    expect(another).toBeDefined();
    await another?.release();
  });
});

describe('a shared taker that cannot read the record of its gate once', () => {
  it('gives the gate back with its release', async () => {
    next.armed.push('readFile');
    const shared = await acquireLock(lockPath(), { mode: 'shared' });
    await shared.release();
    const exclusive = await tryAcquireLock(lockPath());
    expect(exclusive).toBeDefined();
    await exclusive?.release();
    expect(logged.join('')).toContain('its record cannot be read');
  });
});
