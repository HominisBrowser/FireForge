// SPDX-License-Identifier: EUPL-1.2
/**
 * `workspace renew`: replaces the pool workspaces a project left behind on
 * another Firefox. The old ones are removed first, all of them, so their
 * space is free before anything is built; then each built one that was
 * removed gets a workspace on the project's Firefox under the same name,
 * created and built the way `workspace add --build` does, one after another.
 * A static one is only removed: the next command that reads the source
 * clones a new one.
 */
import { readHostConfig } from '../engine/hostLocks.js';
import { pinKey } from '../engine/pin.js';
import { addWorkspace, type PoolWorkspace, readPool } from '../engine/pool.js';
import {
  explainEngineChangesWith,
  type OldWorkspace,
  removeOldWorkspaces,
} from '../engine/poolRenew.js';
import { findPristine } from '../engine/pristine.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { formatDuration } from '../kernel/time.js';
import type { Project } from '../project/project.js';
import { unaccounted } from './foreign.js';
import { buildNewWorkspace } from './workspace.js';

/**
 * What a source-mode workspace's engine may differ from its pinned commit by
 * without anyone's work being lost: what materialization wrote (its ledger)
 * and what a component deployment wrote. Renewal removes a workspace only
 * when every changed engine path is one of these. Loading this module
 * registers the judgement with the pool.
 */
explainEngineChangesWith((workspace, paths) =>
  unaccounted({ engineDir: workspace.engineDir, stateDir: workspace.dir }, paths)
);

/** How {@link renewWorkspaces} works. */
export interface RenewOptions {
  /** Say what a renewal would remove, leave and create, and change nothing. */
  dryRun?: boolean | undefined;
  /** False creates the replacements and leaves their builds to a later command (default true). */
  build?: boolean | undefined;
  /**
   * Also remove the pristine repositories no workspace and no checkout of the
   * repository uses, whatever they served. Off by default: a repository
   * records no project, so another project of the host may still need one.
   */
  prunePristine?: boolean | undefined;
  /** How long to wait for a build slot and for the pool lock, in milliseconds. */
  waitMs?: number | undefined;
  /** Told each thing as it happens, one line each. */
  say?: ((line: string) => void) | undefined;
}

/** A workspace a renewal created in place of a removed one. */
export interface RenewedWorkspace {
  name: string;
  path: string;
  built: boolean;
  /** How long its build took, when it was built. */
  buildMs?: number;
}

/** What a renewal did, or with `dryRun` would do. */
export interface RenewReport {
  /** The pin key of the Firefox the project builds on. */
  pin: string;
  removed: PoolWorkspace[];
  left: OldWorkspace[];
  pristineRemoved: string[];
  /** Orphan pristine repositories named and left, since removing them was not asked for. */
  pristineOrphans: string[];
  created: RenewedWorkspace[];
  /** Replacements the host's limits refused, each with the refusal. */
  notCreated: { name: string; reason: string }[];
}

const kindOf = (workspace: PoolWorkspace): string =>
  workspace.static === true ? 'static' : workspace.built ? 'built' : 'not built';

/** Refusals of `workspace add` that mean the host allows no further workspace, not that something broke. */
const LIMITS = new Set(['workspace-limit', 'disk-low', 'workspace-exists']);

/** What brings back the replacements a failure left out, or undefined when none is due. */
function stillDue(replaced: readonly PoolWorkspace[]): string | undefined {
  const names = replaced.map((workspace) => workspace.name);
  return names.length === 0
    ? undefined
    : `Not created yet: ${names.join(', ')}; add each with "fireforge workspace add <name> --build".`;
}

/**
 * Creates and builds the replacements, one after another. A creation or a
 * build that fails stops the rest and names what is still to be added.
 */
async function replace(
  project: Project,
  replaced: readonly PoolWorkspace[],
  options: RenewOptions,
  report: RenewReport
): Promise<void> {
  const say = options.say ?? ((): void => undefined);
  for (const [index, old] of replaced.entries()) {
    let created: PoolWorkspace;
    try {
      created = await addWorkspace(project.host, old.name, {
        pin: project.config.firefox,
        build: options.build !== false,
        for: old.for,
        waitMs: options.waitMs,
      });
    } catch (error: unknown) {
      if (!(error instanceof FireForgeError)) throw error;
      if (!LIMITS.has(error.code)) {
        throw new FireForgeError(error.code, error.message, {
          exitCode: error.exitCode,
          hint: [error.hint, stillDue(replaced.slice(index))].filter(Boolean).join(' '),
          cause: error,
        });
      }
      report.notCreated.push({ name: old.name, reason: error.message });
      say(`Not created "${old.name}": ${error.message}.`);
      continue;
    }
    say(`Created workspace "${created.name}" on ${report.pin} at ${created.dir}.`);
    if (options.build === false) {
      report.created.push({ name: created.name, path: created.dir, built: false });
      say(`It needs a full build: "fireforge build --workspace ${created.name}".`);
      continue;
    }
    const built = await buildNewWorkspace(project, created.name, {
      command: 'workspace renew',
      waitMs: options.waitMs,
      after: stillDue(replaced.slice(index + 1)),
    });
    report.created.push({
      name: created.name,
      path: created.dir,
      built: true,
      buildMs: built.durationMs,
    });
    say(`Built it in ${formatDuration(built.durationMs)}.`);
  }
}

/** With a dry run: which replacements the count of `maxWorkspaces` would allow. */
async function planned(
  project: Project,
  replaced: readonly PoolWorkspace[],
  report: RenewReport
): Promise<void> {
  const { maxWorkspaces } = await readHostConfig(project.host);
  const taken = (await readPool(project.host)).workspaces.filter(
    (workspace) => workspace.pin === report.pin && workspace.static !== true
  ).length;
  for (const [index, old] of replaced.entries()) {
    if (maxWorkspaces !== undefined && taken + index >= maxWorkspaces) {
      report.notCreated.push({
        name: old.name,
        reason: `this host allows ${maxWorkspaces} workspace(s) of ${report.pin} that can be built ("maxWorkspaces" in host.json)`,
      });
    } else {
      report.created.push({ name: old.name, path: old.dir, built: false });
    }
  }
}

/**
 * Removes the workspaces that are old for the project and the pristine
 * repositories nothing uses any more, then creates and builds a workspace on
 * the project's Firefox for each built one it removed, within
 * `maxWorkspaces` and `minFreeGb` of `host.json`.
 *
 * @param project - The project the command runs in
 * @param options - See {@link RenewOptions}
 * @returns See {@link RenewReport}
 * @throws `invalid-argument` (exit code 8) for a patch-mode project;
 *   `pristine-missing` (exit code 3), before anything is removed, when a
 *   replacement is due and the host never downloaded the project's Firefox;
 *   what a build throws, with the commands that finish the renewal
 */
export async function renewWorkspaces(
  project: Project,
  options: RenewOptions = {}
): Promise<RenewReport> {
  if (project.mode !== 'source') {
    throw new FireForgeError(
      'invalid-argument',
      'A patch-mode project builds in its own engine/ and leases no pool workspace, so it has none to renew.',
      {
        exitCode: ExitCode.INVALID_ARGUMENT,
        hint: 'Run "fireforge workspace list" to see the pool; "fireforge workspace remove <name>" removes a workspace.',
      }
    );
  }
  const say = options.say ?? ((): void => undefined);
  const dryRun = options.dryRun === true;
  const pin = pinKey(project.config.firefox);
  const prune = options.prunePristine === true;
  const plan = await removeOldWorkspaces(project, { dryRun: true, pruneOrphans: prune });
  const replacing = (removed: readonly PoolWorkspace[]): PoolWorkspace[] =>
    removed.filter((workspace) => workspace.built && workspace.static !== true);
  if (
    !dryRun &&
    replacing(plan.removed).length > 0 &&
    (await findPristine(project.host, project.config.firefox)) === undefined
  ) {
    throw new FireForgeError(
      'pristine-missing',
      `This host has no pristine source for ${pin}, so no workspace can replace the old ones. Nothing was removed.`,
      {
        exitCode: ExitCode.DOWNLOAD_ERROR,
        hint: 'Run "fireforge download", then "fireforge workspace renew" again.',
      }
    );
  }
  const done = dryRun
    ? plan
    : await removeOldWorkspaces(project, { waitMs: options.waitMs, pruneOrphans: prune });
  const report: RenewReport = { pin, ...done, created: [], notCreated: [] };
  const replaced = replacing(done.removed);
  for (const workspace of done.removed) {
    const what = `workspace "${workspace.name}" (${workspace.pin}, ${kindOf(workspace)})`;
    say(dryRun ? `Would remove ${what}.` : `Removed ${what}.`);
  }
  for (const name of done.pristineRemoved) {
    say(`${dryRun ? 'Would remove' : 'Removed'} the pristine repository ${name}.`);
  }
  for (const name of done.pristineOrphans) {
    say(
      `The pristine repository ${name} serves no workspace and no checkout of this repository, and was left: ` +
        'a repository records no project, so another project of this host may still need it. ' +
        '"fireforge workspace renew --prune-pristine" removes it; "fireforge download" imports it again.'
    );
  }
  for (const entry of done.left) {
    say(`Left workspace "${entry.workspace.name}" (${entry.workspace.pin}): ${entry.reason}.`);
  }
  if (done.removed.length + done.left.length === 0) say(`No workspace is old for ${pin}.`);
  if (dryRun) {
    await planned(project, replaced, report);
    for (const entry of report.created) {
      say(
        `Would create workspace "${entry.name}" on ${pin}${options.build === false ? '' : ' and build it'}.`
      );
    }
    for (const entry of report.notCreated) {
      say(`Would not create "${entry.name}": ${entry.reason}.`);
    }
    if (done.removed.length + done.pristineRemoved.length > 0) {
      say('This was a dry run: nothing was changed.');
    }
    return report;
  }
  await replace(project, replaced, options, report);
  return report;
}
