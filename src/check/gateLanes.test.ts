// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { createSourceFixture, type SourceFixture } from '../testing/source.js';
import { useTempDir } from '../testing/temp.js';
import { declaredEntries } from './gateEntries.js';
import { cleanHead } from './gateHead.js';
import { entryStates, owedSincePass } from './gateLanes.js';

const dir = useTempDir();

const TEST = 'browser/test/browser_one.js';
const SHARED = 'src/toolkit/shared/head_shared.js';

/** The state of the one declared lane since the verified commit, and since its pass there. */
async function states(f: SourceFixture, passed: string): Promise<(string | undefined)[]> {
  const project = await f.load();
  const [lane] = declaredEntries(project);
  if (lane === undefined) throw new Error('no lane declared');
  const scope = {
    verified: passed,
    deepRef: undefined,
    deep: false,
    allLanes: false,
    reds: new Map(),
  };
  const head = await cleanHead(project);
  const [sinceVerified] = await entryStates(project, head, [lane], scope);
  const sincePass = await owedSincePass(project, head, scope)(lane, passed);
  return [sinceVerified?.state, sincePass.state];
}

describe('a lane whose test loads a head from another directory', () => {
  it.each([
    ['a list', '["head_one.js", "../../toolkit/shared/head_shared.js"]'],
    ['one string', '"head_one.js ../../toolkit/shared/head_shared.js"'],
  ])('is owed when that head changed, named in %s', async (_form, head) => {
    const f = await createSourceFixture(dir(), {
      config: {
        gate: { lanes: [{ id: 'one', files: [TEST], paths: ['src/browser/modules/**'] }] },
      },
    });
    await f.write({
      'src/browser/test/browser.toml': `["browser_one.js"]\nhead = ${head}\n`,
      [`src/${TEST}`]: 'add_task(async function one() {});\n',
      'src/browser/test/head_one.js': '// the head of the test\n',
      [SHARED]: '// a head of another directory\n',
      'src/toolkit/shared/other.js': '// what no test loads\n',
    });
    const passed = await f.commit('verified, and the lane passed here');
    await f.write({ 'src/toolkit/shared/other.js': '// edited\n' });
    await f.commit('a file no test loads');
    expect(await states(f, passed)).toEqual(['not-owed', 'not-owed']);
    await f.write({ [SHARED]: '// edited\n' });
    await f.commit('the head of another directory');
    expect(await states(f, passed)).toEqual(['owed', 'owed']);
  });

  it('is owed when a manifest that only a moz.build tells to be one names that head', async () => {
    const f = await createSourceFixture(dir(), {
      config: {
        gate: {
          lanes: [{ id: 'one', files: ['browser/**/browser_*.js'], paths: ['src/docs/**'] }],
        },
      },
    });
    await f.write({
      'src/browser/moz.build': 'BROWSER_CHROME_MANIFESTS += ["eval.toml", "test/browser.toml"]\n',
      // The glob selects a test of a manifest known by its name as well.
      'src/browser/test/browser.toml': '["browser_one.js"]\n',
      [`src/${TEST}`]: 'add_task(async function one() {});\n',
      'src/browser/eval.toml':
        '["deep/browser_eval.js"]\nhead = "../toolkit/shared/head_shared.js"\n',
      'src/browser/deep/browser_eval.js': 'add_task(async function evaluated() {});\n',
      [SHARED]: '// a head of another directory\n',
      'src/toolkit/shared/other.js': '// what no test loads\n',
    });
    const passed = await f.commit('verified, and the lane passed here');
    await f.write({ 'src/toolkit/shared/other.js': '// edited\n' });
    await f.commit('a file no test loads');
    expect(await states(f, passed)).toEqual(['not-owed', 'not-owed']);
    await f.write({ [SHARED]: '// edited\n' });
    await f.commit('the head of another directory');
    expect(await states(f, passed)).toEqual(['owed', 'owed']);
  });
});
