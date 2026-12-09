// SPDX-License-Identifier: EUPL-1.2
/** Registration and wiring authoring commands. */
import { arg, defineCommand, lockOptions, lockWaitMs, opt } from '../cli/command.js';
import { markerComment } from '../config/schema/sections.js';
import { editTracked, enginePathOf, trackedFiles } from '../mode/tracked.js';
import { loadProject } from '../project/project.js';
import { applyEdits, type Plan } from '../register/files.js';
import { planRegister, type RegisterPlan } from '../register/register.js';
import { planWire } from '../register/wire.js';

export const register = defineCommand({
  name: 'register',
  summary: 'Register an engine file in the build manifest it belongs in',
  description:
    'The manifest follows from the path: jar.mn for chrome content, skin and widget files, ' +
    'the directory moz.build for JS modules, the moz.build above a test manifest for the ' +
    'manifest, and the directory test manifest for a test file. A file that is already registered is left alone. In source mode the ' +
    'first edit of an upstream manifest declares its override as a registration.',
  group: 'Authoring',
  args: { path: arg.string('Engine file, such as browser/base/content/panel.js') },
  options: {
    dryRun: opt.flag('Show the planned edit without writing'),
    after: opt.string('Place the entry after this one (jar.mn and test manifests only)', {
      valueName: 'entry',
    }),
    createManifest: opt.flag(
      'Create a missing moz.build or test manifest and wire it into its parents'
    ),
    ...lockOptions,
  },
  json: true,
  run: async (ctx, { path }, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const files = await trackedFiles(project, { declare: true });
    const enginePath = enginePathOf(project, path);
    const planned = (): Promise<RegisterPlan> =>
      planRegister(files, {
        path: enginePath,
        moduleDir: `browser/modules/${project.config.binaryName}`,
        license: project.config.license,
        mustExist: !opts.dryRun,
        ...(opts.after === undefined ? {} : { after: opts.after }),
        ...(opts.createManifest ? { createManifest: true } : {}),
      });
    // A real run reads and plans under the lock, so it overwrites what it read.
    const plan = opts.dryRun
      ? await planned()
      : await editTracked(
          project,
          {
            label: `registering ${enginePath}`,
            command: 'register',
            waitMs: lockWaitMs(opts.waitLock),
          },
          async (tx) => {
            const made = await planned();
            await applyEdits(tx, files, made.edits);
            return made;
          }
        );
    const changes = plan.edits.length > 0;

    const verb = !changes ? 'Already registered' : opts.dryRun ? 'Would register' : 'Registered';
    ctx.out.line(`${verb} ${enginePath} in ${plan.manifest}`);
    if (changes) {
      ctx.out.line(`  entry: ${plan.entry}`);
      for (const step of plan.steps.slice(1)) ctx.out.line(`  also: ${step.path}: ${step.change}`);
      if (plan.previous !== undefined) ctx.out.line(`  after: ${plan.previous}`);
      if (plan.afterFallback === true) {
        ctx.out.line('  --after named no entry, so the entry went in sort order');
      }
    }
    ctx.out.json({
      path: enginePath,
      manifest: plan.manifest,
      entry: plan.entry,
      changed: changes,
      dryRun: opts.dryRun,
      steps: plan.steps.map((step) => ({ ...step })),
    });
  },
});

export const wire = defineCommand({
  name: 'wire',
  summary: 'Wire a chrome subscript into the browser',
  description:
    'Loads <name>.js from browser-main.js, optionally calls init from onLoad and destroy from ' +
    'onUnload in browser-init.js, optionally #includes a DOM fragment into the top-level chrome ' +
    'document, and registers the script in browser/base/jar.mn. Every edit is planned before ' +
    'any is written. Where scripts live and the chrome document are the wire.subscriptDir and ' +
    'wire.domTarget keys of fireforge.json.',
  group: 'Authoring',
  args: { name: arg.string('Subscript name, without .js') },
  options: {
    init: opt.string('Expression called from onLoad, such as Feature.init', {
      valueName: 'expression',
    }),
    destroy: opt.string('Expression called from onUnload, such as Feature.destroy', {
      valueName: 'expression',
    }),
    dom: opt.string('DOM fragment (.inc.xhtml) to #include into the chrome document', {
      valueName: 'path',
    }),
    after: opt.string('Subscript whose init block the new init block follows', {
      valueName: 'name',
    }),
    dryRun: opt.flag('Show the planned edits without writing'),
    ...lockOptions,
  },
  json: true,
  run: async (ctx, { name }, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const { config } = project;
    const files = await trackedFiles(project, { declare: true });
    const planned = (): Promise<Plan> =>
      planWire(files, {
        name,
        subscriptDir: config.wire.subscriptDir,
        marker: `${markerComment(config)}:`,
        requireSubscript: !opts.dryRun,
        init: opts.init,
        destroy: opts.destroy,
        after: opts.after,
        dom:
          opts.dom === undefined
            ? undefined
            : { file: enginePathOf(project, opts.dom), target: config.wire.domTarget },
      });
    // A real run reads and plans under the lock, so it overwrites what it read.
    const plan = opts.dryRun
      ? await planned()
      : await editTracked(
          project,
          { label: `wiring ${name}`, command: 'wire', waitMs: lockWaitMs(opts.waitLock) },
          async (tx) => {
            const made = await planned();
            await applyEdits(tx, files, made.edits);
            return made;
          }
        );

    const verb = opts.dryRun ? 'Would change' : 'Changed';
    for (const step of plan.steps) {
      ctx.out.line(
        step.present
          ? `Already in place: ${step.path}: ${step.change}`
          : `${verb} ${step.path}: ${step.change}`
      );
    }
    ctx.out.json({ name, dryRun: opts.dryRun, steps: plan.steps.map((step) => ({ ...step })) });
  },
});
