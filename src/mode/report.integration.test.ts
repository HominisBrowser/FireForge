// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { createPatchProject } from '../testing/patch-project.js';
import { useTempDir } from '../testing/temp.js';
import { status } from './report.js';

const dir = useTempDir();

describe('status in patch mode', () => {
  it('lists every patch as a group, also one that changes only files of earlier patches', async () => {
    const fixture = await createPatchProject(dir());
    await fixture.addPatch('ui-new', { 'browser/new.js': '1\n', 'browser/other.js': '1\n' });
    await fixture.addPatch('ui-more', { 'browser/new.js': '2\n' });
    const report = await status(await fixture.project());
    expect(report.owned).toEqual([
      { path: 'browser/new.js', group: '001-ui-new.patch' },
      { path: 'browser/other.js', group: '001-ui-new.patch' },
    ]);
    expect(report.groups).toEqual([
      { id: '001-ui-new.patch', kind: 'patch', paths: 2 },
      { id: '002-ui-more.patch', kind: 'patch', paths: 1 },
    ]);
  });
});
