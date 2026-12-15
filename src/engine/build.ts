// SPDX-License-Identifier: EUPL-1.2
/**
 * Building a workspace: write the mozconfig, discard an object directory
 * that was configured at another path, pick the smallest build that is
 * correct, run it under a host build slot, and record the baseline staleness
 * is measured from.
 */
import { constants as osConstants } from 'node:os';
import { join } from 'node:path';

import { diskReader, GIB } from '../kernel/disk.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { appendText, exists } from '../kernel/fs.js';
import { info, verbose, warn } from '../kernel/log.js';
import { formatDuration } from '../kernel/time.js';
import { unpackagedChanges } from './audit.js';
import { holdCompileLocks, type HostHold, withCompileLocks } from './hostLocks.js';
import { machFailure, type MachResult, runMach } from './mach.js';
import { writeMozconfig } from './mozconfig.js';
import { discardMovedObjdir } from './objdir.js';
import {
  type BuildKind,
  buildStaleness,
  markBuilding,
  readBuildBaseline,
  recordBuild,
  snapshotEngine,
} from './staleness.js';
import type { Workspace } from './workspace.js';

/** A first full build writes about this much. */
const FULL_BUILD_BYTES = 20 * GIB;

/** How {@link build} builds. */
export interface BuildOptions {
  /**
   * Rebuild the front end only (`mach build faster`), keeping the compiled
   * browser. A full build runs instead when the workspace needs one.
   */
  ui?: boolean | undefined;
  /** Parallel compile jobs; default `build.jobs`, else mach's choice. */
  jobs?: number | undefined;
  /** How long to wait for each host lock a compile takes, in milliseconds (default: as long as a build takes). */
  waitMs?: number | undefined;
}

/** What {@link build} did. */
export interface BuildResult {
  /** The build that ran. */
  kind: BuildKind;
  /** Why a requested UI build ran as a full build. */
  escalated?: string;
  /**
   * The source directory the object directory had been configured for, when
   * that was another path: it was removed and this build started from nothing.
   */
  discardedObjdirOf?: string;
  durationMs: number;
  /** Changed front-end files that nothing packages (see `audit.ts`). */
  unpackaged: string[];
}

/**
 * An exit status of 128 + N means the process died of signal N: it was
 * interrupted from outside rather than failing, and its log may stop mid-step.
 */
function signalNote(exitCode: number): string {
  if (exitCode <= 128 || exitCode > 192) return '';
  const signal = Object.entries(osConstants.signals).find(([, value]) => value === exitCode - 128);
  return ` (killed by ${signal?.[0] ?? `signal ${exitCode - 128}`}: interrupted from outside, not a compile error)`;
}

function buildFailure(command: string, result: MachResult, durationMs: number): FireForgeError {
  const how = result.timedOut
    ? 'timed out'
    : `exited ${result.exitCode}${signalNote(result.exitCode)}`;
  return new FireForgeError(
    'build-failed',
    `${command} ${how} after ${formatDuration(durationMs)}`,
    { exitCode: ExitCode.BUILD_ERROR, hint: 'The first error in the output above is the cause.' }
  );
}

/** What changed since the build, with the first few paths. */
function describeStaleness(staleness: { why: string; paths: readonly string[] }): string {
  const sample = staleness.paths.slice(0, 5).join(', ');
  return `${staleness.why}${sample === '' ? '' : ` (${sample}${staleness.paths.length > 5 ? ', ...' : ''})`}`;
}

/** A build as chosen: which, why a UI build was escalated, and whether a UI build regenerates the backend first. */
interface ChosenBuild {
  kind: BuildKind;
  escalated?: string;
  backend?: true;
}

/** The build that is correct for what was asked: a UI build only when nothing needs more. */
async function chooseBuild(workspace: Workspace, ui: boolean): Promise<ChosenBuild> {
  if (!ui) return { kind: 'full' };
  const staleness = await buildStaleness(workspace);
  if (staleness.state === 'fresh') return { kind: 'ui' };
  if (staleness.needs === 'ui') {
    return { kind: 'ui', ...(staleness.backend === true ? { backend: true } : {}) };
  }
  const escalated = describeStaleness(staleness);
  warn(`Running a full build instead of a UI build: ${escalated}.`);
  return { kind: 'full', escalated };
}

/**
 * Builds the workspace's engine. A UI build takes no host lock; a compile
 * holds the quiet lock and a build slot, taken without holding the lease
 * while it waits when the workspace may be given back (see `compileLocks`).
 *
 * @param workspace - The workspace
 * @param options - See {@link BuildOptions}
 * @throws `build-failed` (exit code 5) when mach fails, `mozconfig-invalid`
 *   (exit code 2), `lock-timeout` (exit code 15) when the quiet lock, a build
 *   slot or a workspace given back did not come free
 */
export async function build(
  workspace: Workspace,
  options: BuildOptions = {}
): Promise<BuildResult> {
  let locks: HostHold | undefined;
  try {
    let discardedObjdirOf: string | undefined;
    let chosen: ChosenBuild;
    for (;;) {
      await writeMozconfig(workspace);
      discardedObjdirOf = (await discardMovedObjdir(workspace)) ?? discardedObjdirOf;
      chosen = await chooseBuild(workspace, options.ui === true);
      if (chosen.kind === 'ui' || locks !== undefined) break;
      const taken = await compileLocks(workspace, options.waitMs);
      locks = taken.locks;
      // Given back and taken again: the engine was brought to the checkout anew, so the build is chosen anew.
      if (!taken.retaken) break;
    }
    if (chosen.kind === 'ui' && locks !== undefined) {
      await locks.release();
      locks = undefined;
    }
    return await runBuild(workspace, { ...chosen, discardedObjdirOf, jobs: options.jobs });
  } finally {
    await locks?.release();
  }
}

/** The host locks a compile holds, and whether the lease was given back to wait for them. */
interface CompileLocks {
  locks: HostHold;
  /** The workspace was given back meanwhile and taken again. */
  retaken: boolean;
}

const COMPILE_INFO = (workspace: Workspace): Readonly<Record<string, string>> => ({
  command: 'build',
  checkout: workspace.project.root,
  workspace: workspace.name,
});

/** The compile locks if they are free right now, else nothing held. */
async function compileLocksNow(workspace: Workspace): Promise<HostHold | undefined> {
  try {
    return await holdCompileLocks(workspace.project.host, {
      waitMs: 0,
      info: COMPILE_INFO(workspace),
    });
  } catch (error: unknown) {
    if (error instanceof FireForgeError && error.code === 'lock-timeout') return undefined;
    throw error;
  }
}

/**
 * Takes the host locks a compile holds, the quiet lock and a build slot,
 * without holding a workspace another command could use while it waits for
 * them. When they are not free now and the lease may be given back
 * (`Workspace.lease`), it is: the wait for the locks holds no lease, and the
 * lease is taken again only without a wait while the locks are held; when it
 * is taken meanwhile, the locks go back and the wait is for the lease alone.
 * A workspace that cannot be given back waits for the locks with its lease,
 * as a patch-mode engine does.
 */
async function compileLocks(
  workspace: Workspace,
  waitMs: number | undefined
): Promise<CompileLocks> {
  const now = await compileLocksNow(workspace);
  if (now !== undefined) return { locks: now, retaken: false };
  const { host } = workspace.project;
  const hold = { waitMs, info: COMPILE_INFO(workspace) };
  const lease = workspace.lease;
  if (lease === undefined || !(await lease.giveBack())) {
    return { locks: await holdCompileLocks(host, hold), retaken: false };
  }
  info(
    `Workspace "${workspace.name}" is given back while this build waits for the host's quiet lock and a build slot.`
  );
  for (;;) {
    const locks = await holdCompileLocks(host, hold);
    let retaken: boolean;
    try {
      retaken = await lease.retake(false);
    } catch (error: unknown) {
      await locks.release();
      throw error;
    }
    if (retaken) return { locks, retaken: true };
    await locks.release();
    info(`Workspace "${workspace.name}" was taken meanwhile; waiting for it again.`);
    await lease.retake(true);
    const again = await compileLocksNow(workspace);
    if (again !== undefined) return { locks: again, retaken: true };
    if (!(await lease.giveBack())) {
      return { locks: await holdCompileLocks(host, hold), retaken: true };
    }
  }
}

/** Runs the chosen build, the locks it needs already held, and records it. */
async function runBuild(
  workspace: Workspace,
  chosen: ChosenBuild & {
    discardedObjdirOf: string | undefined;
    jobs: number | undefined;
  }
): Promise<BuildResult> {
  const { project } = workspace;
  const { kind, escalated, discardedObjdirOf } = chosen;
  if (discardedObjdirOf !== undefined) {
    warn(
      `The object directory of workspace "${workspace.name}" was configured for ${discardedObjdirOf}, ` +
        `not ${workspace.engineDir}. A build cannot be moved to another path, so it was removed and this is a full build from nothing.`
    );
  }
  const previous = await readBuildBaseline(workspace);

  if (kind === 'full' && !(await exists(workspace.objDir))) {
    const free = await diskReader.free(workspace.engineDir);
    if (free !== undefined && free < FULL_BUILD_BYTES) {
      warn(
        `Only ${Math.floor(free / GIB)} GB are free at ${workspace.engineDir}; a first full build needs about 20 GB.`
      );
    }
  }
  const jobs = chosen.jobs ?? project.config.build?.jobs;
  const args =
    kind === 'ui'
      ? ['build', 'faster']
      : ['build', ...(jobs === undefined ? [] : ['-j', String(jobs)])];
  const startedAt = Date.now();
  const snapshot = await snapshotEngine(workspace);
  // Left in place by a build that fails or is killed: the output it replaced is no build any record vouches for.
  await markBuilding(workspace, kind);
  if (kind === 'ui' && chosen.backend === true) {
    // A moz.build lists other test manifests or script modules: the backend that installs them is regenerated first.
    info(`Running mach build-backend in workspace "${workspace.name}".`);
    const regenerated = await runMach(workspace, ['build-backend']);
    if (regenerated.exitCode !== 0) {
      throw buildFailure('mach build-backend', regenerated, Date.now() - startedAt);
    }
  }
  info(`Running mach ${args.join(' ')} in workspace "${workspace.name}".`);
  const result = await runMach(workspace, args);
  const durationMs = Date.now() - startedAt;
  if (result.exitCode !== 0) throw buildFailure(`mach ${args.join(' ')}`, result, durationMs);

  let unpackaged: string[] = [];
  try {
    unpackaged = await unpackagedChanges(workspace, snapshot.tree, previous?.tree);
  } catch (error: unknown) {
    verbose(`The packaging audit did not run: ${toError(error).message}`);
  }
  if (unpackaged.length > 0) {
    warn(
      `${unpackaged.length} changed file(s) are not packaged into the browser: ${unpackaged.join(', ')}. ` +
        'Register each in a jar.mn or moz.build, or declare it in buildAudit.unpackaged.'
    );
  }
  await recordBuild(workspace, kind, snapshot);
  // Persist host-level build duration telemetry for historical tracking across runs.
  try {
    const entry = JSON.stringify({
      at: new Date().toISOString(),
      checkout: project.root,
      workspace: workspace.name,
      kind,
      ...(escalated === undefined ? {} : { escalated }),
      ...(chosen.backend === true ? { backend: true } : {}),
      durationMs,
    });
    await appendText(join(project.host.root, 'builds.jsonl'), `${entry}\n`);
  } catch {
    // Telemetry write failure never blocks a completed build.
  }
  return {
    kind,
    ...(escalated === undefined ? {} : { escalated }),
    ...(discardedObjdirOf === undefined ? {} : { discardedObjdirOf }),
    durationMs,
    unpackaged,
  };
}

/**
 * Installs Firefox's build dependencies with `mach bootstrap`, which prompts
 * and may ask for elevated rights, so it gets the terminal.
 *
 * @param workspace - Any workspace on the project's pin
 * @throws `mach-failed` (exit code 5) when mach fails
 */
export async function bootstrap(workspace: Workspace): Promise<void> {
  const result = await runMach(workspace, ['bootstrap', '--application-choice', 'browser'], {
    terminal: true,
  });
  if (result.exitCode !== 0) {
    throw machFailure(
      'mach bootstrap',
      result,
      'Fix what the output above names, then run "fireforge bootstrap" again.'
    );
  }
}

/**
 * Makes sure the workspace's build matches its engine before a command uses
 * it. A stale build is refused with the command that fixes it, unless
 * `build` asks for that build to run now, once, as the smallest one that
 * catches up.
 *
 * @param workspace - The workspace
 * @param options - `build` builds instead of refusing; `waitMs` is for the host build slot
 * @returns The build that ran, or undefined when the build was fresh
 * @throws `build-stale` naming what changed and the build that catches up
 */
export async function ensureBuilt(
  workspace: Workspace,
  options: { build?: boolean | undefined; waitMs?: number | undefined } = {}
): Promise<BuildResult | undefined> {
  const staleness = await buildStaleness(workspace);
  if (staleness.state === 'fresh') return undefined;
  const why = describeStaleness(staleness);
  const ui = staleness.needs === 'ui';
  if (options.build === true) {
    info(`Building first: ${why}.`);
    return build(workspace, { ui, waitMs: options.waitMs });
  }
  throw new FireForgeError(
    'build-stale',
    `The build of workspace "${workspace.name}" is older than its engine: ${why}.`,
    {
      exitCode: ExitCode.GENERAL_ERROR,
      hint: `Run "fireforge build${ui ? ' --ui' : ''}" first. "run" and "package" build first with --build; "test" builds first unless --no-build is passed.`,
    }
  );
}

/**
 * Builds the gtest variant of the engine's library, which `mach gtest` links
 * lazily: the make target `recurse_gtest`, run as a compile of its own under
 * a host build slot so the tests that follow hold none. Make decides what is
 * out of date, so a variant that is current costs only that check. The
 * variant lives beside the library the browser loads and is no part of what
 * {@link build} records: staleness is judged without it.
 *
 * @param workspace - A workspace whose build matches its engine ({@link ensureBuilt})
 * @param options - `waitMs` is for the host build slot
 * @throws `build-failed` (exit code 5) when mach fails, `lock-timeout` (exit
 *   code 15) when no build slot came free
 */
export async function buildGtestVariant(
  workspace: Workspace,
  options: { waitMs?: number | undefined } = {}
): Promise<void> {
  const { project } = workspace;
  const jobs = project.config.build?.jobs;
  const args = ['build', ...(jobs === undefined ? [] : ['-j', String(jobs)]), 'recurse_gtest'];
  const startedAt = Date.now();
  const result = await withCompileLocks(
    project.host,
    { waitMs: options.waitMs, info: COMPILE_INFO(workspace) },
    () => {
      info(`Running mach ${args.join(' ')} in workspace "${workspace.name}".`);
      return runMach(workspace, args);
    }
  );
  if (result.exitCode === 0) return;
  const failure = buildFailure(`mach ${args.join(' ')}`, result, Date.now() - startedAt);
  throw new FireForgeError(failure.code, failure.message, {
    exitCode: ExitCode.BUILD_ERROR,
    hint: 'The first error in the output above is the cause. A build configured with --disable-tests has no gtest variant.',
  });
}
