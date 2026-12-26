// SPDX-License-Identifier: EUPL-1.2
/**
 * How long each test file took lately, kept per repository under the host's
 * FireForge directory, so that the chunks of a run over several browsers are
 * cut by expected run time and not by the number of files. The worktrees of
 * a repository share it: a new one knows what the others measured. It is a
 * hint: a store that cannot be read or written costs a run nothing but a
 * worse cut.
 */
import { join } from 'node:path';

import { hash } from '../kernel/hash.js';
import { readJsonIfExists, writeJson } from '../kernel/json.js';
import { withLock } from '../kernel/lock.js';
import { s } from '../kernel/schema.js';
import type { Project } from '../project/project.js';

const MAX_ENTRIES = 5_000;
const EWMA_ALPHA = 0.4;
const LOCK_WAIT_MS = 5_000;

/** The entries are judged one by one, so a damaged one costs no other. */
const storeSchema = s.object({ version: s.literal(1), files: s.record(s.unknown()) });

/** What the store of a project is found by. */
type StoreOwner = Pick<Project, 'host' | 'checkout'>;

const storeId = ({ checkout }: StoreOwner): string =>
  hash(checkout.commonDir ?? checkout.key).slice(0, 16);

const storePath = (project: StoreOwner): string =>
  join(project.host.root, 'durations', `${storeId(project)}.json`);

/** How long each test file of the project's repository took lately, in milliseconds. */
export async function readTestDurations(project: StoreOwner): Promise<Map<string, number>> {
  const store = await readJsonIfExists(storePath(project), storeSchema).catch(() => undefined);
  const result = new Map<string, number>();
  for (const [test, value] of Object.entries(store?.files ?? {})) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 1) result.set(test, value);
  }
  return result;
}

/** Takes the durations of a run's files into the store, under a lock so that runs beside each other lose no update. */
export async function saveDispatchDurations(
  project: StoreOwner,
  dispatches: readonly { files: readonly { test: string; durationMs?: number }[] }[]
): Promise<void> {
  const measured = new Map<string, number>();
  for (const { test, durationMs = 0 } of dispatches.flatMap((dispatch) => dispatch.files)) {
    if (durationMs > 0) measured.set(test, durationMs);
  }
  if (measured.size === 0) return;
  try {
    await withLock(
      join(project.host.locks, `durations-${storeId(project)}`),
      { label: 'test durations', waitMs: LOCK_WAIT_MS },
      async () => {
        const current = await readTestDurations(project);
        for (const [test, ms] of measured) {
          const prior = current.get(test) ?? ms;
          // Removed first, so that the file is among the newest entries, which are the ones kept.
          current.delete(test);
          current.set(test, Math.max(10, Math.round(prior * (1 - EWMA_ALPHA) + ms * EWMA_ALPHA)));
        }
        const files = Object.fromEntries([...current].slice(-MAX_ENTRIES));
        await writeJson(storePath(project), { version: 1, files });
      }
    );
  } catch {
    // A hint that was not kept fails no test run.
  }
}
