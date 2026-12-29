// SPDX-License-Identifier: EUPL-1.2
/** Source-mode and patch-export/import commands. */
import { dirname, posix, resolve } from 'node:path';

import { arg, defineCommand, lockOptions, lockWaitMs, opt } from '../cli/command.js';
import { withEngineLock } from '../engine/workspace.js';
import { listTree, readBlobs } from '../git/objects.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { isInside, writeFile } from '../kernel/fs.js';
import { warn } from '../kernel/log.js';
import { exportChanges } from '../mode/export.js';
import { pinnedPristine } from '../mode/pristine.js';
import { loadProject } from '../project/project.js';
import { importQueue } from '../queue/import.js';
import { requirePatchMode } from '../queue/queue.js';
import {
  override as declareOverride,
  requireSourceMode,
  restore as giveBack,
  updateOverride,
} from '../source/edit.js';
import { installMergeDriver, JUDGED_MARKER, runMergeDriver } from '../source/merge.js';

export const exportCommand = defineCommand({
  name: 'export',
  summary: 'Write the source-mode owned changes as a generated patch queue',
  description:
    'Writes the owned changes of a source-mode project as a patch queue into --out (default ' +
    'patches/), after proving that it replays to the exact tree this checkout builds.',
  group: 'Daily',
  options: {
    out: opt.path('Directory the queue is written to (default: patches/)'),
  },
  json: true,
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const queue = await exportChanges(project, { out: opts.out });
    ctx.out.line(`Wrote ${queue.patches.length} patch(es) to ${queue.out}`);
    ctx.out.json({ ...queue });
  },
});

export const importCommand = defineCommand({
  name: 'import',
  summary: 'Apply the patch queue to engine/',
  description:
    'Applies the exported patch series in patches/ onto the downloaded engine/ checkout so it can ' +
    'be built and run. Local edits in queue files are refused unless --force is passed.',
  group: 'Patches',
  options: {
    force: opt.flag(
      "Overwrite edits in the queue's files that no patch accounts for (a recovery snapshot keeps them)"
    ),
    ...lockOptions,
  },
  json: true,
  run: async (ctx, _args, opts) => {
    const project = requirePatchMode(await loadProject(ctx.cwd, ctx.env));
    const run = await withEngineLock(
      project,
      { command: 'import', waitMs: lockWaitMs(opts.waitLock) },
      () => importQueue(project, { force: opts.force })
    );
    for (const patch of run.patches) {
      for (const path of patch.replaced ?? []) {
        ctx.out.line(`${patch.patch} replaced the upstream file ${path}`);
      }
    }
    ctx.out.line(
      `Applied ${run.patches.length} patch(es); ${run.written.length} engine file(s) written.`
    );
    ctx.out.json({
      patches: run.patches.map((patch) => ({
        patch: patch.patch,
        status: patch.status,
        ...(patch.replaced === undefined ? {} : { replaced: [...patch.replaced] }),
      })),
      written: [...run.written],
    });
  },
});

export const override = defineCommand({
  name: 'override',
  summary: 'Declare the first touch of an upstream file',
  description:
    'Writes the override record holding the upstream identity and, unless --delete, seeds the ' +
    'owned copy under the source root (src/<path> by default; source.root in fireforge.json) ' +
    'with the pristine bytes to edit. An existing undeclared edit is refused: move it aside, ' +
    "declare, then reapply it. The first override also configures FireForge's merge driver in " +
    "the repository's git config. With --update the record of an already declared file gets a " +
    'new component, classification or decision record; its upstream identity and the owned ' +
    'file stay as they are.',
  group: 'Source',
  args: { path: arg.string('Engine path of the upstream file, such as browser/base/jar.mn') },
  options: {
    delete: opt.flag('Delete the upstream file instead of editing it'),
    component: opt.string('Component the change belongs to (default: the top directory)', {
      valueName: 'name',
    }),
    classification: opt.enum(
      ['registration', 'exception'],
      'registration (the default) wires an addition in; exception is a reviewed upstream change'
    ),
    adr: opt.string('Decision record approving an exception, relative to the project', {
      valueName: 'path',
    }),
    update: opt.flag(
      'Change the component, classification or decision record of an existing record'
    ),
    ...lockOptions,
  },
  constraints: { exclusive: [['update', 'delete']] },
  json: true,
  run: async (ctx, { path }, opts) => {
    const project = requireSourceMode(await loadProject(ctx.cwd, ctx.env));
    const waitMs = lockWaitMs(opts.waitLock);
    if (opts.update) {
      const { previous, record } = await updateOverride(project, path, {
        waitMs,
        ...(opts.component === undefined ? {} : { component: opts.component }),
        ...(opts.classification === undefined ? {} : { classification: opts.classification }),
        ...(opts.adr === undefined ? {} : { adr: opts.adr }),
      });
      const shown = (value: typeof record): string =>
        `component ${value.component}, ${value.classification}` +
        (value.adr === undefined ? '' : `, decision record ${value.adr}`);
      ctx.out.line(`Updated the override record of ${path}.`);
      ctx.out.line(`  was: ${shown(previous)}`);
      ctx.out.line(`  is:  ${shown(record)}`);
      ctx.out.json({ path, record, previous, updated: true });
      return;
    }
    const { record, driverInstalled } = await declareOverride(
      project,
      await pinnedPristine(project),
      path,
      {
        waitMs,
        delete: opts.delete,
        ...(opts.classification === undefined ? {} : { classification: opts.classification }),
        ...(opts.component === undefined ? {} : { component: opts.component }),
        ...(opts.adr === undefined ? {} : { adr: opts.adr }),
      }
    );
    ctx.out.line(
      record.kind === 'delete'
        ? `Declared the deletion of ${path} (component ${record.component}).`
        : `Declared ${path} (component ${record.component}); edit ${project.config.source.root}/${path}.`
    );
    if (driverInstalled) {
      ctx.out.line(
        'Configured the merge driver (merge.fireforge.driver) in git config, so merges of owned files start from the pristine file.'
      );
    }
    ctx.out.json({ path, record, driverInstalled });
  },
});

export const restore = defineCommand({
  name: 'restore',
  summary: 'Give an upstream file back: remove its override record and owned file',
  description: 'The next materialization restores the upstream bytes.',
  group: 'Source',
  args: { path: arg.string('Engine path of the overridden file') },
  options: { discard: opt.flag('Drop uncommitted edits of the owned file'), ...lockOptions },
  json: true,
  run: async (ctx, { path }, opts) => {
    const project = requireSourceMode(await loadProject(ctx.cwd, ctx.env));
    const restored = await giveBack(project, path, {
      discard: opts.discard,
      waitMs: lockWaitMs(opts.waitLock),
    });
    ctx.out.line(
      restored.wasDeletion ? `${path} is no longer deleted.` : `${path} is back to upstream.`
    );
    ctx.out.json({ ...restored });
  },
});

export const upstream = defineCommand({
  name: 'upstream',
  summary: 'Print an upstream file as the pinned Firefox holds it',
  description:
    'Prints the file at <path> of the pinned Firefox source, as text, from the pristine ' +
    'repository of the pin: what upstream holds, whether or not the project overrides the ' +
    'file. It takes no workspace and no lock. --out writes it byte for byte to a file, which a ' +
    'binary file needs. --list prints the names in the directory at ' +
    '<path> ("." for the top), a directory with a trailing slash. --json gives the path, the ' +
    'commit and the blob and mode of a file, or the entries of a directory, without content.',
  group: 'Source',
  args: { path: arg.string('Engine path of the file, or of the directory with --list') },
  options: {
    list: opt.flag('Print the names in the directory at <path>'),
    out: opt.string('Write the file byte for byte to this path instead of printing it', {
      valueName: 'file',
    }),
  },
  constraints: { exclusive: [['list', 'out']] },
  json: true,
  run: async (ctx, args, opts) => {
    const { repo, commit } = await pinnedPristine(await loadProject(ctx.cwd, ctx.env));
    const path = posix.normalize(args.path).replace(/\/+$/, '') || '.';
    const found = isInside(repo, path)
      ? await listTree(repo, commit, {
          ...(opts.list && path === '.' ? {} : { paths: [opts.list ? `${path}/` : path] }),
          recursive: false,
        })
      : [];
    const [entry] = found;
    if (entry === undefined || (!opts.list && (entry.type !== 'blob' || entry.path !== path))) {
      throw new FireForgeError(
        'source-not-upstream',
        `${path} is not an upstream ${opts.list ? 'directory' : 'file'} at the pinned commit.`,
        {
          exitCode: ExitCode.INVALID_ARGUMENT,
          ...(path === '.' || entry?.type === 'tree'
            ? { hint: 'Pass --list for the names in a directory.' }
            : {}),
        }
      );
    }
    if (opts.list) {
      const entries = found.map(
        (one) => `${one.path.slice(one.path.lastIndexOf('/') + 1)}${one.type === 'tree' ? '/' : ''}`
      );
      for (const name of entries) ctx.out.line(name);
      ctx.out.json({ path, commit, entries });
    } else {
      if (opts.out !== undefined || !ctx.out.isJson) {
        const bytes = (await readBlobs(repo, [entry.oid])).get(entry.oid) ?? Buffer.alloc(0);
        if (opts.out === undefined) ctx.out.write(bytes.toString('utf8'));
        else await writeFile(resolve(ctx.cwd, opts.out), bytes);
      }
      ctx.out.json({ path, commit, blob: entry.oid, mode: entry.mode });
    }
  },
});

const run = defineCommand({
  name: 'run',
  summary: 'Merge one owned file (git runs this)',
  hidden: true,
  args: {
    base: arg.path('%O: the ancestor version'),
    ours: arg.path('%A: our version, which receives the result'),
    theirs: arg.path('%B: their version'),
    path: arg.string('%P: the path being merged'),
    label: arg.string('%S: the ancestor label', { optional: true }),
  },
  run: async (ctx, args) => {
    const project = requireSourceMode(
      await loadProject(dirname(resolve(ctx.cwd, args.path)), ctx.env)
    );
    const clean = await runMergeDriver(project, () => pinnedPristine(project), {
      base: args.base,
      ours: args.ours,
      theirs: args.theirs,
      path: args.path,
      ...(args.label === undefined ? {} : { label: args.label }),
    });
    if (!clean) {
      // Tells the shell program around this command that the conflict is a judgement, not a failure to run.
      const marker = ctx.env[JUDGED_MARKER];
      if (marker !== undefined && marker !== '') {
        await writeFile(marker, '', { durable: false }).catch(() => undefined);
      }
      throw new FireForgeError('merge-conflict', `Conflicts left in ${args.path}.`, {
        hint:
          'Resolve the conflict markers in the file, then "git add" it. A binary file has none: ' +
          'take one side with "git checkout --ours" or "--theirs".',
      });
    }
  },
});

const install = defineCommand({
  name: 'install',
  summary: 'Configure the merge driver in this repository',
  json: true,
  run: async (ctx) => {
    const project = requireSourceMode(await loadProject(ctx.cwd, ctx.env));
    const installed = await installMergeDriver(project);
    if (!installed.labelSupported) {
      warn(
        'This git does not pass the ancestor label to merge drivers (Git 2.44 or later does); ' +
          'first touches of one upstream file will conflict as git reports them.'
      );
    }
    ctx.out.line(`merge.fireforge.driver = ${installed.driver}`);
    ctx.out.json({ ...installed });
  },
});

export const mergeDriver = defineCommand({
  name: 'merge-driver',
  summary: 'Git merge driver that merges first touches of upstream files against pristine',
  group: 'Source',
  subcommands: [install, run],
});
