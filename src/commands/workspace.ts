// SPDX-License-Identifier: EUPL-1.2
import { arg, defineCommand, lockOptions, lockWaitMs, opt } from '../cli/command.js';
import { readHostLocks } from '../engine/hostLocks.js';
import {
  addWorkspace,
  type PoolWorkspace,
  removeWorkspace,
  removeWorkspacesFor,
  repairWorkspace,
  requireAddable,
} from '../engine/pool.js';
import { leaseWorkspace } from '../engine/poolLease.js';
import type { OldWorkspace } from '../engine/poolRenew.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import type { JsonObject } from '../kernel/json.js';
import type { LockHolder, LockStatus } from '../kernel/lock.js';
import { formatDuration } from '../kernel/time.js';
import { renewWorkspaces } from '../mode/renew.js';
import { buildNewWorkspace, listAllWorkspaces } from '../mode/workspace.js';
import { hostPaths, loadProject, loadProjectIfAny } from '../project/project.js';
import { type ListedCopy, listTestCopies } from '../test/testCopy.js';

/** The options of every command that works in a workspace. */
export const workspaceOptions = {
  workspace: opt.string(
    'Source mode: use this pool workspace instead of the best free one ("fireforge workspace list" names them)',
    { valueName: 'name' }
  ),
  ...lockOptions,
};

/** Who holds a lock, in words: the PIDs known and the holders that cannot be identified; empty when it is free. */
function heldBy(status: Pick<LockStatus, 'holders' | 'unidentified'>): string {
  const parts = [];
  if (status.holders.length > 0) {
    parts.push(`PID ${status.holders.map((holder) => holder.pid).join(', ')}`);
  }
  if (status.unidentified > 0) parts.push(`${status.unidentified} unidentified`);
  return parts.join(' and ');
}

function row(workspace: PoolWorkspace, old: OldWorkspace | undefined): string {
  const held = heldBy(workspace);
  const state = held === '' ? 'free' : `leased by ${held}`;
  const last =
    workspace.lessee === undefined ? 'never leased' : `last used by ${workspace.lessee.root}`;
  const kind = workspace.static === true ? 'static' : workspace.built ? 'built' : 'not built';
  const asked = workspace.for === undefined ? '' : `  for ${workspace.for}`;
  const aged =
    old === undefined
      ? ''
      : old.renewable
        ? `  old: ${old.reason}; "fireforge workspace renew" ${workspace.built ? 'replaces' : 'removes'} it`
        : `  old, kept: ${old.reason}`;
  return `${workspace.name}  ${workspace.pin}  ${kind}  ${state}  ${last}${asked}${aged}`;
}

/** A test copy: who runs tests from it, or that the next run of tests removes it. */
function copyRow({ name, dir, holders: [holder] }: ListedCopy): string {
  if (holder === undefined) {
    return `test copy ${name}  ${dir}  left by a killed command; the next run of tests removes it`;
  }
  const { command = 'a command', checkout = 'an unknown checkout' } = holder.info;
  return `${name}  PID ${holder.pid}  ${command}  ${checkout}  since ${holder.requestedAt}`;
}

/** One holder of a lock as `--json` reports it: who, since when, and for which checkout and command. */
function leaseDocument(holder: LockHolder): JsonObject {
  return {
    pid: holder.pid,
    mode: holder.mode,
    since: holder.requestedAt,
    checkout: holder.info['checkout'] ?? null,
    command: holder.info['command'] ?? null,
  };
}

/** What a lock's state says about it, without taking it. */
function lockDocument(status: Pick<LockStatus, 'holders' | 'unidentified'>): {
  leased: boolean;
  leases: JsonObject[];
  unidentifiedHolders: number;
} {
  return {
    leased: status.holders.length + status.unidentified > 0,
    leases: status.holders.map(leaseDocument),
    unidentifiedHolders: status.unidentified,
  };
}

/** How `--json` reports that a workspace is on a Firefox the project left: `null` when it is not. */
function oldDocument(old: OldWorkspace | undefined): JsonObject | null {
  return old === undefined
    ? null
    : { renewable: old.renewable, standing: old.standing, reason: old.reason };
}

const list = defineCommand({
  name: 'list',
  summary: 'List the workspaces of this host',
  json: true,
  run: async (ctx) => {
    const host = hostPaths(ctx.env);
    // The pool belongs to the host, so the command also works outside a project.
    const project = await loadProjectIfAny(ctx.cwd, ctx.env);
    const { engine, pool, unreadable, waiters, old } = await listAllWorkspaces(host, project);
    const oldByName = new Map(old.map((entry) => [entry.workspace.name, entry]));
    if (engine !== undefined) {
      const held = heldBy(engine.lock);
      const state = held === '' ? 'free' : `in use by ${held}`;
      ctx.out.line(`engine  ${engine.path}  ${state}`);
    }
    for (const workspace of pool) ctx.out.line(row(workspace, oldByName.get(workspace.name)));
    for (const workspace of unreadable) {
      ctx.out.line(
        `${workspace.name}  unreadable  this FireForge cannot read its record, so no command of it uses the workspace: ${workspace.reason}`
      );
    }
    if (unreadable.length > 0) {
      ctx.out.line(
        'Another FireForge version probably wrote an unreadable record: every checkout on this host should use the same version. "workspace remove" deletes such a workspace.'
      );
    }
    if (engine === undefined && pool.length + unreadable.length === 0) {
      ctx.out.line('The pool is empty.');
    }
    const copies = await listTestCopies(host);
    for (const copy of copies) ctx.out.line(copyRow(copy));
    for (const [index, waiter] of waiters.entries()) {
      const wanted = waiter.workspace === undefined ? '' : ` for "${waiter.workspace}"`;
      ctx.out.line(
        `waiting ${index + 1}  ${waiter.pin}  PID ${waiter.pid}  ${waiter.command ?? 'a command'}${wanted}  ${waiter.checkout}  since ${waiter.since}`
      );
    }
    const { display, build, quiet, browsers } = await readHostLocks(host);
    ctx.out.json({
      engine:
        engine === undefined
          ? null
          : {
              path: engine.path,
              holders: engine.lock.holders.map((holder) => holder.pid),
              ...lockDocument(engine.lock),
              waiting: engine.lock.waiting,
            },
      host: {
        display: { ...lockDocument(display), waiting: display.waiting },
        build: {
          slots: build.slots,
          inUse: build.holders.length + build.unidentified,
          ...lockDocument(build),
          waiting: build.waiting,
        },
        quiet: { ...lockDocument(quiet), waiting: quiet.waiting },
        browsers: {
          slots: browsers.slots ?? null,
          inUse: browsers.holders.length + browsers.unidentified,
          ...lockDocument(browsers),
          waiting: browsers.waiting,
        },
      },
      workspaces: pool.map((workspace) => ({
        name: workspace.name,
        path: workspace.dir,
        pin: workspace.pin,
        commit: workspace.commit,
        built: workspace.built,
        static: workspace.static === true,
        build:
          workspace.build === undefined
            ? null
            : {
                kind: workspace.build.kind,
                builtAt: workspace.build.builtAt,
                tree: workspace.build.tree,
                checkout: workspace.build.checkout ?? null,
              },
        clonedFrom: workspace.clonedFrom ?? null,
        for: workspace.for ?? null,
        lessee: workspace.lessee ?? null,
        old: oldDocument(oldByName.get(workspace.name)),
        holders: workspace.holders.map((holder) => holder.pid),
        ...lockDocument(workspace),
      })),
      unreadable: unreadable.map((workspace) => ({
        name: workspace.name,
        path: workspace.dir,
        reason: workspace.reason,
      })),
      copies: copies.map((copy) => ({
        name: copy.name,
        path: copy.dir,
        ...lockDocument({ ...copy, unidentified: 0 }),
      })),
      waiters: waiters.map((waiter) => ({
        pid: waiter.pid,
        pin: waiter.pin,
        checkout: waiter.checkout,
        command: waiter.command ?? null,
        since: waiter.since,
        needs: waiter.needs,
        workspace: waiter.workspace ?? null,
      })),
    });
  },
});

const add = defineCommand({
  name: 'add',
  summary: "Create a workspace on the project's Firefox",
  description:
    'Checks the pinned Firefox out of the pristine repository. --from clones the engine of ' +
    'another workspace copy-on-write instead, as soon as no command uses that one. Either way ' +
    'the new workspace needs a full build, because a build works only at the path it was ' +
    'configured for. --build runs that build at once; it refuses before creating anything when ' +
    'host.json allows no further workspace ("maxWorkspaces") or when too little space would ' +
    'stay free ("minFreeGb"). --static creates a workspace that is never built, for the ' +
    'commands that only read the source.',
  args: { name: arg.string('Name of the new workspace') },
  options: {
    from: opt.string("Clone this workspace's engine, without its builds", { valueName: 'name' }),
    static: opt.flag('A workspace that is never built: check, typecheck and the like work in it'),
    build: opt.flag('Run the full build of the new workspace now, within the limits of host.json'),
    for: opt.string(
      'Who asks for the workspace, such as a task name; "workspace remove --for" removes by it',
      { valueName: 'label' }
    ),
    ...lockOptions,
  },
  constraints: { exclusive: [['static', 'build']] },
  json: true,
  run: async (ctx, { name }, opts) => {
    const { from } = opts;
    const project = await loadProject(ctx.cwd, ctx.env);
    if (opts.build && project.mode !== 'source') {
      throw new FireForgeError(
        'invalid-argument',
        'A patch-mode project builds in its own engine/, so --build has nothing to build in a pool workspace.',
        { exitCode: ExitCode.INVALID_ARGUMENT, hint: 'Run "fireforge build".' }
      );
    }
    const waitMs = lockWaitMs(opts.waitLock);
    const asked = {
      pin: project.config.firefox,
      from,
      static: opts.static,
      build: opts.build,
      for: opts.for,
      waitMs,
    };
    const { host } = project;
    let workspace: PoolWorkspace;
    if (from === undefined) workspace = await addWorkspace(host, name, asked);
    else {
      await requireAddable(host, name, asked);
      // Its lease comes first: whoever waited for it as the one creating workspaces would hold up all others.
      workspace = await leaseWorkspace(
        project,
        { command: 'workspace add', name: from, needs: 'source', claim: false, waitMs },
        () => addWorkspace(host, name, { ...asked, fromHeld: true })
      );
    }
    ctx.out.line(`Created workspace "${workspace.name}" at ${workspace.dir}`);
    let built = workspace.built;
    let buildMs: number | undefined;
    if (opts.build) {
      const result = await buildNewWorkspace(project, workspace.name, {
        command: 'workspace add',
        waitMs: lockWaitMs(opts.waitLock),
      });
      built = true;
      buildMs = result.durationMs;
      ctx.out.line(`Built it in ${formatDuration(result.durationMs)}.`);
    } else if (opts.static) {
      ctx.out.line(
        'It is static: commands that only read the source work in it, and it is never built.'
      );
    } else {
      ctx.out.line(
        from === undefined
          ? 'It needs a full build before it is useful.'
          : `The builds of "${from}" were not copied (a build cannot be moved to another path): it needs a full build.`
      );
    }
    ctx.out.json({
      name: workspace.name,
      path: workspace.dir,
      pin: workspace.pin,
      built,
      static: workspace.static === true,
      for: workspace.for ?? null,
      buildMs: buildMs ?? null,
    });
  },
});

const remove = defineCommand({
  name: 'remove',
  summary: 'Delete a workspace and its build',
  description:
    'Removes the named workspace. With --for instead of a name, removes every workspace that was ' +
    'added for that label and that no command leases and no process still runs from, and names ' +
    'the ones it had to leave.',
  args: { name: arg.string('The workspace', { optional: true }) },
  options: {
    for: opt.string('Remove every free workspace that "workspace add --for" created for this', {
      valueName: 'label',
    }),
  },
  constraints: { oneOf: [['name', 'for']] },
  json: true,
  run: async (ctx, { name }, opts) => {
    const host = hostPaths(ctx.env);
    if (name !== undefined) {
      await removeWorkspace(host, name);
      ctx.out.line(`Removed workspace "${name}"`);
      ctx.out.json({ name, removed: true });
      return;
    }
    const label = opts.for ?? '';
    const { removed, busy } = await removeWorkspacesFor(host, label);
    for (const entry of removed) ctx.out.line(`Removed workspace "${entry}"`);
    for (const entry of busy) ctx.out.line(`Workspace "${entry}" is in use and was left.`);
    if (removed.length + busy.length === 0) ctx.out.line(`No workspace was added for "${label}".`);
    ctx.out.json({ for: label, removed, leased: busy });
  },
});

const renew = defineCommand({
  name: 'renew',
  summary: 'Replace the workspaces left on a Firefox the project no longer builds on',
  description:
    'Removes the workspaces this repository left on another Firefox. Then creates and builds ' +
    "one on the project's Firefox for each built one it removed, under the same name. A " +
    'workspace stays while a worktree builds on its Firefox, while something uses it, or while ' +
    'it holds changes FireForge did not make. A static workspace is only removed. A pristine ' +
    'repository that only the removed ones used goes too; any other unused one is named and ' +
    'stays without --prune-pristine. Everything that stays is listed with the reason. See ' +
    'docs/workspaces.md.',
  options: {
    dryRun: opt.flag('Say what would be removed, left and created, and change nothing'),
    prunePristine: opt.flag(
      'Also remove every other pristine repository that no workspace and no worktree uses'
    ),
    build: opt.flag(
      'Build each replacement now; --no-build creates them and leaves the builds for later',
      { negatable: true, default: true }
    ),
    ...lockOptions,
  },
  json: true,
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const report = await renewWorkspaces(project, {
      dryRun: opts.dryRun,
      build: opts.build,
      prunePristine: opts.prunePristine,
      waitMs: lockWaitMs(opts.waitLock),
      say: (line) => {
        ctx.out.line(line);
      },
    });
    ctx.out.json({
      pin: report.pin,
      dryRun: opts.dryRun,
      removed: report.removed.map((workspace) => ({
        name: workspace.name,
        pin: workspace.pin,
        built: workspace.built,
        static: workspace.static === true,
      })),
      left: report.left.map((entry) => ({
        name: entry.workspace.name,
        pin: entry.workspace.pin,
        standing: entry.standing,
        reason: entry.reason,
      })),
      pristineRemoved: report.pristineRemoved,
      pristineOrphans: report.pristineOrphans,
      created: report.created.map((entry) => ({
        name: entry.name,
        path: entry.path,
        built: entry.built,
        buildMs: entry.buildMs ?? null,
      })),
      notCreated: report.notCreated,
    });
  },
});

const repair = defineCommand({
  name: 'repair',
  summary: "Reset a workspace's engine to the pristine Firefox, keeping its build",
  description:
    'Restores every file of the engine, removes what was added, and forgets what was recorded ' +
    "about the engine's content (materialized files, deployed components, test runs), so the " +
    "next command that leases the workspace applies the project's source afresh. The object " +
    'directory and the release build stay.',
  args: { name: arg.string('The workspace') },
  json: true,
  run: async (ctx, { name }) => {
    await repairWorkspace(hostPaths(ctx.env), name);
    ctx.out.line(
      `Reset workspace "${name}" to the pristine source. Its next full build compiles again whatever uses a file of the project.`
    );
    ctx.out.json({ name, repaired: true });
  },
});

export const workspace = defineCommand({
  name: 'workspace',
  summary: 'Manage the host pool of engine workspaces',
  group: 'Engine',
  subcommands: [list, add, remove, renew, repair],
});
