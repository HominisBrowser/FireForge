// SPDX-License-Identifier: EUPL-1.2
/** Engine download, bootstrap, and rebase commands. */
import { defineCommand, lockOptions, lockWaitMs, opt } from '../cli/command.js';
import { FIREFOX_PRODUCTS } from '../config/schema/sections.js';
import { bootstrap as runBootstrap } from '../engine/build.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { step } from '../kernel/log.js';
import { download as fetchPin } from '../mode/pristine.js';
import { rebase as rebaseProject } from '../mode/rebase.js';
import { withWorkspace } from '../mode/workspace.js';
import { loadProject } from '../project/project.js';
import { workspaceOptions } from './workspace.js';

export const download = defineCommand({
  name: 'download',
  summary: 'Fetch the pinned Firefox source',
  description:
    'Downloads the source archive of the pin in fireforge.json, verifies it, and imports it as ' +
    'one commit into the pristine repository this host keeps per pin. In patch mode engine/ ' +
    'then becomes a checkout of that commit. A host that already has the pin downloads nothing.',
  group: 'Engine',
  options: {
    force: opt.flag(
      'Replace an existing engine/, keeping its uncommitted changes as a recovery snapshot'
    ),
    ...lockOptions,
  },
  json: true,
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const { pristine, engine } = await fetchPin(project, {
      force: opts.force,
      waitMs: lockWaitMs(opts.waitLock),
      onProgress: step,
    });
    ctx.out.line(`Firefox ${project.config.firefox.version} is at commit ${pristine.commit}`);
    if (engine !== undefined) {
      ctx.out.line(`${engine.replaced ? 'Replaced' : 'Created'} ${engine.engineDir}`);
      if (engine.recovery !== undefined) {
        ctx.out.line(`The previous engine's changes are saved as ${engine.recovery}`);
      }
    }
    ctx.out.json({
      commit: pristine.commit,
      pristine: pristine.repo,
      engine: engine?.engineDir ?? null,
      replaced: engine?.replaced ?? false,
      recovery: engine?.recovery ?? null,
    });
  },
});

export const bootstrap = defineCommand({
  name: 'bootstrap',
  summary: 'Install Firefox build dependencies (mach bootstrap)',
  description:
    'Runs mach bootstrap for the browser application. It may prompt and ask for elevated rights.',
  group: 'Engine',
  options: { ...workspaceOptions },
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    await withWorkspace(
      project,
      {
        command: 'bootstrap',
        workspace: opts.workspace,
        waitMs: lockWaitMs(opts.waitLock),
        needs: 'source',
      },
      runBootstrap
    );
    ctx.out.line('Build dependencies are installed.');
  },
});

export const rebase = defineCommand({
  name: 'rebase',
  summary: 'Move a source-mode project to a new Firefox version',
  description:
    'Downloads the new Firefox version, updates fireforge.json, and merges every owned file ' +
    'three ways on a committed tree. Lines that both sides changed are left with conflict ' +
    'markers; every other conflict is named, and your version of the file stays.',
  group: 'Project',
  options: {
    to: opt.string('The Firefox version to move to, such as 153.8.0esr', {
      valueName: 'version',
      required: true,
    }),
    product: opt.enum(FIREFOX_PRODUCTS, 'Product of the new version (default: by its shape)'),
    sha256: opt.string('Pinned SHA-256 of the new source archive', { valueName: 'digest' }),
    candidate: opt.string('Release-candidate build directory of the new version, such as build1', {
      valueName: 'build',
    }),
  },
  json: true,
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const report = await rebaseProject(project, {
      to: opts.to,
      product: opts.product,
      sha256: opts.sha256,
      candidate: opts.candidate,
      onProgress: step,
    });
    for (const entry of report.entries) {
      if (entry.outcome !== 'kept') ctx.out.line(`${entry.outcome}  ${entry.subject}`);
    }
    ctx.out.line(`Rebase ${report.status}: Firefox ${report.pin.version} (${report.pin.product}).`);
    ctx.out.json({ ...report });
    if (report.conflicts.length > 0) {
      throw new FireForgeError(
        'rebase-conflicts',
        `${report.conflicts.length} conflict(s) need resolving.`,
        {
          exitCode: ExitCode.RESOLUTION_ERROR,
          hint: 'Settle each file listed as a conflict, "git add" it, then commit. Only overlapping lines of a text file have conflict markers; any other conflict keeps your version of the file.',
        }
      );
    }
  },
});
