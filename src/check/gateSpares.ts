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
import { info } from '../kernel/log.js';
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
  what: string
): Promise<string | undefined> {
  try {
    if (!(await options.hasRoom(workspace))) return 'its volume has too little free space';
    const staleness = await buildStaleness(workspace);
    if (staleness.state !== 'fresh') {
      if (staleness.needs === 'full') {
        return `its build would compile sources first (${staleness.why})`;
      }
      try {
        info(`Gate: workspace "${workspace.name}" gets a UI build before it runs ${what}.`);
        await ensureBuilt(workspace, { build: true, waitMs: options.waitMs });
      } catch (error: unknown) {
        if (isInterrupt(error)) throw error;
        return `its build did not succeed (${toError(error).message.split('\n')[0] ?? ''})`;
      }
    }
    return (await options.engineTree(workspace)) === options.reference
      ? undefined
      : "its engine holds files that are not the gate's own";
  } catch (error: unknown) {
    if (isInterrupt(error)) throw error;
    return `it could not be checked (${toError(error).message.split('\n')[0] ?? ''})`;
  }
}

/**
 * Runs `body` with up to `wanted` spare workspaces: one per free built
 * workspace that can be leased, without waiting or within
 * `options.spareWaitMs`, and made ready. Each is held until `body` ends. With
 * fewer than `wanted`, one line says in how many workspaces the work runs
 * and why.
 *
 * @param options - See {@link SpareRun}
 * @param wanted - The most spares to take
 * @param what - What the spares run, for the lines: `controls` or `lanes`
 * @param body - The work, given the spares that are ready
 * @returns What `body` returned
 * @throws What `body` throws, and an interrupt while a spare is prepared
 */
export function withSpares<T>(
  options: SpareRun,
  wanted: number,
  what: string,
  body: (spares: Workspace[]) => Promise<T>
): Promise<T> {
  const capped = options.maxSpares === undefined ? wanted : Math.min(wanted, options.maxSpares);
  const until = Date.now() + (options.spareWaitMs ?? 0);
  const left: string[] = [];
  const take = async (held: readonly Workspace[], except: readonly string[]): Promise<T> => {
    if (held.length >= capped) return body([...held]);
    const passed = (name: string, why: string): Promise<T> => {
      info(`Gate: workspace "${name}" runs no ${what} of this gate: ${why.replace(/\.$/, '')}.`);
      left.push(`"${name}"`);
      return take(held, [...except, name]);
    };
    let name = '';
    const spare = await withSpareWorkspace(
      options.project,
      {
        command: 'gate',
        // Said in the line too, so a workspace left out goes to whoever asks next while the gate waits for another.
        except,
        waitMs: Math.max(0, until - Date.now()),
        ...(options.guard === undefined
          ? {}
          : { before: options.guard.before, prepared: options.guard.after }),
      },
      async (workspace) => {
        ({ name } = workspace);
        const why = await unready(workspace, options, what);
        if (why !== undefined) return { why };
        return { value: await take([...held, workspace], [...except, name]) };
      }
    );
    if (!spare.taken) {
      if (spare.name !== undefined) return passed(spare.name, spare.why ?? '');
      // None is free: the gate works with the workspaces it has. A patch-mode project has one engine and says nothing.
      if (spare.why !== undefined) {
        info(
          `Gate: the ${what} run in ${held.length + 1} of the ${wanted + 1} workspaces they could run in (gate.${what.slice(0, -1)}Workers). ` +
            `${spare.why.replace(/\.$/, '')}.${left.length === 0 ? '' : ` Left out, as said above: ${left.join(', ')}.`}`
        );
      }
      return body([...held]);
    }
    // Left out only once its lease is released, so another command can take it.
    return 'why' in spare.result ? passed(name, spare.result.why) : spare.result.value;
  };
  return take([], options.ownWorkspace === undefined ? [] : [options.ownWorkspace]);
}
