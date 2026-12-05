// SPDX-License-Identifier: EUPL-1.2
import { arg, defineCommand, lockOptions, lockWaitMs, opt } from '../cli/command.js';
import { pinnedPristine } from '../mode/index.js';
import { loadProject } from '../project/index.js';
import { override as declareOverride, requireSourceMode, updateOverride } from '../source/index.js';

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
