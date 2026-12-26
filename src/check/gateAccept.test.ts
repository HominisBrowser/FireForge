// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadProject } from '../project/project.js';
import { makeEngineProject } from '../testing/engine.js';
import { commitAll, git, initRepo } from '../testing/git.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { acceptanceState } from './gateAccept.js';
import { headCommit } from './gateHead.js';

const dir = useTempDir();

describe('acceptanceState', () => {
  it('excuses nothing by a verified commit that is no ancestor', async () => {
    const { root } = await makeEngineProject(dir(), {
      config: {
        gate: { acceptance: [{ id: 'visual', reason: 'A person looks.', paths: ['ui/**'] }] },
      },
      files: { '.gitignore': 'engine/\n.fireforge/\n' },
    });
    const start = await initRepo(root);
    const project = await loadProject(root, { FIREFORGE_HOME: join(dir(), 'home') });
    const change = async (files: Record<string, string>): Promise<string> => {
      await writeTree(root, files);
      return commitAll(root, Object.keys(files).join(', '));
    };
    const panel = { 'ui/panel.txt': 'pixels\n' };
    const verified = await change(panel);
    await change({ 'tools/one.mjs': 'export {};\n' });
    expect(await acceptanceState(project, await headCommit(project), verified)).toMatchObject({
      pending: [],
      notOwed: [{ id: 'visual' }],
    });
    // Another line of work that made the same change, so that the two commits do not differ in it.
    await git(root, ['checkout', '--quiet', '--detach', start]);
    await change({ ...panel, 'tools/two.mjs': 'export {};\n' });
    expect(await acceptanceState(project, await headCommit(project), verified)).toMatchObject({
      pending: ['visual'],
      notOwed: [],
    });
  });
});
