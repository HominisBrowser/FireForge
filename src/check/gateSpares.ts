// SPDX-License-Identifier: EUPL-1.2
/**
 * The further built workspaces a gate works in beside the one it holds.
 *
 * A spare is leased as any command leases a workspace, without waiting, so a
 * gate that finds none free works on in its own and says so; a gate asked to
 * wait for its workers stands in the line for each instead. It is brought to the
 * checkout's tree, and a gate that judges one commit checks the checkout
 * right before that preparation and the workspace after it. A spare whose
 * build is behind the tree gets the build that catches up when that build
 * compiles nothing (a UI build, with the build backend regenerated first
 * when a moz.build lists other test manifests or script modules), and is
 * left out when it would compile sources or its volume is short of space.
 * The workspace the gate holds is the reference: a spare is ready only when
 * its engine, once prepared and built, is the same tree as the gate's own
 * after its build, so an upstream file edited by hand or output written for
 * another commit keeps it out. A spare that cannot be made ready, whatever
 * the cause, runs nothing of the gate, which says so in one line and is never
 * a red.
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

/**
 * Why a leased workspace cannot work for the gate, or undefined once its
 * build and its engine are the gate's own. A failure to find out is a reason
 * too; only an interrupt ends the gate.
 */
async function unready(
  workspace: Workspace,
  options: SpareRun,
  what: string,
  isDone: () => boolean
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
      try {
        info(`Gate: workspace "${workspace.name}" gets a UI build before it runs ${what}.`);
        await ensureBuilt(workspace, { build: true, waitMs: options.waitMs });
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

/** Channel through which spares that free up while `body` runs join the work. */
export interface LateSpares {
  /** Whether a background wait for further spares is active while `body` runs. */
  readonly waiting: boolean;
  /** Registers the handler invoked for each spare workspace that becomes ready after `body` started. */
  onSpare(handler: (spare: Workspace) => Promise<void>): void;
}

interface LateAcquireState {
  readonly signal: AbortSignal;
  readonly isDone: () => boolean;
  readonly isWaiting: () => boolean;
  readonly markWaiting: () => void;
  readonly recordJoined: () => void;
  readonly joinedCount: () => number;
  readonly waitForHandler: () => Promise<((spare: Workspace) => Promise<void>) | undefined>;
  readonly setHandler: (handler: (spare: Workspace) => void | Promise<void>) => void;
  readonly markDone: () => void;
  readonly lateJobs: Promise<unknown>[];
  readonly left: string[];
}

/** Creates the mutable coordination state shared between initial and background spare acquisition. */
function createLateState(): LateAcquireState {
  const controller = new AbortController();
  let done = false;
  let waiting = false;
  let joined = 0;
  let handler: ((spare: Workspace) => Promise<void>) | undefined;
  const isDone = (): boolean => done;
  const getHandler = (): ((spare: Workspace) => Promise<void>) | undefined => handler;
  const waiters: Array<() => void> = [];
  const notify = (): void => {
    for (const wake of waiters.splice(0)) wake();
  };
  return {
    signal: controller.signal,
    isDone,
    isWaiting: () => waiting,
    markWaiting() {
      waiting = true;
    },
    recordJoined() {
      joined += 1;
    },
    joinedCount: () => joined,
    async waitForHandler() {
      if (isDone()) return undefined;
      const current = getHandler();
      if (current !== undefined) return current;
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
      return isDone() ? undefined : getHandler();
    },
    setHandler(next) {
      handler = async (spare) => {
        await next(spare);
      };
      notify();
    },
    markDone() {
      done = true;
      controller.abort();
      notify();
    },
    lateJobs: [],
    left: [],
  };
}

/** Logs why the gate ran in fewer workspaces than `gate.<kind>Workers` allowed. */
function logShortfall(
  what: string,
  sparesUsed: number,
  wanted: number,
  why: string,
  left: readonly string[]
): void {
  info(
    `Gate: the ${what} run in ${sparesUsed + 1} of the ${wanted + 1} workspaces they could run in (gate.${what.slice(0, -1)}Workers). ` +
      `${why.replace(/\.$/, '')}.${left.length === 0 ? '' : ` Left out, as said above: ${left.join(', ')}.`}`
  );
}

interface LateAcquireContext {
  options: SpareRun;
  what: string;
  wanted: number;
  capped: number;
  until: number;
  alreadyHeld: number;
  initialExcept: readonly string[];
  state: LateAcquireState;
}

/** Acquires additional spares up to `capped` in the background while `body` is running. */
async function acquireLateSpares(context: LateAcquireContext): Promise<void> {
  const { options, what, wanted, capped, until, alreadyHeld, initialExcept, state } = context;
  let count = alreadyHeld;
  const except = [...initialExcept];
  while (!state.isDone() && count < capped && Date.now() < until) {
    let name = '';
    let releaseNext!: () => void;
    const handedOff = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });
    const attempt = { failed: false };
    const leaseTask = withSpareWorkspace(
      options.project,
      {
        command: 'gate',
        except: [...except],
        waitMs: Math.max(0, until - Date.now()),
        signal: state.signal,
        ...(options.guard === undefined
          ? {}
          : { before: options.guard.before, prepared: options.guard.after }),
      },
      async (workspace) => {
        ({ name } = workspace);
        if (state.isDone()) return { done: true as const };
        const why = await unready(workspace, options, what, state.isDone);
        if (why !== undefined) return { why };
        const handler = await state.waitForHandler();
        if (state.isDone() || handler === undefined) return { done: true as const };
        count += 1;
        state.recordJoined();
        except.push(name);
        releaseNext();
        await handler(workspace);
        return { done: true as const };
      }
    )
      .then((spare) => {
        if (!spare.taken) {
          if (spare.name !== undefined) {
            if (!state.isDone()) {
              info(
                `Gate: workspace "${spare.name}" runs no ${what} of this gate: ${(spare.why ?? '').replace(/\.$/, '')}.`
              );
            }
            except.push(spare.name);
            state.left.push(`"${spare.name}"`);
          } else {
            if (!state.isDone() && spare.why !== undefined) {
              logShortfall(what, count, wanted, spare.why, state.left);
            }
            attempt.failed = true;
          }
        } else if ('why' in spare.result) {
          if (!state.isDone()) {
            info(
              `Gate: workspace "${name}" runs no ${what} of this gate: ${spare.result.why.replace(/\.$/, '')}.`
            );
          }
          except.push(name);
          state.left.push(`"${name}"`);
        }
      })
      .catch((error: unknown) => {
        if (!state.isDone() && !isInterrupt(error)) {
          verbose(
            `Gate: background wait for further ${what} workspaces ended early: ${toError(error).message}`
          );
        }
        attempt.failed = true;
      })
      .finally(releaseNext);
    state.lateJobs.push(leaseTask);
    await handedOff;
    if (attempt.failed) break;
  }
}

type SpareOutcome<T> =
  | { taken: false; name?: string; why?: string }
  | { taken: true; result: { done: true } | { why: string } | { value: T } };

/** Handles a spare result returned after `body` was already started in the background. */
async function finishStartedBody<T>(params: {
  spare: SpareOutcome<T>;
  name: string;
  bodyPromise: Promise<T>;
  context: Omit<LateAcquireContext, 'initialExcept'> & { except: readonly string[] };
}): Promise<T> {
  const { spare, name, bodyPromise, context } = params;
  const { options, what, wanted, capped, until, alreadyHeld, except, state } = context;
  const rejectedName =
    !spare.taken && spare.name !== undefined
      ? spare.name
      : spare.taken && 'why' in spare.result
        ? name
        : undefined;
  if (rejectedName !== undefined) {
    const why = !spare.taken ? (spare.why ?? '') : 'why' in spare.result ? spare.result.why : '';
    if (!state.isDone()) {
      info(
        `Gate: workspace "${rejectedName}" runs no ${what} of this gate: ${why.replace(/\.$/, '')}.`
      );
    }
    state.left.push(`"${rejectedName}"`);
    if (!state.isDone()) {
      state.lateJobs.push(
        acquireLateSpares({
          options,
          what,
          wanted,
          capped,
          until,
          alreadyHeld,
          initialExcept: [...except, rejectedName],
          state,
        })
      );
    }
  } else if (!state.isDone() && !spare.taken && spare.why !== undefined) {
    logShortfall(what, alreadyHeld + state.joinedCount(), wanted, spare.why, state.left);
  }
  try {
    return await bodyPromise;
  } finally {
    state.markDone();
    await Promise.allSettled(state.lateJobs);
  }
}

/**
 * Runs `body` with up to `wanted` spare workspaces: one per free built
 * workspace that can be leased, without waiting or within
 * `options.spareWaitMs`, and made ready. When `options.spareWaitMs` is set and
 * no further spare is immediately free, `body` starts right away on the
 * workspaces already held while remaining spares are awaited in the background
 * and delivered through `late.onSpare` as they free up (cancelling the wait
 * as soon as `body` ends). Each spare is held until its work ends.
 *
 * @param options - See {@link SpareRun}
 * @param wanted - The most spares to take
 * @param what - What the spares run, for the lines: `controls` or `lanes`
 * @param body - The work, given the spares immediately ready and an optional late-spare channel
 * @returns What `body` returned
 * @throws What `body` throws, and an interrupt while a spare is prepared
 */
export async function withSpares<T>(
  options: SpareRun,
  wanted: number,
  what: string,
  body: (spares: Workspace[], late: LateSpares) => Promise<T>
): Promise<T> {
  const capped = options.maxSpares === undefined ? wanted : Math.min(wanted, options.maxSpares);
  const waitBudget = options.spareWaitMs ?? 0;
  const until = Date.now() + waitBudget;
  const state = createLateState();
  let bodyPromise: Promise<T> | undefined;
  const late: LateSpares = {
    get waiting() {
      return state.isWaiting();
    },
    onSpare(handler) {
      state.setHandler(handler);
    },
  };
  const startBody = (initial: Workspace[]): Promise<T> => {
    if (bodyPromise === undefined) {
      bodyPromise = Promise.resolve()
        .then(() => body(initial, late))
        .finally(() => {
          state.markDone();
        });
      // Prevent unhandled rejection if `body` throws before `take` reaches `await bodyPromise`.
      void bodyPromise.catch(() => undefined);
    }
    return bodyPromise;
  };
  const take = async (held: readonly Workspace[], except: readonly string[]): Promise<T> => {
    if (held.length >= capped) return startBody([...held]);
    const passed = (name: string, why: string): Promise<T> => {
      info(`Gate: workspace "${name}" runs no ${what} of this gate: ${why.replace(/\.$/, '')}.`);
      state.left.push(`"${name}"`);
      return take(held, [...except, name]);
    };
    let name = '';
    let spare: SpareOutcome<T>;
    try {
      spare = await withSpareWorkspace(
        options.project,
        {
          command: 'gate',
          // Said in the line too, so a workspace left out goes to whoever asks next while the gate waits for another.
          except,
          waitMs: Math.max(0, until - Date.now()),
          ...(waitBudget > 0
            ? {
                signal: state.signal,
                onWait: () => {
                  if (bodyPromise === undefined) {
                    state.markWaiting();
                    info(
                      `Gate: starting ${what} in ${held.length + 1} workspace(s) while waiting for up to ${capped - held.length} more.`
                    );
                    void startBody([...held]);
                  }
                },
              }
            : {}),
          ...(options.guard === undefined
            ? {}
            : { before: options.guard.before, prepared: options.guard.after }),
        },
        async (workspace) => {
          ({ name } = workspace);
          if (state.isDone()) return { done: true as const };
          const why = await unready(workspace, options, what, state.isDone);
          if (why !== undefined) return { why };
          if (bodyPromise !== undefined) {
            const handler = await state.waitForHandler();
            if (state.isDone() || handler === undefined) return { done: true as const };
            state.recordJoined();
            state.lateJobs.push(
              acquireLateSpares({
                options,
                what,
                wanted,
                capped,
                until,
                alreadyHeld: held.length + 1,
                initialExcept: [...except, name],
                state,
              })
            );
            await handler(workspace);
            return { done: true as const };
          }
          return { value: await take([...held, workspace], [...except, name]) };
        }
      );
    } catch (error: unknown) {
      if (bodyPromise === undefined) throw error;
      state.markDone();
      const [bodyOutcome] = await Promise.allSettled([bodyPromise, ...state.lateJobs]);
      if (isInterrupt(error)) throw error;
      if (bodyOutcome.status === 'rejected') throw bodyOutcome.reason;
      throw error;
    }
    if (bodyPromise !== undefined) {
      return finishStartedBody({
        spare,
        name,
        bodyPromise,
        context: { options, what, wanted, capped, until, alreadyHeld: held.length, except, state },
      });
    }
    if (!spare.taken) {
      if (spare.name !== undefined) return passed(spare.name, spare.why ?? '');
      // None is free: the gate works with the workspaces it has. A patch-mode project has one engine and says nothing.
      if (spare.why !== undefined) {
        logShortfall(what, held.length, wanted, spare.why, state.left);
      }
      return startBody([...held]);
    }
    // Left out only once its lease is released, so another command can take it.
    if ('why' in spare.result) return passed(name, spare.result.why);
    if ('done' in spare.result) return startBody([...held]);
    return spare.result.value;
  };
  return take([], options.ownWorkspace === undefined ? [] : [options.ownWorkspace]);
}
