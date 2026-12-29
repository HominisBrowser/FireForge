// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDir, writeTree } from '../testing/temp.js';
import { describeLostPref, lostPrefs } from './prefPins.js';

const dir = useTempDir();
const DIR = 'browser/t';
const A = `${DIR}/browser_a.js`;
const B = `${DIR}/browser_b.js`;
const mochitest = (...paths: string[]): { path: string; suite: string }[] =>
  paths.map((path) => ({ path, suite: 'mochitest' }));

async function engine(manifest: string, name = 'browser.toml'): Promise<string> {
  const root = join(dir(), 'engine');
  await writeTree(root, { [`${DIR}/${name}`]: manifest, [A]: '', [B]: '' });
  return root;
}

describe('lostPrefs', () => {
  it('names a command-line pref that the [DEFAULT] of a manifest pins to another value', async () => {
    const root = await engine(
      '[DEFAULT]\nprefs = [\n  "other.pref=1",\n  "media.cubeb.force_mock_context=true",\n]\n\n["browser_a.js"]\n'
    );
    expect(
      await lostPrefs(root, mochitest(A), ['--setpref=media.cubeb.force_mock_context=false'])
    ).toEqual([
      {
        name: 'media.cubeb.force_mock_context',
        given: 'false',
        pinned: 'true',
        manifest: `${DIR}/browser.toml`,
        line: 4,
        test: undefined,
      },
    ]);
  });

  it('leaves a pin of the value the command line gives, a pref nothing pins, and other arguments alone', async () => {
    const root = await engine('[DEFAULT]\nprefs = ["a.b=true"]\n\n["browser_a.js"]\n');
    expect(await lostPrefs(root, mochitest(A), ['--setpref=a.b=true'])).toEqual([]);
    expect(await lostPrefs(root, mochitest(A), ['--setpref=c.d=false'])).toEqual([]);
    expect(await lostPrefs(root, mochitest(A), ['--timeout=30'])).toEqual([]);
    expect(await lostPrefs(root, mochitest(A), [])).toEqual([]);
  });

  it('reads the section of each selected test, and no other', async () => {
    const root = await engine(
      '[DEFAULT]\n\n["browser_a.js"]\n\n["browser_b.js"]\nprefs = ["a.b=true"]\n'
    );
    const given = ['--setpref=a.b=false'];
    expect(await lostPrefs(root, mochitest(A), given)).toEqual([]);
    expect(await lostPrefs(root, mochitest(B), given)).toMatchObject([
      { name: 'a.b', line: 6, test: B },
    ]);
    // Both selected: the one pin is named once.
    expect(await lostPrefs(root, mochitest(A, B), given)).toHaveLength(1);
  });

  it('names each of several prefs pinned on one line', async () => {
    const root = await engine('[DEFAULT]\nprefs = ["a.b=true", "c.d=1"]\n\n["browser_a.js"]\n');
    expect(
      await lostPrefs(root, mochitest(A), ['--setpref=a.b=false', '--setpref=c.d=2'])
    ).toMatchObject([
      { name: 'a.b', line: 2 },
      { name: 'c.d', line: 2 },
    ]);
  });

  it('reads a manifest only the moz.build names as one', async () => {
    const root = await engine('[DEFAULT]\nprefs = ["a.b=true"]\n\n["browser_a.js"]\n', 'eval.toml');
    await writeTree(root, { 'browser/moz.build': 'BROWSER_CHROME_MANIFESTS += ["t/eval.toml"]\n' });
    expect(await lostPrefs(root, mochitest(A), ['--setpref=a.b=false'])).toMatchObject([
      { name: 'a.b', manifest: `${DIR}/eval.toml` },
    ]);
  });

  it('reads the prefs of an .ini manifest', async () => {
    const root = await engine(
      '[DEFAULT]\nprefs =\n  a.b=true\n  c.d=1\n\n[browser_a.js]\n',
      'browser.ini'
    );
    expect(await lostPrefs(root, mochitest(A), ['--setpref=c.d=2'])).toMatchObject([
      { name: 'c.d', given: '2', pinned: '1', line: 4 },
    ]);
  });

  it('judges the mochitest harness only', async () => {
    const root = join(dir(), 'engine');
    await writeTree(root, {
      [`${DIR}/xpcshell.toml`]: '[DEFAULT]\nprefs = ["a.b=true"]\n\n["test_x.js"]\n',
      [`${DIR}/test_x.js`]: '',
    });
    expect(
      await lostPrefs(
        root,
        [{ path: `${DIR}/test_x.js`, suite: 'xpcshell' }],
        ['--setpref=a.b=false']
      )
    ).toEqual([]);
  });

  it('says which pin wins in one line', async () => {
    const root = await engine('[DEFAULT]\nprefs = ["a.b=true"]\n\n["browser_a.js"]\n');
    const [pref] = await lostPrefs(root, mochitest(A), ['--setpref=a.b=false']);
    expect(pref === undefined ? '' : describeLostPref(pref)).toBe(
      `--setpref=a.b=false has no effect: ${DIR}/browser.toml:2 pins a.b=true, and the harness applies the manifest's value.`
    );
  });
});
