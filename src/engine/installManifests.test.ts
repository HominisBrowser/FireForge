// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDir, writeTree } from '../testing/temp.js';
import { testsUnknownToBuild } from './installManifests.js';

const dir = useTempDir();
const SEPARATOR = '\x1f';

describe('testsUnknownToBuild', () => {
  it('names the planned tests no entry of the test install manifest installs', async () => {
    const engineDir = join(dir(), 'engine');
    const objDir = join(engineDir, 'obj-fireforge');
    const unit = 'browser/modules/fork/test/unit';
    await writeTree(engineDir, { [`${unit}/test_known.js`]: '', [`${unit}/test_new.js`]: '' });
    await writeTree(objDir, {
      '_build_manifests/install/_test_files': [
        '5',
        ['1', `xpcshell/./${unit}/test_known.js`, join(engineDir, unit, 'test_known.js')].join(
          SEPARATOR
        ),
        ['5', `xpcshell/./${unit}`, join(engineDir, unit), 'data/*.js', `xpcshell/./${unit}`].join(
          SEPARATOR
        ),
        '',
      ].join('\n'),
    });
    expect(
      await testsUnknownToBuild(engineDir, objDir, [
        `${unit}/test_known.js`,
        `${unit}/test_new.js`,
        `${unit}/data/test_by_pattern.js`,
      ])
    ).toEqual([`${unit}/test_new.js`]);
  });

  it('says nothing for an object directory without that manifest', async () => {
    const engineDir = join(dir(), 'engine');
    await writeTree(engineDir, { 'a/test_a.js': '' });
    expect(
      await testsUnknownToBuild(engineDir, join(engineDir, 'obj-fireforge'), ['a/test_a.js'])
    ).toEqual([]);
  });
});
