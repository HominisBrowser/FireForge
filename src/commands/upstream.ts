// SPDX-License-Identifier: EUPL-1.2
import { resolve } from 'node:path';

import { arg, defineCommand, opt } from '../cli/command.js';
import { listTree, readBlobs } from '../git/index.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { writeFile } from '../kernel/fs.js';
import { pinnedPristine } from '../mode/index.js';
import { loadProject } from '../project/index.js';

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
    const path = args.path.replace(/\/+$/, '') || '.';
    const found = await listTree(repo, commit, {
      ...(opts.list && path === '.' ? {} : { paths: [opts.list ? `${path}/` : path] }),
      recursive: false,
    });
    const [entry] = found;
    if (entry === undefined || (!opts.list && (entry.type !== 'blob' || entry.path !== path))) {
      throw new FireForgeError(
        'source-not-upstream',
        `${path} is not an upstream ${opts.list ? 'directory' : 'file'} at the pinned commit.`,
        {
          exitCode: ExitCode.INVALID_ARGUMENT,
          ...(entry?.type === 'tree' ? { hint: 'Pass --list for the names in a directory.' } : {}),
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
