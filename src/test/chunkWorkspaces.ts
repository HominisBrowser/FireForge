// SPDX-License-Identifier: EUPL-1.2
/**
 * Tracks helper workspaces that run chunks of a multi-browser lane alongside
 * its primary workspace, verifying each helper matches the primary engine tree
 * before running, registering its harness per chunk, quarantining broken
 * optional helpers back to the owner, and checking post-run engine drift.
 */
import type { Workspace } from '../engine/workspace.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { warn } from '../kernel/log.js';
import { isShuttingDown } from '../kernel/signals.js';
import { detectEngineMove, prepareHostAndTree } from './runDirectory.js';

/**
 * Optional workspace pool supplied by `gateQueue` so a multi-chunk lane can
 * execute chunks across its owner workspace and any idle helper workspaces
 * in the same wave while respecting each workspace's browser budget.
 */
export interface ChunkWorkspacePool {
  /** Maximum number of workspaces that may participate in this wave. */
  readonly maxWorkspaces: number;
  /** Claims a workspace slot for one chunk; the caller MUST invoke `release()` when the chunk finishes. */
  acquire: () => Promise<{ workspace: Workspace; release: () => void }>;
  /** Stops a broken helper workspace from stealing further chunks in the current wave. */
  quarantine?: (workspace: Workspace) => void;
}

/** Verified state of one helper workspace that ran at least one chunk of a spread lane. */
export interface HelperWorkspaceState {
  workspace: Workspace;
  tree: string;
  reaped: number;
}

/** Tracks per-chunk harness preparation, tree verification, quarantine, and drift checks for helper workspaces. */
export interface HelperWorkspaces {
  /** Prepares a helper for one chunk and returns its per-chunk `ended()` handle; fails before running if its tree differs from `primaryTree`. */
  prepareChunk: (workspace: Workspace) => Promise<{ ended: () => void }>;
  /** Marks a helper workspace as quarantined for this run so it is not re-attempted. */
  quarantine: (workspace: Workspace) => void;
  /** Whether a helper workspace was already quarantined in this run. */
  isQuarantined: (workspace: Workspace) => boolean;
  /** Returns every verified helper workspace that participated in this run. */
  used: () => HelperWorkspaceState[];
}

const chunkInterrupted = (): FireForgeError =>
  new FireForgeError('interrupted', 'Interrupted before starting a test chunk.', {
    exitCode: ExitCode.TERMINATED,
  });

const isInterruptError = (error: unknown): boolean =>
  error instanceof FireForgeError && error.code === 'interrupted';

/**
 * Creates a helper-workspace tracker for one `runTests` invocation.
 *
 * @param primaryTree - Engine tree hash of the owner workspace that helpers must match before running
 * @param prepare - Prepares a helper engine and registers a per-chunk harness handle (`buildVerified` is true after first verification)
 * @param hostOptions - Options forwarded to `prepareHostAndTree` on a helper's first chunk
 */
export function createHelperWorkspaces(
  primaryTree: string,
  prepare: (
    workspace: Workspace,
    options: { buildVerified: boolean }
  ) => Promise<{ ended: () => void }>,
  hostOptions: { knownEngineTree?: string; skipLeftovers?: boolean }
): HelperWorkspaces {
  const verified = new Map<string, Promise<HelperWorkspaceState>>();
  const ready = new Map<string, HelperWorkspaceState>();
  const quarantined = new Set<string>();

  const verifyOnce = (helperWs: Workspace): Promise<HelperWorkspaceState> => {
    const existing = verified.get(helperWs.engineDir);
    if (existing !== undefined) return existing;
    const pending = (async (): Promise<HelperWorkspaceState> => {
      const { reaped, tree } = await prepareHostAndTree(helperWs, hostOptions);
      if (tree !== primaryTree) {
        throw new Error(
          `helper workspace "${helperWs.name}" engine tree (${tree.slice(0, 12)}) does not match primary (${primaryTree.slice(0, 12)})`
        );
      }
      const state: HelperWorkspaceState = { workspace: helperWs, tree, reaped };
      ready.set(helperWs.engineDir, state);
      return state;
    })();
    verified.set(helperWs.engineDir, pending);
    pending.catch(() => {
      if (verified.get(helperWs.engineDir) === pending) verified.delete(helperWs.engineDir);
    });
    return pending;
  };

  const prepareChunk = async (helperWs: Workspace): Promise<{ ended: () => void }> => {
    if (quarantined.has(helperWs.engineDir)) {
      throw new Error(`helper workspace "${helperWs.name}" is quarantined for this run`);
    }
    const alreadyVerified = ready.has(helperWs.engineDir);
    const prepared = await prepare(helperWs, { buildVerified: alreadyVerified });
    try {
      await verifyOnce(helperWs);
      return { ended: prepared.ended };
    } catch (error: unknown) {
      prepared.ended();
      throw error;
    }
  };

  return {
    prepareChunk,
    quarantine: (helperWs) => {
      quarantined.add(helperWs.engineDir);
    },
    isQuarantined: (helperWs) => quarantined.has(helperWs.engineDir),
    used: () => [...ready.values()],
  };
}

/** Checks post-run engine drift across the primary workspace and any helper workspaces that ran chunks. */
export async function detectAllEngineMoves(
  workspace: Workspace,
  tree: string,
  helpers: readonly HelperWorkspaceState[],
  skipPostTreeCheck: boolean
): Promise<string[] | undefined> {
  if (skipPostTreeCheck) return undefined;
  const moved: string[] = [];
  const ownMoved = await detectEngineMove(workspace, tree);
  if (ownMoved !== undefined) moved.push(...ownMoved);
  for (const helper of helpers) {
    if (helper.tree !== tree) {
      moved.push(`${helper.workspace.name}:tree-mismatch`);
      continue;
    }
    const helperMoved = await detectEngineMove(helper.workspace, helper.tree);
    if (helperMoved !== undefined) moved.push(...helperMoved);
  }
  return moved.length === 0 ? undefined : [...new Set(moved)];
}

/**
 * Runs one chunk inside an acquired workspace lease (preparing helper
 * workspaces per chunk). If an optional helper fails preparation or fails
 * engine-tree verification before tests start, it is quarantined for the wave
 * and the chunk retries on another healthy workspace (falling back to the
 * owner).
 */
export async function withChunkWorkspace<T>(
  primary: Workspace,
  pool: ChunkWorkspacePool | undefined,
  helpers: HelperWorkspaces | undefined,
  run: (workspace: Workspace) => Promise<T>
): Promise<T> {
  if (pool === undefined) return run(primary);
  for (;;) {
    if (isShuttingDown()) throw chunkInterrupted();
    const lease = await pool.acquire();
    let chunkEnded: (() => void) | undefined;
    try {
      if (isShuttingDown()) throw chunkInterrupted();
      if (lease.workspace !== primary && helpers !== undefined) {
        try {
          chunkEnded = (await helpers.prepareChunk(lease.workspace)).ended;
        } catch (error: unknown) {
          if (isShuttingDown() || isInterruptError(error)) throw error;
          warn(
            `Helper workspace "${lease.workspace.name}" could not prepare a chunk (${toError(error).message}); falling back to another workspace.`
          );
          helpers.quarantine(lease.workspace);
          pool.quarantine?.(lease.workspace);
          continue;
        }
      }
      if (isShuttingDown()) throw chunkInterrupted();
      return await run(lease.workspace);
    } finally {
      chunkEnded?.();
      lease.release();
    }
  }
}
