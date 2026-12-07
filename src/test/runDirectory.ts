// SPDX-License-Identifier: EUPL-1.2
/** Where a test run keeps its output: its directory under the workspace state, and the log written there. */
import { join } from 'node:path';

import { readHostConfig, type Workspace } from '../engine/index.js';
import { toError } from '../kernel/errors.js';
import { appendText, ensureDir, listDir, pathInfo, remove, writeFile } from '../kernel/fs.js';
import { randomId } from '../kernel/hash.js';
import { warn } from '../kernel/log.js';
import { HOUR_MS, removable } from '../kernel/retention.js';
import { isRunLive } from './host.js';

/** The run's directory under the workspace state, after pruning older runs. */
export async function openRunDirectory(workspace: Workspace): Promise<{ dir: string; id: string }> {
  const root = join(workspace.stateDir, 'test-runs');
  const id = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')}-${randomId().slice(0, 8)}`;
  const { keepTestRuns, keepRunsHours } = await readHostConfig(workspace.project.host);
  const previous = await Promise.all(
    (await listDir(root))
      // A run of this process that is still at work beside this one keeps its directory.
      .filter((entry) => entry.kind === 'directory' && !isRunLive(entry.name))
      .map(async (entry) => ({
        name: entry.name,
        mtimeMs: (await pathInfo(join(root, entry.name)))?.mtimeMs,
      }))
  );
  // The run about to start counts as one of the kept.
  for (const old of removable(previous, keepTestRuns - 1, keepRunsHours * HOUR_MS, Date.now())) {
    await remove(join(root, old.name)).catch(() => undefined);
  }
  const dir = join(root, id);
  await ensureDir(dir);
  return { dir, id };
}

/** A run's log being written: lines in, and a close that waits for the last write. */
export interface LogSink {
  line: (line: string) => void;
  close: () => Promise<void>;
}

/**
 * Appends lines to a file in arrival order, one write per burst. The file is
 * a copy for a person to read, so a write that fails does not fail the run:
 * it is reported once, and nothing further is written to a file that would
 * have a hole in it.
 */
export function logSink(path: string): LogSink {
  let buffer = '';
  let failed = false;
  let writing: Promise<void> = Promise.resolve();
  const write = (text: string, first: boolean): void => {
    writing = writing
      .then(() => {
        if (failed) return undefined;
        return first ? writeFile(path, text, { durable: false }) : appendText(path, text);
      })
      .catch((error: unknown) => {
        failed = true;
        warn(`The run's output is incomplete in ${path}: ${toError(error).message}`);
      });
  };
  write('', true);
  const flush = (): void => {
    const text = buffer;
    buffer = '';
    if (text !== '') write(text, false);
  };
  return {
    line(line) {
      if (buffer === '') queueMicrotask(flush);
      buffer += `${line}\n`;
    },
    async close() {
      flush();
      await writing;
    },
  };
}
