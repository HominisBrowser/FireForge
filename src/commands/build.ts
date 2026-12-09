// SPDX-License-Identifier: EUPL-1.2
/** Build, run, package, and watch commands. */
import { arg, defineCommand, lockWaitMs, opt } from '../cli/command.js';
import { build as buildWorkspace, ensureBuilt } from '../engine/build.js';
import { packageBrowser } from '../engine/package.js';
import { runBrowser } from '../engine/run.js';
import { formatDuration } from '../kernel/time.js';
import { watch as watchWorkspace } from '../mode/watch.js';
import { deployComponents, withWorkspace } from '../mode/workspace.js';
import { loadProject } from '../project/project.js';
import { workspaceOptions } from './workspace.js';

export const build = defineCommand({
  name: 'build',
  summary: 'Build the browser in the workspace',
  description:
    'Deploys the components, then runs mach build. --ui rebuilds the front end only and becomes ' +
    'a full build when a compiled source or build definition changed since the last one.',
  group: 'Daily',
  options: {
    ui: opt.flag('Rebuild the front end only (mach build faster)'),
    jobs: opt.integer('Parallel compile jobs (default build.jobs)', { short: 'j', min: 1 }),
    ...workspaceOptions,
  },
  json: true,
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const waitMs = lockWaitMs(opts.waitLock);
    const { workspace, result } = await withWorkspace(
      project,
      { command: 'build', workspace: opts.workspace, waitMs, giveBack: true },
      async (leased) => {
        await deployComponents(leased, { waitMs });
        const built = await buildWorkspace(leased, { ui: opts.ui, jobs: opts.jobs, waitMs });
        return { workspace: leased.name, result: built };
      }
    );
    ctx.out.line(
      `${result.kind === 'ui' ? 'UI build' : 'Full build'} of workspace "${workspace}" finished in ${formatDuration(result.durationMs)}.`
    );
    ctx.out.json({
      workspace,
      kind: result.kind,
      escalated: result.escalated ?? null,
      durationMs: result.durationMs,
      unpackaged: result.unpackaged,
    });
  },
});

export const run = defineCommand({
  name: 'run',
  summary: 'Launch the built browser',
  description:
    'A build older than the engine is refused with the build to run; --build runs it first. ' +
    '--smoke-exit watches the console for that many seconds, ends the browser, and fails on ' +
    'errors no --console-allow pattern accepts.',
  group: 'Daily',
  args: { args: arg.list('Arguments for the browser, after "--"') },
  options: {
    build: opt.flag('Build first when the build is older than the engine'),
    smokeExit: opt.number('Smoke start: watch the console this long, then end the browser', {
      valueName: 'seconds',
    }),
    consoleAllow: opt.list('Console line pattern a smoke start accepts', { valueName: 'regex' }),
    consoleAllowFile: opt.path('File of such patterns, one per line'),
    captureConsole: opt.path('Write everything the browser prints to this file'),
    screenshot: opt.path(
      'Save a screenshot here and exit: of the page named after "--", else of about:blank'
    ),
    profile: opt.path('Profile directory to launch with; it is kept'),
    tempProfile: opt.flag('Launch with a fresh profile that is removed afterwards'),
    headless: opt.flag('Launch without a window'),
    ...workspaceOptions,
  },
  constraints: { exclusive: [['profile', 'tempProfile']] },
  json: true,
  run: async (ctx, { args }, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const waitMs = lockWaitMs(opts.waitLock);
    const result = await withWorkspace(
      project,
      { command: 'run', workspace: opts.workspace, waitMs, giveBack: true },
      async (workspace) => {
        await deployComponents(workspace, { waitMs });
        await ensureBuilt(workspace, { build: opts.build, waitMs });
        return runBrowser(workspace, {
          args,
          consoleAllow: opts.consoleAllow,
          tempProfile: opts.tempProfile,
          headless: opts.headless,
          ...(opts.smokeExit === undefined ? {} : { smokeExit: opts.smokeExit }),
          ...(opts.consoleAllowFile === undefined
            ? {}
            : { consoleAllowFile: opts.consoleAllowFile }),
          ...(opts.captureConsole === undefined ? {} : { captureConsole: opts.captureConsole }),
          ...(opts.screenshot === undefined ? {} : { screenshot: opts.screenshot }),
          ...(opts.profile === undefined ? {} : { profile: opts.profile }),
          waitMs,
        });
      }
    );
    if (result.smoke !== undefined) {
      ctx.out.line(
        `Smoke start passed: ${result.smoke.elapsedMs} ms without an unallowed console error.`
      );
    }
    if (result.screenshot !== undefined) ctx.out.line(`Screenshot: ${result.screenshot}`);
    ctx.out.json({
      exitCode: result.exitCode,
      smoke: result.smoke === undefined ? null : { ...result.smoke },
      screenshot: result.screenshot ?? null,
      profile: result.profile ?? null,
    });
  },
});

export const packageCommand = defineCommand({
  name: 'package',
  summary: 'Create a distribution package',
  description:
    'Packages the development build, which must match the source (--build brings it up to ' +
    'date). --release builds and packages with the build.release recipe in its own object directory.',
  group: 'Daily',
  options: {
    release: opt.flag('Build and package a release with build.release'),
    build: opt.flag('Build first when the development build is older than the engine'),
    out: opt.path("Where a release's outputs go (default .fireforge/release-output)"),
    jobs: opt.integer('Parallel jobs of the release build (default build.jobs)', {
      short: 'j',
      min: 1,
    }),
    ...workspaceOptions,
  },
  constraints: {
    exclusive: [['release', 'build']],
    requires: { out: ['release'], jobs: ['release'] },
  },
  json: true,
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const waitMs = lockWaitMs(opts.waitLock);
    const result = await withWorkspace(
      project,
      { command: 'package', workspace: opts.workspace, waitMs },
      async (workspace) => {
        await deployComponents(workspace, { waitMs });
        if (!opts.release) await ensureBuilt(workspace, { build: opts.build, waitMs });
        return packageBrowser(workspace, {
          release: opts.release,
          ...(opts.out === undefined ? {} : { outputDir: opts.out }),
          ...(opts.jobs === undefined ? {} : { jobs: opts.jobs }),
          waitMs,
        });
      }
    );
    for (const output of result.outputs) ctx.out.line(output);
    for (const link of result.materialized ?? []) {
      ctx.out.line(`${link.path}: a copy of ${link.target}, which it linked to`);
    }
    if (result.outputs.length === 0) ctx.out.line('Packaging produced no output file.');
    ctx.out.json({
      objDir: result.objDir,
      outputs: result.outputs,
      outputDir: result.outputDir ?? null,
      materialized: (result.materialized ?? []).map(({ path, target }) => ({ path, target })),
    });
  },
});

export const watch = defineCommand({
  name: 'watch',
  summary: 'Rebuild front-end files as the project changes (mach watch)',
  description:
    'Needs watchman and a completed build. Edits of the engine are rebuilt by mach; edits of a ' +
    "source-mode project's owned files and of the components are brought into the workspace's " +
    'engine first. The workspace stays held until the watch is stopped.',
  group: 'Daily',
  options: { ...workspaceOptions },
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const waitMs = lockWaitMs(opts.waitLock);
    await withWorkspace(
      project,
      { command: 'watch', workspace: opts.workspace, waitMs },
      async (workspace) => {
        await deployComponents(workspace, { waitMs });
        await watchWorkspace(workspace, { env: ctx.env });
      }
    );
  },
});
