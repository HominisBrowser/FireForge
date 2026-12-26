// SPDX-License-Identifier: EUPL-1.2
/** Whether a checkout is the commit a gate judges, also where git was told not to say so. */
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Project } from '../project/project.js';
import { makeSourceProject } from '../testing/engine.js';
import { git } from '../testing/git.js';
import { useTempDir } from '../testing/temp.js';
import { cleanHead, requireUnmoved } from './gateHead.js';

const dir = useTempDir();

const VALIDATOR = 'tools/validate.mjs';
const project = (): Promise<Project> =>
  makeSourceProject(dir(), { files: { [VALIDATOR]: 'process.exit(1);\n', 'notes/a.txt': 'a\n' } });

describe('a checkout with files whose edits git was told not to report', () => {
  it.each(['skip-worktree', 'assume-unchanged'])(
    'is not the commit when one is edited or deleted under %s',
    async (flag) => {
      const at = await project();
      const { commit } = await cleanHead(at);
      const refused = async (): Promise<void> => {
        expect(await git(at.root, ['status', '--porcelain'])).toBe('');
        await expect(cleanHead(at)).rejects.toMatchObject({
          code: 'gate-dirty-tree',
          message: expect.stringContaining(`in 1 path(s):\n  ${VALIDATOR} (git hides it`) as string,
        });
        await expect(requireUnmoved(at, commit)).rejects.toMatchObject({
          code: 'gate-tree-moved',
          message: expect.stringContaining(VALIDATOR) as string,
        });
      };
      await git(at.root, ['update-index', `--${flag}`, VALIDATOR]);
      expect((await cleanHead(at)).commit).toBe(commit);
      await expect(requireUnmoved(at, commit)).resolves.toBeUndefined();
      await writeFile(join(at.root, VALIDATOR), 'process.exit(0);\n');
      await refused();
      await rm(join(at.root, VALIDATOR));
      await refused();
    }
  );

  it('is the commit when a sparse checkout leaves files out', async () => {
    const at = await project();
    await git(at.root, ['sparse-checkout', 'set', '--no-cone', '/*', '!/notes/']);
    expect(await git(at.root, ['ls-files', '-v', 'notes'])).toBe('S notes/a.txt\n');
    await git(at.root, ['update-index', '--assume-unchanged', 'notes/a.txt']);
    expect(await git(at.root, ['ls-files', '-v', 'notes'])).toBe('s notes/a.txt\n');
    const { commit } = await cleanHead(at);
    await expect(requireUnmoved(at, commit)).resolves.toBeUndefined();
  });

  it('is not the commit when a file that a sparse checkout includes is deleted under assume-unchanged', async () => {
    const at = await project();
    await git(at.root, ['sparse-checkout', 'set', '--no-cone', '/*', '!/notes/']);
    await git(at.root, ['update-index', '--assume-unchanged', VALIDATOR]);
    const { commit } = await cleanHead(at);
    await rm(join(at.root, VALIDATOR));
    expect(await git(at.root, ['status', '--porcelain'])).toBe('');
    await expect(cleanHead(at)).rejects.toMatchObject({
      code: 'gate-dirty-tree',
      message: expect.stringContaining(`in 1 path(s):\n  ${VALIDATOR} (git hides it`) as string,
    });
    await expect(requireUnmoved(at, commit)).rejects.toMatchObject({ code: 'gate-tree-moved' });
  });
});
