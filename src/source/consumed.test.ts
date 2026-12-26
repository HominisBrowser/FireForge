// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { git } from '../testing/git.js';
import { createSourceFixture, type SourceFixture } from '../testing/source.js';
import { useTempDir } from '../testing/temp.js';
import { materializedFromCommit } from './consumed.js';
import { override } from './edit.js';
import { materialize } from './materialize.js';

const dir = useTempDir();
const MANIFEST = 'browser/manifest.txt';
const SERVICE = 'toolkit/modules/Service.sys.mjs';

/** A project with two commits, an engine materialized from the working tree, and the way to ask. */
async function setup(): Promise<{
  value: SourceFixture;
  materializeHere: () => Promise<void>;
  differs: (commit: string) => Promise<string | undefined>;
}> {
  const value = await createSourceFixture(dir());
  const project = await value.load();
  const engine = await value.engine(join(dir(), 'workspace', 'engine'));
  const target = { engineDir: engine, stateDir: join(dir(), 'workspace') };
  await override(project, value.pristine, MANIFEST);
  await override(project, value.pristine, SERVICE, { delete: true });
  await value.write({ [`src/${MANIFEST}`]: 'local\n', 'src/browser/new.js': 'export {};\n' });
  return {
    value,
    materializeHere: async () => {
      await materialize(project, value.pristine, { ...target, deployed: new Map() });
    },
    differs: (commit) => materializedFromCommit(project, target, commit),
  };
}

describe('materializedFromCommit', () => {
  it('holds when the engine has the files of the commit, and says nothing of the working tree', async () => {
    const { value, materializeHere, differs } = await setup();
    const first = await value.commit('first');
    await materializeHere();
    expect(await differs(first)).toBeUndefined();
    // A change made after the commit is the working tree's, not the commit's.
    await value.write({ 'src/browser/new.js': 'export const edited = 1;\n' });
    expect(await differs(first)).toBeUndefined();
  });

  it('names a file another commit holds with other bytes, one it adds and one it leaves out', async () => {
    const { value, materializeHere, differs } = await setup();
    const first = await value.commit('first');
    await value.write({
      [`src/${MANIFEST}`]: 'other\n',
      'src/browser/extra.js': 'export {};\n',
    });
    await value.remove('src/browser/new.js');
    const second = await value.commit('second');

    // The engine was prepared while the checkout was at the second commit.
    await materializeHere();
    expect(await differs(second)).toBeUndefined();
    expect(await differs(first)).toBe(
      `${['browser/extra.js', MANIFEST, 'browser/new.js'].join(', ')} are not what the commit holds`
    );
  });

  it('names a deletion no record of the commit backs, and an engine nothing was written to', async () => {
    const { value, materializeHere, differs } = await setup();
    const first = await value.commit('first');
    await materializeHere();
    await git(value.root, ['rm', '--quiet', `.fireforge-sources/overrides/${SERVICE}.json`]);
    const dropped = await value.commit('record dropped');
    expect(await differs(dropped)).toBe(`${SERVICE} is not what the commit holds`);
    expect(await differs(first)).toBeUndefined();
  });

  it('names a tombstone of the commit that the engine does not hold', async () => {
    const { value, materializeHere, differs } = await setup();
    const first = await value.commit('first');
    await value.remove(`.fireforge-sources/overrides/${SERVICE}.json`);
    await materializeHere();
    expect(await differs(first)).toBe(`${SERVICE} is not what the commit holds`);
  });

  it('says so when the workspace has no ledger', async () => {
    const value = await createSourceFixture(dir());
    const project = await value.load();
    const target = { engineDir: join(dir(), 'e'), stateDir: join(dir(), 'none') };
    const first = await value.commit('first');
    expect(await materializedFromCommit(project, target, first)).toBe(
      'the workspace has no record of what was written to it'
    );
  });
});
