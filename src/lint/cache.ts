// SPDX-License-Identifier: EUPL-1.2
/**
 * The result cache of the strict type pass. An entry is keyed by everything
 * the pass goes in with: FireForge's build, the compiler's version and
 * options, the programs, and the text of every file in them. The same input
 * has the same answer, and any change is another key. Entries are
 * disposable: an unreadable one is a miss and is overwritten, and a cache
 * that cannot be read, written or pruned costs speed, never the run. Such a
 * failure goes to the caller's `onFailure` instead of being thrown.
 */
import { join } from 'node:path';

import { cliVersion } from '../cli/version.js';
import { toError } from '../kernel/errors.js';
import {
  exists,
  listDir,
  pathInfo,
  readTextIfExists,
  remove,
  touchFile,
  writeFile,
} from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { parseJson, stringifyJson } from '../kernel/json.js';
import { warn } from '../kernel/log.js';
import type { Schema } from '../kernel/schema.js';

/** Receives the failure of a cache operation that was survived as a miss. */
export type CacheFailure = (error: unknown) => void;

/**
 * A failure handler that warns once, however many cache operations fail.
 *
 * @param cacheDir - The cache directory the warning names
 */
export function cacheWarner(cacheDir: string): CacheFailure {
  let warned = false;
  return (error) => {
    if (warned) return;
    warned = true;
    warn(
      `The lint cache ${cacheDir} could not be used (${toError(error).message}); checking without it.`
    );
  };
}

/**
 * The key of a pass: a digest of its input and of the FireForge build, whose
 * judgement of the diagnostics is part of every result.
 *
 * @param parts - The input, as JSON values
 */
export async function cacheKey(parts: readonly unknown[]): Promise<string> {
  return hash(JSON.stringify([await cliVersion(), ...parts]));
}

const fileOf = (cacheDir: string, key: string): string => join(cacheDir, `${key}.json`);

/**
 * The result recorded under a key.
 *
 * @param cacheDir - The cache directory, or undefined for no cache
 * @param key - From {@link cacheKey}
 * @param schema - What a result looks like
 * @param onFailure - Told of a cache that could not be read, which is a miss
 */
export async function readCached<T>(
  cacheDir: string | undefined,
  key: string,
  schema: Schema<T>,
  onFailure?: CacheFailure
): Promise<T | undefined> {
  if (cacheDir === undefined) return undefined;
  let text: string | undefined;
  try {
    text = await readTextIfExists(fileOf(cacheDir, key));
  } catch (error) {
    onFailure?.(error);
    return undefined;
  }
  if (text === undefined) return undefined;
  try {
    const result = schema.validate(parseJson(text));
    return result.ok ? result.value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Records a result.
 *
 * @param cacheDir - The cache directory, or undefined for no cache
 * @param key - From {@link cacheKey}
 * @param result - The result, as a JSON value
 * @param onFailure - Told of a cache that could not be written, which is skipped
 */
export async function writeCached(
  cacheDir: string | undefined,
  key: string,
  result: unknown,
  onFailure?: CacheFailure
): Promise<void> {
  if (cacheDir === undefined) return;
  try {
    await writeFile(fileOf(cacheDir, key), stringifyJson(result), { durable: false });
  } catch (error) {
    onFailure?.(error);
  }
}

/**
 * Removes every entry but the two used last, after a run over every owned
 * file. In patch mode `lint` judges the queue and `typecheck` the working
 * tree, so two entries answer in turn; the others are of input that no longer
 * exists.
 *
 * @param cacheDir - The cache directory
 * @param key - The key the run used
 * @param onFailure - Told of a cache that could not be pruned, which is left as it is
 */
export async function pruneCache(
  cacheDir: string,
  key: string,
  onFailure?: CacheFailure
): Promise<void> {
  try {
    const own = fileOf(cacheDir, key);
    if (await exists(own)) await touchFile(own);
    const entries: { path: string; usedAt: number }[] = [];
    for (const { name } of await listDir(cacheDir)) {
      const path = join(cacheDir, name);
      if (name.endsWith('.json'))
        entries.push({ path, usedAt: (await pathInfo(path))?.mtimeMs ?? 0 });
    }
    entries.sort((a, b) => b.usedAt - a.usedAt);
    await Promise.all(entries.slice(2).map(({ path }) => remove(path)));
  } catch (error) {
    onFailure?.(error);
  }
}
