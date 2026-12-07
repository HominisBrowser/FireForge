// SPDX-License-Identifier: EUPL-1.2
import { diffScenes, renderScenes } from '../check/index.js';
import { arg, defineCommand, opt } from '../cli/command.js';
import { loadProjectIfAny } from '../project/index.js';

const diff = defineCommand({
  name: 'diff',
  summary: 'Compare the PNG scenes of two directories',
  description:
    'Compares every PNG file directly in <after> with the file of the same name in <before>, ' +
    'as the gate compares the scenes of a lane with those of the verified commit: a scene is ' +
    'the same, changed (with the share of its pixels that differ and the rectangle holding ' +
    'them; also when they are dense in one region), small (some pixels differ, too few or too scattered ' +
    'to count), resized, added or removed, or renamed when a removed and an added file hold the ' +
    'same bytes. Inside a project, the tolerance, the masks and the ' +
    'volatile scenes of the first gate lane that declares scenes apply; elsewhere the default ' +
    'tolerance does. It exits 0 whether or not scenes differ. --out writes the page with the ' +
    'pictures side by side, one row per scene where the lane declares variants or --variant ' +
    'names them; --json prints the comparison as scenes.json holds it.',
  args: {
    before: arg.path('Directory of the scenes to compare with'),
    after: arg.path('Directory of the scenes to judge'),
  },
  options: {
    out: opt.path('Write the page showing each differing scene before and after to this file', {
      valueName: 'page.html',
    }),
    variant: opt.list('On the page, show <scene>-<suffix> in the row of <scene>; repeat', {
      valueName: 'suffix',
    }),
  },
  json: true,
  run: async (ctx, { before, after }, opts) => {
    // The command is as useful outside a project, where the default tolerance applies.
    const project = await loadProjectIfAny(ctx.cwd, ctx.env);
    const document = await diffScenes(project, {
      before,
      after,
      out: opts.out,
      variants: opts.variant,
    });
    for (const line of renderScenes(document)) ctx.out.line(line);
    ctx.out.json({ ...document });
  },
});

export const scenes = defineCommand({
  name: 'scenes',
  summary: 'Compare the screenshots a gate lane writes',
  description:
    'A scene is one PNG file a test lane writes for a named state of the interface. The gate ' +
    'compares the scenes of a lane that declares "scenes" with those of the verified commit; ' +
    '"scenes diff" makes the same comparison between any two directories.',
  group: 'Daily',
  subcommands: [diff],
});
