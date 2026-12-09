// SPDX-License-Identifier: EUPL-1.2
/**
 * Rolling per-test-file duration weights kept per repository under the host
 * FireForge directory, used to balance multi-browser chunks by expected run
 * time rather than raw file count.
 */
import { join } from 'node:path';

import { readTextIfExists } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { isRecord, parseJson, writeJson } from '../kernel/json.js';
import { withLock } from '../kernel/lock.js';
import type { HostPaths } from '../project/project.js';

const MAX_ENTRIES = 5_000;
const EWMA_ALPHA = 0.4;
const LOCK_WAIT_MS = 5_000;

function durationsPath(host: Pick<HostPaths, 'root'>, repoKey: string): string {
  return join(host.root, 'durations', `${hash(repoKey).slice(0, 16)}.json`);
}

function durationsLockPath(host: Pick<HostPaths, 'root'>, repoKey: string): string {
  return join(host.root, 'durations', `${hash(repoKey).slice(0, 16)}.lock`);
}

/**
 * Reads recorded per-test-file durations (ms) for a repository, ignoring
 * individual malformed entries rather than discarding valid history.
 */
export async function readTestDurations(
  host: Pick<HostPaths, 'root'>,
  repoKey: string
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  try {
    const raw = await readTextIfExists(durationsPath(host, repoKey));
    if (raw === undefined) return result;
    const parsed = parseJson(raw);
    if (!isRecord(parsed) || parsed['version'] !== 1 || !isRecord(parsed['files'])) return result;
    for (const [test, value] of Object.entries(parsed['files'])) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
        result.set(test, value);
      }
    }
  } catch {
    // Opportunistic read: corrupt JSON starts fresh on next write.
  }
  return result;
}

/** Updates rolling per-test-file durations (ms) from completed dispatch file records. */
export async function saveDispatchDurations(
  host: Pick<HostPaths, 'root'>,
  repoKey: string,
  dispatches: readonly { files: readonly { test: string; durationMs?: number }[] }[]
): Promise<void> {
  const measured = new Map<string, number>();
  for (const dispatch of dispatches) {
    for (const file of dispatch.files) {
      if (file.durationMs !== undefined && file.durationMs > 0) {
        measured.set(file.test, file.durationMs);
      }
    }
  }
  await recordTestDurations(host, repoKey, measured);
}

/** Updates rolling per-test-file durations (ms) under a file lock so concurrent lanes do not lose updates. */
async function recordTestDurations(
  host: Pick<HostPaths, 'root'>,
  repoKey: string,
  measured: ReadonlyMap<string, number>
): Promise<void> {
  if (measured.size === 0) return;
  try {
    await withLock(
      durationsLockPath(host, repoKey),
      { label: 'test durations', waitMs: LOCK_WAIT_MS },
      async () => {
        const path = durationsPath(host, repoKey);
        const current = await readTestDurations(host, repoKey);
        for (const [test, ms] of measured) {
          if (!Number.isFinite(ms) || ms <= 0) continue;
          const clamped = Math.max(10, Math.round(ms));
          const prior = current.get(test);
          const next =
            prior === undefined
              ? clamped
              : Math.max(10, Math.round(prior * (1 - EWMA_ALPHA) + clamped * EWMA_ALPHA));
          current.delete(test);
          current.set(test, next);
        }
        const entries = [...current.entries()];
        const trimmed = entries.length > MAX_ENTRIES ? entries.slice(-MAX_ENTRIES) : entries;
        await writeJson(path, { version: 1, files: Object.fromEntries(trimmed) });
      }
    );
  } catch {
    // Duration hints are opportunistic; a write failure never fails a test run.
  }
}
