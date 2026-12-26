// SPDX-License-Identifier: EUPL-1.2
/**
 * Building a workspace, in full ({@link build}) or as far as it is behind its
 * engine ({@link ensureBuilt}): write the mozconfig, discard an object
 * directory that was configured at another path, run mach, a compile under a
 * host build slot, and record the baseline staleness is measured from.
 */
import { release } from 'node:os';
import { join } from 'node:path';

import { diskReader, GIB } from '../kernel/disk.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { appendText, exists } from '../kernel/fs.js';
import { info, verbose, warn } from '../kernel/log.js';
import { signalName } from '../kernel/signals.js';
import { formatDuration } from '../kernel/time.js';
import { unpackagedChanges } from './audit.js';
import { holdCompileLocks, type HostHold, withCompileLocks } from './hostLocks.js';
import { machFailure, type MachResult, runMach } from './mach.js';
import { renderMozconfig, writeMozconfig } from './mozconfig.js';
import { configuredDarwin, discardMovedObjdir } from './objdir.js';
import {
  type BuildKind,
  type BuildStaleness,
  buildStaleness,
  markBuilding,
  readBuildBaseline,
  recordBuild,
  snapshotEngine,
  type StaleBuild,
} from './staleness.js';
import type { Workspace } from './workspace.js';

/** A first full build writes about this much. */
const FULL_BUILD_BYTES = 20 * GIB;

/** How a build runs. */
interface BuildOptions {
  /** Parallel compile jobs; default `build.jobs`, else mach's choice. */
  jobs?: number | undefined;
  /** How long to wait for each host lock a compile takes, in milliseconds (default: as long as a build takes). */
  waitMs?: number | undefined;
}

/** How a workspace is brought to a build that matches its engine. */
interface EnsureOptions extends BuildOptions {
  /** Run the smallest build that catches up; a stale build is refused otherwise. */
  build?: boolean | undefined;
  /** The engine's tree, when the caller has just captured it. */
  tree?: string | undefined;
}

/** What a build did. */
export interface BuildResult {
  /** The build that ran. */
  kind: BuildKind;
  /** Why the build that catches up is a full one, when that was asked for. */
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
  return ` (killed by ${signalName(exitCode - 128)}: interrupted from outside, not a compile error)`;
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

/**
 * A build step that finds no `ALLDEFINES` in `config.statusd`, which every configure writes. No
 * build repairs that by itself, so each later command in the workspace fails the same way.
 */
const NOT_CONFIGURED = /\bKeyError: "?'ALLDEFINES'/;

/** Runs a mach build, and once more after a configure when it found the configuration incomplete. */
async function runConfigured(workspace: Workspace, args: readonly string[]): Promise<MachResult> {
  const result = await runMach(workspace, args);
  if (result.exitCode === 0 || !NOT_CONFIGURED.test(`${result.stdout}\n${result.stderr}`)) {
    return result;
  }
  warn(
    `The configuration of workspace "${workspace.name}" is incomplete: configuring it again, then building once more.`
  );
  const configured = await runMach(workspace, ['configure']);
  return configured.exitCode === 0 ? runMach(workspace, args) : result;
}

/** What changed since the build, with the first few paths. */
function describeStaleness(staleness: { why: string; paths: readonly string[] }): string {
  const sample = staleness.paths.slice(0, 5).join(', ');
  return `${staleness.why}${sample === '' ? '' : ` (${sample}${staleness.paths.length > 5 ? ', ...' : ''})`}`;
}

/**
 * Builds the workspace's engine in full. The compile holds the quiet lock and
 * a build slot, taken without holding the lease while it waits when the
 * workspace may be given back (see `compileLocks`).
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
  const { locks } = await compileLocks(workspace, options.waitMs);
  try {
    return await runBuild(workspace, undefined, options.jobs);
  } finally {
    await locks.release();
  }
}

/**
 * Runs the build a stale workspace needs. A UI build takes no host lock; a
 * compile takes them as {@link build} does.
 *
 * @returns Undefined when the workspace was given back while it waited for
 *   the locks and another command built it meanwhile
 */
async function catchUp(
  workspace: Workspace,
  judged: StaleBuild,
  options: BuildOptions
): Promise<BuildResult | undefined> {
  if (judged.needs === 'ui') return runBuild(workspace, judged, options.jobs);
  const { locks, retaken } = await compileLocks(workspace, options.waitMs);
  try {
    // Given back and taken again: the engine was brought to the checkout anew, so the build is chosen anew.
    const again = retaken ? await buildStaleness(workspace) : judged;
    if (again.state === 'fresh') return undefined;
    if (again.needs === 'ui') await locks.release();
    return await runBuild(workspace, again, options.jobs);
  } finally {
    await locks.release();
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
  // A configuration that is invalid fails here, not after the wait.
  await renderMozconfig(workspace);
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

/**
 * Discards an object directory configured at another path, and says what a
 * full build will take when that is more than usual.
 *
 * @returns The source directory the discarded object directory was configured for
 */
async function prepareObjdir(workspace: Workspace, kind: BuildKind): Promise<string | undefined> {
  const discardedObjdirOf = await discardMovedObjdir(workspace);
  if (discardedObjdirOf !== undefined) {
    warn(
      `The object directory of workspace "${workspace.name}" was configured for ${discardedObjdirOf}, ` +
        `not ${workspace.engineDir}. A build cannot be moved to another path, so it was removed and this is a full build from nothing.`
    );
  }
  if (kind === 'ui') return discardedObjdirOf;
  if (!(await exists(workspace.objDir))) {
    const free = await diskReader.free(workspace.engineDir);
    if (free !== undefined && free < FULL_BUILD_BYTES) {
      warn(
        `Only ${Math.floor(free / GIB)} GB are free at ${workspace.engineDir}; a first full build needs about 20 GB.`
      );
    }
  }
  const darwin = await configuredDarwin(workspace.objDir);
  if (darwin !== undefined && darwin !== release()) {
    info(
      `Workspace "${workspace.name}" was configured on Darwin ${darwin} and this host runs ${release()}: ` +
        'if this build configures again, it compiles every C++ source anew.'
    );
  }
  return discardedObjdirOf;
}

/**
 * Runs the build that `judged` calls for, or a full one, the locks it needs
 * already held, and records it.
 */
async function runBuild(
  workspace: Workspace,
  judged: StaleBuild | undefined,
  requestedJobs: number | undefined
): Promise<BuildResult> {
  const { project } = workspace;
  const kind = judged?.needs ?? 'full';
  const escalated = judged !== undefined && kind === 'full' ? describeStaleness(judged) : undefined;
  const backend = kind === 'ui' && judged?.backend === true;
  await writeMozconfig(workspace);
  const discardedObjdirOf = await prepareObjdir(workspace, kind);
  const previous = await readBuildBaseline(workspace);
  const jobs = requestedJobs ?? project.config.build?.jobs;
  const args =
    kind === 'ui'
      ? ['build', 'faster']
      : ['build', ...(jobs === undefined ? [] : ['-j', String(jobs)])];
  const startedAt = Date.now();
  // A compile may have waited for its locks since it was judged, and takes long enough to look again.
  const snapshot = await snapshotEngine(workspace, kind === 'ui' ? judged?.tree : undefined);
  // Left in place by a build that fails or is killed: the output it replaced is no build any record vouches for.
  await markBuilding(workspace, kind);
  if (backend) {
    // A moz.build lists other test manifests or script modules: the backend that installs them is regenerated first.
    info(`Running mach build-backend in workspace "${workspace.name}".`);
    const regenerated = await runMach(workspace, ['build-backend']);
    if (regenerated.exitCode !== 0) {
      throw buildFailure('mach build-backend', regenerated, Date.now() - startedAt);
    }
  }
  info(`Running mach ${args.join(' ')} in workspace "${workspace.name}".`);
  const result = await runConfigured(workspace, args);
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
      ...(backend ? { backend: true } : {}),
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
 * `build` asks for the smallest build that catches up.
 *
 * @param workspace - The workspace
 * @param options - `build` builds instead of refusing; `judged` is the
 *   answer of {@link buildStaleness} when the caller has just asked for it,
 *   and `tree` the engine's tree when the caller has just captured that; the
 *   rest is for the build
 * @returns The build that ran, or undefined when the build was fresh
 * @throws `build-stale` naming what changed and the build that catches up,
 *   and what {@link build} throws
 */
export async function ensureBuilt(
  workspace: Workspace,
  options: EnsureOptions & { judged?: BuildStaleness } = {}
): Promise<BuildResult | undefined> {
  const staleness = options.judged ?? (await buildStaleness(workspace, options.tree));
  if (staleness.state === 'fresh') return undefined;
  if (options.build === true) {
    const smallest = staleness.needs === 'ui' ? 'A UI build' : 'A full build';
    info(`${smallest} is needed: ${describeStaleness(staleness)}.`);
    return catchUp(workspace, staleness, options);
  }
  throw staleRefusal(workspace, staleness);
}

/**
 * Judges the engine once more after a build. An edit made while the build ran
 * may be in it, in part or not at all. The build stays owed then, since taking
 * the edit back would leave a tree that looks built.
 *
 * @param workspace - The workspace
 * @param tree - The engine's tree when the caller has just captured it
 */
export async function judgeAfterBuild(
  workspace: Workspace,
  tree?: string
): Promise<BuildStaleness> {
  const after = await buildStaleness(workspace, tree);
  if (after.state === 'stale') await markBuilding(workspace, after.needs);
  return after;
}

/**
 * Makes sure the build holds the engine for a command that reads both. An
 * edit made while the build ran is refused ({@link judgeAfterBuild}).
 *
 * @param workspace - The workspace
 * @param options - As for {@link ensureBuilt}; `idle` is awaited before a build starts
 * @returns The build that ran, if one did, and the engine's tree as it was judged
 * @throws What {@link ensureBuilt} throws
 */
export async function ensureBuiltTree(
  workspace: Workspace,
  options: EnsureOptions & { idle?: () => Promise<void> } = {}
): Promise<{ built: BuildKind | undefined; tree: string }> {
  const judged = await buildStaleness(workspace, options.tree);
  if (judged.state === 'fresh') return { built: undefined, tree: judged.tree };
  if (options.build === true) await options.idle?.();
  const built = (await ensureBuilt(workspace, { ...options, judged }))?.kind;
  const after = await judgeAfterBuild(workspace);
  if (after.state === 'stale') {
    throw built === undefined
      ? staleRefusal(workspace, after)
      : new FireForgeError(
          'build-stale',
          `The engine of workspace "${workspace.name}" was edited while it was built: ${describeStaleness(after)}.`,
          { hint: 'Run the command again: it builds what is missing.' }
        );
  }
  return { built, tree: after.tree };
}

/** The refusal of a stale build, naming what changed and the build that catches up. */
function staleRefusal(workspace: Workspace, staleness: StaleBuild): FireForgeError {
  return new FireForgeError(
    'build-stale',
    `The build of workspace "${workspace.name}" is older than its engine: ${describeStaleness(staleness)}.`,
    {
      exitCode: ExitCode.GENERAL_ERROR,
      hint: `Run "fireforge build${staleness.needs === 'ui' ? ' --ui' : ''}" first. "run" and "package" build first with --build; "test" builds first unless --no-build is passed.`,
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
