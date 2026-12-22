// SPDX-License-Identifier: EUPL-1.2
/**
 * Host-level backpressure for non-landing runs (`fireforge test` and feedback
 * `fireforge gate --lane`) and for the deep run of a verified commit. When
 * configured in `host.json`, yields to an active landing gate (`yieldToGate`)
 * and/or pauses briefly while the host's one-minute load average exceeds
 * `maxLoadFactor * cpus`. A deep run of a verified commit is waited for by
 * nobody: it holds the turn of the deep ref alone. `fireforge check` and
 * `fireforge typecheck` start beside a landing gate and wait only while its
 * quiet lanes run ({@link waitForQuietLanes}). A landing gate counts wherever
 * on the host it runs from, another clone included.
 *
 * The other half of `yieldToGate` is the gate's: the `fireforge test` runs
 * that were at work when it took its turn are let finish before it leases a
 * workspace ({@link waitForRunningTests}), so neither starts on top of the
 * other.
 */
import { readHostConfig, readHostLocks } from '../engine/hostLocks.js';
import { listWorkspaces } from '../engine/pool.js';
import { CancelledError, ExitCode, FireForgeError } from '../kernel/errors.js';
import { COMMAND_WAIT_MS, type LockHolder, PROGRESS_EVERY_MS } from '../kernel/lock.js';
import { info, verbose, warn } from '../kernel/log.js';
import { isShuttingDown } from '../kernel/signals.js';
import { formatDuration, sleep } from '../kernel/time.js';
import type { HostPaths, Project } from '../project/project.js';
import { describeGate, hasActiveFullGate, landingGates } from './gateTurn.js';
import { type LoadSample, sampleLoad } from './hostLoad.js';
import { type OtherRun, renderOther } from './load.js';
import { VERIFIED_REF } from './record.js';

/** Default polling interval while waiting on host backpressure. */
const DEFAULT_POLL_MS = 3_000;
/** Cap on waiting solely for ambient host load to drop so non-FireForge load never deadlocks runs. */
const MAX_LOAD_WAIT_MS = 5 * 60_000;
/** Cap on a gate's wait for test runs already at work: one left open does not hold a landing. */
const MAX_TESTS_WAIT_MS = 15 * 60_000;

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
  /** How often a wait for a gate says again where that gate is, for tests. */
  repeatMs?: number | undefined;
}

export interface HostBackpressureResult {
  waitedMs: number;
  yieldedToGate: boolean;
  waitedForLoad: boolean;
}

/** Gates as the end of a line; empty when none can be named. */
async function named(gates: readonly LockHolder[]): Promise<string> {
  const lines = await Promise.all(gates.map((gate) => describeGate(gate)));
  return lines.length === 0 ? '' : `: ${lines.join('; ')}`;
}

/** A line said at once and then again at intervals, for a wait whose state changes. */
function repeating(
  everyMs: number = PROGRESS_EVERY_MS
): (line: () => Promise<string>) => Promise<void> {
  let last: number | undefined;
  return async (line) => {
    if (last !== undefined && Date.now() - last < everyMs) return;
    last = Date.now();
    info(await line());
  };
}

/** The end of a wait for a landing gate that took longer than the caller allows. */
const waitedOut = (what: string, label: string): FireForgeError =>
  new FireForgeError(
    'lock-timeout',
    `Timed out waiting for ${what} to finish before starting ${label}.`,
    {
      exitCode: ExitCode.LOCK_TIMEOUT,
      hint: 'Wait for the gate to finish, raise --wait-lock, or set yieldToGate to false in host.json.',
    }
  );

/**
 * Waits according to `host.json` (`yieldToGate` and `maxLoadFactor`) before a
 * standalone test or feedback gate run claims a workspace and starts browsers.
 *
 * @throws `lock-timeout` (exit code 15) when `yieldToGate` is enabled and the
 *   wait expires while a landing gate is still active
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
  const checkGate = options.activeGate ?? (() => hasActiveFullGate(project, [VERIFIED_REF]));
  const started = Date.now();
  const gateDeadline = started + waitMs;
  const loadCap = Math.min(waitMs, options.maxLoadWaitMs ?? MAX_LOAD_WAIT_MS);
  let loadWaitStarted: number | undefined;
  let loggedGate = false;
  let loggedLoad = false;
  const say = repeating(options.repeatMs);

  while (!isShuttingDown()) {
    const gateActive = yieldToGate && (await checkGate());
    if (gateActive) {
      loadWaitStarted = undefined;
      loggedGate = true;
      await say(
        async () =>
          `Host backpressure: waiting for an active landing gate to finish before starting ${options.label} (host.json yieldToGate=true)${await named(await landingGates(project))}.`
      );
      const remaining = gateDeadline - Date.now();
      if (remaining <= 0) throw waitedOut('an active landing gate', options.label);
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

/** The landing gates of other processes running their quiet lanes: they hold the host's quiet lock alone. */
async function quietLandings(project: Project): Promise<LockHolder[]> {
  const { quiet } = await readHostLocks(project.host);
  const holders = quiet.holders.filter((holder) => holder.mode === 'exclusive');
  if (holders.length === 0) return [];
  const landing = await landingGates(project);
  return landing.filter((gate) => holders.some((holder) => holder.pid === gate.pid));
}

/**
 * Waits while a landing gate runs its quiet lanes, which measure a host at
 * rest, before a static check takes the CPUs. Only with `yieldToGate` in
 * `host.json`, and only for those lanes: the rest of the gate runs beside it.
 *
 * @param project - The project
 * @param options - How long to wait, and what is about to start
 * @throws `lock-timeout` (exit code 15) when the lanes still run after `waitMs`;
 *   `cancelled` when an interrupt arrives while it waits
 */
export async function waitForQuietLanes(
  project: Project,
  options: Pick<HostBackpressureOptions, 'waitMs' | 'label' | 'pollMs'>
): Promise<void> {
  if (!(await readHostConfig(project.host)).yieldToGate) return;
  const waitMs = options.waitMs ?? COMMAND_WAIT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const started = Date.now();
  const say = repeating();
  for (;;) {
    const gates = await quietLandings(project);
    if (isShuttingDown()) {
      throw new CancelledError(`Interrupted while waiting to start ${options.label}.`);
    }
    if (gates.length === 0) return;
    await say(
      async () =>
        `Waiting for the quiet lanes of a landing gate to finish before starting ${options.label} (host.json yieldToGate=true)${await named(gates)}.`
    );
    const remaining = started + waitMs - Date.now();
    if (remaining <= 0) throw waitedOut('the quiet lanes of a landing gate', options.label);
    await sleep(Math.min(pollMs, remaining));
  }
}

/**
 * The `fireforge test` runs that hold a pool workspace, of any project on the host.
 *
 * @param host - The host locations
 * @param own - The process to leave out, this one unless a test says otherwise
 */
export async function runningTests(
  host: HostPaths,
  own: number = process.pid
): Promise<OtherRun[]> {
  const found = new Map<number, OtherRun>();
  for (const workspace of await listWorkspaces(host)) {
    for (const { pid, info: lease } of workspace.holders) {
      if (pid === own || lease['command'] !== 'test' || found.has(pid)) continue;
      const checkout = lease['checkout'];
      found.set(pid, {
        pid,
        command: 'test',
        workspace: workspace.name,
        ...(checkout === undefined ? {} : { checkout }),
      });
    }
  }
  return [...found.values()];
}

/** Options of {@link waitForRunningTests}. */
export interface RunningTestsOptions {
  /** Maximum time to wait in milliseconds (never above fifteen minutes). */
  waitMs?: number | undefined;
  /** Poll interval override for tests. */
  pollMs?: number | undefined;
  /** Running-tests check override for tests. */
  tests?: () => Promise<OtherRun[]>;
}

/**
 * Lets the `fireforge test` runs already at work finish before a full gate
 * leases a workspace. Call it holding the gate's turn, which keeps further
 * test runs of the repository from starting; without `yieldToGate` in
 * `host.json` they would start all the same, so there is nothing to wait
 * for. Feedback runs of `gate --lane` are not waited for.
 *
 * @param project - The project
 * @param options - See {@link RunningTestsOptions}
 * @returns How long it waited, in milliseconds; when the wait runs out the gate goes ahead, with a warning
 * @throws `cancelled` when an interrupt arrives while it waits
 */
export async function waitForRunningTests(
  project: Project,
  options: RunningTestsOptions = {}
): Promise<number> {
  if (!(await readHostConfig(project.host)).yieldToGate) return 0;
  // A pool that cannot be read holds nothing up: the lease that follows reports it.
  const running = (): Promise<OtherRun[]> =>
    (options.tests ?? (() => runningTests(project.host)))().catch(() => []);
  const cap = Math.min(options.waitMs ?? MAX_TESTS_WAIT_MS, MAX_TESTS_WAIT_MS);
  const pollMs = Math.max(10, options.pollMs ?? DEFAULT_POLL_MS);
  const started = Date.now();
  let announced = false;
  for (;;) {
    const tests = await running();
    const waited = Date.now() - started;
    if (isShuttingDown()) {
      throw new CancelledError('Interrupted while waiting for running tests to finish.');
    }
    if (tests.length === 0) {
      if (announced) info(`The tests at work have finished after ${formatDuration(waited)}.`);
      return waited;
    }
    const named = tests.map(renderOther).join(', ');
    if (waited >= cap) {
      warn(
        `Gate: going ahead beside tests still at work after ${formatDuration(waited)}: ${named}.`
      );
      return waited;
    }
    if (!announced) {
      announced = true;
      info(
        `Gate: waiting up to ${formatDuration(cap)} for the tests already at work to finish, holding no workspace (host.json yieldToGate=true): ${named}.`
      );
    }
    await sleep(Math.min(pollMs, cap - waited));
  }
}

/**
 * Whether a deep run should give way: `yieldToGate` is on and a landing gate
 * is at work on the host.
 *
 * @param project - The project
 */
export async function landingAtWork(project: Project): Promise<boolean> {
  const { yieldToGate } = await readHostConfig(project.host);
  return yieldToGate && (await hasActiveFullGate(project, [VERIFIED_REF]));
}
