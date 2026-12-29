// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { packageName } from '../cli/version.js';
import { commitAll, initRepo } from '../testing/git.js';
import { type FileTree, useTempDir, writeTree } from '../testing/temp.js';
import { rangeChange } from './gateRange.js';

const dir = useTempDir();

const config = (fields: Record<string, unknown> = {}): string =>
  JSON.stringify({
    name: 'Mine',
    firefox: { version: '153.4.0esr', product: 'firefox-esr' },
    gate: { lanes: [{ id: 'a', files: ['x/browser_a.js'] }] },
    ...fields,
  });

/** What changed between a first commit of `before` and a second that adds `after`. */
async function change(before: FileTree, after: FileTree): Promise<ReturnType<typeof rangeChange>> {
  const from = await initRepo(dir(), { 'fireforge.json': config(), ...before });
  await writeTree(dir(), after);
  const to = await commitAll(dir(), 'change');
  return rangeChange(dir(), join(dir(), 'fireforge.json'), from, to);
}

describe('rangeChange', () => {
  it('lists the paths and finds nothing wide in a change to product files', async () => {
    const found = await change({ 'src/a.js': '1\n' }, { 'src/a.js': '2\n', 'docs/b.md': 'b\n' });
    expect(found).toEqual({
      paths: ['docs/b.md', 'src/a.js'],
      config: false,
      pin: false,
      tool: undefined,
      wide: undefined,
    });
  });

  it('lets a change inside gate.controls pass, and nothing else of fireforge.json', async () => {
    const control = { id: 'c', diff: 'c.diff', test: 'x/browser_a.js', assertions: ['holds'] };
    const lanes = [{ id: 'a', files: ['x/browser_a.js'] }];
    const added = await change(
      {},
      { 'fireforge.json': config({ gate: { lanes, controls: [control] } }) }
    );
    expect(added).toMatchObject({ paths: ['fireforge.json'], config: false, pin: false });
    expect(added.wide).toBeUndefined();
  });

  it('reads an absent gate section as an empty one', async () => {
    const found = await change(
      { 'fireforge.json': config({ gate: undefined }) },
      { 'fireforge.json': config({ gate: { controls: [] } }) }
    );
    expect(found).toMatchObject({ paths: ['fireforge.json'], config: false });
  });

  it('counts a gate section that is no object as a change', async () => {
    const found = await change(
      { 'fireforge.json': config({ gate: {} }) },
      { 'fireforge.json': config({ gate: 'none' }) }
    );
    expect(found).toMatchObject({ config: true });
  });

  it.each([
    ['the gate section', { gate: { lanes: [{ id: 'a', files: ['x/browser_b.js'] }] } }],
    ['the patch policy', { patchPolicy: { maxPatches: 3 } }],
    ['any other key', { vendor: 'Someone' }],
  ])('counts a change to %s as reaching everything', async (_what, fields) => {
    const found = await change({}, { 'fireforge.json': config(fields) });
    expect(found).toMatchObject({
      config: true,
      pin: false,
      wide: 'fireforge.json changed outside gate.controls',
    });
  });

  it('names a change of the pinned Firefox', async () => {
    const version = await change(
      {},
      { 'fireforge.json': config({ firefox: { version: '154.0esr', product: 'firefox-esr' } }) }
    );
    expect(version).toMatchObject({ pin: true, wide: 'the pinned Firefox changed' });
  });

  it('counts a fireforge.json that cannot be read as changed', async () => {
    const found = await change({}, { 'fireforge.json': '{ not json' });
    expect(found).toMatchObject({ config: true, pin: true });
  });

  it('sees the FireForge a package.json asks for change, and no other dependency', async () => {
    const name = await packageName();
    const manifest = (version: string, other: string): string =>
      JSON.stringify({ devDependencies: { [name]: version, prettier: other } });
    const other = await change(
      { 'package.json': manifest('1.0.0', '3.0.0') },
      { 'package.json': manifest('1.0.0', '3.1.0') }
    );
    expect(other).toMatchObject({ paths: ['package.json'], tool: undefined, wide: undefined });
  });

  it('sees the FireForge a package.json asks for change', async () => {
    const name = await packageName();
    const manifest = (version: string): string =>
      JSON.stringify({ devDependencies: { [name]: version } });
    const found = await change(
      { 'package.json': manifest('1.0.0') },
      { 'package.json': manifest('1.1.0') }
    );
    expect(found).toMatchObject({
      tool: 'package.json',
      wide: 'the FireForge the project pins changed (package.json)',
    });
  });

  it('reads what an npm lock file resolves the package to', async () => {
    const name = await packageName();
    const lock = (version: string, other: string): string =>
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          [`node_modules/${name}`]: { version },
          'node_modules/prettier': { version: other },
        },
      });
    const same = await change(
      { 'package-lock.json': lock('1.0.0', '3.0.0') },
      { 'package-lock.json': lock('1.0.0', '3.1.0') }
    );
    expect(same.tool).toBeUndefined();
    await writeTree(dir(), { 'package-lock.json': lock('1.0.1', '3.1.0') });
    const from = 'HEAD~1';
    await commitAll(dir(), 'resolve another version');
    const moved = await rangeChange(dir(), join(dir(), 'fireforge.json'), from, 'HEAD');
    expect(moved.tool).toBe('package-lock.json');
  });

  it('leaves alone an added package file that does not name the package', async () => {
    const found = await change(
      { 'src/a.js': '1\n' },
      {
        'tools/bench/package.json': JSON.stringify({ dependencies: { prettier: '3.0.0' } }),
        'tools/bench/package-lock.json': JSON.stringify({
          lockfileVersion: 3,
          packages: { 'node_modules/prettier': { version: '3.0.0' } },
        }),
      }
    );
    expect(found).toMatchObject({ tool: undefined, wide: undefined });
  });

  it('counts a lock file of another format whenever it changed and names the package', async () => {
    const name = await packageName();
    const named = await change(
      { 'pnpm-lock.yaml': `'${name}':\n  version: 1.0.0\nother: 1\n` },
      { 'pnpm-lock.yaml': `'${name}':\n  version: 1.0.0\nother: 2\n` }
    );
    expect(named.tool).toBe('pnpm-lock.yaml');
  });

  it.skipIf(process.platform === 'win32')(
    'reads a package file whose path holds a line break as changed instead of failing',
    async () => {
      const found = await change(
        { 'src/a.js': '1\n' },
        { 'tools/odd\nname/package.json': '{}\n', 'src/a.js': '2\n' }
      );
      expect(found.paths).toContain('tools/odd\nname/package.json');
      expect(found).toMatchObject({
        tool: 'tools/odd\nname/package.json',
        wide: expect.stringContaining('the FireForge the project pins changed') as string,
      });
    }
  );

  it('leaves alone a lock file that never names the package, and one under node_modules', async () => {
    const name = await packageName();
    const found = await change(
      { 'yarn.lock': 'left-pad@1:\n  version "1.0.0"\n' },
      {
        'yarn.lock': 'left-pad@1:\n  version "1.0.1"\n',
        'node_modules/x/package.json': JSON.stringify({ dependencies: { [name]: '9.9.9' } }),
      }
    );
    expect(found.tool).toBeUndefined();
  });
});
