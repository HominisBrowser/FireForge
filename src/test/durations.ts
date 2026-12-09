// SPDX-License-Identifier: EUPL-1.2
/**
 * Rolling per-test-file duration weights kept per repository under the host
 * FireForge directory, used to balance multi-browser chunks by expected run
 * time rather than raw file count.
 */
import { join } from 'node:path';

import { hash } from '../kernel/hash.js';
import { readJsonIfExists, writeJson } from '../kernel/json.js';
import { s } from '../kernel/schema.js';
import type { HostPaths } from '../project/project.js';

const MAX_ENTRIES = 5_000;
const EWMA_ALPHA = 0.4;

const durationsSchema = s.object({
  version: s.literal(1),
  files: s.record(s.number({ min: 1 })),
});

function durationsPath(host: Pick<HostPaths, 'root'>, repoKey: string): string {
  return join(host.root, 'durations', `${hash(repoKey).slice(0, 16)}.json`);
}

/** Reads recorded per-test-file durations (ms) for a repository; returns empty map on any read failure. */
export async function readTestDurations(
  host: Pick<HostPaths, 'root'>,
  repoKey: string
): Promise<Map<string, number>> {
  const file = await readJsonIfExists(durationsPath(host, repoKey), durationsSchema).catch(
    () => undefined
  );
  if (file === undefined) return new Map();
  return new Map(Object.entries(file.files));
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

/** Updates rolling per-test-file durations (ms) after a green run. Best-effort: never throws. */
async function recordTestDurations(
  host: Pick<HostPaths, 'root'>,
  repoKey: string,
  measured: ReadonlyMap<string, number>
): Promise<void> {
  if (measured.size === 0) return;
  try {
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
  } catch {
    // Duration hints are opportunistic; a write failure never fails a test run.
  }
}
