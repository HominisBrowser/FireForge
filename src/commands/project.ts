// SPDX-License-Identifier: EUPL-1.2
/** Project setup, configuration, diagnostics, version, and worktree commands. */
import { runningEntryJson } from '../check/record.js';
import { clearingJson, clearWorktrees, renderClearing } from '../check/worktreeClear.js';
import {
  listProjectWorktrees,
  type WorktreeCommand,
  type WorktreeRow,
} from '../check/worktrees.js';
import {
  arg,
  defineCommand,
  kebabCase,
  lockOptions,
  lockWaitMs,
  opt,
  usageError,
} from '../cli/command.js';
import type { CommandContext } from '../cli/context.js';
import { cliVersion, packageVersion } from '../cli/version.js';
import { getConfigValue, setConfigValue } from '../config/edit.js';
import {
  DEFAULT_LICENSE,
  FIREFOX_PRODUCTS,
  inferFirefoxProduct,
  PROJECT_LICENSES,
  PROJECT_MODES,
} from '../config/schema/sections.js';
import { renderDoctor, runDoctor } from '../doctor/index.js';
import { FireForgeError } from '../kernel/errors.js';
import type { JsonValue } from '../kernel/json.js';
import { step } from '../kernel/log.js';
import { ask, choose } from '../kernel/tty.js';
import { createProject, type ProjectSpec, refuseExistingProject } from '../mode/setup.js';
import { findProjectRoot, loadProject } from '../project/project.js';

/** The answers that have no default, with the question asked for each. */
const QUESTIONS = {
  name: 'What is the name of your browser?',
  vendor: 'What is your vendor or company name?',
  firefoxVersion: 'Firefox version to build on (such as 140.9.0esr)',
} as const;

/** The value of an option, or the answer to its question when a terminal is attached. */
async function required(
  ctx: CommandContext,
  key: keyof typeof QUESTIONS,
  given: string | undefined
): Promise<string> {
  if (given !== undefined) return given;
  if (!ctx.interactive) {
    throw usageError(
      `--${kebabCase(key)} is required.`,
      'Without a terminal, pass --name, --vendor and --firefox-version.'
    );
  }
  return ask(QUESTIONS[key], {
    validate: (answer) => (answer === '' ? 'An answer is required' : undefined),
  });
}

export const setup = defineCommand({
  name: 'setup',
  summary: 'Create a FireForge project in this directory',
  description:
    'Writes fireforge.json, the mozconfig templates in configs/, the license text and the ' +
    'ignore rules. Values not given as options are asked for on a terminal. A source-mode ' +
    'project pins the pristine commit of its Firefox, so creating one downloads that Firefox ' +
    'when this host does not have it yet. A directory that already holds fireforge.json is ' +
    'refused; change an existing project with "fireforge config set".',
  group: 'Project',
  options: {
    name: opt.string('Display name of the browser', { valueName: 'name' }),
    vendor: opt.string('Vendor or company name', { valueName: 'name' }),
    appId: opt.string('Application ID (default org.<name>.browser)', { valueName: 'id' }),
    binaryName: opt.string('Executable name (default: the name in lowercase)', {
      valueName: 'name',
    }),
    firefoxVersion: opt.string('Firefox version to build on', { valueName: 'version' }),
    product: opt.enum(FIREFOX_PRODUCTS, "Mozilla product (default: by the version's shape)"),
    license: opt.enum(PROJECT_LICENSES, `Project license (default ${DEFAULT_LICENSE})`),
    mode: opt.enum(
      PROJECT_MODES,
      'Where owned changes live: tracked files under src/ (default source), or a patch queue for distribution/build (patches)'
    ),
  },
  json: true,
  run: async (ctx, _args, opts) => {
    await refuseExistingProject(ctx.cwd);
    const name = await required(ctx, 'name', opts.name);
    const vendor = await required(ctx, 'vendor', opts.vendor);
    const firefoxVersion = await required(ctx, 'firefoxVersion', opts.firefoxVersion);
    const slug = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    const prompted = ctx.interactive && opts.name === undefined;
    const spec: ProjectSpec = {
      name,
      vendor,
      firefoxVersion,
      appId: opts.appId ?? `org.${slug}.browser`,
      binaryName: opts.binaryName ?? slug,
      product: opts.product ?? inferFirefoxProduct(firefoxVersion),
      license:
        opts.license ??
        (prompted
          ? await choose(
              'Project license',
              PROJECT_LICENSES.map((value) => ({ value, label: value })),
              DEFAULT_LICENSE
            )
          : DEFAULT_LICENSE),
      mode:
        opts.mode ??
        (prompted
          ? await choose('Where do the owned changes live?', [
              { value: 'source', label: 'Tracked files under src/ (source)' },
              { value: 'patches', label: 'A patch queue over engine/ (patches)' },
            ])
          : 'source'),
    };
    const written = await createProject(ctx.cwd, spec, {
      env: ctx.env,
      onProgress: step,
    });
    for (const file of written) ctx.out.line(`wrote ${file}`);
    ctx.out.line(
      `Created ${spec.name} (${spec.mode} mode). Next: fireforge download, fireforge bootstrap, fireforge build, fireforge run.`
    );
    ctx.out.json({ ...spec, files: written });
  },
});

function shown(value: JsonValue | undefined): string {
  if (value === undefined) return '(not set)';
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

const get = defineCommand({
  name: 'get',
  summary: 'Print a key of fireforge.json',
  args: { key: arg.string('Key path, such as firefox.version or gate.lanes[0].files') },
  json: true,
  run: async (ctx, { key }) => {
    const entry = await getConfigValue(await findProjectRoot(ctx.cwd), key);
    const fallback =
      entry.value === undefined && entry.defaultValue !== undefined
        ? ` (default ${shown(entry.defaultValue)})`
        : '';
    ctx.out.line(`${shown(entry.value)}${fallback}`);
    ctx.out.json({
      key,
      value: entry.value ?? null,
      default: entry.defaultValue ?? null,
      type: entry.type,
      doc: entry.doc ?? null,
    });
  },
});

const set = defineCommand({
  name: 'set',
  summary: 'Set a key of fireforge.json, validating the whole file first',
  description:
    'The value is read as JSON when the key accepts that (4, true, ["a"]) and as text otherwise. ' +
    'Only the changed value is rewritten; the rest of the file keeps its layout. "mode" is not ' +
    'changed this way: "fireforge export" writes a patch queue from source mode, and editing ' +
    'fireforge.json by hand switches the mode together with its storage.',
  args: {
    key: arg.string('Key path, such as build.jobs'),
    value: arg.string('The new value'),
  },
  options: { ...lockOptions },
  json: true,
  run: async (ctx, { key, value }, opts) => {
    const root = await findProjectRoot(ctx.cwd);
    const edit = await setConfigValue(root, key, value, lockWaitMs(opts.waitLock));
    ctx.out.line(`${key} = ${shown(edit.value)}${edit.changed ? '' : ' (unchanged)'}`);
    ctx.out.json({ key, value: edit.value, changed: edit.changed });
  },
});

export const config = defineCommand({
  name: 'config',
  summary: 'Read or edit fireforge.json through its schema',
  group: 'Project',
  subcommands: [get, set],
});

export const doctor = defineCommand({
  name: 'doctor',
  summary: 'Diagnose the project and the host',
  description:
    'Checks the configuration, git, the pinned Firefox source, the engine or the workspace ' +
    'pool, the stored owned changes, interrupted runs, locks, disk space, host speed, generated typing ' +
    'files and the tools externalToolchains declares, and says what to run for anything that ' +
    'is not in order.',
  group: 'Project',
  options: {
    recover: opt.flag('Undo the changes interrupted runs left half-made'),
  },
  json: true,
  run: async (ctx, _args, opts) => {
    const report = await runDoctor(ctx.cwd, ctx.env, { recover: opts.recover });
    for (const line of renderDoctor(report)) ctx.out.line(line);
    ctx.out.json({
      healthy: report.healthy,
      checks: report.checks.map((check) => ({ ...check, fix: check.fix ?? null })),
    });
    if (!report.healthy) {
      const failed = report.checks.filter((check) => check.status === 'fail');
      throw new FireForgeError(
        'doctor-unhealthy',
        `${failed.length} check(s) failed: ${failed.map((check) => check.id).join(', ')}.`,
        { hint: 'Each failed check above says how to repair it.' }
      );
    }
  },
});

export const version = defineCommand({
  name: 'version',
  summary: 'Print the FireForge version and build identity',
  group: 'Diagnostics',
  json: true,
  run: async (ctx) => {
    const build = await cliVersion();
    ctx.out.line(build);
    ctx.out.json({ version: await packageVersion(), build, node: process.version });
  },
});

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
