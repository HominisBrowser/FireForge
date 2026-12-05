// SPDX-License-Identifier: EUPL-1.2
/** Releasing a lock on a disk that takes no new directory entry. */
import { readdir, utimes } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTempDir } from '../testing/temp.js';
import type { LogConfig } from './log.js';

const full = vi.hoisted(() => ({ link: false, utimes: false }));

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  const noSpace = (): Error =>
    Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  return {
    ...actual,
    link: (from: string, to: string) =>
      full.link && to.endsWith('.free') ? Promise.reject(noSpace()) : actual.link(from, to),
    utimes: (...args: Parameters<typeof actual.utimes>) =>
      full.utimes ? Promise.reject(noSpace()) : actual.utimes(...args),
  };
});

// The shared test setup loads the lock module before this file's mock exists.
vi.resetModules();
const { acquireLock, readLockStatus, tryAcquireLock } = await import('./lock.js');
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
