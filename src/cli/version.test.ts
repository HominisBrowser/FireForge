// SPDX-License-Identifier: EUPL-1.2
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { escapeRegExp } from '../kernel/text.js';
import { useTempDir } from '../testing/temp.js';
import {
  cliVersion,
  formatVersion,
  packageName,
  packageRoot,
  packageVersion,
  pinnedVersion,
} from './version.js';

const dir = useTempDir();

describe('version', () => {
  it.each([
    [undefined, '1.2.3'],
    [{ shortCommit: 'abc123def456', dirty: false }, '1.2.3+gabc123def456'],
    [{ shortCommit: 'abc123def456', dirty: true }, '1.2.3+gabc123def456.dirty'],
    [
      { shortCommit: 'abc123def456', dirty: true, dirtyHash: '0f0f0f0f' },
      '1.2.3+gabc123def456.dirty.0f0f0f0f',
    ],
  ])('formats %j', (identity, expected) => {
    expect(formatVersion('1.2.3', identity)).toBe(expected);
  });

  it('reads the version a project asks for from its lockfile, else from an exact dependency', async () => {
    const name = await packageName();
    const lock = (entry: object): Promise<void> =>
      writeFile(
        join(dir(), 'package-lock.json'),
        JSON.stringify({
          lockfileVersion: 3,
          packages: { '': {}, [`node_modules/${name}`]: entry },
        })
      );
    const manifest = (asked: string): Promise<void> =>
      writeFile(
        join(dir(), 'package.json'),
        JSON.stringify({ name: 'fork', devDependencies: { [name]: asked } })
      );
    expect(await pinnedVersion(dir())).toBeUndefined();
    for (const [asked, version] of [
      ['1.2.3', '1.2.3'],
      ['^1.2.3', undefined],
      ['file:../fireforge', undefined],
    ] as const) {
      await manifest(asked);
      expect(await pinnedVersion(dir())).toBe(version);
    }
    await lock({ version: '1.2.4' });
    expect(await pinnedVersion(dir())).toBe('1.2.4');
    await lock({ resolved: '../fireforge', link: true });
    expect(await pinnedVersion(dir())).toBeUndefined();
  });

  it('finds the package this code belongs to', async () => {
    const root = await packageRoot();
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
      version: string;
      bin: { fireforge: string };
    };
    expect(manifest.bin.fireforge).toBeDefined();
    expect(await packageVersion()).toBe(manifest.version);
    expect(await cliVersion()).toMatch(
      new RegExp(
        `^${escapeRegExp(manifest.version)}(\\+g[0-9a-f]{12}(\\.dirty(\\.[0-9a-f]{8})?)?)?$`
      )
    );
  });
});
