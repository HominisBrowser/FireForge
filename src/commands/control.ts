// SPDX-License-Identifier: EUPL-1.2
import { resolve } from 'node:path';

import { arg, defineCommand, opt } from '../cli/command.js';
import { readBytes } from '../kernel/fs.js';
import { checkoutEngine, mutationRoots } from '../mode/index.js';
import { loadProject } from '../project/index.js';
import { type Mutation, writeControlDiff } from '../test/index.js';

const newControl = defineCommand({
  name: 'new',
  summary: "Write a negative control's diff from the working tree, without editing it",
  description:
    'Makes the mutation of a control in memory, on the file as the working tree holds it, ' +
    'uncommitted edits included, and writes the unified diff between the two texts to --out with ' +
    'a/ and b/ labels that "test --control" accepts. The file is never edited, so nothing needs ' +
    'putting back, also when the command is interrupted. Give the mutation as --replace <text> ' +
    '--with <text> (the text must occur exactly once in the file) or as --neutered <file>, a file ' +
    'holding the whole neutered text. <path> is a file as the checkout holds it (under the source ' +
    'root or a component directory) or an engine path. The diff is judged as "test --control" ' +
    'judges it before it waits for a workspace: it must apply, leave a script parseable and leave ' +
    'the neutered text byte for byte. An existing --out is replaced only with --force.',
  args: { path: arg.string('The file to mutate: as the checkout holds it, or an engine path') },
  options: {
    out: opt.path('Write the diff to this file', { valueName: 'file', required: true }),
    replace: opt.string('The text to replace, which must occur exactly once', {
      valueName: 'text',
    }),
    with: opt.string('What --replace is replaced by; empty removes the text', {
      valueName: 'text',
    }),
    neutered: opt.path('A file holding the whole neutered text of <path>', { valueName: 'file' }),
    force: opt.flag('Replace the file at --out if there is one'),
  },
  constraints: {
    oneOf: [['replace', 'neutered']],
    exclusive: [['with', 'neutered']],
    requires: { replace: ['with'], with: ['replace'] },
  },
  json: true,
  run: async (ctx, { path }, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const mutation: Mutation =
      opts.neutered === undefined
        ? { replace: opts.replace ?? '', with: opts.with ?? '' }
        : { neutered: await readBytes(resolve(ctx.cwd, opts.neutered)) };
    const written = await writeControlDiff(project, {
      path,
      mutation,
      out: opts.out,
      force: opts.force,
      roots: await mutationRoots(project),
      engine: await checkoutEngine(project),
    });
    ctx.out.line(
      `Wrote ${written.out}: ${written.path}, ${written.hunks} hunk${written.hunks === 1 ? '' : 's'}, +${written.added} -${written.removed}`
    );
    ctx.out.json({ ...written });
  },
});

export const control = defineCommand({
  name: 'control',
  summary: 'Write the diffs of negative controls',
  description:
    'A negative control is a diff that breaks what a test guards: "test --control <diff>" runs the ' +
    'test with and without it. "control new" writes such a diff for a change that is not ' +
    'committed yet.',
  group: 'Daily',
  subcommands: [newControl],
});
