// SPDX-License-Identifier: EUPL-1.2
/**
 * Renewing the pool after a project moved to another Firefox. The
 * workspaces on the Firefox it left stay on disk, each with a build of tens
 * of gigabytes, and no command of the project leases them again.
 *
 * A workspace is old for a project when all of these hold:
 *
 * - it holds another Firefox than the project's `fireforge.json` pins;
 * - it served this project's repository: the repository recorded at its
 *   last lease is this one, or, for a workspace without that record, the git
 *   directory of its last lessee's directory is this repository's (a
 *   repository cloned inside a checkout is another one). The pool belongs to
 *   the host, and another project may build on that Firefox;
 * - no checkout of the repository builds on that Firefox: every git worktree
 *   is asked through its own `fireforge.json`, and one whose pin cannot be
 *   read keeps every old workspace, since it may be on any of them;
 * - nobody uses it: no command leases it and no process runs from it.
 *
 * A removal also needs the workspace to hold nothing that is not
 * FireForge's: no unfinished change (a journal), no engine file changed
 * outside what FireForge's records account for (the materialization ledger
 * and the component deployment, see {@link explainEngineChangesWith}), and
 * nothing in the engine's repository that `git status` does not show: its
 * HEAD is the pristine commit the workspace records, nothing is staged
 * against that commit (FireForge never stages in an engine), no branch or
 * stash exists that the pristine repository did not give it. Those are what a
 * person would be told to save before a repair.
 *
 * Only a workspace that meets all of these is removed. One that meets the
 * first two and fails a later one is reported with the reason; one that
 * fails the second for lack of any record is reported too, and one another
 * repository is known to have used last is not this project's to judge and
 * is left out. The removal reads the workspace again under its exclusive
 * lease and removes it only if it is still the same workspace, still owned
 * by this repository and still eligible.
 *
 * A pristine repository goes with the workspaces of its Firefox when no
 * workspace left in the pool and no checkout of the repository is served by
 * it. A release's repository also serves a candidate pin of the same
 * archive (`pristine.ts`), so it is judged by the commit it holds and by
 * what serves each checkout's pin, never by its name alone. The judgement
 * and the removal run under the pool lock that every workspace creation
 * holds while it reads the pristine repository.
 *
 * A pristine repository no workspace of the pool and no checkout's pin
 * resolves to, whatever it once served (workspaces removed by hand, a pin
 * never built on), is an orphan. A repository records no project, and the
 * pool belongs to the host, so another project may have imported it for a
 * build it has not made yet: a renewal names orphans and removes them only
 * when asked to (`pruneOrphans`), unlike a workspace, whose record says which
 * repository it served.
 */
import { join, relative, sep } from 'node:path';

import { readFirefoxPin } from '../config/load.js';
import { listRefs } from '../git/refs.js';
import { gitDir, listWorktrees, resolveRevision, stagedAgainst } from '../git/repo.js';
import { status } from '../git/status.js';
import { FireForgeError, toError } from '../kernel/errors.js';
import { exists, realPath } from '../kernel/fs.js';
import { info, verbose, warn } from '../kernel/log.js';
import { listProcesses } from '../kernel/process/identity.js';
import type { Project } from '../project/project.js';
import { type FirefoxPin, pinKey } from './pin.js';
import {
  describe,
  pendingJournals,
  type PoolWorkspace,
  readPool,
  removeWorkspace,
  type UnreadableWorkspace,
  withPoolLock,
} from './pool.js';
import { listPristine, removePristine, servingPristine } from './pristine.js';

/**
 * Where an old workspace stands: `renewable`, or what keeps it: a lease, a
 * process running from it, a checkout that still builds on its Firefox, a
 * checkout whose pin cannot be read, no record that it served this
 * repository, an unfinished change, or engine files FireForge's records do
 * not account for.
 */
export type OldStanding =
  | 'renewable'
  | 'leased'
  | 'running'
  | 'pinned'
  | 'checkout-unread'
  | 'unknown-owner'
  | 'interrupted'
  | 'edited';

/** A pool workspace on a Firefox the project no longer builds on. */
export interface OldWorkspace {
  workspace: PoolWorkspace;
  /** Whether a renewal removes it. */
  renewable: boolean;
  standing: OldStanding;
  /** The standing in words, naming the holder, the process or the checkout. */
  reason: string;
}

/** What a renewal removed and left. */
export interface Renewal {
  /** The workspaces removed, or with `dryRun` the ones a renewal would remove. */
  removed: PoolWorkspace[];
  /** The old workspaces that stay, each with why. */
  left: OldWorkspace[];
  /** The pristine repositories removed (or that would be), by directory name. */
  pristineRemoved: string[];
  /** Orphan pristine repositories left in place because removal was not asked for, by directory name. */
  pristineOrphans: string[];
}

/** The pool as one reading shows it. */
interface PoolReading {
  workspaces: readonly PoolWorkspace[];
  unreadable: readonly UnreadableWorkspace[];
}

/** What the checkouts of the project's repository build on. */
interface Checkouts {
  /** The pin of every checkout whose `fireforge.json` says it, with the checkout. */
  pins: { path: string; pin: FirefoxPin }[];
  /** Checkouts whose pin could not be read. */
  unread: string[];
}

const real = (path: string): Promise<string> => realPath(path).catch(() => path);

/**
 * The checkouts of the project's repository and the Firefox each builds on:
 * every git worktree that exists, or the project alone outside git. Every
 * other checkout is asked through the `fireforge.json` at the same place
 * inside it. The project the command runs in is read as loaded, or with
 * `reread` from its own `fireforge.json` as it is now (one that cannot be
 * read is a checkout whose pin is unread): a removal reads it so, since the
 * file may have returned to a Firefox the command had left.
 */
async function readCheckouts(project: Project, options: { reread: boolean }): Promise<Checkouts> {
  const ownPath = await real(project.root);
  const ownPin = options.reread ? await readFirefoxPin(project.root) : project.config.firefox;
  const top = project.checkout.worktree;
  if (top === undefined) {
    return ownPin === undefined
      ? { pins: [], unread: [ownPath] }
      : { pins: [{ path: ownPath, pin: ownPin }], unread: [] };
  }
  const here = await real(top);
  const offset = relative(top, project.root);
  const checkouts: Checkouts = { pins: [], unread: [] };
  for (const entry of await listWorktrees(top)) {
    if (entry.bare || entry.prunable || !(await exists(entry.path))) continue;
    const path = await real(entry.path);
    if (path === here) {
      if (ownPin === undefined) checkouts.unread.push(path);
      else checkouts.pins.push({ path, pin: ownPin });
      continue;
    }
    const pin = await readFirefoxPin(join(path, offset));
    if (pin === undefined) checkouts.unread.push(path);
    else checkouts.pins.push({ path, pin });
  }
  return checkouts;
}

/**
 * Whether a workspace served this repository, as far as anything records
 * it: the repository recorded at its last lease, else the git directory of
 * the directory its last lessee was in, asked of git itself. A directory that
 * is gone, or that git cannot place, leaves the owner unknown.
 */
async function servedThisRepository(
  project: Project,
  workspace: PoolWorkspace
): Promise<'yes' | 'no' | 'unknown'> {
  const repository = project.checkout.commonDir;
  if (repository === undefined) return 'unknown';
  if (workspace.repository !== undefined) return workspace.repository === repository ? 'yes' : 'no';
  if (workspace.lessee === undefined) return 'unknown';
  try {
    const common = await real(await gitDir(workspace.lessee.root, { common: true }));
    return common === (await real(repository)) ? 'yes' : 'no';
  } catch {
    return 'unknown';
  }
}

/** The first thing that keeps an old workspace of this repository, or that nothing does. */
function standingOf(
  workspace: PoolWorkspace,
  checkouts: Checkouts,
  running: readonly number[]
): Pick<OldWorkspace, 'standing' | 'reason'> {
  const pinning = checkouts.pins.find((checkout) => pinKey(checkout.pin) === workspace.pin);
  if (pinning !== undefined) {
    return { standing: 'pinned', reason: `the checkout ${pinning.path} still builds on it` };
  }
  const [unread] = checkouts.unread;
  if (unread !== undefined) {
    return {
      standing: 'checkout-unread',
      reason: `the Firefox of the checkout ${unread} cannot be read from its fireforge.json, so it may still build on it`,
    };
  }
  if (workspace.holders.length + workspace.unidentified > 0) {
    return {
      standing: 'leased',
      reason: `leased by ${describe(workspace.holders) || 'a command that left no record'}`,
    };
  }
  if (running.length > 0) {
    return {
      standing: 'running',
      reason: `a process still runs from it: PID ${running.join(', ')}`,
    };
  }
  return { standing: 'renewable', reason: 'no checkout builds on its Firefox and nothing uses it' };
}

/**
 * Says which engine paths FireForge's own records account for: it is given a
 * workspace and engine paths (relative to the engine) that differ from the
 * pinned commit, and returns the ones it cannot account for. The records
 * (the materialization ledger, the component deployment) belong to modules
 * above the engine, which register what they know here; with none registered
 * every changed path is unaccounted for and keeps its workspace.
 */
export type EngineExplainer = (
  workspace: Pick<PoolWorkspace, 'dir' | 'engineDir'>,
  paths: readonly string[]
) => Promise<string[]>;

let explainer: EngineExplainer | undefined;

/**
 * Registers the judge of engine changes that renewal asks (see
 * {@link EngineExplainer}). One judge is active; registering replaces it.
 *
 * @param judge - The judge, or undefined to account for nothing
 */
export function explainEngineChangesWith(judge: EngineExplainer | undefined): void {
  explainer = judge;
}

/** How many changed paths a reason names. */
const NAMED_PATHS = 5;

/**
 * What the engine's repository holds that `git status` does not show, as a
 * reason; undefined when nothing: a HEAD that is not the pristine commit the
 * workspace records (a commit made in the engine, or a checkout of another),
 * anything staged against that commit (an edited version of a file staged
 * while the working tree was put back looks clean), a stash, and a branch
 * the pristine repository did not give the engine (its `origin` remote-tracking
 * branches are what it gave).
 */
async function hiddenWork(
  workspace: Pick<PoolWorkspace, 'engineDir' | 'commit'>
): Promise<string | undefined> {
  const { engineDir, commit } = workspace;
  const short = (id: string): string => id.slice(0, 12);
  const head = await resolveRevision(engineDir, 'HEAD', 'commit');
  if (head !== commit) {
    return `its engine's HEAD is ${head === undefined ? 'not a commit' : short(head)}, not the pristine commit ${short(commit)}, so commits may have been made in it`;
  }
  const staged = await stagedAgainst(engineDir, commit);
  if (staged.length > 0) {
    return `its engine has changes staged against the pristine commit (${named(staged)})`;
  }
  if ((await resolveRevision(engineDir, 'refs/stash')) !== undefined) {
    return 'its engine holds a stash';
  }
  const given = new Map(
    (await listRefs(engineDir, 'refs/remotes/origin/')).map((entry) => [
      entry.ref.slice('refs/remotes/origin/'.length),
      entry.oid,
    ])
  );
  const added = (await listRefs(engineDir, 'refs/heads/'))
    .filter((entry) => given.get(entry.ref.slice('refs/heads/'.length)) !== entry.oid)
    .map((entry) => entry.ref.slice('refs/heads/'.length));
  if (added.length > 0) {
    return `its engine holds branches the pristine repository did not give it, or moved (${named(added)})`;
  }
  return undefined;
}

/** Up to {@link NAMED_PATHS} of `items`, comma-separated, with how many more there are. */
function named(items: readonly string[]): string {
  const first = items.slice(0, NAMED_PATHS).join(', ');
  return items.length > NAMED_PATHS ? `${first} and ${items.length - NAMED_PATHS} more` : first;
}

/**
 * What in a workspace is not FireForge's to delete: an unfinished change
 * (a journal), work in the engine's repository that `git status` does not
 * show (see {@link hiddenWork}), or engine files changed outside what its
 * records account for. Undefined when there is nothing. Call it under the
 * workspace's lease where it matters: no live command then owns a journal or
 * edits the engine.
 */
async function unsavedWork(
  workspace: PoolWorkspace
): Promise<Pick<OldWorkspace, 'standing' | 'reason'> | undefined> {
  const pending = await pendingJournals(workspace.dir);
  if (pending.length > 0) {
    return {
      standing: 'interrupted',
      reason: `it holds an unfinished change (${pending.join(', ')}), which a command in it undoes first`,
    };
  }
  let changed: string[];
  try {
    const hidden = await hiddenWork(workspace);
    if (hidden !== undefined) {
      return {
        standing: 'edited',
        reason: `${hidden}; save it, then remove the workspace with "fireforge workspace remove ${workspace.name}"`,
      };
    }
    changed = (await status(workspace.engineDir)).map((entry) => entry.path);
  } catch (error: unknown) {
    return {
      standing: 'edited',
      reason: `its engine could not be read, so its changes are unknown: ${toError(error).message.split('\n')[0] ?? ''}`,
    };
  }
  if (changed.length === 0) return undefined;
  const unexplained = explainer === undefined ? changed : await explainer(workspace, changed);
  if (unexplained.length === 0) return undefined;
  return {
    standing: 'edited',
    reason: `its engine holds files changed outside FireForge (${named(unexplained)}); save them, then remove it with "fireforge workspace remove ${workspace.name}"`,
  };
}

/**
 * The pool workspaces that are old for the project, each with whether a
 * renewal removes it (see the module comment). It reads the pool, the
 * repository's worktrees and the process list, and changes nothing.
 *
 * @param project - The project the command runs in
 * @param pool - The pool as already read, to judge that reading
 */
export async function oldWorkspaces(
  project: Project,
  pool?: readonly PoolWorkspace[]
): Promise<OldWorkspace[]> {
  const key = pinKey(project.config.firefox);
  const others = (pool ?? (await readPool(project.host)).workspaces).filter(
    (workspace) => workspace.pin !== key
  );
  if (others.length === 0) return [];
  const checkouts = await readCheckouts(project, { reread: false });
  let processes: { pid: number; command: string }[] | undefined;
  const old: OldWorkspace[] = [];
  for (const workspace of others) {
    const served = await servedThisRepository(project, workspace);
    if (served === 'no') continue;
    if (served === 'unknown') {
      const last =
        workspace.lessee === undefined
          ? 'it was never leased'
          : `it was last used by ${workspace.lessee.root}`;
      old.push({
        workspace,
        renewable: false,
        standing: 'unknown-owner',
        reason: `nothing records that it served this repository (${last}), and another project may build on it`,
      });
      continue;
    }
    processes ??= await listProcesses(['pid', 'command']);
    const running = processes
      .filter((row) => row.command.includes(workspace.dir + sep))
      .map((row) => row.pid);
    const standing = standingOf(workspace, checkouts, running);
    old.push({ workspace, renewable: standing.standing === 'renewable', ...standing });
  }
  return old;
}

/** The pristine repositories nothing serves any more, by directory name. */
interface UnusedPristine {
  /** Those that served a removed workspace. */
  served: string[];
  /** Those that served no removed workspace either: orphans. */
  orphans: string[];
}

/**
 * The pristine repositories that serve nothing that remains: no workspace
 * left in the pool holds their commit or is filed under their name, and no
 * checkout's pin resolves to them. Those that served a removed workspace
 * are `served`, the rest `orphans`. None is named while a workspace's record
 * or a checkout's pin cannot be read, or for a repository whose own record
 * does not read.
 */
async function unusedPristine(
  project: Project,
  removed: readonly PoolWorkspace[],
  remaining: PoolReading,
  options: { reread: boolean }
): Promise<UnusedPristine> {
  const none: UnusedPristine = { served: [], orphans: [] };
  if (remaining.unreadable.length > 0) return none;
  const checkouts = await readCheckouts(project, options);
  if (checkouts.unread.length > 0) return none;
  const live = new Set<string>();
  for (const { pin } of checkouts.pins) {
    live.add(join(project.host.pristine, pinKey(pin)));
    const serving = await servingPristine(project.host, pin);
    if (serving !== undefined) live.add(serving);
  }
  const unused: UnusedPristine = { served: [], orphans: [] };
  for (const stored of await listPristine(project.host)) {
    if (stored.commit === undefined || live.has(stored.repo)) continue;
    const served = (workspace: PoolWorkspace): boolean =>
      workspace.commit === stored.commit &&
      (workspace.pin === stored.name || workspace.pin.startsWith(`${stored.name}-`));
    const inUse = remaining.workspaces.some(
      (workspace) => workspace.commit === stored.commit || workspace.pin === stored.name
    );
    if (inUse) continue;
    if (removed.some(served)) unused.served.push(stored.name);
    else unused.orphans.push(stored.name);
  }
  return unused;
}

/**
 * What an old workspace stands at when read again under its exclusive lease:
 * the same workspace as was judged (same incarnation, Firefox and commit),
 * still this repository's, and still eligible, with nothing unsaved in it.
 */
async function judgeUnderLease(
  project: Project,
  judged: PoolWorkspace,
  current: PoolWorkspace
): Promise<Pick<OldWorkspace, 'standing' | 'reason'>> {
  const other = (reason: string): Pick<OldWorkspace, 'standing' | 'reason'> => ({
    standing: 'unknown-owner',
    reason,
  });
  if (
    current.createdAt !== judged.createdAt ||
    current.commit !== judged.commit ||
    current.pin !== judged.pin
  ) {
    return other(
      'it is another workspace than the one judged: it was replaced while the renewal ran'
    );
  }
  if (current.pin === pinKey(project.config.firefox)) {
    return other("it holds the project's Firefox");
  }
  if ((await servedThisRepository(project, current)) !== 'yes') {
    return other(
      "it is no longer recorded as this repository's: another project used it while the renewal ran"
    );
  }
  const processes = await listProcesses(['pid', 'command']);
  const running = processes
    .filter((row) => row.command.includes(current.dir + sep))
    .map((row) => row.pid);
  // The renewal's own lease is the one holder this reading sees.
  const standing = standingOf(
    { ...current, holders: [], unidentified: 0 },
    await readCheckouts(project, { reread: true }),
    running
  );
  if (standing.standing !== 'renewable') return standing;
  return (await unsavedWork(current)) ?? standing;
}

/**
 * Judges the pristine repositories that served the removed workspaces and
 * removes those nothing uses, and with `pruneOrphans` the orphans too, under
 * the pool lock every workspace creation holds while it reads a pristine
 * repository: a creation under way is not in the pool yet, so the references
 * are read again under that lock. Without `pruneOrphans` the orphans are
 * named and left.
 */
async function removeUnusedPristine(
  project: Project,
  removed: readonly PoolWorkspace[],
  options: { dryRun: boolean; poolHeld: boolean; waitMs: number; pruneOrphans: boolean }
): Promise<{ removed: string[]; orphans: string[] }> {
  const { host } = project;
  // A pristine repository that cannot be judged stays: the workspaces are what takes the space.
  const judge = (remaining: PoolReading, reread: boolean): Promise<UnusedPristine> =>
    unusedPristine(project, removed, remaining, { reread }).catch((error: unknown) => {
      verbose(`No pristine repository was judged: ${toError(error).message}`);
      return { served: [], orphans: [] };
    });
  const split = (judged: UnusedPristine): { go: string[]; orphans: string[] } => ({
    go: options.pruneOrphans ? [...judged.served, ...judged.orphans] : judged.served,
    orphans: options.pruneOrphans ? [] : judged.orphans,
  });
  if (options.dryRun) {
    const gone = new Set(removed.map((workspace) => workspace.name));
    const pool = await readPool(host);
    const planned = split(
      await judge(
        {
          workspaces: pool.workspaces.filter((workspace) => !gone.has(workspace.name)),
          unreadable: pool.unreadable,
        },
        false
      )
    );
    return { removed: planned.go, orphans: planned.orphans };
  }
  const first = split(await judge(await readPool(host), false));
  if (first.go.length === 0) return { removed: [], orphans: first.orphans };
  const take = async (): Promise<{ removed: string[]; orphans: string[] }> => {
    const again = split(await judge(await readPool(host), true));
    const unused = new Set(again.go);
    const taken: string[] = [];
    for (const name of first.go.filter((candidate) => unused.has(candidate))) {
      if (await removePristine(host, name)) taken.push(name);
    }
    return { removed: taken, orphans: again.orphans };
  };
  if (options.poolHeld) return take();
  try {
    return await withPoolLock(host, take, options.waitMs);
  } catch (error: unknown) {
    if (!(error instanceof FireForgeError) || error.code !== 'lock-timeout') throw error;
    // A later renewal removes no workspace, so it never names these again.
    const directories = first.go.map((name) => join(host.pristine, name));
    warn(
      `The pristine repositories ${first.go.join(', ')} stay: another command holds the workspace pool lock, since it is creating a workspace that may need them. ` +
        `A later "fireforge workspace renew" does not name them again; once nothing needs them, remove ${directories.length === 1 ? 'the directory' : 'the directories'} ${directories.join(', ')}.`
    );
    return { removed: [], orphans: first.orphans };
  }
}

/**
 * Removes the workspaces that are old for the project, and the pristine
 * repositories nothing uses once they are gone. Each workspace is judged
 * again under its exclusive lease and removed only if it is still the same
 * workspace and still eligible; one that is not is left and reported.
 *
 * @param project - The project the command runs in
 * @param options - `dryRun` judges and removes nothing; `poolHeld` says the
 *   caller holds the pool lock (a creation of a workspace takes the same one);
 *   `judged` is a judgement made earlier ({@link oldWorkspaces}) to act on
 *   instead of reading it now, each removal still judging again under its lease;
 *   `waitMs` is how long to wait for the pool lock before a pristine repository
 *   is removed (default 0: a repository is kept while another command holds it)
 * @returns See {@link Renewal}
 */
export async function removeOldWorkspaces(
  project: Project,
  options: {
    dryRun?: boolean | undefined;
    poolHeld?: boolean | undefined;
    judged?: readonly OldWorkspace[] | undefined;
    waitMs?: number | undefined;
    pruneOrphans?: boolean | undefined;
  } = {}
): Promise<Renewal> {
  const { host } = project;
  const dryRun = options.dryRun === true;
  const old = options.judged ?? (await oldWorkspaces(project));
  const removed: PoolWorkspace[] = [];
  const left = old.filter((entry) => !entry.renewable);
  for (const entry of old.filter((candidate) => candidate.renewable)) {
    const { workspace } = entry;
    if (dryRun) {
      const unsaved = await unsavedWork(workspace);
      if (unsaved === undefined) removed.push(workspace);
      else left.push({ workspace, renewable: false, ...unsaved });
      continue;
    }
    let kept: Pick<OldWorkspace, 'standing' | 'reason'> | undefined;
    try {
      await removeWorkspace(host, workspace.name, async (current) => {
        const standing = await judgeUnderLease(project, workspace, current);
        if (standing.standing === 'renewable') return undefined;
        kept = standing;
        return standing.reason;
      });
      removed.push(workspace);
    } catch (error: unknown) {
      if (!(error instanceof FireForgeError)) throw error;
      if (error.code === 'workspace-not-found') continue;
      if (error.code === 'workspace-kept') {
        left.push({
          workspace,
          renewable: false,
          ...(kept ?? { standing: 'unknown-owner', reason: error.message }),
        });
      } else if (error.code === 'workspace-busy') {
        left.push({
          workspace,
          renewable: false,
          standing: 'leased',
          reason: 'it came into use while the renewal ran',
        });
      } else {
        throw error;
      }
    }
  }
  const pristine = await removeUnusedPristine(project, removed, {
    dryRun,
    poolHeld: options.poolHeld === true,
    waitMs: options.waitMs ?? 0,
    pruneOrphans: options.pruneOrphans === true,
  });
  return { removed, left, pristineRemoved: pristine.removed, pristineOrphans: pristine.orphans };
}

/** The names of workspaces with their Firefox, for a message: `"w1", "w2" (firefox-esr-140.9.0esr)`. */
function nameByPin(old: readonly OldWorkspace[]): string {
  const workspaces = old.map((entry) => entry.workspace);
  const pins = [...new Set(workspaces.map((workspace) => workspace.pin))];
  return pins
    .map((pin) => {
      const names = workspaces
        .filter((workspace) => workspace.pin === pin)
        .map((workspace) => `"${workspace.name}"`);
      return `${names.join(', ')} (${pin})`;
    })
    .join('; ');
}

/**
 * For a command that needs a build and is about to lease: when the pool
 * holds no built workspace on the project's Firefox, the command's build is
 * a full one whatever it takes, and the old workspaces of the repository are
 * in the way of it. With `workspace.renew` at `auto` they are removed first,
 * said in one line; with `manual` the line names the command that removes
 * them. Whatever goes wrong here leaves the lease to go on as it would have.
 *
 * @param project - The project about to lease
 */
export async function renewOnDemand(project: Project): Promise<void> {
  const key = pinKey(project.config.firefox);
  const renewable = async (): Promise<OldWorkspace[]> => {
    const { workspaces } = await readPool(project.host);
    const hasBuild = workspaces.some(
      (workspace) => workspace.pin === key && workspace.static !== true && workspace.built
    );
    if (hasBuild) return [];
    return (await oldWorkspaces(project, workspaces)).filter((entry) => entry.renewable);
  };
  try {
    const found = await renewable();
    if (found.length === 0) return;
    if (project.config.workspace.renew === 'manual') {
      info(
        `The pool holds workspaces on a Firefox no checkout builds on: ${nameByPin(found)}. "fireforge workspace renew" replaces them.`
      );
      return;
    }
    // Two commands that both find old workspaces agree under the pool lock on who removes them.
    await withPoolLock(
      project.host,
      async () => {
        const old = await renewable();
        if (old.length === 0) return;
        info(
          `No workspace on ${key} is built. Removing the workspaces left on a Firefox no checkout builds on: ${nameByPin(old)}. A full build of about 20 minutes follows.`
        );
        const { left } = await removeOldWorkspaces(project, { poolHeld: true, judged: old });
        for (const entry of left) {
          warn(`Workspace "${entry.workspace.name}" was left: ${entry.reason}.`);
        }
      },
      0
    );
  } catch (error: unknown) {
    verbose(`The old workspaces were not renewed: ${toError(error).message}`);
  }
}
