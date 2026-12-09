// SPDX-License-Identifier: EUPL-1.2
/**
 * Where `check` keeps the whole output of a failed step: one directory per
 * run under the project's state directory, one `<step>.log` in it. The
 * terminal and the report keep the last lines of an extra step's output; the
 * log is the part that can no longer be read from them.
 */
import { join } from 'node:path';

import { readHostConfig } from '../engine/hostLocks.js';
import { toError } from '../kernel/errors.js';
import { ensureDir, listDir, pathInfo, remove, writeFile } from '../kernel/fs.js';
import { randomId } from '../kernel/hash.js';
import { warn } from '../kernel/log.js';
import { HOUR_MS, removable } from '../kernel/retention.js';
import type { Project } from '../project/project.js';

/** The logs of one check run. */
export interface CheckLogs {
  /**
   * Writes a step's whole output to `<step>.log` in the run's directory, which
   * the first write creates after pruning the older runs. The log is a copy for
   * a person to read, so a write that fails is reported once and the step keeps
   * its result.
   *
   * @param step - The step's name, which the schema limits to letters, digits and dashes
   * @param text - The step's whole output
   * @returns The log's path, or undefined when it could not be written
   */
  write: (step: string, text: string) => Promise<string | undefined>;
}

/**
 * The run directories of a project: `check/runs/<id>` under its state
 * directory.
 *
 * @param project - The project
 */
function runsRoot(project: Project): string {
  return join(project.paths.stateDir, 'check', 'runs');
}

/** A run's directory name: the time it started, then a random part, so two runs never share one. */
function runId(): string {
  const started = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  return `${started}-${randomId().slice(0, 8)}`;
}

/**
 * Creates a run's directory after dropping the runs past what a host keeps:
 * the same two settings that keep test runs (`keepTestRuns` and
 * `keepRunsHours`), counted over the runs of this project. The run about to
 * start counts as one of the kept.
 *
 * @param project - The project
 */
async function openRun(project: Project): Promise<string> {
  const root = runsRoot(project);
  const { keepTestRuns, keepRunsHours } = await readHostConfig(project.host);
  const previous = await Promise.all(
    (await listDir(root))
      .filter((entry) => entry.kind === 'directory')
      .map(async (entry) => ({
        name: entry.name,
        mtimeMs: (await pathInfo(join(root, entry.name)))?.mtimeMs,
      }))
  );
  for (const old of removable(previous, keepTestRuns - 1, keepRunsHours * HOUR_MS, Date.now())) {
    await remove(join(root, old.name)).catch(() => undefined);
  }
  const dir = join(root, runId());
  await ensureDir(dir);
  return dir;
}

/**
 * The logs of a check that is starting. Nothing is created until a step
 * writes one, so a passing check leaves no directory.
 *
 * @param project - The project
 */
export function checkLogs(project: Project): CheckLogs {
  let opened: Promise<string> | undefined;
  let warned = false;
  return {
    async write(step, text) {
      try {
        const dir = await (opened ??= openRun(project));
        // A run beside this one may have pruned the directory since it opened.
        await ensureDir(dir);
        const path = join(dir, `${step}.log`);
        await writeFile(path, text.endsWith('\n') ? text : `${text}\n`, { durable: false });
        return path;
      } catch (error: unknown) {
        if (!warned) {
          warned = true;
          warn(`The output of a failed check step could not be kept: ${toError(error).message}`);
        }
        return undefined;
      }
    },
  };
}
