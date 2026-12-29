// SPDX-License-Identifier: EUPL-1.2
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { escapeRegExp } from '../kernel/text.js';
import { git, initRepo } from '../testing/git.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import {
  checkoutIdentity,
  cliVersion,
  formatVersion,
  packageName,
  packageRoot,
  packageVersion,
  pinnedVersion,
} from './version.js';

const dir = useTempDir();

afterEach(() => {
  vi.unstubAllEnvs();
});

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

  it('tells apart whatever a checkout holds that is not committed', async () => {
    const root = join(dir(), 'checkout');
    const commit = await initRepo(root, { 'a.txt': 'a\n' });
    expect(await checkoutIdentity(root)).toEqual({ commit, dirtyHash: undefined });
    const seen = new Set<string | undefined>();
    for (const files of [{ 'a.txt': 'b\n' }, { 'new.txt': 'one\n' }, { 'new.txt': 'two\n' }]) {
      await writeTree(root, files);
      seen.add((await checkoutIdentity(root)).dirtyHash);
    }
    // Another repository inside it is a directory git names, not a file to read.
    await initRepo(join(root, 'nested'), { 'b.txt': 'b\n' });
    seen.add((await checkoutIdentity(root)).dirtyHash);
    expect(seen.size).toBe(4);
    expect(seen).not.toContain(undefined);
  });

  it('reads its own checkout under a git hook of another repository, and fails where it cannot', async () => {
    const root = join(dir(), 'checkout');
    const commit = await initRepo(root, { 'a.txt': 'a\n' });
    const other = join(dir(), 'other');
    await initRepo(other, { 'c.txt': 'c\n' });
    await git(other, ['commit', '--allow-empty', '-m', 'second']);
    vi.stubEnv('GIT_DIR', join(other, '.git'));
    vi.stubEnv('GIT_WORK_TREE', other);
    expect(await checkoutIdentity(root)).toEqual({ commit, dirtyHash: undefined });
    await expect(checkoutIdentity(join(dir(), 'missing'))).rejects.toThrow();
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
