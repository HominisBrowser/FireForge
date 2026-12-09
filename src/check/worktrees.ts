// SPDX-License-Identifier: EUPL-1.2
/**
 * The git worktrees of the project's repository as parallel sessions see
 * them: where each is relative to the verified commit, whether its working
 * tree is clean, and which FireForge commands run from it right now. It
 * reads refs, working trees and locks, takes no lock and changes nothing,
 * so it answers two questions a session asks before it acts: which worktrees
 * hold work that has landed, and whether a gate or a test of another
 * worktree is under way.
 */
import { join, relative } from 'node:path';

import { readHostLocks } from '../engine/hostLocks.js';
import { listWorkspaces } from '../engine/pool.js';
import { engineLockPath } from '../engine/workspace.js';
import { isAncestor, listWorktrees, resolveRevision } from '../git/repo.js';
import { git } from '../git/run.js';
import { status, userExcludesFile } from '../git/status.js';
import { exists, isInside, realPath } from '../kernel/fs.js';
import { type LockHolder, readLockStatus } from '../kernel/lock.js';
import { loadProject, type Project } from '../project/project.js';
import { readRunningGates, type RunningGate, VERIFIED_REF } from './record.js';

/** A FireForge command running from a worktree. */
export interface WorktreeCommand {
  pid: number;
  /** The command, such as `gate`, `test` or `build`; undefined when the holder did not say. */
  command?: string;
  /** When it asked for the first lock it holds. */
  since: string;
  /** The pool workspace it leases, or `engine` for the engine of a patch-mode project. */
  workspace?: string;
  /** It holds the host's display lock. */
  display: boolean;
  /** It holds a build slot of the host. */
  build: boolean;
  /** The gate it runs: a full run of a commit or a feedback run, and the entries it is on. */
  gate?: Pick<RunningGate, 'kind' | 'commit' | 'entry' | 'entries'>;
}

/** One worktree of the repository. */
export interface WorktreeRow {
  /** Top directory of the working tree. */
  path: string;
  /** The checked-out branch, without `refs/heads/`; undefined when detached. */
  branch?: string;
  /** The checked-out commit; undefined for an unborn branch. */
  head?: string;
  /** The repository's main working tree. */
  main: boolean;
  /** The worktree the command was run in. */
  current: boolean;
  /** Its directory is gone; `git worktree prune` would remove the entry. */
  prunable: boolean;
  /** It is locked with `git worktree lock`, so git keeps it until it is unlocked. */
  locked: boolean;
  /** HEAD is the verified commit or an ancestor of it: everything committed here has landed. */
  landed: boolean;
  /** Commits on HEAD that the verified commit does not hold; undefined when nothing is verified yet. */
  ahead?: number;
  /** Whether the working tree equals HEAD, as the gate judges it; undefined when it could not be read. */
  clean?: boolean;
  /** The FireForge commands running from it. */
  running: WorktreeCommand[];
}

/** The worktrees of a repository and the commit they are measured against. */
export interface WorktreeListing {
  /** The verified commit, or undefined when no gate has passed yet. */
  verified?: string;
  worktrees: WorktreeRow[];
}

const real = async (path: string): Promise<string> =>
  (await exists(path)) ? realPath(path).catch(() => path) : path;

type Environment = Readonly<Record<string, string | undefined>>;

/**
 * The project as a worktree holds it, or undefined when that worktree has
 * none this version reads. A worktree nested inside another one and holding
 * no project of its own does not borrow the outer one's.
 */
async function projectIn(
  project: Project,
  here: string,
  worktree: string,
  env: Environment
): Promise<Project | undefined> {
  if (worktree === here) return project;
  const offset = relative(project.checkout.worktree ?? project.root, project.root);
  const found = await loadProject(join(worktree, offset), env).catch(() => undefined);
  const top = found?.checkout.worktree;
  return top !== undefined && (await real(top)) === worktree ? found : undefined;
}

/** The commands running from each worktree, by the worktree's path and the command's PID. */
type Running = Map<string, Map<number, WorktreeCommand>>;

/** Adds what one lock holder says about a command of `worktree`. */
function note(
  running: Running,
  worktree: string,
  holder: Pick<LockHolder, 'pid' | 'requestedAt' | 'info'>,
  fill: (command: WorktreeCommand) => void
): void {
  const commands = running.get(worktree) ?? new Map<number, WorktreeCommand>();
  running.set(worktree, commands);
  const command = commands.get(holder.pid) ?? {
    pid: holder.pid,
    since: holder.requestedAt,
    display: false,
    build: false,
  };
  if (holder.requestedAt < command.since) command.since = holder.requestedAt;
  const named = holder.info['command'];
  if (command.command === undefined && named !== undefined) command.command = named;
  fill(command);
  commands.set(holder.pid, command);
}

/**
 * The FireForge commands running from each of `paths`, read from the pool
 * leases, each worktree's engine lock and gate locks, and the host's display
 * and build locks.
 */
async function runningCommands(
  project: Project,
  here: string,
  paths: readonly string[],
  env: Environment
): Promise<Running> {
  const running: Running = new Map();
  /** The worktree a checkout path belongs to: the deepest one holding it, since worktrees nest. */
  const owner = async (checkout: string | undefined): Promise<string | undefined> => {
    if (checkout === undefined) return undefined;
    const settled = await real(checkout);
    return paths.filter((path) => isInside(path, settled)).sort((a, b) => b.length - a.length)[0];
  };
  for (const workspace of await listWorkspaces(project.host).catch(() => [])) {
    for (const holder of workspace.holders) {
      const worktree = await owner(holder.info['checkout']);
      if (worktree === undefined) continue;
      note(running, worktree, holder, (command) => {
        // A gate holds one workspace per worker of its lanes or its controls.
        command.workspace =
          command.workspace === undefined
            ? workspace.name
            : `${command.workspace}, ${workspace.name}`;
      });
    }
  }
  for (const path of paths) {
    const inside = (await exists(path)) ? await projectIn(project, here, path, env) : undefined;
    if (inside === undefined) continue;
    if (inside.mode === 'patches') {
      const engine = await readLockStatus(engineLockPath(inside)).catch(() => undefined);
      for (const holder of engine?.holders ?? []) {
        note(running, path, holder, (command) => {
          command.workspace = 'engine';
        });
      }
    }
    for (const gate of await readRunningGates(inside).catch(() => [])) {
      const holder = { pid: gate.pid, requestedAt: gate.since, info: { command: 'gate' } };
      note(running, path, holder, (command) => {
        command.gate = {
          kind: gate.kind,
          ...(gate.commit === undefined ? {} : { commit: gate.commit }),
          ...(gate.entry === undefined ? {} : { entry: gate.entry }),
          entries: gate.entries,
        };
      });
    }
  }
  const host = await readHostLocks(project.host).catch(() => undefined);
  for (const commands of running.values()) {
    for (const command of commands.values()) {
      command.display = host?.display.holders.some((holder) => holder.pid === command.pid) ?? false;
      command.build = host?.build.holders.some((holder) => holder.pid === command.pid) ?? false;
    }
  }
  return running;
}

/** A gate running from another worktree of the repository. */
export interface WorktreeGate extends RunningGate {
  /** Top directory of the worktree it runs from. */
  checkout: string;
}

/**
 * The gates running from the other worktrees of the project's repository,
 * read as `worktree list` reads them: from each worktree's gate locks and
 * run records, taking no lock and changing nothing. A worktree that holds no
 * project this version reads runs no gate of it.
 *
 * @param project - The project the command runs in
 * @param env - The environment the project was loaded with
 */
export async function gatesElsewhere(
  project: Project,
  env: Environment = process.env
): Promise<WorktreeGate[]> {
  const repository = project.checkout.worktree;
  if (repository === undefined) return [];
  const here = await real(repository);
  const found: WorktreeGate[] = [];
  for (const entry of await listWorktrees(repository)) {
    if (entry.bare || entry.prunable) continue;
    const path = await real(entry.path);
    if (path === here || !(await exists(path))) continue;
    const inside = await projectIn(project, here, path, env);
    if (inside === undefined) continue;
    for (const gate of await readRunningGates(inside).catch(() => [])) {
      found.push({ ...gate, checkout: path });
    }
  }
  return found;
}

/** Where a worktree's HEAD is relative to the verified commit. */
async function landing(
  repository: string,
  head: string | undefined,
  verified: string | undefined
): Promise<Pick<WorktreeRow, 'landed' | 'ahead'>> {
  if (verified === undefined || head === undefined) return { landed: false };
  if (head === verified || (await isAncestor(repository, head, verified))) {
    return { landed: true, ahead: 0 };
  }
  const count = await git(['rev-list', '--count', `${verified}..${head}`], { cwd: repository });
  return { landed: false, ahead: Number(count.trim()) };
}

/**
 * Lists the worktrees of the project's repository, the main one first.
 *
 * @param project - The project the command runs in
 * @param env - The environment the project was loaded with
 * @returns The listing; empty for a project that is not in a git repository
 */
export async function listProjectWorktrees(
  project: Project,
  env: Environment = process.env
): Promise<WorktreeListing> {
  const repository = project.checkout.worktree;
  if (repository === undefined) return { worktrees: [] };
  const verified = await resolveRevision(repository, VERIFIED_REF, 'commit');
  const here = await real(repository);
  const listed = (await listWorktrees(repository)).filter((entry) => !entry.bare);
  const paths = await Promise.all(listed.map((entry) => real(entry.path)));
  const running = await runningCommands(project, here, paths, env);

  const worktrees: WorktreeRow[] = [];
  for (const [index, entry] of listed.entries()) {
    const path = paths[index] ?? entry.path;
    const present = !entry.prunable && (await exists(path));
    const clean = present
      ? await status(path, { excludesFile: await userExcludesFile(path, env) }).then(
          (changes) => changes.length === 0,
          () => undefined
        )
      : undefined;
    const commands = [...(running.get(path)?.values() ?? [])].sort((a, b) =>
      a.since < b.since ? -1 : a.since > b.since ? 1 : a.pid - b.pid
    );
    worktrees.push({
      path,
      ...(entry.branch === undefined ? {} : { branch: entry.branch.replace(/^refs\/heads\//, '') }),
      ...(entry.head === undefined ? {} : { head: entry.head }),
      main: index === 0,
      current: path === here,
      prunable: !present,
      locked: entry.locked,
      ...(await landing(repository, entry.head, verified)),
      ...(clean === undefined ? {} : { clean }),
      running: commands,
    });
  }
  return { ...(verified === undefined ? {} : { verified }), worktrees };
}
