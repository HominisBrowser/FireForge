// SPDX-License-Identifier: EUPL-1.2
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { configureLog } from '../kernel/log.js';
import { useTempDir } from '../testing/temp.js';
import { type GitCall, measureCallMs } from './speed.js';

const dir = useTempDir();

/** A clock a test moves, and a git that takes the given milliseconds per call, in order. */
function fakeGit(
  durations: number[],
  fail: 'never' | 'init' | 'status' = 'never'
): {
  git: GitCall;
  now: () => number;
  asked: { args: string[]; cwd: string; timeoutMs: number }[];
} {
  let at = 0;
  const asked: { args: string[]; cwd: string; timeoutMs: number }[] = [];
  const git: GitCall = (args, cwd, timeoutMs) => {
    asked.push({ args, cwd, timeoutMs });
    const wanted = durations.shift() ?? 0;
    if (fail === args[0]) {
      at += wanted;
      return Promise.resolve('failed');
    }
    at += Math.min(wanted, timeoutMs);
    return Promise.resolve(wanted <= timeoutMs ? 'done' : 'late');
  };
  return { asked, git, now: () => at };
}

describe('measureCallMs', () => {
  it('is the median of nine git status calls after a git init, in a directory it removes', async () => {
    const fake = fakeGit([500, 30, 10, 90, 20, 70, 40, 50, 60, 80]);
    const reading = await measureCallMs(dir(), fake);
    expect(reading).toBe(50);
    expect(fake.asked.map((call) => call.args[0])).toEqual([
      'init',
      ...Array<string>(9).fill('status'),
    ]);
    expect(fake.asked[1]?.args).toEqual(['status', '--porcelain']);
    expect(fake.asked[1]?.cwd.startsWith(dir())).toBe(true);
    expect(await readdir(dir())).toEqual([]);
  });

  it('reads the time per finished call when the bound runs out, and the bound when none finished', async () => {
    // Init takes 100 ms and two calls 400 each; the third is cut off at the bound: 900 ms over two finished calls.
    const some = fakeGit([100, 400, 400, 400]);
    expect(await measureCallMs(dir(), { ...some, boundMs: 1_000 })).toBe(450);
    const none = fakeGit([100, 5_000]);
    expect(await measureCallMs(dir(), { ...none, boundMs: 1_000 })).toBe(1_000);
    const stuck = fakeGit([5_000]);
    expect(await measureCallMs(dir(), { ...stuck, boundMs: 1_000 })).toBe(1_000);
    expect(await readdir(dir())).toEqual([]);
  });

  it('gives no reading when git cannot be run or the directory cannot be made', async () => {
    expect(await measureCallMs(dir(), fakeGit([1], 'init'))).toBeUndefined();
    expect(await measureCallMs(dir(), fakeGit([1, 1], 'status'))).toBeUndefined();
    // A failure is none of its speed, however long it took.
    const slow = fakeGit([100, 5_000], 'status');
    expect(await measureCallMs(dir(), { ...slow, boundMs: 1_000 })).toBeUndefined();
    expect(await measureCallMs(join(dir(), 'missing'), fakeGit([1]))).toBeUndefined();
    expect(await readdir(dir())).toEqual([]);
  });

  it('reads from a real git in an empty repository and removes the directory', async () => {
    const reading = await measureCallMs(dir());
    expect(reading).toBeGreaterThanOrEqual(0);
    expect(await readdir(dir())).toEqual([]);
  });

  describe('against the real git runner', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('runs git in its own directory whatever repository variables the caller exports', async () => {
      const elsewhere = join(dir(), 'elsewhere');
      const where = join(dir(), 'volume');
      await mkdir(where);
      vi.stubEnv('GIT_DIR', elsewhere);
      vi.stubEnv('GIT_WORK_TREE', elsewhere);
      vi.stubEnv('GIT_INDEX_FILE', join(dir(), 'elsewhere-index'));
      const reading = await measureCallMs(where);
      expect(reading).toBeGreaterThanOrEqual(0);
      expect(await readdir(dir())).toEqual(['volume']);
      expect(await readdir(where)).toEqual([]);
    });

    it.skipIf(process.platform === 'win32')(
      'returns at its bound when git ignores SIGTERM, and kills it',
      async () => {
        const bin = join(dir(), 'bin');
        await mkdir(bin);
        const marker = join(dir(), 'started');
        // A shell that ignores SIGTERM: it starts at once, however loaded the host is.
        const script = [
          '#!/bin/sh',
          `trap '' TERM`,
          `echo $$ > ${JSON.stringify(marker)}`,
          'while :; do sleep 1; done',
          '',
        ].join('\n');
        await writeFile(join(bin, 'git'), script, { mode: 0o755 });
        vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
        // Without a kill after the SIGTERM the call never returns and the test times out.
        expect(await measureCallMs(dir(), { boundMs: 1_000 })).toBe(1_000);
        // The shell is gone, unless the bound passed before it started at all.
        const started = await readFile(marker, 'utf8').catch(() => undefined);
        if (started !== undefined) expect(() => process.kill(Number(started), 0)).toThrow();
      }
    );
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'logs the path of a directory it cannot remove',
    async () => {
      const lines: string[] = [];
      const previous = configureLog({ write: (text) => lines.push(text), verbose: true });
      let stuck: string | undefined;
      const git: GitCall = async (args, cwd) => {
        if (args[0] === 'init') {
          stuck = cwd;
          await mkdir(join(cwd, 'held'));
          await writeFile(join(cwd, 'held', 'file'), 'x');
          await chmod(join(cwd, 'held'), 0o500);
        }
        return 'done';
      };
      try {
        await measureCallMs(dir(), { git });
      } finally {
        configureLog(previous);
        if (stuck !== undefined) await chmod(join(stuck, 'held'), 0o700);
      }
      expect(stuck).toBeDefined();
      expect(lines.join('')).toContain(stuck ?? 'unreachable');
    }
  );
});
