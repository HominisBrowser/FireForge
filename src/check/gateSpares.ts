// SPDX-License-Identifier: EUPL-1.2
/**
 * The further built workspaces a gate works in beside the one it holds.
 *
 * A spare is leased as any command leases a workspace, without waiting unless
 * `--wait-workers` sets `spareWaitMs`, brought to the checkout's tree, given a
 * UI build when that catches up without compiling sources, and verified to
 * match the gate's own engine tree. Spares prepare in parallel while the gate's
 * own already-built workspace starts work immediately and hot-joins spares as
 * they become ready. When a gate runs both lanes and controls, {@link withSparePool}
 * keeps leased spares across phases so they are never released and re-prepared
 * between lanes and controls.
 */
import { ensureBuilt } from '../engine/build.js';
import { buildStaleness } from '../engine/staleness.js';
import type { Workspace } from '../engine/workspace.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { info, verbose } from '../kernel/log.js';
import { withSpareWorkspace } from '../mode/workspace.js';
import type { Project } from '../project/project.js';

/**
 * Whether an error is an interrupt, which ends the gate instead of being an
 * entry's result.
 *
 * @param error - What was thrown
 */
export const isInterrupt = (error: unknown): boolean =>
  error instanceof FireForgeError &&
  (error.exitCode === ExitCode.USER_CANCELLED || error.exitCode === ExitCode.TERMINATED);

/** Channel through which spares that become ready while `body` runs join the work. */
export interface LateSpares {
  /** Whether background spare acquisition or preparation is still active while `body` runs. */
  readonly waiting: boolean;
  /** Registers the handler invoked for each spare workspace that becomes ready after `body` started. */
  onSpare(handler: (spare: Workspace) => Promise<void>): void;
}

/** A pool of spare workspaces held across one or more phases of a gate run. */
export interface SparePool {
  /** Runs `body` with up to `wanted` ready spares and delivers any further spares as they become ready. */
  use<T>(
    wanted: number,
    what: string,
    body: (spares: Workspace[], late: LateSpares) => Promise<T>
  ): Promise<T>;
  /** Releases held spares above `keep` and lowers the acquisition cap for subsequent phases. */
  trimTo(keep: number): Promise<void>;
}

/** What a gate asks of the spare workspaces it works in. */
export interface SpareRun {
  project: Project;
  /** Name of the workspace the gate already holds, excluded from spare candidates so it never waits on itself. */
  ownWorkspace?: string | undefined;
  /** How long a build waits for the host build slot, in milliseconds. */
  waitMs: number | undefined;
  /** How long the gate waits in the line for its spares together, in milliseconds; absent when it takes only what is free. */
  spareWaitMs?: number | undefined;
  /** Optional upper bound on spare workspaces leased (e.g. to keep feedback runs from starving a full gate). */
  maxSpares?: number | undefined;
  /** Optional hoisted spare pool shared across phases (lanes → controls) to avoid re-leasing between phases. */
  pool?: SparePool | undefined;
  /** Whether the volumes a workspace writes to have room to start work. */
  hasRoom: (workspace: Workspace) => Promise<boolean>;
  /** The engine tree of the workspace the gate holds, captured after its build. */
  reference: string;
  /** Captures the tree of a workspace's engine, working tree and untracked files included. */
  engineTree: (workspace: Workspace) => Promise<string>;
  /**
   * What a gate that judges one commit asks of a workspace it leases beside
   * its own: `before` throws when the checkout is not at the commit right
   * before the workspace is prepared from it, `after` when it is not, or when
   * the workspace does not hold the commit's files, once it is. A workspace
   * either throws for runs nothing of the gate.
   */
  guard?: {
    before: () => Promise<void>;
    after: (workspace: Workspace) => Promise<void>;
  };
}

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const IDLE_LATE: LateSpares = {
  waiting: false,
  onSpare: () => undefined,
};

const EMPTY_POOL: SparePool = {
  use: (_wanted, _what, body) => body([], IDLE_LATE),
  trimTo: () => Promise.resolve(),
};

/** Logs why the gate ran in fewer workspaces than `gate.<kind>Workers` allowed. */
function logShortfall(
  what: string,
  sparesUsed: number,
  wanted: number,
  why: string,
  left: readonly string[]
): void {
  const kind = what.endsWith('s') ? what.slice(0, -1) : what;
  info(
    `Gate: the ${what} run in ${sparesUsed + 1} of the ${wanted + 1} workspaces they could run in (gate.${kind}Workers). ` +
      `${why.replace(/\.$/, '')}.${left.length === 0 ? '' : ` Left out, as said above: ${left.join(', ')}.`}`
  );
}

/**
 * Why a leased workspace cannot work for the gate, or undefined once its
 * build and its engine are the gate's own. A failure to find out is a reason
 * too; only an interrupt ends the gate.
 */
async function unready(
  workspace: Workspace,
  options: SpareRun,
  what: string,
  isDone: () => boolean,
  onSlow?: () => void
): Promise<string | undefined> {
  try {
    if (isDone()) return undefined;
    if (!(await options.hasRoom(workspace))) return 'its volume has too little free space';
    if (isDone()) return undefined;
    const staleness = await buildStaleness(workspace);
    if (staleness.state !== 'fresh') {
      if (staleness.needs === 'full') {
        return `its build would compile sources first (${staleness.why})`;
      }
      if (isDone()) return undefined;
      onSlow?.();
      try {
        info(`Gate: workspace "${workspace.name}" gets a UI build before it runs ${what}.`);
        await ensureBuilt(workspace, {
          build: true,
          judged: staleness,
          waitMs: options.waitMs,
        });
      } catch (error: unknown) {
        if (isInterrupt(error)) throw error;
        if (isDone()) return undefined;
        return `its build did not succeed (${toError(error).message.split('\n')[0] ?? ''})`;
      }
    }
    if (isDone()) return undefined;
    const actual = await options.engineTree(workspace);
    if (actual === options.reference || isDone()) return undefined;
    verbose(
      `Gate: workspace "${workspace.name}" engine tree ${actual.slice(0, 12)} differs from gate reference ${options.reference.slice(0, 12)}.`
    );
    return "its engine holds files that are not the gate's own";
  } catch (error: unknown) {
    if (isInterrupt(error)) throw error;
    if (isDone()) return undefined;
    return `it could not be checked (${toError(error).message.split('\n')[0] ?? ''})`;
  }
}

interface HeldSpare {
  workspace: Workspace;
  release: () => void;
  finished: Promise<void>;
}

interface ActivePhase {
  limit: number;
  delivered: Set<Workspace>;
  handler?: (spare: Workspace) => Promise<void>;
  tasks: Set<Promise<void>>;
}

interface PoolContext {
  options: SpareRun;
  wanted: number;
  what: string;
  until: number;
  waitBudget: number;
  controller: AbortController;
  except: Set<string>;
  left: string[];
  held: HeldSpare[];
  slotTasks: Set<Promise<void>>;
  probe: Deferred;
  cap: number;
  preparing: number;
  closed: boolean;
  exhausted: boolean;
  waiting: boolean;
  pendingShortfall: string | undefined;
  failure: unknown;
  phase: ActivePhase | undefined;
  phaseCount: number;
  kick: () => void;
}

/** Delivers a newly ready spare workspace to the currently active phase if it still wants more spares. */
function deliverToPhase(ctx: PoolContext, workspace: Workspace): void {
  const { phase } = ctx;
  if (phase === undefined || phase.handler === undefined) return;
  if (phase.delivered.has(workspace) || phase.delivered.size >= phase.limit) return;
  phase.delivered.add(workspace);
  const task = Promise.resolve()
    .then(() => phase.handler?.(workspace))
    .catch((error: unknown) => {
      ctx.failure ??= error;
    })
    .finally(() => {
      phase.tasks.delete(task);
    });
  phase.tasks.add(task);
}

/** Logs a deferred shortfall once no spare is still preparing. */
function flushPendingShortfall(ctx: PoolContext): void {
  if (ctx.pendingShortfall === undefined || ctx.closed || ctx.held.length >= ctx.wanted) return;
  logShortfall(ctx.what, ctx.held.length, ctx.wanted, ctx.pendingShortfall, ctx.left);
  ctx.pendingShortfall = undefined;
}

/** Records a rejected spare or shortfall once an attempt finishes without holding a workspace. */
function noteSpareOutcome(
  ctx: PoolContext,
  spare:
    | { taken: false; name?: string; why?: string }
    | { taken: true; result: { done: true } | { why: string } },
  leasedName: string
): void {
  const rejected = !spare.taken ? spare.name : 'why' in spare.result ? leasedName : undefined;
  const why = !spare.taken ? spare.why : 'why' in spare.result ? spare.result.why : undefined;
  if (rejected !== undefined) {
    if (!ctx.closed) {
      info(
        `Gate: workspace "${rejected}" runs no ${ctx.what} of this gate: ${(why ?? '').replace(/\.$/, '')}.`
      );
    }
    ctx.except.add(rejected);
    ctx.left.push(`"${rejected}"`);
    return;
  }
  if (!spare.taken) {
    if (!ctx.closed && why !== undefined) {
      ctx.pendingShortfall ??= why;
    }
    ctx.exhausted = true;
  }
}

/** Runs one spare lease + prepare + verify attempt, holding the workspace until the pool releases it. */
function launchAttempt(ctx: PoolContext, onClaimed: () => void): Promise<void> {
  const { options, what, until, waitBudget, controller } = ctx;
  let claimed = false;
  const claim = (): void => {
    if (claimed) return;
    claimed = true;
    onClaimed();
  };
  let name = '';
  const slotDone = deferred();
  const release = deferred();
  const markSlow = (): void => {
    ctx.waiting = true;
    ctx.probe.resolve();
  };
  let preparing = true;
  const finishPreparing = (): void => {
    if (!preparing) return;
    preparing = false;
    ctx.preparing -= 1;
  };
  ctx.preparing += 1;
  const task = withSpareWorkspace(
    options.project,
    {
      command: 'gate',
      except: [...ctx.except],
      waitMs: Math.max(0, until - Date.now()),
      signal: controller.signal,
      ...(waitBudget > 0
        ? {
            onWait: () => {
              if (!ctx.waiting && !ctx.closed) {
                info(
                  `Gate: starting ${what} in ${ctx.held.length + 1} workspace(s) while waiting for up to ${Math.max(1, ctx.cap - ctx.held.length)} more.`
                );
              }
              markSlow();
            },
          }
        : {}),
      onPrepare: (leasedName) => {
        name = leasedName;
        ctx.except.add(leasedName);
        markSlow();
        claim();
      },
      ...(options.guard === undefined
        ? {}
        : { before: options.guard.before, prepared: options.guard.after }),
    },
    async (workspace) => {
      ({ name } = workspace);
      ctx.except.add(name);
      const isClosed = (): boolean => ctx.closed;
      if (isClosed() || ctx.held.length >= ctx.cap) return { done: true as const };
      const why = await unready(workspace, options, what, isClosed, () => {
        markSlow();
        claim();
      });
      if (why !== undefined) return { why };
      if (isClosed() || ctx.held.length >= ctx.cap) return { done: true as const };
      finishPreparing();
      ctx.held.push({ workspace, release: release.resolve, finished: slotDone.promise });
      claim();
      deliverToPhase(ctx, workspace);
      await release.promise;
      return { done: true as const };
    }
  )
    .then((spare) => {
      noteSpareOutcome(ctx, spare, name);
    })
    .catch((error: unknown) => {
      if (!ctx.closed) {
        if (isInterrupt(error)) {
          ctx.failure ??= error;
        } else {
          verbose(
            `Gate: background wait for further ${ctx.what} workspaces ended early: ${toError(error).message}`
          );
        }
      }
      ctx.exhausted = true;
    })
    .finally(() => {
      finishPreparing();
      ctx.slotTasks.delete(task);
      slotDone.resolve();
      claim();
      if (!ctx.closed && !ctx.exhausted) ctx.kick();
      if (ctx.preparing === 0 && (ctx.exhausted || ctx.held.length >= ctx.cap || ctx.closed)) {
        flushPendingShortfall(ctx);
        ctx.waiting = false;
        ctx.probe.resolve();
      }
    });
  ctx.slotTasks.add(task);
  return task;
}

function createPoolContext(
  options: SpareRun,
  wanted: number,
  what: string,
  capped: number,
  kick: () => void
): PoolContext {
  const waitBudget = options.spareWaitMs ?? 0;
  return {
    options,
    wanted,
    what,
    until: Date.now() + waitBudget,
    waitBudget,
    controller: new AbortController(),
    except: new Set(options.ownWorkspace === undefined ? [] : [options.ownWorkspace]),
    left: [],
    held: [],
    slotTasks: new Set(),
    probe: deferred(),
    cap: capped,
    preparing: 0,
    closed: false,
    exhausted: false,
    waiting: false,
    pendingShortfall: undefined,
    failure: undefined,
    phase: undefined,
    phaseCount: 0,
    kick,
  };
}

/**
 * Opens a shared pool of up to `wanted` spare workspaces for one or more gate
 * phases. Spares are acquired and prepared in parallel in the background while
 * the gate's own workspace runs immediately, and remain leased across phases
 * until `trimTo` or the outer `body` finishes.
 *
 * @param options - See {@link SpareRun}
 * @param wanted - Maximum number of spare workspaces to hold
 * @param what - Human label for log lines (`lanes`, `controls`, or `lanes and controls`)
 * @param body - Work executed with the live {@link SparePool}
 * @returns What `body` returned
 * @throws What `body` throws, or an interrupt from spare acquisition once `body` settles
 */
export async function withSparePool<T>(
  options: SpareRun,
  wanted: number,
  what: string,
  body: (pool: SparePool) => Promise<T>
): Promise<T> {
  const capped = Math.max(
    0,
    options.maxSpares === undefined ? wanted : Math.min(wanted, options.maxSpares)
  );
  if (capped === 0 || options.project.mode === 'patches') return body(EMPTY_POOL);
  let pumping = false;
  const ctx = createPoolContext(options, wanted, what, capped, () => {
    void pump();
  });
  const pump = async (): Promise<void> => {
    if (pumping) return;
    pumping = true;
    try {
      while (!ctx.closed && !ctx.exhausted && ctx.held.length + ctx.preparing < ctx.cap) {
        const claimed = deferred();
        void launchAttempt(ctx, claimed.resolve);
        await claimed.promise;
      }
    } finally {
      pumping = false;
      if (ctx.preparing === 0 && (ctx.exhausted || ctx.held.length >= ctx.cap || ctx.closed)) {
        flushPendingShortfall(ctx);
        ctx.waiting = false;
      }
      ctx.probe.resolve();
    }
  };
  let pumpingTask = pump();
  const pool: SparePool = {
    async use<R>(
      phaseWanted: number,
      phaseWhat: string,
      phaseBody: (spares: Workspace[], late: LateSpares) => Promise<R>
    ): Promise<R> {
      const limit = Math.max(
        0,
        options.maxSpares === undefined ? phaseWanted : Math.min(phaseWanted, options.maxSpares)
      );
      if (limit === 0) return phaseBody([], IDLE_LATE);
      ctx.what = phaseWhat;
      ctx.wanted = phaseWanted;
      if (ctx.phaseCount > 0 && ctx.exhausted && ctx.held.length < Math.min(limit, ctx.cap)) {
        ctx.exhausted = false;
        ctx.pendingShortfall = undefined;
        ctx.until = Date.now() + ctx.waitBudget;
        ctx.probe = deferred();
        pumpingTask = pump();
      }
      ctx.phaseCount += 1;
      await ctx.probe.promise;
      if (ctx.failure !== undefined && ctx.held.length === 0 && !ctx.waiting) {
        throw toError(ctx.failure);
      }
      const initial = ctx.held.slice(0, limit).map((item) => item.workspace);
      const phase: ActivePhase = { limit, delivered: new Set(initial), tasks: new Set() };
      ctx.phase = phase;
      const late: LateSpares = {
        get waiting() {
          return (
            !ctx.closed &&
            phase.delivered.size < limit &&
            (ctx.preparing > 0 || (!ctx.exhausted && (ctx.waiting || pumping)))
          );
        },
        onSpare(handler) {
          phase.handler = handler;
          for (const item of ctx.held) deliverToPhase(ctx, item.workspace);
        },
      };
      try {
        return await phaseBody(initial, late);
      } finally {
        ctx.phase = undefined;
        await Promise.allSettled([...phase.tasks]);
      }
    },
    async trimTo(keep: number): Promise<void> {
      const target = Math.max(0, keep);
      ctx.cap = Math.min(ctx.cap, target);
      if (ctx.held.length <= target) return;
      const excess = ctx.held.splice(target);
      for (const item of excess) item.release();
      await Promise.allSettled(excess.map((item) => item.finished));
    },
  };
  let bodyError: unknown;
  let hasBodyError = false;
  let result!: T;
  try {
    result = await body(pool);
  } catch (error: unknown) {
    bodyError = error;
    hasBodyError = true;
  } finally {
    ctx.closed = true;
    ctx.controller.abort();
    for (const item of ctx.held) item.release();
    await Promise.allSettled([pumpingTask, ...ctx.slotTasks]);
  }
  if (hasBodyError) throw bodyError;
  if (ctx.failure !== undefined) throw toError(ctx.failure);
  return result;
}

/**
 * Runs `body` with up to `wanted` spare workspaces, reusing `options.pool`
 * when hoisted across phases or opening a dedicated pool for this call.
 *
 * @param options - See {@link SpareRun}
 * @param wanted - The most spares to take
 * @param what - What the spares run, for the lines: `controls` or `lanes`
 * @param body - The work, given the spares immediately ready and a hot-join late-spare channel
 * @returns What `body` returned
 * @throws What `body` throws, and an interrupt while a spare is prepared
 */
export function withSpares<T>(
  options: SpareRun,
  wanted: number,
  what: string,
  body: (spares: Workspace[], late: LateSpares) => Promise<T>
): Promise<T> {
  if (options.pool !== undefined) return options.pool.use(wanted, what, body);
  return withSparePool(options, wanted, what, (pool) => pool.use(wanted, what, body));
}
