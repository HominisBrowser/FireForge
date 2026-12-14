// SPDX-License-Identifier: EUPL-1.2
/**
 * Giving a command its workspace: the project's `engine/` under the engine
 * lock in patch mode, a pool workspace leased and brought to the checkout's
 * owned files in source mode.
 */
import { join } from 'node:path';

import { build, type BuildResult } from '../engine/build.js';
import { type PoolWorkspace, readPool, type UnreadableWorkspace } from '../engine/pool.js';
import { leaseWorkspace } from '../engine/poolLease.js';
import { type QueuedWaiter, readPoolWaiters, type WorkspaceNeed } from '../engine/poolQueue.js';
import { type OldWorkspace, oldWorkspaces } from '../engine/poolRenew.js';
import { setUpWorkspace } from '../engine/setup.js';
import {
  engineLockPath,
  withEngineLock,
  withProjectWorkspace,
  type Workspace,
} from '../engine/workspace.js';
import { loadFurnaceConfig } from '../furnace/config.js';
import {
  applyComponents,
  type ApplyOptions,
  type DeploymentResult,
  hasDeployment,
  undoInterruptedDeployment,
} from '../furnace/deploy.js';
import { typingDrift } from '../furnace/typing.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { exists, listDir } from '../kernel/fs.js';
import { recoverJournal } from '../kernel/journal.js';
import { type LockStatus, readLockStatus } from '../kernel/lock.js';
import { info, verbose } from '../kernel/log.js';
import { type InTurn, inTurns } from '../kernel/turns.js';
import type { HostPaths, Project } from '../project/project.js';
import {
  materialize,
  type PendingChange,
  planMaterializeChanges,
  recordDeployment,
} from '../source/materialize.js';
import { pinnedPristine } from './pristine.js';
import { trackedFiles } from './tracked.js';

/** How a command takes its workspace. */
export interface WorkspaceOptions {
  /** The command, shown to whoever waits on this one. */
  command: string;
  /** How long to wait for the workspace, in milliseconds (default: as long as a build takes). */
  waitMs?: number | undefined;
  /** Source mode: lease this pool workspace rather than the best free one. */
  workspace?: string | undefined;
  /**
   * Source mode: what the command does in the workspace. `build` (default)
   * for one that builds, runs or tests; `source` for one that only reads the
   * engine's source, which then prefers a workspace that holds no build.
   */
  needs?: WorkspaceNeed | undefined;
  /**
   * False for a command that only reads the engine: in patch mode it then
   * shares the engine with other readers. A pool lease is always exclusive.
   */
  write?: boolean | undefined;
  /**
   * Source mode: false leases and materializes the owned files without
   * deploying the components, for a command that inspects or plans the
   * deployment and must find the workspace as it stands (default true).
   */
  deploy?: boolean | undefined;
  /**
   * Source mode: false leases the workspace without materializing owned files
   * or deploying components, for overlay-build runs that lay front-end diffs
   * onto a CoW application clone before falling back to materialization.
   */
  materialize?: boolean | undefined;
  /**
   * Runs right before the workspace is prepared from the checkout, once the
   * lease is held: a command that judges one commit checks here that the
   * checkout is still at it, so a checkout switched away and back while the
   * preparation reads it is caught from both sides.
   */
  before?: (() => Promise<void>) | undefined;
  /**
   * Source mode: lets a compile the command starts give the workspace back
   * while it waits for the host's compile locks, and take it again, brought
   * to the checkout anew (`Workspace.lease`). For a command whose work in the
   * workspace before its build is what the lease's preparation makes; off by
   * default.
   */
  giveBack?: boolean | undefined;
}

/**
 * Runs `body` in the project's workspace, holding it for the duration, with
 * the setup steps the project declares for its workspaces done. Whatever
 * else must be current before the body's work (deployed components, the
 * build) is the body's business.
 *
 * @param project - The project
 * @param options - See {@link WorkspaceOptions}
 * @param body - The command's work
 * @throws `engine-missing` or `pristine-missing` before `download`,
 *   `lock-timeout` (exit code 15), `materialize-drift` when the leased
 *   engine was changed by something other than FireForge,
 *   `workspace-setup-failed` (exit code 14) when a setup step failed
 */
export async function withWorkspace<T>(
  project: Project,
  options: WorkspaceOptions,
  body: (workspace: Workspace) => Promise<T>
): Promise<T> {
  const wait = { command: options.command, waitMs: options.waitMs };
  if (project.mode === 'patches') {
    if (options.workspace !== undefined) {
      throw new FireForgeError(
        'invalid-argument',
        'A patch-mode project builds in its own engine/; it has no pool workspace to select.',
        { exitCode: ExitCode.INVALID_ARGUMENT, hint: 'Leave out --workspace.' }
      );
    }
    return withProjectWorkspace(
      project,
      { ...wait, mode: options.write === false ? 'shared' : 'exclusive' },
      async (workspace) => {
        await options.before?.();
        if (options.write !== false) await undoInterrupted(workspace);
        await setUpWorkspace(workspace);
        return body(workspace);
      }
    );
  }
  return leaseWorkspace(
    project,
    {
      ...wait,
      name: options.workspace,
      needs: options.needs,
      giveBack: options.giveBack,
      prepare: async (workspace) => {
        await options.before?.();
        if (options.materialize === false) {
          await undoInterrupted(workspace);
          await setUpWorkspace(workspace);
          return;
        }
        await (options.deploy === false ? materializeAndSetUp : bringToCheckout)(workspace);
      },
    },
    body
  );
}

/** What {@link withSpareWorkspace} came to. */
type Spare<T> =
  | { taken: true; result: T }
  /** None was free, `why` saying who holds them; or `name` could not be brought to the checkout, for the reason in `why`. */
  | { taken: false; name?: string; why?: string };

/**
 * Runs `body` in one more built workspace, beside the one the command
 * already holds, when one is free right now: leased as any command leases,
 * without waiting unless `waitMs` says how long, and brought to the
 * checkout's source. A patch-mode project has its one engine and no spare.
 *
 * @param project - The project
 * @param options - `command` names the lease; `except` are workspaces not to take;
 *   `waitMs` is how long to wait in the line for one (default: not at all);
 *   `before` checks the checkout right before the workspace is brought to it and
 *   `prepared` checks the workspace once it is
 * @param body - The work in the spare workspace
 * @returns What `body` returned, or that no workspace was taken and why
 * @throws What `body` throws, and an interrupt while the workspace is prepared
 */
export async function withSpareWorkspace<T>(
  project: Project,
  options: {
    command: string;
    except: readonly string[];
    waitMs?: number | undefined;
    /** Runs right before the workspace is brought to the checkout; a workspace it throws for is one the command works without. */
    before?: () => Promise<void>;
    /** Runs once the workspace is prepared; a workspace it throws for is one the command works without. */
    prepared?: (workspace: Workspace) => Promise<void>;
    /** Called once when no spare is immediately free and the lease begins waiting. */
    onWait?: () => void;
    /** Called once a workspace is leased and about to be brought to the checkout. */
    onPrepare?: (name: string) => void;
    /** Stops waiting or preparing cleanly when aborted. */
    signal?: AbortSignal;
  },
  body: (workspace: Workspace) => Promise<T>
): Promise<Spare<T>> {
  if (project.mode === 'patches') return { taken: false };
  // What the lease came to, as far as it got: a body that started owns its own failure.
  const lease: { name?: string | undefined; entered: boolean } = { entered: false };
  const checkAborted = (): void => {
    if (options.signal?.aborted === true) {
      lease.name = undefined;
      throw new FireForgeError('lock-timeout', 'Stopped waiting for a spare workspace.', {
        exitCode: ExitCode.LOCK_TIMEOUT,
      });
    }
  };
  try {
    const result = await leaseWorkspace(
      project,
      {
        command: options.command,
        waitMs: options.waitMs ?? 0,
        built: true,
        except: options.except,
        ...(options.onWait === undefined ? {} : { onWait: options.onWait }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        accept: (workspace) => workspace.built && !options.except.includes(workspace.name),
        prepare: async (workspace) => {
          checkAborted();
          lease.name = workspace.name;
          await options.before?.();
          checkAborted();
          options.onPrepare?.(workspace.name);
          await bringToCheckout(workspace);
          checkAborted();
          await options.prepared?.(workspace);
        },
      },
      (workspace) => {
        lease.entered = true;
        return body(workspace);
      }
    );
    return { taken: true, result };
  } catch (error: unknown) {
    const interrupt =
      error instanceof FireForgeError &&
      (error.exitCode === ExitCode.USER_CANCELLED || error.exitCode === ExitCode.TERMINATED);
    if (lease.entered || interrupt) throw error;
    // A workspace that could not be prepared is one the command works without.
    if (lease.name !== undefined) {
      return {
        taken: false,
        name: lease.name,
        why: toError(error).message.split('\n')[0] ?? '',
      };
    }
    // No lease came of it: nothing the command can use is free.
    if (error instanceof FireForgeError && error.exitCode === ExitCode.LOCK_TIMEOUT) {
      return { taken: false, why: error.message };
    }
    throw error;
  }
}

/** Brings a leased pool workspace to the checkout's owned files and runs the setup steps it owes. */
async function materializeAndSetUp(workspace: Workspace): Promise<void> {
  await materializeIn(workspace);
  await setUpWorkspace(workspace);
}

/**
 * Makes a leased pool workspace hold what the checkout builds: its owned
 * files, what its setup steps install, then the files its components deploy. A pool workspace serves any
 * checkout, so what an earlier lessee deployed says nothing about this one.
 */
async function bringToCheckout(workspace: Workspace): Promise<void> {
  await materializeAndSetUp(workspace);
  await deployComponents(workspace);
}

/**
 * Undoes what a command that died left applied in the workspace's engine: a
 * journal under `journals/` is a change whose owner promised to take it back
 * (a negative control's mutation), and a component deployment cut short left
 * some of its files written. The caller holds the workspace, so no live
 * command owns either. It runs before anything judges the engine, so what
 * was left behind is put back instead of being read as drift or built.
 *
 * @param workspace - The workspace, held for writing by the caller
 * @throws `journal-conflict` when a file the change wrote was edited since
 */
async function undoInterrupted(workspace: Workspace): Promise<void> {
  const directory = join(workspace.stateDir, 'journals');
  for (const entry of await listDir(directory)) {
    if (entry.kind === 'file') await recoverJournal(join(directory, entry.name));
  }
  await undoInterruptedDeployment(workspace);
}

/** States of a leased engine that only putting it back to pristine resolves. */
const NEEDS_REPAIR = new Set(['materialize-drift', 'journal-conflict', 'materialize-pin-mismatch']);

/**
 * Computes pending checkout-to-workspace engine differences without mutating
 * the workspace, returning a refusal if the project is in patch mode, has
 * pending Furnace component deployments, or cannot plan materialization cleanly.
 */
export async function pendingCheckoutOverlay(
  workspace: Workspace
): Promise<{ files: PendingChange[] } | { refused: string }> {
  const { project } = workspace;
  if (project.mode !== 'source') {
    return { refused: 'overlay-build is only available in source mode' };
  }
  const components = await deployComponents(workspace, { dryRun: true });
  if (components.changed) {
    return { refused: 'Furnace component deployments have pending changes' };
  }
  try {
    const files = await planMaterializeChanges(project, await pinnedPristine(project), workspace);
    return { files };
  } catch (error: unknown) {
    return { refused: toError(error).message };
  }
}

/**
 * Brings a source-mode project's pool workspace to the checkout's owned
 * files.
 *
 * @param workspace - A pool workspace of a source-mode project, held by the caller
 * @returns How many engine files changed
 * @throws What materialization throws, with the repair command for a
 *   workspace only a repair can bring back
 */
export async function materializeIn(workspace: Workspace): Promise<number> {
  const { project } = workspace;
  if (project.mode !== 'source') return 0;
  try {
    await undoInterrupted(workspace);
    const result = await materialize(project, await pinnedPristine(project), workspace);
    const changed = result.written.length + result.restored.length + result.removed.length;
    verbose(`Workspace "${workspace.name}": ${changed} file(s) brought to this checkout.`);
    return changed;
  } catch (error: unknown) {
    if (!(error instanceof FireForgeError) || !NEEDS_REPAIR.has(error.code)) throw error;
    const repair =
      `Save anything you need from ${workspace.engineDir}, then run ` +
      `"fireforge workspace repair ${workspace.name}" and retry.`;
    // A conflict's own hint names the journal and the undo that keeps the workspace.
    const undo = error.code === 'journal-conflict' ? error.hint : undefined;
    throw new FireForgeError(error.code, error.message, {
      exitCode: error.exitCode,
      hint: undo === undefined ? repair : `${undo} To put the whole engine back instead: ${repair}`,
      cause: error,
    });
  }
}

/** The workspaces a command can build in, as `workspace list` shows them. */
export interface WorkspaceListing {
  /** A patch-mode project's own `engine/`, and who holds its lock. */
  engine?: { path: string; lock: LockStatus };
  /** The host pool. */
  pool: PoolWorkspace[];
  /** Pool workspaces whose record this FireForge cannot read, each with the reason. */
  unreadable: UnreadableWorkspace[];
  /** The commands waiting for a pool workspace, in arrival order per Firefox. */
  waiters: QueuedWaiter[];
  /**
   * The pool workspaces on a Firefox the source-mode project left, each with
   * whether "workspace renew" removes it; empty outside such a project.
   */
  old: OldWorkspace[];
}

/**
 * The host pool, and for a patch-mode project its own engine, which is its
 * one workspace.
 *
 * @param host - The host locations
 * @param project - The project the command runs in, if any
 */
export async function listAllWorkspaces(
  host: HostPaths,
  project: Project | undefined
): Promise<WorkspaceListing> {
  const { workspaces: pool, unreadable } = await readPool(host);
  const waiters = await readPoolWaiters(host);
  // A listing still lists when the repository's worktrees cannot be read.
  const old =
    project?.mode === 'source'
      ? await oldWorkspaces(project, pool).catch((error: unknown) => {
          verbose(`The old workspaces were not judged: ${toError(error).message}`);
          return [];
        })
      : [];
  if (project?.mode !== 'patches' || !(await exists(project.paths.engine))) {
    return { pool, unreadable, waiters, old };
  }
  return {
    engine: { path: project.paths.engine, lock: await readLockStatus(engineLockPath(project)) },
    pool,
    unreadable,
    waiters,
    old,
  };
}

/**
 * Runs the full build of a workspace that was just created, leasing it by
 * name: the components first, then `mach build`. A failure keeps the
 * workspace, unbuilt, and names the commands that build it later or remove
 * it.
 *
 * @param project - The project whose source the workspace is built from
 * @param name - The new workspace
 * @param options - `command` names the lease; `waitMs` is for the build slot; `after` is appended to a failure's hint
 * @returns The build that ran
 */
export function buildNewWorkspace(
  project: Project,
  name: string,
  options: { command: string; waitMs?: number | undefined; after?: string | undefined }
): Promise<BuildResult> {
  const { command, waitMs } = options;
  return withWorkspace(project, { command, workspace: name, waitMs }, async (leased) => {
    await deployComponents(leased, { waitMs });
    return build(leased, { waitMs });
  }).catch((error: unknown) => {
    if (!(error instanceof FireForgeError)) throw error;
    throw new FireForgeError(error.code, error.message, {
      exitCode: error.exitCode,
      hint:
        `Workspace "${name}" was created and is not built. Run "fireforge build --workspace ${name}" once the cause is fixed, or remove it with "fireforge workspace remove ${name}".` +
        (options.after === undefined ? '' : ` ${options.after}`),
      cause: error,
    });
  });
}

/**
 * Runs `body` for a command made of several steps of which only some work
 * in the workspace. The workspace is taken when a step first asks for it
 * and held until the body ends, so steps that read only the owned changes
 * never wait for it; with `write: false` a patch-mode engine is held shared.
 *
 * @param project - The project
 * @param options - See {@link WorkspaceOptions}
 * @param body - The command's work; it calls its argument for the workspace
 */
export async function withWorkspaceOnDemand<T>(
  project: Project,
  options: WorkspaceOptions,
  body: (workspace: () => Promise<Workspace>) => Promise<T>
): Promise<T> {
  let release: (() => void) | undefined;
  let lease: Promise<void> | undefined;
  let leased: Promise<Workspace> | undefined;
  const workspace = (): Promise<Workspace> =>
    (leased ??= new Promise<Workspace>((resolve, reject) => {
      const done = new Promise<void>((finish) => {
        release = finish;
      });
      lease = withWorkspace(project, options, (taken) => {
        resolve(taken);
        return done;
      });
      // A lease that never came is the asking step's failure.
      lease.catch(reject);
    }));
  try {
    return await body(workspace);
  } finally {
    release?.();
    await lease?.catch(() => undefined);
  }
}

/**
 * Runs `body` while nothing changes the project's owned changes underneath
 * it: under the shared engine lock in patch mode. Source mode reads tracked
 * files and needs no lock.
 *
 * @param project - The project
 * @param options - The command and how long to wait
 * @param body - The read
 */
export function withOwnedRead<T>(
  project: Project,
  options: { command: string; waitMs?: number | undefined },
  body: () => Promise<T>
): Promise<T> {
  return project.mode === 'patches'
    ? withEngineLock(project, { ...options, mode: 'shared' }, body)
    : body();
}

/**
 * The deployments this process makes into one engine, one at a time: a gate
 * runs its check beside its build, and both begin with one.
 */
const deploying = new Map<string, InTurn>();

/**
 * Brings the components deployed in a workspace's engine in line with the
 * project's: what every build, run and test of the workspace starts with.
 * A source-mode workspace's ledger records what the deployment wrote. Two
 * calls of one process for one workspace follow each other, so the second
 * finds what the first wrote instead of waiting for its lock.
 *
 * @param workspace - The workspace
 * @param options - `dryRun` plans without writing; `waitMs` is for another deployment into the workspace
 * @returns What was deployed or removed; nothing for a project without components and a workspace that holds none
 */
export function deployComponents(
  workspace: Workspace,
  options: ApplyOptions = {}
): Promise<DeploymentResult> {
  const turn = deploying.get(workspace.engineDir) ?? inTurns();
  deploying.set(workspace.engineDir, turn);
  return turn(() => deployInTurn(workspace, options));
}

async function deployInTurn(
  workspace: Workspace,
  options: ApplyOptions
): Promise<DeploymentResult> {
  const { project } = workspace;
  // Without furnace.json the desired set is empty; what an earlier lessee
  // deployed into the workspace is still taken away.
  if (!(await exists(project.paths.furnace)) && !(await hasDeployment(workspace))) {
    return { changed: false, components: [], written: [], removed: [] };
  }
  const result = await applyComponents(project, workspace, options);
  if (options.dryRun === true) return result;
  // Deployment edits registration files a source-mode checkout may own.
  if (project.mode === 'source' && workspace.kind === 'pool') {
    await recordDeployment(await pinnedPristine(project), workspace, [
      ...result.written,
      ...result.removed,
    ]);
  }
  const changed = result.components
    .filter((component) => component.status !== 'current')
    .map((component) => component.name);
  if (changed.length > 0) info(`Deployed components: ${changed.join(', ')}.`);
  return result;
}

/**
 * Refuses while a typing file Furnace generates (the jsconfig paths, the
 * tag map) is out of date: a type check against stale typing files judges
 * the wrong program.
 *
 * @param project - The project
 * @throws `furnace-typing-drift` (exit code 9) naming the files
 */
export async function requireCurrentTyping(project: Project): Promise<void> {
  if (!(await exists(project.paths.furnace))) return;
  const drift = await typingDrift(
    project,
    await loadFurnaceConfig(project),
    await trackedFiles(project)
  );
  if (drift.length === 0) return;
  throw new FireForgeError(
    'furnace-typing-drift',
    `Generated typing files are out of date: ${drift.map((file) => file.file).join(', ')}.`,
    { exitCode: ExitCode.FURNACE_ERROR, hint: 'Run "fireforge furnace types".' }
  );
}
