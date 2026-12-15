// SPDX-License-Identifier: EUPL-1.2
/**
 * The replay of a history through both rules: what each owes per commit,
 * and what the narrower one carries, without a record or a workspace.
 */
import { describe, expect, it } from 'vitest';

import { git } from '../testing/git.js';
import { createSourceFixture } from '../testing/source.js';
import { useTempDir } from '../testing/temp.js';
import { renderReplay, replayProofs } from './proofReplay.js';

const dir = useTempDir();

const diffOf = (path: string, from: string, to: string): string =>
  [`--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', `-${from}`, `+${to}`, ''].join('\n');

const LOADING = {
  id: 'loading',
  diff: 'controls/loading.diff',
  test: 'browser/test/browser_loading.js',
  assertions: ['it loads'],
};
const PLAIN = {
  id: 'plain',
  diff: 'controls/plain.diff',
  test: 'browser/test/browser_plain.js',
  assertions: ['it is plain'],
};

describe('replayProofs', () => {
  it('lists per commit what each rule owes, and what the narrower one carries', async () => {
    const f = await createSourceFixture(dir(), {
      config: { gate: { controls: [LOADING, PLAIN] } },
    });
    await f.write({
      'controls/loading.diff': diffOf('src/browser/a.txt', 'a', 'A'),
      'controls/plain.diff': diffOf('src/browser/a.txt', 'a', 'b'),
      'src/browser/a.txt': 'a\n',
      'src/browser/test/browser.toml': '["browser_loading.js"]\n\n["browser_plain.js"]\n',
      'src/browser/test/browser_loading.js': 'loadSubScript(dir + "head_loaded.js");\n',
      'src/browser/test/browser_plain.js': 'add_task(async function plain() {});\n',
      'src/browser/test/head_loaded.js': '// loaded\n',
      'src/browser/test/head_lonely.js': '// loaded by no one\n',
    });
    const start = await f.commit('two controls');
    await f.write({ 'src/browser/test/head_lonely.js': '// edited\n' });
    await f.commit('a head no test loads');
    await f.write({ 'src/browser/test/head_loaded.js': '// edited\n' });
    await f.commit('a head one test loads');
    await f.write({ 'controls/plain.diff': diffOf('src/browser/a.txt', 'a', 'c') });
    const end = await f.commit('a diff changed');

    const steps = await replayProofs(await f.load(), `${start}..${end}`);
    expect(
      steps.map(({ subject, directory, loads, carried, added }) => ({
        subject,
        directory,
        loads,
        carried,
        added,
      }))
    ).toEqual([
      {
        subject: 'a head no test loads',
        directory: ['loading', 'plain'],
        loads: [],
        carried: [
          { id: 'loading', inputs: ['src/browser/test/head_lonely.js'] },
          { id: 'plain', inputs: ['src/browser/test/head_lonely.js'] },
        ],
        added: [],
      },
      {
        subject: 'a head one test loads',
        directory: ['loading', 'plain'],
        loads: ['loading'],
        carried: [{ id: 'plain', inputs: ['src/browser/test/head_loaded.js'] }],
        added: [],
      },
      { subject: 'a diff changed', directory: ['plain'], loads: ['plain'], carried: [], added: [] },
    ]);
    expect(steps.map((step) => step.why)).toEqual([
      [],
      [{ id: 'loading', inputs: [{ path: 'src/browser/test/head_loaded.js', cause: 'loaded' }] }],
      [{ id: 'plain', inputs: [], before: 'diff' }],
    ]);
    expect(renderReplay(steps).at(-2)).toBe(
      'causes over the range: diff=1(1 only) loaded=1(1 only)'
    );
    expect(renderReplay(steps).at(-1)).toBe(
      '3 commits: owed 5 under directory, 2 under loads; 3 carried, 0 added'
    );
    // Nothing was written: no record, no ref.
    expect(await git(f.root, ['for-each-ref', 'refs/fireforge'])).toBe('');
    expect(await git(f.root, ['status', '--porcelain', '--ignored'])).toBe('');
  });

  it('says which of its inputs each owed control changed, and counts controls by cause', async () => {
    const f = await createSourceFixture(dir(), {
      config: { gate: { controls: [LOADING, PLAIN] } },
    });
    await f.write({
      'controls/loading.diff': diffOf('src/browser/a.txt', 'a', 'A'),
      'controls/plain.diff': diffOf('src/browser/a.txt', 'a', 'b'),
      'src/browser/a.txt': 'a\n',
      'src/browser/moz.build': 'DIRS += ["test"]\n',
      'src/browser/test/moz.build': 'BROWSER_CHROME_MANIFESTS += ["browser.toml"]\n',
      'src/browser/test/browser.toml':
        '[DEFAULT]\nsupport-files = ["file_data.json"]\n\n["browser_loading.js"]\nsupport-files = ["file_data.json"]\n\n["browser_plain.js"]\n',
      'src/browser/test/browser_loading.js': 'add_task(async function loading() {});\n',
      'src/browser/test/browser_plain.js': 'add_task(async function plain() {});\n',
      'src/browser/test/file_data.json': '{}\n',
    });
    const start = await f.commit('two controls');
    await f.write({
      'src/browser/test/browser.toml':
        '[DEFAULT]\nsupport-files = ["file_data.json"]\n\n["browser_loading.js"]\nsupport-files = ["file_data.json"]\ntags = "x"\n\n["browser_plain.js"]\n',
      'src/browser/test/browser_plain.js': 'add_task(async function plainer() {});\n',
    });
    await f.commit('a table and a test');
    await f.write({
      'src/browser/test/browser.toml':
        '[DEFAULT]\nprefs = ["a=1"]\nsupport-files = ["file_data.json"]\n\n["browser_loading.js"]\nsupport-files = ["file_data.json"]\ntags = "x"\n\n["browser_plain.js"]\n',
      'src/browser/test/file_data.json': '{"a": 1}\n',
      'src/browser/moz.build': 'DIRS += ["test", "other"]\n',
      'src/browser/test/moz.build':
        'BROWSER_CHROME_MANIFESTS += ["browser.toml"]\nEXTRA_JS_MODULES += ["A.sys.mjs"]\n',
      'src/browser/a.txt': 'b\n',
    });
    const end = await f.commit('everything around them');

    const steps = await replayProofs(await f.load(), `${start}..${end}`);
    const at = (path: string): string => `src/browser/${path}`;
    expect(steps.map((step) => step.why)).toEqual([
      [
        { id: 'loading', inputs: [{ path: at('test/browser.toml'), cause: 'manifest-own' }] },
        {
          id: 'plain',
          inputs: [{ path: at('test/browser_plain.js'), cause: 'test' }],
        },
      ],
      [
        {
          id: 'loading',
          inputs: [
            { path: at('a.txt'), cause: 'patched' },
            { path: at('moz.build'), cause: 'moz.build-above' },
            { path: at('test/browser.toml'), cause: 'manifest-shared' },
            { path: at('test/file_data.json'), cause: 'support' },
          ],
        },
        {
          id: 'plain',
          inputs: [
            { path: at('a.txt'), cause: 'patched' },
            { path: at('moz.build'), cause: 'moz.build-above' },
            { path: at('test/browser.toml'), cause: 'manifest-shared' },
          ],
        },
      ],
    ]);
    expect(steps[0]?.causes).toEqual({
      any: { 'manifest-own': 1, test: 1 },
      only: { 'manifest-own': 1, test: 1 },
    });
    expect(steps[1]?.causes.only).toEqual({});
    expect(steps[1]?.causes.any['moz.build-above']).toBe(2);
  });
});
