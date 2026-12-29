// SPDX-License-Identifier: EUPL-1.2
/**
 * Notices an edit of the checkout between the moment a command is asked and
 * the moment its workspace is brought to the checkout, which can be an hour
 * behind a landing gate. What the command runs is chosen at the start, so
 * with an edit in between it would judge other source than it was asked to.
 */
import { join, relative } from 'node:path';

import { captureWorktree } from '../git/capture.js';
import { changedPaths } from '../git/diff.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { isInside, readBytesIfExists, toPosixPath } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { firstFew } from '../kernel/text.js';
import type { Project } from '../project/project.js';

/** Paths a message names before it counts the rest. */
const NAMED_PATHS = 5;

/**
 * Remembers what a workspace is made of in this checkout: the owned files
 * with their records, the components and the configuration.
 *
 * @param project - The project
 * @param files - Further files the command reads after the wait, such as the
 *   diff of a control; `undefined` for one it was not given
 * @returns A check for right before the workspace is brought to the checkout.
 *   It throws `checkout-moved` (exit code 14) naming what changed. A
 *   patch-mode project has no such step, and nothing is checked there
 */
export async function rememberCheckout(
  project: Project,
  files: readonly (string | undefined)[] = []
): Promise<() => Promise<void>> {
  const repository = project.checkout.worktree;
  if (project.mode !== 'source' || repository === undefined) return () => Promise.resolve();
  const { paths } = project;
  const roots = [
    paths.source,
    paths.sourceMetadata,
    paths.components,
    paths.configs,
    paths.furnace,
    paths.config,
  ];
  const consumed = (path: string): boolean =>
    roots.some((root) => {
      const absolute = join(repository, path);
      return absolute === root || isInside(root, absolute);
    });
  const named = files.filter((file) => file !== undefined);
  const read = (): Promise<string[]> =>
    Promise.all(named.map(async (file) => hash((await readBytesIfExists(file)) ?? '')));
  const [tree, contents] = [await captureWorktree(repository), await read()];
  return async () => {
    const now = await captureWorktree(repository);
    const moved = now === tree ? [] : (await changedPaths(repository, tree, now)).filter(consumed);
    const after = await read();
    const changed = [
      ...moved.map((path) => toPosixPath(relative(project.root, join(repository, path)))),
      ...named.filter((_, index) => after[index] !== contents[index]),
    ];
    if (changed.length === 0) return;
    throw new FireForgeError(
      'checkout-moved',
      `The checkout changed while this command waited, so no test ran: ${firstFew(changed, NAMED_PATHS)}`,
      {
        exitCode: ExitCode.INCONCLUSIVE,
        hint: 'Run it again to test the checkout as it is now. To go on editing while a test waits, use another git worktree.',
      }
    );
  };
}
