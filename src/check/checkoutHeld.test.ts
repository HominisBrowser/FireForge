// SPDX-License-Identifier: EUPL-1.2
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { makeEngineProject, makeSourceProject } from '../testing/engine.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { rememberCheckout } from './checkoutHeld.js';

const dir = useTempDir();
const PANEL = 'src/browser/base/content/panel.mjs';

describe('a checkout a command waits with', () => {
  it('may change where no workspace takes from it, and be changed back', async () => {
    const project = await makeSourceProject(dir(), { files: { [PANEL]: 'one\n' } });
    const requireSame = await rememberCheckout(project, [undefined]);
    await writeTree(project.root, { 'docs/notes.md': 'words\n', [PANEL]: 'two\n' });
    await writeTree(project.root, { [PANEL]: 'one\n' });
    await expect(requireSame()).resolves.toBeUndefined();
  });

  it('is refused by name for an edit, a new file, a removed one and the diff of a control', async () => {
    const project = await makeSourceProject(dir(), { files: { [PANEL]: 'one\n' } });
    const diff = join(dir(), 'control.diff');
    await writeFile(diff, 'one');
    const requireSame = await rememberCheckout(project, [diff]);
    const refusal = async (): Promise<unknown> => requireSame().catch((error: unknown) => error);

    await writeFile(diff, 'two');
    expect(await refusal()).toMatchObject({
      code: 'checkout-moved',
      exitCode: ExitCode.INCONCLUSIVE,
      message: expect.stringContaining(`no test ran: ${diff}`) as string,
    });
    await writeFile(diff, 'one');
    await rm(join(project.root, PANEL));
    expect(await refusal()).toMatchObject({
      message: expect.stringContaining(`no test ran: ${PANEL}`) as string,
    });
    const files = Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`src/new${n}.mjs`, 'new\n']));
    await writeTree(project.root, { [PANEL]: 'one\n', ...files });
    expect(await refusal()).toMatchObject({
      message: expect.stringContaining('src/new5.mjs and 1 more') as string,
    });
  });

  it('is not looked at in a patch-mode project, whose engine is its own', async () => {
    const project = await makeEngineProject(dir());
    const requireSame = await rememberCheckout(project);
    await writeTree(project.root, { 'fireforge.json': 'edited' });
    await expect(requireSame()).resolves.toBeUndefined();
  });
});
