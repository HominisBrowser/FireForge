// SPDX-License-Identifier: EUPL-1.2
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cliVersion } from '../cli/version.js';
import { touchFile } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { configureLog } from '../kernel/log.js';
import { s } from '../kernel/schema.js';
import { useTempDir } from '../testing/temp.js';
import { cacheKey, cacheWarner, pruneCache, readCached, writeCached } from './cache.js';

const dir = useTempDir();

const RESULT = ['browser/a.mjs: TS2322'];

const schema = s.array(s.string());

describe('the result cache of the strict pass', () => {
  it('answers for its key alone', async () => {
    await writeCached(dir(), 'key', RESULT);
    expect(await readCached(dir(), 'key', schema)).toEqual(RESULT);
    expect(await readCached(dir(), 'other', schema)).toBeUndefined();
  });

  it('gives the same parts one key, and other parts another', async () => {
    expect(await cacheKey(['a', { b: 1 }])).toBe(await cacheKey(['a', { b: 1 }]));
    expect(await cacheKey(['a', { b: 1 }])).not.toBe(await cacheKey(['a', { b: 2 }]));
    // The FireForge build is one of them.
    expect(await cacheKey(['a'])).toBe(hash(JSON.stringify([await cliVersion(), 'a'])));
  });

  it('treats an unreadable entry as a miss, and does nothing without a directory', async () => {
    await writeFile(join(dir(), 'broken.json'), '{ not json');
    await writeFile(join(dir(), 'shape.json'), JSON.stringify([{}]));
    for (const key of ['broken', 'shape'])
      expect(await readCached(dir(), key, schema)).toBeUndefined();
    await writeCached(undefined, 'key', RESULT);
    expect(await readCached(undefined, 'key', schema)).toBeUndefined();
  });

  it('survives a cache that cannot be read, written or pruned, telling the caller', async () => {
    // A directory where the entry file belongs: reading it fails with a real I/O error.
    await mkdir(join(dir(), 'key.json'));
    const failures: unknown[] = [];
    const onFailure = (error: unknown): void => void failures.push(error);
    expect(await readCached(dir(), 'key', schema, onFailure)).toBeUndefined();
    await writeCached(dir(), 'key', RESULT, onFailure);
    expect(failures).toHaveLength(2);
    // The cache directory itself is a file.
    const file = join(dir(), 'file');
    await writeFile(file, '');
    await writeCached(file, 'key', RESULT, onFailure);
    await pruneCache(file, 'key', onFailure);
    expect(await readCached(file, 'key', schema, onFailure)).toBeUndefined();
    expect(failures.length).toBeGreaterThanOrEqual(3);
    // Without a handler the failures are still not thrown.
    await expect(writeCached(file, 'key', RESULT)).resolves.toBeUndefined();
  });

  it('warns once however many operations fail', () => {
    const lines: string[] = [];
    const previous = configureLog({ write: (text) => lines.push(text) });
    try {
      const failed = cacheWarner('/cache');
      failed(new Error('first'));
      failed(new Error('second'));
    } finally {
      configureLog(previous);
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('first');
  });

  it('prunes all but the two entries used last, leaving other files', async () => {
    for (const [minute, key] of ['tree', 'gone', 'queue'].entries()) {
      await writeCached(dir(), key, RESULT);
      await touchFile(join(dir(), `${key}.json`), new Date(2026, 0, 1, 0, minute));
    }
    await writeFile(join(dir(), 'notes.txt'), '');
    // The run found the oldest entry, which makes it the one used last.
    await pruneCache(dir(), 'tree');
    expect((await readdir(dir())).sort()).toEqual(['notes.txt', 'queue.json', 'tree.json']);
  });
});
