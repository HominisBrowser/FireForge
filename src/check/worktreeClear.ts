// SPDX-License-Identifier: EUPL-1.2
/**
 * Removing the worktrees whose work has landed, and the branches merged into the default branch.
 * docs/workspaces.md lists what keeps a worktree or a branch.
 *
 * Each worktree is judged again right before its removal. No lock covers the moment between that
 * judgement and the removal, because commands lock a workspace, a gate slot or an engine and not a
 * checkout. So git removes it without force, and refuses one that became dirty or locked. A branch
 * is deleted in one ref transaction that also checks the tip of the default branch. Everything that
 * stays is reported with what keeps it, and one failure does not stop the rest.
 */
import { join, relative } from 'node:path';

import { listWorkspaces } from '../engine/pool.js';
import { listRefs } from '../git/refs.js';
import {
  branchesInOperation,
  countAhead,
  defaultBranch,
  deleteBranch,
  describeOperation,
  isAncestor,
  operationInProgress,
  removeWorktree,
  resolveRevision,
} from '../git/repo.js';
import { git } from '../git/run.js';
import { userExcludesFile } from '../git/status.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { exists, isInside, listDir, pathInfo } from '../kernel/fs.js';
import type { JsonObject } from '../kernel/json.js';
import { warn } from '../kernel/log.js';
import { listProcesses } from '../kernel/process/identity.js';
import { commandNamesRoot } from '../kernel/process/listing.js';
import type { Project } from '../project/project.js';
import { readCheckout } from '../project/project.js';
import {
  type ListedWorktree,
  listProjectWorktrees,
  rereadWorktree,
  worktreeOf,
  type WorktreeState,
} from './worktrees.js';

/** How long a worktree must have been unused before it is removed, unless the command says. */
const IDLE_FOR_MS = 24 * 60 * 60 * 1000;

/** What keeps a worktree. */
export type WorktreeKeeper =
  | 'main'
  | 'current'
  | 'missing'
  | 'locked'
  | 'detached'
  | 'default-branch'
  | 'no-commit'
  | 'dirty'
  | 'unread'
  | 'ahead'
  | 'running'
  | 'engine'
  | 'recent'
  | 'no-record'
  | 'operation'
  | 'nested'
  | 'changed'
  | 'failed';

/** What keeps a branch. */
export type BranchKeeper = 'default' | 'checked-out' | 'in-use' | 'ahead' | 'failed';

/** A worktree that stays. */
export interface KeptWorktree {
  path: string;
  branch?: string;
  /** Everything that keeps it. */
  reasons: WorktreeKeeper[];
  /** The reasons in words: "dirty, 2 ahead of main, used 3h ago". */
  detail: string;
}

/** A branch that stays. */
export interface KeptBranch {
  name: string;
  reason: BranchKeeper;
  detail: string;
}

/** What a clearing removed and left, or with `dryRun` would. */
export interface Clearing {
  dryRun: boolean;
  /** The branch landed work is measured against. */
  defaultBranch: string;
  /** The idle window, in milliseconds. */
  idleForMs: number;
  worktrees: { removed: { path: string; branch: string; head: string }[]; left: KeptWorktree[] };
  branches: { removed: { name: string; head: string }[]; left: KeptBranch[] };
}

/** How {@link clearWorktrees} works. */
export interface ClearOptions {
  /** Judge and report, and remove nothing. */
  dryRun?: boolean | undefined;
  /** How long a worktree must have been unused, in milliseconds (default 24 hours). */
  idleForMs?: number | undefined;
  /** The environment the project was loaded with. */
  env?: Readonly<Record<string, string | undefined>> | undefined;
  /**
   * Awaited for a worktree judged removable, right before it is judged once
   * more and removed: the moment in which what was read can go stale. A test
   * acts here.
   */
  beforeRemoval?: ((worktree: string) => Promise<void>) | undefined;
}

/** An age as `45s`, `12m`, `3h` or `5d`. */
function formatAge(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return seconds < 48 * 3600
    ? `${Math.floor(seconds / 3600)}h`
    : `${Math.floor(seconds / 86_400)}d`;
}

/** The newest modification time among `paths`, or undefined when none exists. */
async function newest(paths: readonly string[]): Promise<number | undefined> {
  let latest: number | undefined;
  for (const path of paths) {
    const modified = (await pathInfo(path))?.mtimeMs;
    if (modified !== undefined && (latest === undefined || modified > latest)) latest = modified;
  }
  return latest;
}

/** `.fireforge/` of a checkout with its entries and theirs: every record a command leaves there. */
async function stateRecords(projectDir: string): Promise<string[]> {
  const stateDir = join(projectDir, '.fireforge');
  const paths = [stateDir];
  for (const entry of await listDir(stateDir)) {
    const path = join(stateDir, entry.name);
    paths.push(path);
    if (entry.kind !== 'directory') continue;
    for (const inner of await listDir(path)) paths.push(join(path, inner.name));
  }
  return paths;
}

/**
 * When a worktree was last used, in epoch milliseconds: the newest of its
 * `.fireforge/` records, the pool's last lease by it, and the files git keeps
 * for it, which change with a commit, a checkout, a staging or a `git status`
 * there. Undefined when there is no record.
 *
 * @throws When a record cannot be read: an older one does not speak for it
 */
async function lastUsed(
  worktree: string,
  projectDir: string,
  leases: readonly { root: string; at: string }[]
): Promise<number | undefined> {
  const gitDir = (await readCheckout(worktree)).gitDir;
  const records = [
    ...(await stateRecords(projectDir)),
    ...(gitDir === undefined
      ? []
      : ['HEAD', 'index', 'ORIG_HEAD', join('logs', 'HEAD')].map((name) => join(gitDir, name))),
  ];
  const times = [
    await newest(records),
    ...leases
      .filter((lease) => lease.root === worktree)
      .map((lease) => Date.parse(lease.at))
      .filter((time) => Number.isFinite(time)),
  ].filter((time): time is number => time !== undefined);
  return times.length === 0 ? undefined : Math.max(...times);
}

/** The repository as a clearing judges it. */
interface Judged {
  repository: string;
  base: string;
  baseTip: string;
  idleForMs: number;
  now: number;
}

/** What is known about one worktree besides its row. */
interface Usage {
  /** When it was last used, in epoch milliseconds; undefined when no record says. */
  used: number | undefined;
  /** The processes whose command line names a path inside it. */
  processes: number[];
  /** Its project directory holds a patch-mode `engine/` checkout. */
  engine: boolean;
  /** An unfinished rebase, bisect, merge, cherry-pick or revert of it, in words; undefined when none. */
  operation: string | undefined;
  /** Another worktree of the repository inside its directory, which its removal would take along. */
  nested: string | undefined;
}

/** Everything that keeps a worktree, or nothing when it may be removed. */
async function keepers(
  row: WorktreeState,
  judged: Judged,
  usage: Usage
): Promise<{ reason: WorktreeKeeper; detail: string }[]> {
  const { used } = usage;
  if (row.main) return [{ reason: 'main', detail: 'the main checkout' }];
  if (row.current) return [{ reason: 'current', detail: 'the checkout the command runs in' }];
  if (row.prunable) {
    return [
      { reason: 'missing', detail: 'its directory is gone ("git worktree prune" drops the entry)' },
    ];
  }
  const kept: { reason: WorktreeKeeper; detail: string }[] = [];
  if (row.locked)
    kept.push({ reason: 'locked', detail: 'locked ("git worktree unlock" frees it)' });
  if (row.branch === undefined) kept.push({ reason: 'detached', detail: 'detached' });
  if (row.branch === judged.base) {
    kept.push({ reason: 'default-branch', detail: `holds the default branch ${judged.base}` });
  }
  if (row.clean === undefined) {
    kept.push({ reason: 'unread', detail: 'its working tree could not be read' });
  } else if (!row.clean) kept.push({ reason: 'dirty', detail: 'dirty' });
  if (row.head === undefined) kept.push({ reason: 'no-commit', detail: 'no commit' });
  else if (!(await isAncestor(judged.repository, row.head, judged.baseTip))) {
    const ahead = await countAhead(judged.repository, judged.baseTip, row.head);
    kept.push({ reason: 'ahead', detail: `${ahead} ahead of ${judged.base}` });
  }
  if (row.running.length > 0) {
    const commands = row.running.map(
      (command) => `${command.command ?? 'a command'} PID ${command.pid}`
    );
    kept.push({ reason: 'running', detail: `running ${commands.join(', ')}` });
  } else if (usage.processes.length > 0) {
    kept.push({
      reason: 'running',
      detail: `a process runs from it: PID ${usage.processes.join(', ')}`,
    });
  }
  if (usage.operation !== undefined) {
    kept.push({ reason: 'operation', detail: usage.operation });
  }
  if (usage.nested !== undefined) {
    kept.push({ reason: 'nested', detail: `holds the worktree ${usage.nested}` });
  }
  if (usage.engine) {
    kept.push({
      reason: 'engine',
      detail: 'holds an engine/ checkout, whose edits git does not see here',
    });
  }
  if (used === undefined) {
    kept.push({
      reason: 'no-record',
      detail: 'no record that can be read says when it was last used',
    });
  } else if (judged.now - used < judged.idleForMs) {
    kept.push({ reason: 'recent', detail: `used ${formatAge(judged.now - used)} ago` });
  }
  return kept;
}

/** What is known about a worktree besides its row, from the records and processes as they are now. */
async function usageOf(
  row: WorktreeState,
  rows: readonly ListedWorktree[],
  offset: string,
  leases: readonly { root: string; at: string }[] | undefined,
  processes: readonly { pid: number; command: string }[]
): Promise<Usage> {
  const judgedAlone = row.main || row.current || row.prunable;
  const projectDir = join(row.path, offset);
  return {
    // A record that cannot be read could be the newest.
    used:
      judgedAlone || leases === undefined
        ? undefined
        : await lastUsed(row.path, projectDir, leases).catch(() => undefined),
    processes: judgedAlone
      ? []
      : processes
          .filter((entry) => commandNamesRoot(entry.command, row.path))
          .map((entry) => entry.pid),
    engine: !judgedAlone && (await exists(join(projectDir, 'engine', '.git'))),
    operation: judgedAlone ? undefined : await operationOf(row.path),
    nested: judgedAlone
      ? undefined
      : rows.find(
          (other) => !other.prunable && other.path !== row.path && isInside(row.path, other.path)
        )?.path,
  };
}

/** What a worktree has under way besides its branch, in words; a state that cannot be read counts as one. */
async function operationOf(worktree: string): Promise<string | undefined> {
  try {
    const operation = await operationInProgress(worktree);
    return operation === undefined ? undefined : `${describeOperation(operation)} is under way`;
  } catch {
    return 'its git state could not be read, so a rebase or bisect may be under way';
  }
}

/**
 * What keeps a worktree that was judged removable, read again right before
 * its removal: the worktree as it is now, the default branch's tip as it is
 * now, and the commands and processes running now. Nothing keeps it only
 * when it still holds the branch and commit that were judged.
 */
async function keepersNow(
  project: Project,
  env: Readonly<Record<string, string | undefined>>,
  judged: Judged,
  row: { path: string; branch: string; head: string },
  offset: string
): Promise<{ reason: WorktreeKeeper; detail: string }[]> {
  const current = await readDefault(judged.repository);
  if (current === undefined) {
    return [{ reason: 'changed', detail: `the default branch ${judged.base} is gone` }];
  }
  const { row: fresh, listed } = await rereadWorktree(project, row.path, env);
  if (fresh === undefined) {
    return [{ reason: 'changed', detail: 'it is no longer a worktree of the repository' }];
  }
  const leases = await poolLeases(
    project,
    listed.map((entry) => entry.path)
  );
  const usage = await usageOf(
    fresh,
    listed,
    offset,
    leases,
    await listProcesses(['pid', 'command'])
  );
  const kept = await keepers(
    fresh,
    { ...judged, base: current.base, baseTip: current.tip, now: Date.now() },
    usage
  );
  if (kept.length === 0 && (fresh.branch !== row.branch || fresh.head !== row.head)) {
    kept.push({
      reason: 'changed',
      detail: `it moved from ${row.branch} at ${row.head.slice(0, 12)} to ${fresh.branch ?? 'a detached HEAD'} at ${(fresh.head ?? '').slice(0, 12)} while the command ran`,
    });
  }
  return kept;
}

/** The first line of what git said, for a per-item failure. */
function failureDetail(error: unknown): string {
  const lines = toError(error)
    .message.split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  // Git's own advice to force is left out: nothing here is ever forced.
  return (lines[1] ?? lines[0] ?? 'git refused')
    .replace(/^(?:fatal|error|warning): /, '')
    .replace(/, use --force to delete it$/, '');
}

/** The checkouts' last leases as the pool records them, each by the worktree that holds the lessee; undefined when the pool cannot be read. */
async function poolLeases(
  project: Project,
  paths: readonly string[]
): Promise<{ root: string; at: string }[] | undefined> {
  const workspaces = await listWorkspaces(project.host).catch(() => undefined);
  if (workspaces === undefined) return undefined;
  const leases: { root: string; at: string }[] = [];
  for (const { lessee } of workspaces) {
    if (lessee === undefined) continue;
    const root = await worktreeOf(paths, lessee.root);
    if (root !== undefined) leases.push({ root, at: lessee.at });
  }
  return leases;
}

/** The default branch as it is now: its name and its tip; undefined when the repository has none. */
async function readDefault(repository: string): Promise<{ base: string; tip: string } | undefined> {
  const base = await defaultBranch(repository);
  if (base === undefined) return undefined;
  const tip = await resolveRevision(repository, `refs/heads/${base}`, 'commit');
  return tip === undefined ? undefined : { base, tip };
}

/**
 * The repository and the default branch a clearing measures against.
 *
 * @throws `worktree-no-repository` or `worktree-no-default-branch` (exit code 4)
 */
async function measure(project: Project, idleForMs: number): Promise<Judged> {
  const repository = project.checkout.worktree;
  if (repository === undefined) {
    throw new FireForgeError(
      'worktree-no-repository',
      'The project is not in a git repository, so it has no worktrees or branches to clear.',
      {
        exitCode: ExitCode.GIT_ERROR,
        hint: 'Run "fireforge worktree clear" in a git checkout of the project.',
      }
    );
  }
  const found = await readDefault(repository);
  if (found === undefined) {
    throw new FireForgeError(
      'worktree-no-default-branch',
      'The repository has no local default branch to measure landed work against: neither the branch its remote "origin" names as its head, nor "main", nor "master".',
      {
        exitCode: ExitCode.GIT_ERROR,
        hint: 'Create the local branch, or record the remote\'s with "git remote set-head origin --auto", then run "fireforge worktree clear" again.',
      }
    );
  }
  return { repository, base: found.base, baseTip: found.tip, idleForMs, now: Date.now() };
}

/** The refs of the local branches a commit does not hold, asked in one call: a repository may keep dozens. */
async function branchesAhead(repository: string, tip: string): Promise<Set<string>> {
  const args = ['for-each-ref', '--format=%(refname)', `--no-merged=${tip}`, '--', 'refs/heads/'];
  return new Set((await git(args, { cwd: repository })).split('\n'));
}

/**
 * Settles every local branch the worktrees did not: the default branch, a
 * branch a remaining worktree has checked out and one the default branch does
 * not hold stay, and `drop` judges the rest once more before it deletes one.
 */
async function clearBranches(
  judged: Judged,
  clearing: Clearing,
  checkedOut: ReadonlyMap<string, string>,
  drop: (name: string, head: string) => Promise<void>
): Promise<void> {
  const { repository } = judged;
  const { base, tip } = (await readDefault(repository)) ?? {
    base: judged.base,
    tip: judged.baseTip,
  };
  // Without the answer, `drop` judges each branch by itself.
  const ahead = await branchesAhead(repository, tip).catch(() => new Set<string>());
  const { left, removed } = clearing.branches;
  const settled = new Set([...removed, ...left].map((branch) => branch.name));
  for (const { ref, oid } of await listRefs(repository, 'refs/heads/')) {
    const name = ref.slice('refs/heads/'.length);
    if (settled.has(name)) continue;
    const holder = checkedOut.get(name);
    if (name === base) {
      left.push({ name, reason: 'default', detail: 'the default branch' });
    } else if (holder !== undefined) {
      left.push({ name, reason: 'checked-out', detail: `checked out in ${holder}` });
    } else if (ahead.has(ref)) {
      const count = await countAhead(repository, tip, oid);
      left.push({ name, reason: 'ahead', detail: `${count} ahead of ${base}` });
    } else {
      await drop(name, oid);
    }
  }
}

/**
 * Removes the worktrees of the project's repository whose work has landed
 * and that nothing uses, and the local branches that are merged into the
 * default branch.
 *
 * @param project - The project the command runs in
 * @param options - See {@link ClearOptions}
 * @returns See {@link Clearing}
 * @throws `worktree-no-repository` (exit code 4) for a project outside git,
 *   `worktree-no-default-branch` (exit code 4) when the repository has no
 *   local branch to measure against
 */
export async function clearWorktrees(
  project: Project,
  options: ClearOptions = {}
): Promise<Clearing> {
  const judged = await measure(project, options.idleForMs ?? IDLE_FOR_MS);
  const { repository, base } = judged;
  const dryRun = options.dryRun === true;
  const env = options.env ?? process.env;
  const clearing: Clearing = {
    dryRun,
    defaultBranch: base,
    idleForMs: judged.idleForMs,
    worktrees: { removed: [], left: [] },
    branches: { removed: [], left: [] },
  };
  const { worktrees } = await listProjectWorktrees(project, env);
  const leases = await poolLeases(
    project,
    worktrees.map((row) => row.path)
  );
  const offset = relative(repository, project.root);
  const excludesFile = await userExcludesFile(repository, env);

  /** Read once: deleting a branch asks again. */
  let inOperation: Promise<Map<string, string>> | undefined;
  /**
   * Deletes a merged branch, or says what would be. The default branch is
   * read again here and the branch is judged against its tip as it is now; a
   * refusal of git is reported, not thrown.
   */
  const dropBranch = async (name: string, head: string): Promise<void> => {
    const { left, removed } = clearing.branches;
    try {
      const current = await readDefault(repository);
      if (current === undefined) {
        left.push({ name, reason: 'failed', detail: 'the repository has no default branch now' });
        return;
      }
      if (name === current.base) {
        left.push({ name, reason: 'default', detail: 'the default branch' });
        return;
      }
      if (!(await isAncestor(repository, head, current.tip))) {
        const ahead = await countAhead(repository, current.tip, head);
        left.push({ name, reason: 'ahead', detail: `${ahead} ahead of ${current.base}` });
        return;
      }
      inOperation ??= branchesInOperation(repository);
      const using = (await inOperation).get(name);
      if (using !== undefined) {
        left.push({ name, reason: 'in-use', detail: using });
        return;
      }
      if (!dryRun) {
        await deleteBranch(repository, name, head, {
          verify: { branch: current.base, commit: current.tip },
        });
      }
      removed.push({ name, head });
    } catch (error: unknown) {
      const inUse = error instanceof FireForgeError && error.code === 'branch-in-use';
      left.push({
        name,
        reason: inUse ? 'in-use' : 'failed',
        detail: failureDetail(error),
      });
    }
  };

  const processes = await listProcesses(['pid', 'command']);
  const checkedOut = new Map<string, string>();
  for (const row of worktrees) {
    const kept = await keepers(
      row,
      judged,
      await usageOf(row, worktrees, offset, leases, processes)
    );
    const { branch, head } = row;
    if (kept.length === 0 && branch !== undefined && head !== undefined) {
      try {
        if (!dryRun) await options.beforeRemoval?.(row.path);
        const now = dryRun
          ? []
          : await keepersNow(project, env, judged, { path: row.path, branch, head }, offset);
        kept.push(...now);
        if (now.length === 0) {
          if (!dryRun) await removeWorktree(repository, row.path, { excludesFile });
          clearing.worktrees.removed.push({ path: row.path, branch, head });
          await dropBranch(branch, head);
          continue;
        }
      } catch (error: unknown) {
        kept.push({ reason: 'failed', detail: failureDetail(error) });
      }
    }
    if (branch !== undefined) checkedOut.set(branch, row.path);
    clearing.worktrees.left.push({
      path: row.path,
      ...(branch === undefined ? {} : { branch }),
      reasons: kept.map((entry) => entry.reason),
      detail: kept.map((entry) => entry.detail).join(', '),
    });
  }
  await clearBranches(judged, clearing, checkedOut, dropBranch);
  return clearing;
}

/**
 * The clearing a full gate runs as its last step: only for a gate that ended
 * verified, in a project whose `worktree.clear` is `after-gate`, with the
 * rules and the idle window of `fireforge worktree clear`. It never throws:
 * the gate's verdict stands whatever happens here.
 *
 * @param project - The project the gate ran in
 * @param outcome - How the gate ended
 * @param env - The environment the project was loaded with
 * @returns What was cleared; undefined when no clearing was due or it could not run
 */
export async function clearAfterGate(
  project: Project,
  outcome: string,
  env?: Readonly<Record<string, string | undefined>>
): Promise<Clearing | undefined> {
  if (outcome !== 'verified' || project.config.worktree.clear !== 'after-gate') return undefined;
  try {
    return await clearWorktrees(project, { env });
  } catch (error: unknown) {
    warn(`The worktrees and branches were not cleared: ${toError(error).message}`);
    return undefined;
  }
}

/**
 * A clearing as lines for a person.
 *
 * @param clearing - What was removed and left
 * @param options - `removedOnly` leaves out what stayed for a reason other than a failure
 */
export function renderClearing(
  clearing: Clearing,
  options: { removedOnly?: boolean } = {}
): string[] {
  const { dryRun, worktrees, branches } = clearing;
  const lines: string[] = [];
  for (const entry of worktrees.removed) {
    lines.push(
      `${dryRun ? 'Would remove' : 'Removed'} worktree ${entry.path} (${entry.branch}, ${entry.head.slice(0, 12)}).`
    );
  }
  for (const entry of branches.removed) {
    lines.push(
      `${dryRun ? 'Would delete' : 'Deleted'} branch ${entry.name} (${entry.head.slice(0, 12)}).`
    );
  }
  for (const entry of worktrees.left) {
    if (options.removedOnly === true && !entry.reasons.includes('failed')) continue;
    lines.push(`Left worktree ${entry.path} (${entry.branch ?? 'detached'}): ${entry.detail}.`);
  }
  for (const entry of branches.left) {
    if (options.removedOnly === true && entry.reason !== 'failed') continue;
    lines.push(`Left branch ${entry.name}: ${entry.detail}.`);
  }
  if (options.removedOnly === true) return lines;
  const count = `${worktrees.removed.length} worktree(s) and ${branches.removed.length} branch(es)`;
  lines.push(
    dryRun
      ? `This was a dry run: ${count} would be removed, and nothing was changed.`
      : `Removed ${count}; left ${worktrees.left.length} worktree(s) and ${branches.left.length} branch(es).`
  );
  return lines;
}

/**
 * A clearing as the `--json` document reports it.
 *
 * @param clearing - What was removed and left
 */
export function clearingJson(clearing: Clearing): JsonObject {
  return {
    dryRun: clearing.dryRun,
    defaultBranch: clearing.defaultBranch,
    idleForMs: clearing.idleForMs,
    worktrees: {
      removed: clearing.worktrees.removed.map((entry) => ({ ...entry })),
      left: clearing.worktrees.left.map((entry) => ({
        path: entry.path,
        branch: entry.branch ?? null,
        reasons: [...entry.reasons],
        detail: entry.detail,
      })),
    },
    branches: {
      removed: clearing.branches.removed.map((entry) => ({ ...entry })),
      left: clearing.branches.left.map((entry) => ({ ...entry })),
    },
  };
}
