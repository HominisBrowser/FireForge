// SPDX-License-Identifier: EUPL-1.2
/**
 * Host-level backpressure for non-landing runs (`fireforge test` and feedback
 * `fireforge gate --lane`). When configured in `host.json`, yields to an
 * active full landing/deep gate (`yieldToGate`) and/or pauses briefly while
 * the host's one-minute load average exceeds `maxLoadFactor * cpus`.
 */
import { readHostConfig } from '../engine/hostLocks.js';
import { CancelledError, ExitCode, FireForgeError } from '../kernel/errors.js';
import { COMMAND_WAIT_MS } from '../kernel/lock.js';
import { info, verbose, warn } from '../kernel/log.js';
import { isShuttingDown } from '../kernel/signals.js';
import { sleep } from '../kernel/time.js';
import type { Project } from '../project/project.js';
import { hasActiveFullGate } from './gateTurn.js';
import { type LoadSample, sampleLoad } from './hostLoad.js';

/** Default polling interval while waiting on host backpressure. */
const DEFAULT_POLL_MS = 3_000;
/** Cap on waiting solely for ambient host load to drop so non-FireForge load never deadlocks runs. */
const MAX_LOAD_WAIT_MS = 5 * 60_000;

export interface HostBackpressureOptions {
  /** Maximum time to wait in milliseconds (default {@link COMMAND_WAIT_MS}). */
  waitMs?: number | undefined;
  /** Human label for log lines, e.g. `"test run"` or `"feedback gate"`. */
  label: string;
  /** Poll interval override for tests. */
  pollMs?: number | undefined;
  /** Maximum load wait override for tests. */
  maxLoadWaitMs?: number | undefined;
  /** Load sampler override for tests. */
  load?: () => LoadSample | undefined;
  /** Active-gate check override for tests. */
  activeGate?: () => Promise<boolean>;
}

export interface HostBackpressureResult {
  waitedMs: number;
  yieldedToGate: boolean;
  waitedForLoad: boolean;
}

/**
 * Waits according to `host.json` (`yieldToGate` and `maxLoadFactor`) before a
 * standalone test or feedback gate run claims a workspace and starts browsers.
 *
 * @throws `lock-timeout` (exit code 15) when `yieldToGate` is enabled and the
 *   wait expires while a full landing or deep gate is still active
 */
export async function waitForHostCapacity(
  project: Project,
  options: HostBackpressureOptions
): Promise<HostBackpressureResult> {
  const { yieldToGate, maxLoadFactor } = await readHostConfig(project.host);
  if (!yieldToGate && maxLoadFactor === undefined) {
    return { waitedMs: 0, yieldedToGate: false, waitedForLoad: false };
  }
  const waitMs = options.waitMs ?? COMMAND_WAIT_MS;
  const pollMs = Math.max(10, options.pollMs ?? DEFAULT_POLL_MS);
  const sample = options.load ?? sampleLoad;
  const checkGate = options.activeGate ?? (() => hasActiveFullGate(project));
  const started = Date.now();
  const gateDeadline = started + waitMs;
  const loadCap = Math.min(waitMs, options.maxLoadWaitMs ?? MAX_LOAD_WAIT_MS);
  let loadWaitStarted: number | undefined;
  let loggedGate = false;
  let loggedLoad = false;

  while (!isShuttingDown()) {
    const gateActive = yieldToGate && (await checkGate());
    if (gateActive) {
      loadWaitStarted = undefined;
      if (!loggedGate) {
        loggedGate = true;
        info(
          `Host backpressure: waiting for an active landing/deep gate to finish before starting ${options.label} (host.json yieldToGate=true).`
        );
      }
      const remaining = gateDeadline - Date.now();
      if (remaining <= 0) {
        throw new FireForgeError(
          'lock-timeout',
          `Timed out waiting for an active landing/deep gate to finish before starting ${options.label}.`,
          {
            exitCode: ExitCode.LOCK_TIMEOUT,
            hint: 'Wait for the gate to finish, raise --wait-lock, or set yieldToGate to false in host.json.',
          }
        );
      }
      await sleep(Math.min(pollMs, remaining));
      continue;
    }

    const current = maxLoadFactor === undefined ? undefined : sample();
    const overloaded =
      maxLoadFactor !== undefined &&
      current !== undefined &&
      current.load > maxLoadFactor * current.cpus;
    if (overloaded) {
      loadWaitStarted ??= Date.now();
      const loadDeadline = Math.min(loadWaitStarted + loadCap, gateDeadline);
      const loadRemaining = loadDeadline - Date.now();
      if (!loggedLoad) {
        loggedLoad = true;
        info(
          `Host backpressure: load average ${current.load.toFixed(1)} exceeds ${maxLoadFactor}x ${current.cpus} CPUs; waiting for load to settle before starting ${options.label}.`
        );
      }
      if (loadRemaining <= 0) {
        warn(
          `Host backpressure: load average ${current.load.toFixed(1)} stayed above ${maxLoadFactor}x ${current.cpus} CPUs after ${Math.round((Date.now() - loadWaitStarted) / 1000)}s; proceeding with ${options.label}.`
        );
        break;
      }
      await sleep(Math.min(pollMs, loadRemaining));
      continue;
    }
    break;
  }

  if (isShuttingDown()) {
    throw new CancelledError(
      `Interrupted while waiting for host capacity before starting ${options.label}.`
    );
  }

  const waitedMs = Date.now() - started;
  if (loggedGate || loggedLoad) {
    const note = `Host backpressure cleared after ${Math.max(1, Math.round(waitedMs / 1000))}s; starting ${options.label}.`;
    if (waitedMs >= 1000) info(note);
    else verbose(note);
  }
  return { waitedMs, yieldedToGate: loggedGate, waitedForLoad: loggedLoad };
}
