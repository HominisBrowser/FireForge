// SPDX-License-Identifier: EUPL-1.2
/**
 * Where commands read how fast the host runs short processes and file
 * operations, which the load average does not show: a host can answer every
 * `git status` in 200 ms instead of 10 with nothing else running. It is one
 * object so that tests give every host a fast reading, whatever machine they
 * run on. It imports only kernel primitives and the git environment, so
 * loading it loads nothing else of the project.
 */
import { performance } from 'node:perf_hooks';

import { exists, makeTempDir, remove } from '../kernel/fs.js';
import { verbose } from '../kernel/log.js';
import { run } from '../kernel/process/spawn.js';
import { sleep } from '../kernel/time.js';
import { isolatedGitEnvironment } from './env.js';

/** How many `git status` calls one reading takes. */
const CALLS = 9;

/** How long a whole reading may take, in milliseconds. */
const SPEED_BOUND_MS = 10_000;

/** How long a git call that outlives its deadline gets between SIGTERM and SIGKILL, in milliseconds. */
const KILL_GRACE_MS = 500;

/** How a call ended: with exit code 0, cut off at its deadline, or any other way. */
type GitEnd = 'done' | 'late' | 'failed';

/**
 * Runs `git` with `args` in `cwd` for at most `timeoutMs`, and says how it ended.
 * The call runs under the project's git isolation, so an exported `GIT_DIR` or
 * the user's git configuration reaches neither `init` nor `status`, and a
 * process that ignores SIGTERM is killed after a short grace.
 */
export type GitCall = (args: string[], cwd: string, timeoutMs: number) => Promise<GitEnd>;

const runGit: GitCall = async (args, cwd, timeoutMs) => {
  try {
    const result = await run('git', ['--no-pager', ...args], {
      cwd,
      env: isolatedGitEnvironment(cwd),
      timeoutMs,
      timeoutIsResult: true,
      graceMs: KILL_GRACE_MS,
    });
    if (result.timedOut) return 'late';
    return result.exitCode === 0 ? 'done' : 'failed';
  } catch {
    return 'failed';
  }
};

/** What {@link measureCallMs} reads from, replaceable by a test. */
export interface SpeedProbe {
  git?: GitCall;
  /** A monotonic clock in milliseconds. */
  now?: () => number;
  /** The bound on the whole reading, in milliseconds. */
  boundMs?: number;
}

/**
 * The median wall time of one `git status --porcelain` in a fresh empty
 * repository below `where`, in milliseconds, from nine calls one after
 * another. The repository is removed afterwards. A reading that runs into the
 * bound is the time per call that finished, or the bound when none did.
 *
 * @param where - The directory whose volume is measured
 * @param probe - See {@link SpeedProbe}
 * @returns Undefined when the directory cannot be made or git cannot be run
 */
export async function measureCallMs(
  where: string,
  probe: SpeedProbe = {}
): Promise<number | undefined> {
  const { git = runGit, now = () => performance.now(), boundMs = SPEED_BOUND_MS } = probe;
  if (!(await exists(where))) return undefined;
  let dir: string;
  try {
    dir = await makeTempDir('.fireforge-speed-', where);
  } catch {
    return undefined;
  }
  try {
    const started = now();
    const left = (): number => Math.max(1, Math.ceil(boundMs - (now() - started)));
    const init = await git(['init', '--quiet'], dir, left());
    if (init !== 'done') return init === 'late' ? boundMs : undefined;
    const times: number[] = [];
    const firstCall = now();
    for (let call = 0; call < CALLS && now() - started < boundMs; call += 1) {
      const began = now();
      const ended = await git(['status', '--porcelain'], dir, left());
      if (ended === 'failed') return undefined;
      if (ended === 'late') break;
      times.push(now() - began);
    }
    if (times.length < CALLS) {
      return times.length === 0 ? boundMs : Math.round((now() - firstCall) / times.length);
    }
    return Math.round([...times].sort((a, b) => a - b)[Math.floor(CALLS / 2)] ?? boundMs);
  } finally {
    await remove(dir).catch(() => {
      verbose(`The host speed probe could not remove ${dir}.`);
    });
  }
}

/** The reader of the host's speed. */
export const speedReader: {
  /** The median milliseconds of one `git status` on the volume of `where`; undefined when it cannot be read. */
  callMs: (where: string) => Promise<number | undefined>;
  /** Waits `ms` milliseconds between a slow reading and the one that confirms it. */
  pause: (ms: number) => Promise<void>;
} = {
  callMs: (where) => measureCallMs(where),
  pause: (ms) => sleep(ms),
};
