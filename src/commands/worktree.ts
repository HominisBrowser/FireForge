// SPDX-License-Identifier: EUPL-1.2
import {
  clearingJson,
  clearWorktrees,
  listProjectWorktrees,
  renderClearing,
  runningEntryJson,
  type WorktreeCommand,
  type WorktreeRow,
} from '../check/index.js';
import { defineCommand, opt } from '../cli/command.js';
import { loadProject } from '../project/index.js';

function describeCommand(command: WorktreeCommand): string {
  const where = [
    ...(command.workspace === undefined ? [] : [command.workspace]),
    ...(command.display ? ['display'] : []),
    ...(command.build ? ['build slot'] : []),
    ...(command.gate?.entries ?? []).map(
      (entry) => `on ${entry.id}, ${entry.position} of ${entry.total}`
    ),
  ];
  const name = command.gate?.kind === 'feedback' ? 'gate --lane' : (command.command ?? 'a command');
  return `${name} PID ${command.pid}${where.length > 0 ? ` (${where.join(', ')})` : ''}`;
}

function row(worktree: WorktreeRow): string {
  const landing = worktree.landed
    ? 'landed'
    : worktree.ahead === undefined
      ? 'nothing verified'
      : `${worktree.ahead} ahead`;
  const tree = worktree.prunable
    ? 'missing'
    : worktree.clean === undefined
      ? 'unread'
      : worktree.clean
        ? 'clean'
        : 'dirty';
  const running =
    worktree.running.length === 0
      ? 'idle'
      : `running ${worktree.running.map(describeCommand).join('; ')}`;
  return [
    `${worktree.current ? '*' : ' '} ${worktree.path}`,
    worktree.branch ?? '(detached)',
    worktree.head?.slice(0, 12) ?? '(no commit)',
    landing,
    tree,
    running,
  ].join('  ');
}

const list = defineCommand({
  name: 'list',
  summary: "List the repository's worktrees: what has landed, what is clean, what runs",
  description:
    'One row per git worktree of the repository: its branch and commit, whether that commit is ' +
    'the verified one or an ancestor of it ("landed"), how many commits it is ahead of the ' +
    'verified commit otherwise, whether its working tree is clean, and the FireForge commands ' +
    'running from it. It reads refs and locks, takes none and removes nothing.',
  json: true,
  run: async (ctx) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const listing = await listProjectWorktrees(project, ctx.env);
    if (listing.worktrees.length === 0) ctx.out.line('The project is not in a git repository.');
    for (const worktree of listing.worktrees) ctx.out.line(row(worktree));
    ctx.out.json({
      verified: listing.verified ?? null,
      worktrees: listing.worktrees.map((worktree) => ({
        path: worktree.path,
        branch: worktree.branch ?? null,
        head: worktree.head ?? null,
        main: worktree.main,
        current: worktree.current,
        prunable: worktree.prunable,
        locked: worktree.locked,
        landed: worktree.landed,
        ahead: worktree.ahead ?? null,
        clean: worktree.clean ?? null,
        running: worktree.running.map((command) => ({
          pid: command.pid,
          command: command.command ?? null,
          since: command.since,
          workspace: command.workspace ?? null,
          display: command.display,
          build: command.build,
          gate:
            command.gate === undefined
              ? null
              : {
                  kind: command.gate.kind,
                  commit: command.gate.commit ?? null,
                  entry: command.gate.entry === undefined ? null : { ...command.gate.entry },
                  entries: command.gate.entries.map(runningEntryJson),
                },
        })),
      })),
    });
  },
});

const clear = defineCommand({
  name: 'clear',
  summary: 'Remove the worktrees and branches whose work has landed',
  description:
    'Removes a git worktree only when all of this holds: it is not the main checkout, not the ' +
    'one the command runs in and not the one holding the default branch; a branch is checked ' +
    'out in it; its working tree is clean; its HEAD is the tip of the default branch or an ' +
    'ancestor of it; no FireForge command runs from it or leases a workspace for it, and no ' +
    'process names a path inside it; it holds no patch-mode engine/; and ' +
    "nothing used it within --idle-for, read from its .fireforge/ records, the pool's record " +
    'of its last lease and the worktree\'s own files in the git directory. It uses "git ' +
    'worktree remove" without --force. It then deletes, with "git branch -d", the branch of ' +
    'each worktree it removed and every other local branch no worktree has checked out, when ' +
    'the branch is merged into the default branch; never the default branch, never a remote ' +
    'branch. Everything that stays is listed with what keeps it, and a refusal of git is ' +
    'reported for that item without stopping the rest. The default branch is the one the ' +
    'remote "origin" names as its head, else "main", else "master".',
  options: {
    dryRun: opt.flag('Say what would be removed and what would be left, and change nothing'),
    idleFor: opt.duration(
      'Leave a worktree that was used within this time: a number and s, m, h or d',
      { default: '24h' }
    ),
  },
  json: true,
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const clearing = await clearWorktrees(project, {
      dryRun: opts.dryRun,
      idleForMs: opts.idleFor,
      env: ctx.env,
    });
    for (const line of renderClearing(clearing)) ctx.out.line(line);
    ctx.out.json(clearingJson(clearing));
  },
});

export const worktree = defineCommand({
  name: 'worktree',
  summary: "See the repository's git worktrees as parallel sessions, and clear the landed ones",
  group: 'Engine',
  subcommands: [list, clear],
});
