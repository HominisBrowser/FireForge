// SPDX-License-Identifier: EUPL-1.2
/**
 * A caught control stands while its own inputs are unchanged, in whichever
 * worktree of the repository asks.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cliVersion, packageVersion } from '../cli/version.js';
import { writeBlobs } from '../git/index.js';
import { hash } from '../kernel/hash.js';
import { loadProject, type Project } from '../project/index.js';
import {
  cleanCheckout,
  type ControlOutcome,
  controlPin,
  type ControlResult,
  CONTROLS_REF,
  readControlProofs,
  recordControlRun,
} from '../test/index.js';
import { git } from '../testing/git.js';
import { createSourceFixture, type SourceFixture } from '../testing/source.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { owedControls } from './controls.js';
import { controlStandings } from './proofs.js';

const dir = useTempDir();

const CONTROL = {
  id: 'manifest',
  diff: 'controls/manifest.diff',
  test: 'browser/test/browser_manifest.js',
  assertions: ['the second entry loads'],
};
const CHIP = {
  id: 'chip',
  diff: 'controls/chip.diff',
  test: 'toolkit/content/tests/widgets/browser_chip.js',
  assertions: ['the chip paints'],
};

const diffOf = (path: string, from: string, to: string): string =>
  [`--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', `-${from}`, `+${to}`, ''].join('\n');

const FURNACE = JSON.stringify({
  version: 1,
  componentPrefix: 'moz-',
  custom: {
    'moz-chip': {
      description: 'A chip',
      targetPath: 'toolkit/content/widgets/moz-chip',
      register: true,
      localized: false,
    },
  },
});

/** A committed source-mode project declaring two controls: one on an owned file, one on a component. */
async function fixture(controls: readonly object[] = [CONTROL, CHIP]): Promise<SourceFixture> {
  const made = await createSourceFixture(dir(), {
    config: { gate: { documents: ['docs/**'], controls } },
  });
  await made.write({
    'furnace.json': FURNACE,
    'controls/manifest.diff': diffOf('src/browser/manifest.txt', 'first', 'FIRST'),
    'controls/chip.diff': diffOf('components/custom/moz-chip/moz-chip.css', 'a', 'b'),
    'components/custom/moz-chip/moz-chip.css': 'a\n',
    'src/browser/manifest.txt': 'first\nsecond\n',
    'src/browser/test/browser_manifest.js': '// test\n',
    'src/browser/test/head.js': '// head\n',
    'src/browser/other.js': '// other\n',
    'src/toolkit/content/tests/widgets/browser_chip.js': '// test\n',
    'docs/guide.txt': 'words\n',
  });
  await made.commit('controls');
  return made;
}

const head = async (root: string): Promise<{ commit: string; tree: string }> => ({
  commit: (await git(root, ['rev-parse', 'HEAD'])).trim(),
  tree: (await git(root, ['rev-parse', 'HEAD^{tree}'])).trim(),
});

/** A mutated run under the plan the gate makes of a control. */
const plainRun = (headed = false): NonNullable<ControlResult['mutated']> =>
  ({ plan: { headed, repeat: 1, tests: [], dispatches: [] } }) as unknown as NonNullable<
    ControlResult['mutated']
  >;

async function ran(
  project: Project,
  control: typeof CONTROL,
  outcome: ControlOutcome = 'caught'
): Promise<void> {
  await recordControlRun(project, {
    source: 'gate',
    id: control.id,
    diff: control.diff,
    tests: [control.test],
    expect: control.assertions,
    result: {
      outcome,
      targets: ['x'],
      engine: 'engine-tree',
      red: [],
      unexpected: [],
      mutated: plainRun(),
    },
    against: await cleanCheckout(project),
  });
}

const owedIds = async (f: SourceFixture): Promise<string[]> =>
  (await owedControls(await f.load(), await head(f.root))).map(
    (entry) => `${entry.id}:${entry.reason}`
  );

describe('controlStandings', () => {
  it('lets a caught control stand over changes that touch none of its inputs', async () => {
    const f = await fixture();
    const caughtOn = await head(f.root);
    await ran(await f.load(), CONTROL);
    await ran(await f.load(), CHIP);
    await f.write({ 'src/browser/other.js': '// changed\n', 'docs/guide.txt': 'more\n' });
    await f.commit('elsewhere');
    expect(await owedIds(f)).toEqual([]);
    const standings = await controlStandings(await f.load(), await head(f.root));
    expect(standings).toMatchObject([
      { id: 'manifest', proof: { tree: caughtOn.tree, commit: caughtOn.commit } },
      { id: 'chip', proof: { tree: caughtOn.tree } },
    ]);
    expect(standings.every((standing) => standing.owed === undefined)).toBe(true);
  });

  it('owes a control whose patched file, test or test directory changed, and names the path', async () => {
    const f = await fixture();
    await ran(await f.load(), CONTROL);
    await ran(await f.load(), CHIP);
    await f.write({ 'src/browser/manifest.txt': 'first\nsecond\nthird\n' });
    await f.commit('the patched file');
    expect(await owedControls(await f.load(), await head(f.root))).toEqual([
      {
        id: 'manifest',
        reason: 'tree-changed',
        detail: 'its inputs changed since it was last seen caught: src/browser/manifest.txt',
        inputs: [{ path: 'src/browser/manifest.txt' }],
        inputCount: 1,
      },
    ]);
    await ran(await f.load(), CONTROL);
    expect(await owedIds(f)).toEqual([]);

    await f.write({ 'src/browser/test/head.js': '// head, edited\n' });
    await f.commit('a support file of the test');
    expect(await owedIds(f)).toEqual(['manifest:tree-changed']);
    await ran(await f.load(), CONTROL);

    // Another test beside it runs on its own and is no input; the control's own test is one.
    await f.write({
      'src/browser/test/browser_neighbour.js': '// another test\n',
      'src/browser/test/test_unit_neighbour.js': '// another test\n',
    });
    await f.commit('other tests in the same directory');
    expect(await owedIds(f)).toEqual([]);
    await f.write({ 'src/browser/test/browser.toml': '["browser_manifest.js"]\n' });
    await f.commit('the manifest of the directory');
    expect(await owedIds(f)).toEqual(['manifest:tree-changed']);
    await ran(await f.load(), CONTROL);
    await f.write({ 'src/browser/test/browser_manifest.js': '// test, edited\n' });
    await f.commit('the test itself');
    expect(await owedIds(f)).toEqual(['manifest:tree-changed']);
    await ran(await f.load(), CONTROL);

    await f.write({ 'components/custom/moz-chip/moz-chip.css': 'a\nmore\n' });
    await f.commit('the component file the other control patches');
    expect(await owedIds(f)).toEqual(['chip:tree-changed']);
  });

  it('owes a control whose diff or declaration changed, whatever proof there is', async () => {
    const f = await fixture();
    await ran(await f.load(), CONTROL);
    await ran(await f.load(), CHIP);
    await f.write({
      'controls/manifest.diff': diffOf('src/browser/manifest.txt', 'second', 'SECOND'),
    });
    await f.commit('another mutation');
    expect(await owedIds(f)).toEqual(['manifest:changed']);
  });

  it('shares a proof with every worktree of the repository', async () => {
    const f = await fixture();
    await ran(await f.load(), CONTROL);
    expect(Object.keys(await readControlProofs(f.root))).toEqual(['manifest']);
    expect((await git(f.root, ['rev-parse', CONTROLS_REF])).trim()).toMatch(/^[0-9a-f]{40,64}$/);

    const other = join(dir(), 'other');
    await git(f.root, ['worktree', 'add', '-q', '-b', 'side', other]);
    await writeTree(other, { 'src/browser/other.js': '// side work\n' });
    await git(other, ['commit', '-qam', 'side work']);
    const project = await loadProject(other, { FIREFORGE_HOME: join(dir(), 'home') });
    const standings = await controlStandings(project, await head(other));
    expect(standings).toMatchObject([
      { id: 'manifest', proof: { source: 'shared' } },
      { id: 'chip', owed: { reason: 'never-run' } },
    ]);
  });

  it('makes every component and furnace.json an input of a control on a deployed file', async () => {
    const f = await fixture();
    await ran(await f.load(), CONTROL);
    await ran(await f.load(), CHIP);
    // Another file of the component: deployment decides what lands where, so it counts.
    await f.write({ 'components/custom/moz-chip/moz-chip.ftl': 'chip = Chip\n' });
    await f.commit('a Fluent file of the component');
    expect(await owedControls(await f.load(), await head(f.root))).toEqual([
      {
        id: 'chip',
        reason: 'tree-changed',
        detail:
          'its inputs changed since it was last seen caught: components/custom/moz-chip/moz-chip.ftl',
        inputs: [{ path: 'components/custom/moz-chip/moz-chip.ftl' }],
        inputCount: 1,
      },
    ]);
    await ran(await f.load(), CHIP);
    expect(await owedIds(f)).toEqual([]);

    // The mapping itself: the mutation would now land in another engine file.
    await f.write({
      'furnace.json': FURNACE.replace('widgets/moz-chip', 'widgets/moz-chip-moved'),
    });
    await f.commit('the component deploys elsewhere');
    expect(await owedControls(await f.load(), await head(f.root))).toMatchObject([
      {
        id: 'chip',
        reason: 'tree-changed',
        detail: expect.stringContaining('furnace.json') as string,
      },
    ]);
  });

  it('makes every component an input of a control on a shared fragment', async () => {
    const f = await fixture();
    await f.write({
      'controls/chip.diff': diffOf('components/shared/base.css', 'a', 'b'),
      'components/shared/base.css': 'a\n',
    });
    await f.commit('the control changes a fragment');
    await ran(await f.load(), CONTROL);
    await ran(await f.load(), CHIP);
    expect(await owedIds(f)).toEqual([]);
    // Which stylesheets inline the fragment decides where the mutation lands.
    await f.write({
      'components/custom/moz-chip/moz-chip.css': '/* @fireforge-include base.css */\n',
    });
    await f.commit('the widget includes the fragment');
    expect(await owedControls(await f.load(), await head(f.root))).toEqual([
      {
        id: 'chip',
        reason: 'tree-changed',
        detail:
          'its inputs changed since it was last seen caught: components/custom/moz-chip/moz-chip.css',
        inputs: [{ path: 'components/custom/moz-chip/moz-chip.css' }],
        inputCount: 1,
      },
    ]);
  });

  it('owes a control written against an engine path once no component deploys there', async () => {
    const f = await fixture();
    // The diff names the deployed file by its engine path.
    await f.write({
      'controls/chip.diff': diffOf('toolkit/content/widgets/moz-chip/moz-chip.css', 'a', 'b'),
    });
    await f.commit('the control names the engine path');
    await ran(await f.load(), CHIP);
    expect(await owedIds(f)).toEqual(['manifest:never-run']);
    // Under the mapping of today the path is an ordinary engine file; under the proof's it was deployed.
    await f.write({
      'furnace.json': FURNACE.replace('widgets/moz-chip', 'widgets/moz-chip-moved'),
    });
    await f.commit('the component deploys elsewhere');
    expect(await owedIds(f)).toEqual(['manifest:never-run', 'chip:tree-changed']);
  });

  it('takes a proof only from the gated tree or from a commit in its history that holds the tree', async () => {
    const f = await fixture();
    const base = await head(f.root);
    // A proof made on a branch that is not part of this history.
    await git(f.root, ['checkout', '-q', '-b', 'side']);
    await f.write({ 'src/browser/other.js': '// side\n' });
    await f.commit('side work');
    await ran(await f.load(), CONTROL);
    await git(f.root, ['checkout', '-q', '-']);
    await f.write({ 'docs/guide.txt': 'more\n' });
    await f.commit('documents on the main line');
    expect(await owedControls(await f.load(), await head(f.root))).toMatchObject([
      {
        id: 'manifest',
        reason: 'tree-changed',
        detail: expect.stringContaining('history') as string,
      },
      { id: 'chip', reason: 'never-run' },
    ]);

    // A record that names a commit of this history with a tree that commit does not have.
    await ran(await f.load(), CONTROL);
    const now = await head(f.root);
    const record = join(f.root, '.fireforge/gate/controls.json');
    await git(f.root, ['update-ref', '-d', CONTROLS_REF]);
    await writeFile(
      record,
      (await readFile(record, 'utf8')).replaceAll(
        `"commit": "${now.commit}"`,
        `"commit": "${base.commit}"`
      )
    );
    await f.write({ 'docs/guide.txt': 'even more\n' });
    await f.commit('more documents');
    expect((await owedIds(f)).filter((entry) => entry.startsWith('manifest'))).toEqual([
      'manifest:tree-changed',
    ]);
  });

  it('does not count an ad hoc run under another plan for the declared control', async () => {
    const f = await fixture();
    const project = await f.load();
    const adHoc = (mutated: NonNullable<ControlResult['mutated']>): Promise<unknown> =>
      (async () =>
        recordControlRun(project, {
          source: 'test',
          diff: CONTROL.diff,
          tests: [CONTROL.test],
          expect: CONTROL.assertions,
          result: {
            outcome: 'caught',
            targets: ['x'],
            engine: 'engine-tree',
            red: [],
            unexpected: [],
            mutated,
          },
          against: await cleanCheckout(project),
        }))();
    const withEnv = {
      plan: { headed: false, repeat: 1, tests: [], dispatches: [], env: { MODE: 'other' } },
    } as unknown as NonNullable<ControlResult['mutated']>;
    await adHoc(withEnv);
    expect(await readControlProofs(f.root)).toEqual({});
    expect((await owedIds(f)).filter((entry) => entry.startsWith('manifest'))).toEqual([
      'manifest:never-run',
    ]);
    await adHoc(plainRun());
    expect(Object.keys(await readControlProofs(f.root))).toEqual(['manifest']);
    expect((await owedIds(f)).filter((entry) => entry.startsWith('manifest'))).toEqual([]);
  });

  it('counts a run for a declared control only under the allowed labels it declares', async () => {
    const f = await fixture();
    const project = await f.load();
    const record = async (allow: string[] | undefined, id?: string): Promise<unknown> =>
      recordControlRun(project, {
        source: id === undefined ? 'test' : 'gate',
        ...(id === undefined ? {} : { id }),
        diff: CONTROL.diff,
        tests: [CONTROL.test],
        expect: CONTROL.assertions,
        allow,
        result: {
          outcome: 'caught',
          targets: ['x'],
          engine: 'engine-tree',
          red: [],
          unexpected: [],
          mutated: plainRun(),
        },
        against: await cleanCheckout(project),
      });
    const manifest = async (): Promise<string[]> =>
      (await owedIds(f)).filter((entry) => entry.startsWith('manifest'));

    // An ad hoc run that allowed a red the declaration does not is a run of another control.
    await record(['a later red']);
    expect(await readControlProofs(f.root)).toEqual({});
    expect(await manifest()).toEqual(['manifest:never-run']);

    // A run as the declared control keeps the labels it ran under, and they are not the declared ones.
    await record(['a later red'], CONTROL.id);
    expect((await readControlProofs(f.root))['manifest']).toMatchObject([
      { assertions: CONTROL.assertions, allowed: ['a later red'] },
    ]);
    expect(await manifest()).toEqual(['manifest:changed']);

    // The declared labels, none allowed: that run is the control's.
    await record(undefined);
    expect((await readControlProofs(f.root))['manifest']?.[0]).not.toHaveProperty('allowed');
    expect(await manifest()).toEqual([]);
  });

  it('names the diff by the bytes the run applied, not by what the file holds afterwards', async () => {
    const f = await fixture();
    const project = await f.load();
    await recordControlRun(project, {
      source: 'gate',
      id: CONTROL.id,
      diff: CONTROL.diff,
      tests: [CONTROL.test],
      expect: CONTROL.assertions,
      result: {
        outcome: 'caught',
        targets: ['x'],
        engine: 'engine-tree',
        red: [],
        unexpected: [],
        mutated: plainRun(),
        diff: 'the-bytes-that-ran',
      },
      against: await cleanCheckout(project),
    });
    // The proof is of other bytes than the declared diff holds: it does not stand for it.
    expect((await readControlProofs(f.root))['manifest']).toMatchObject([
      { diff: 'the-bytes-that-ran' },
    ]);
    expect((await owedIds(f)).filter((entry) => entry.startsWith('manifest'))).toEqual([
      'manifest:changed',
    ]);
  });

  it('records against no tree a run whose checkout was not clean before it, or moved under it', async () => {
    const f = await fixture();
    const project = await f.load();
    const before = await cleanCheckout(project);
    await f.write({ 'src/browser/other.js': '// edited during the run\n' });
    await recordControlRun(project, {
      source: 'gate',
      id: CONTROL.id,
      diff: CONTROL.diff,
      tests: [CONTROL.test],
      expect: CONTROL.assertions,
      result: {
        outcome: 'caught',
        targets: ['x'],
        engine: 'engine-tree',
        red: [],
        unexpected: [],
        mutated: plainRun(),
      },
      against: before,
    });
    expect(await readControlProofs(f.root)).toEqual({});
    const recorded = JSON.parse(
      await readFile(join(f.root, '.fireforge/gate/controls.json'), 'utf8')
    ) as { runs: { against: Record<string, unknown> }[] };
    expect(recorded.runs.at(-1)?.against).toEqual({ engine: 'engine-tree' });
  });

  it('lets a newer run here that was not caught outweigh an older proof', async () => {
    const f = await fixture();
    await ran(await f.load(), CONTROL);
    await ran(await f.load(), CHIP);
    await ran(await f.load(), CONTROL, 'missed');
    expect(await owedIds(f)).toEqual(['manifest:missed']);
    await ran(await f.load(), CONTROL);
    expect(await owedIds(f)).toEqual([]);
  });

  it('keeps a miss of the declared control in force over a later run of its ID under another declaration', async () => {
    const f = await fixture();
    const project = await f.load();
    await ran(project, CONTROL);
    await ran(project, CONTROL, 'missed');
    await recordControlRun(project, {
      source: 'gate',
      id: CONTROL.id,
      diff: CONTROL.diff,
      tests: [CONTROL.test],
      expect: CONTROL.assertions,
      allow: ['a later red'],
      result: {
        outcome: 'missed',
        targets: ['x'],
        engine: 'engine-tree',
        red: [],
        unexpected: [],
        mutated: plainRun(),
      },
      against: await cleanCheckout(project),
    });
    expect((await owedIds(f)).filter((entry) => entry.startsWith('manifest'))).toEqual([
      'manifest:missed',
    ]);
  });

  it('owes a control whose ID is also the name of an object property', async () => {
    const f = await fixture([{ ...CONTROL, id: 'constructor' }]);
    expect(await owedIds(f)).toEqual(['constructor:never-run']);
  });

  it('shares nothing for a run on a tree that is not committed, or one that was not caught', async () => {
    const f = await fixture();
    await ran(await f.load(), CONTROL, 'wrong-red');
    await f.write({ 'src/browser/other.js': '// uncommitted\n' });
    await ran(await f.load(), CHIP);
    expect(await readControlProofs(f.root)).toEqual({});
    // Caught on a tree nobody committed: it stands for no committed tree.
    await f.commit('commit it');
    expect(await owedIds(f)).toEqual(['manifest:wrong-red', 'chip:tree-changed']);
  });

  it('does not take a proof made by another FireForge, on the tree it was made on or on a later one', async () => {
    const f = await fixture();
    await ran(await f.load(), CONTROL);
    const record = join(f.root, '.fireforge/gate/controls.json');
    await writeFile(
      record,
      (await readFile(record, 'utf8')).replace(/"tool": "[^"]*"/, '"tool": "0.0.1"')
    );
    await git(f.root, ['update-ref', '-d', CONTROLS_REF]);
    // Not even on the tree it was caught on: another version may judge a red differently.
    expect((await owedIds(f)).filter((entry) => entry.startsWith('manifest'))).toEqual([
      'manifest:changed',
    ]);
    await f.write({ 'docs/guide.txt': 'more\n' });
    await f.commit('documents');
    expect(await owedControls(await f.load(), await head(f.root))).toMatchObject([
      { id: 'manifest', reason: 'changed', detail: 'FireForge changed since it was last caught' },
      { id: 'chip', reason: 'never-run' },
    ]);
  });
});

describe('controlStandings and the directory of the test', () => {
  const DIR = 'src/browser/test';
  const BESIDE = {
    id: 'beside',
    diff: 'controls/beside.diff',
    test: 'browser/test/browser_beside.js',
    assertions: ['the first entry loads'],
  };
  const TOML = [
    '[DEFAULT]',
    '# browser_unnamed.js is only talked about here',
    'support-files = ["head.js", "file_page.html", "browser_listed.js"]',
    '',
    '["browser_beside.js"]',
    '',
    '["browser_manifest.js"]',
    '',
    '["browser_other.js"]',
    'tags = "slow"',
    '',
  ].join('\n');
  const FILES = {
    [`${DIR}/browser.toml`]: TOML,
    [`${DIR}/browser_manifest.js`]:
      'add_task(async function manifest() { loadSubScript(`${dir}browser_loaded.js`); loadSubScript("data/test_sub.html"); });\n',
    [`${DIR}/browser_beside.js`]: 'add_task(async function beside() {});\n',
    [`${DIR}/browser_other.js`]: 'loadSubScript("head_other.js");\n',
    [`${DIR}/browser_loaded.js`]: '// loaded by the test of the first control\n',
    [`${DIR}/browser_listed.js`]:
      '// a support file of the manifest, which is a test by its name\n',
    [`${DIR}/browser_unnamed.js`]: '// no test and no manifest names this\n',
    [`${DIR}/data/test_sub.html`]: '<p>a page the first control loads</p>\n',
    [`${DIR}/head.js`]: '// the head of the directory\n',
    [`${DIR}/head_other.js`]: '// what another test loads\n',
    [`${DIR}/head_lonely.js`]: '// what nothing loads\n',
    [`${DIR}/file_page.html`]: '<p>a page</p>\n',
  };
  const DIFFS = {
    'controls/manifest.diff': diffOf('src/browser/manifest.txt', 'first', 'FIRST'),
    'controls/beside.diff': diffOf('src/browser/manifest.txt', 'second', 'SECOND'),
  };

  /** A committed project with controls whose tests share a directory, all caught on it. */
  async function besideFixture(
    files: Record<string, string | Buffer> = {},
    controls: (typeof CONTROL)[] = [CONTROL, BESIDE]
  ): Promise<SourceFixture> {
    const made = await createSourceFixture(dir(), {
      config: { gate: { documents: ['docs/**'], controls } },
    });
    await made.write({
      ...DIFFS,
      'src/browser/manifest.txt': 'first\nsecond\n',
      ...FILES,
      ...files,
    });
    await made.commit('controls beside each other');
    for (const control of controls) await ran(await made.load(), control);
    return made;
  }

  /** The controls owed once `files` are committed. */
  async function after(
    f: SourceFixture,
    files: Record<string, string | Buffer>
  ): Promise<Awaited<ReturnType<typeof owedControls>>> {
    await f.write(files);
    await f.commit(Object.keys(files).join(', '));
    return owedControls(await f.load(), await head(f.root));
  }

  /** The IDs of the controls owed once `files` are committed, and each one's changed inputs. */
  async function owedBy(
    f: SourceFixture,
    files: Record<string, string | Buffer>
  ): Promise<Record<string, string[]>> {
    return Object.fromEntries(
      (await after(f, files)).map((entry) => [entry.id, (entry.inputs ?? []).map((i) => i.path)])
    );
  }

  const proveAgain = async (f: SourceFixture, controls = [CONTROL, BESIDE]): Promise<void> => {
    for (const control of controls) await ran(await f.load(), control);
    expect(await owedIds(f)).toEqual([]);
  };

  const both = (path: string): Record<string, string[]> => ({
    manifest: [path],
    beside: [path],
  });

  it('counts a manifest of the directory whole, whatever part of it changed', async () => {
    const f = await besideFixture();
    const path = `${DIR}/browser.toml`;
    // Another test added to the manifest, another test given keys, the defaults, the entry of one test.
    const edits = [
      `${TOML}\n["browser_new.js"]\nskip-if = ["debug"]\n`,
      TOML.replace('tags = "slow"', 'tags = "fast"\nrun-if = ["opt"]'),
      TOML.replace('[DEFAULT]', '[DEFAULT]\nprefs = ["a=1"]'),
      TOML.replace('["browser_manifest.js"]', '["browser_manifest.js"]\ntags = "x"'),
      // A manifest that does not parse, and one that includes another.
      `${TOML}skip-if = [\n  "debug",\n`,
      `${TOML}\n["include:more.toml"]\n`,
    ];
    for (const edit of edits) {
      expect(await owedBy(f, { [path]: edit })).toEqual(both(path));
      await proveAgain(f);
    }
    expect(await owedBy(f, { [path]: TOML })).toEqual(both(path));
  });

  it('owes a control with the input named, and the first three in its detail', async () => {
    const f = await besideFixture();
    const path = `${DIR}/browser.toml`;
    expect(await after(f, { [path]: `${TOML}\n["browser_new.js"]\n` })).toEqual([
      {
        id: 'manifest',
        reason: 'tree-changed',
        detail: `its inputs changed since it was last seen caught: ${path}`,
        inputs: [{ path }],
        inputCount: 1,
      },
      {
        id: 'beside',
        reason: 'tree-changed',
        detail: `its inputs changed since it was last seen caught: ${path}`,
        inputs: [{ path }],
        inputCount: 1,
      },
    ]);
    await proveAgain(f);
    // In the order git lists them.
    const heads = [
      `${DIR}/file_page.html`,
      `${DIR}/head.js`,
      `${DIR}/head_lonely.js`,
      `${DIR}/head_other.js`,
    ];
    const entries = await after(
      f,
      Object.fromEntries(heads.map((file) => [file, '// edited, for the detail\n']))
    );
    expect(entries[0]).toMatchObject({
      detail: `its inputs changed since it was last seen caught: ${heads.slice(0, 3).join(', ')} and 1 more`,
      inputCount: 4,
    });
    expect(entries[0]?.inputs?.map((input) => input.path)).toEqual(heads);
  });

  it('lets a proof stand over a test of the directory that the control neither names nor reads', async () => {
    const f = await besideFixture();
    // Another test, a test no manifest or test names, and one that is listed only as an entry.
    expect(
      await after(f, {
        [`${DIR}/browser_unnamed.js`]: '// edited\n',
        [`${DIR}/browser_other.js`]: 'loadSubScript("head_other.js"); // edited\n',
        [`${DIR}/browser_new.js`]: 'add_task(async function fresh() {});\n',
        [`${DIR}/test_added.html`]: '<p>new</p>\n',
      })
    ).toEqual([]);
    // Others of the directory are inputs for every control, a test of its own beside them or not.
    expect(await owedBy(f, { [`${DIR}/browser_unnamed.js`]: '// edited again\n' })).toEqual({});
  });

  it('counts a test the control names, in its own text or a manifest of the directory', async () => {
    const f = await besideFixture();
    // The test of the first control loads these two; no one else does.
    const loaded = `${DIR}/browser_loaded.js`;
    const page = `${DIR}/data/test_sub.html`;
    expect(await owedBy(f, { [loaded]: '// edited\n' })).toEqual({ manifest: [loaded] });
    await proveAgain(f);
    expect(await owedBy(f, { [page]: '<p>edited</p>\n' })).toEqual({ manifest: [page] });
    await proveAgain(f);
    // A manifest names one as a file it installs, for every test it lists.
    const listed = `${DIR}/browser_listed.js`;
    expect(await owedBy(f, { [listed]: '// edited\n' })).toEqual(both(listed));
    await proveAgain(f);
    // Taking the name out of the manifest changes the manifest, which counts whole.
    const unlisted = TOML.replace(', "browser_listed.js"', '');
    expect(await owedBy(f, { [`${DIR}/browser.toml`]: unlisted })).toEqual(
      both(`${DIR}/browser.toml`)
    );
  });

  it('counts every other test when the test of the control cannot be read as text, or is not in the repository', async () => {
    const binary = {
      id: 'binary',
      diff: 'controls/manifest.diff',
      test: 'browser/test/browser_binary.js',
      assertions: ['the binary test loads'],
    };
    const upstream = {
      id: 'upstream',
      diff: 'controls/beside.diff',
      test: 'browser/test/browser_upstream.js',
      assertions: ['the upstream test loads'],
    };
    const f = await besideFixture(
      { [`${DIR}/browser_binary.js`]: Buffer.from([0x62, 0x00, 0x01, 0xff]) },
      [binary, upstream]
    );
    const changed = `${DIR}/browser_unnamed.js`;
    expect(await owedBy(f, { [changed]: '// edited\n' })).toEqual({
      binary: [changed],
      upstream: [changed],
    });
  });

  it('counts the test manifests above the directory, and the moz.build files of it and of what is above', async () => {
    const f = await besideFixture();
    const above = 'src/browser/browser.toml';
    // A manifest that lists the test as `test/browser_beside.js`, or includes the manifest of the directory.
    expect(await owedBy(f, { [above]: '["include:test/browser.toml"]\n' })).toEqual(both(above));
    await proveAgain(f);
    for (const file of [`${DIR}/moz.build`, 'src/browser/moz.build', 'src/moz.build']) {
      expect(await owedBy(f, { [file]: 'BROWSER_CHROME_MANIFESTS += ["browser.toml"]\n' })).toEqual(
        both(file)
      );
      await proveAgain(f);
    }
    // Not what has no way to reach the test: a file that is no manifest of an ancestor, a manifest below the
    // directory of a test beside it that is not its own, or a manifest above the source root.
    expect(
      await after(f, {
        'src/browser/data.toml': 'a = 1\n',
        'src/browser/test/data/ignored.js': '// edited\n',
        'moz.build': '# the top of the repository\n',
        'browser.toml': '["x.js"]\n',
      })
    ).toMatchObject([
      { id: 'manifest', inputs: [{ path: 'src/browser/test/data/ignored.js' }] },
      { id: 'beside', inputs: [{ path: 'src/browser/test/data/ignored.js' }] },
    ]);
  });

  it('counts the files a manifest of the directory installs from outside it', async () => {
    const outside = [
      'support-files = ["head.js", "../shared/file_fixture.html", "../globbed/*.html", "/browser/rooted/file_r.js"]',
      'tail = "../tail_x.js"',
    ].join('\n');
    const f = await besideFixture({
      [`${DIR}/browser.toml`]: TOML.replace(
        '["browser_beside.js"]',
        `${outside}\n\n["browser_beside.js"]`
      ).replace(
        'support-files = ["head.js", "file_page.html", "browser_listed.js"]\n',
        'support-files = ["head.js"]\n'
      ),
      'src/browser/shared/file_fixture.html': '<p>a fixture</p>\n',
      'src/browser/shared/file_other.html': '<p>not installed</p>\n',
      'src/browser/globbed/sub/data.txt': 'data\n',
      'src/browser/rooted/file_r.js': '// rooted\n',
      'src/browser/tail_x.js': '// tail\n',
    });
    const edited = (path: string): Record<string, string> => ({ [path]: '// edited\n' });
    // A path, a glob (everything below its fixed directory), a path from the engine's top, a tail.
    for (const path of [
      'src/browser/shared/file_fixture.html',
      'src/browser/globbed/sub/data.txt',
      'src/browser/globbed/new.html',
      'src/browser/rooted/file_r.js',
      'src/browser/tail_x.js',
    ]) {
      expect(await owedBy(f, edited(path))).toEqual(both(path));
      await proveAgain(f);
    }
    // What no manifest names stands.
    expect(await owedBy(f, edited('src/browser/shared/file_other.html'))).toEqual({});
  });

  it('counts the whole source root where an installed path climbs out of the engine', async () => {
    const f = await besideFixture({
      [`${DIR}/browser.toml`]: `${TOML}support-files = ["../../../../../x.js"]\n`,
    });
    expect(await owedBy(f, { 'src/anywhere/file.txt': 'x\n' })).toEqual(
      both('src/anywhere/file.txt')
    );
    // Not beyond the source root.
    await proveAgain(f);
    expect(await owedBy(f, { 'docs/guide.txt': 'more\n' })).toEqual({});
  });

  it('counts the whole source root where the value of an installed path was not read', async () => {
    const f = await besideFixture({
      [`${DIR}/browser.toml`]: `${TOML}head = [\n  "head.js",\n`,
    });
    expect(await owedBy(f, { 'src/anywhere/file.txt': 'x\n' })).toEqual(
      both('src/anywhere/file.txt')
    );
  });

  it('reads the test of a control as the planner does, and counts what each form can select from', async () => {
    const control = (id: string, test: string): typeof CONTROL => ({
      id,
      diff: 'controls/manifest.diff',
      test,
      assertions: [`${id} holds`],
    });
    const spelled = control('spelled', 'browser/./test/browser_manifest.js');
    const engineSpelled = control('prefixed', 'engine/browser//test/browser_beside.js');
    const glob = control('glob', 'browser/test/browser_*.js');
    const directory = control('directory', 'browser/test/');
    const manifest = control('manifest-form', 'browser/test/browser.toml');
    const cases = control('cases', 'browser/test/test_cases.js/');
    const controls = [spelled, engineSpelled, glob, directory, manifest, cases];
    const f = await besideFixture(
      {
        [`${DIR}/test_cases.js/test_inner.js`]: '// a test inside a directory named like one\n',
        [`${DIR}/test_cases.js/head_inner.js`]: '// a helper inside it\n',
      },
      controls
    );
    const sibling = `${DIR}/browser_unnamed.js`;
    // A sibling test: only what selects tests from the directory has it as an input.
    // The test that is a directory named like one is on neither tree as a file: nothing says what it reads.
    expect(await owedBy(f, { [sibling]: '// edited\n' })).toEqual({
      cases: [sibling],
      glob: [sibling],
      directory: [sibling],
      'manifest-form': [sibling],
    });
    await proveAgain(f, controls);
    // A file of the directory that is no test: every form.
    const helper = `${DIR}/head_lonely.js`;
    expect(Object.keys(await owedBy(f, { [helper]: '// edited\n' }))).toEqual(
      controls.map((entry) => entry.id)
    );
    await proveAgain(f, controls);
    // Beneath a name that looks like a test: the test that is no file says nothing of what it reads, so a test inside counts too.
    for (const inner of ['test_inner.js', 'head_inner.js']) {
      const path = `${DIR}/test_cases.js/${inner}`;
      expect(Object.keys(await owedBy(f, { [path]: '// edited\n' }))).toContain('cases');
      await proveAgain(f, controls);
    }
    // A change outside every directory these forms select from leaves them standing.
    expect(await owedBy(f, { 'src/browser/other.js': '// edited\n' })).toEqual({});
  });

  it('counts everything below the fixed prefix of a glob, and every tree a directory spans', async () => {
    const wide = {
      id: 'wide',
      diff: 'controls/manifest.diff',
      test: 'browser/**/browser_*.js',
      assertions: ['wide holds'],
    };
    const f = await besideFixture({}, [wide]);
    expect(await owedBy(f, { 'src/browser/other.js': '// edited\n' })).toEqual({
      wide: ['src/browser/other.js'],
    });
  });

  it('owes a control whose test is not an engine path', async () => {
    const lost = {
      id: 'lost',
      diff: 'controls/manifest.diff',
      test: '.',
      assertions: ['lost holds'],
    };
    const f = await besideFixture({}, [lost]);
    expect(await after(f, { 'docs/guide.txt': 'more\n' })).toEqual([
      {
        id: 'lost',
        reason: 'tree-changed',
        detail: 'its test is not an engine path, so its inputs are unknown',
      },
    ]);
  });

  it('counts everything under the source root when a directory cannot be read', async () => {
    // A directory with a line break in its name cannot be named to git's blob reader.
    const place = 'src/browser/odd\nname';
    const odd = {
      id: 'odd',
      diff: 'controls/odd.diff',
      test: 'browser/odd\nname/browser_odd.js',
      assertions: ['the odd test loads'],
    };
    const made = await createSourceFixture(dir(), {
      config: { gate: { documents: ['docs/**'], controls: [odd] } },
    });
    await made.write({
      'controls/odd.diff': diffOf('src/browser/manifest.txt', 'first', 'FIRST'),
      'src/browser/manifest.txt': 'first\n',
      [`${place}/browser.toml`]: '["browser_odd.js"]\n',
      [`${place}/browser_odd.js`]: 'add_task(async function odd() {});\n',
    });
    await made.commit('a control in an odd directory');
    await ran(await made.load(), odd);
    expect(await owedIds(made)).toEqual([]);
    const path = `${place}/browser.toml`;
    expect(
      await after(made, { [path]: '["browser_odd.js"]\n\n["browser_new.js"]\n' })
    ).toMatchObject([{ id: 'odd', inputs: [{ path }], inputCount: 1 }]);
    await ran(await made.load(), odd);
    // A test beside the odd one, which a readable directory would leave out.
    expect(
      await after(made, { [`${place}/browser_new.js`]: 'add_task(async function fresh() {});\n' })
    ).toMatchObject([{ id: 'odd', inputs: [{ path: `${place}/browser_new.js` }] }]);
  });

  it('judges a proof record that names no inputs under the same rule, and takes none of another FireForge', async () => {
    const made = await createSourceFixture(dir(), {
      config: { gate: { documents: ['docs/**'], controls: [CONTROL, BESIDE] } },
    });
    await made.write({ ...DIFFS, 'src/browser/manifest.txt': 'first\nsecond\n', ...FILES });
    await made.commit('two controls beside each other');
    const caughtOn = await head(made.root);
    const tool = await cliVersion();
    const pin = controlPin(await made.load());
    // The checkout's record and the shared ref, as text: one run that caught each control.
    const record = join(made.root, '.fireforge/gate/controls.json');
    const writeRecords = async (version: string): Promise<void> => {
      await mkdir(dirname(record), { recursive: true });
      await writeFile(
        record,
        JSON.stringify({
          version: 1,
          runs: [
            {
              at: '2026-01-02T03:04:05.000Z',
              source: 'gate',
              id: 'manifest',
              diff: {
                path: CONTROL.diff,
                hash: hash(Buffer.from(DIFFS['controls/manifest.diff'])),
              },
              tests: [CONTROL.test],
              expect: CONTROL.assertions,
              against: { commit: caughtOn.commit, tree: caughtOn.tree, engine: 'engine-tree' },
              outcome: 'caught',
              red: [],
              unexpected: [],
              plain: true,
              tool: version,
              pin,
            },
          ],
        })
      );
      const shared = JSON.stringify({
        version: 1,
        proofs: {
          beside: [
            {
              diff: hash(Buffer.from(DIFFS['controls/beside.diff'])),
              test: BESIDE.test,
              assertions: BESIDE.assertions,
              headed: false,
              tree: caughtOn.tree,
              commit: caughtOn.commit,
              tool: version,
              pin,
              at: '2026-01-02T03:04:05.000Z',
            },
          ],
        },
      });
      const [blob = ''] = await writeBlobs(made.root, [Buffer.from(shared)]);
      await git(made.root, ['update-ref', CONTROLS_REF, blob]);
    };
    await writeRecords(tool);
    expect(await owedIds(made)).toEqual([]);

    // A test nobody names stands, as it does for records that name inputs.
    expect(await after(made, { [`${DIR}/browser_unnamed.js`]: '// another test\n' })).toEqual([]);
    expect(await controlStandings(await made.load(), await head(made.root))).toMatchObject([
      { id: 'manifest', proof: { tree: caughtOn.tree, source: 'local' } },
      { id: 'beside', proof: { tree: caughtOn.tree, source: 'shared' } },
    ]);
    // What counts is owed from the same records.
    expect(await after(made, { [`${DIR}/head.js`]: '// edited\n' })).toMatchObject([
      { id: 'manifest', inputs: [{ path: `${DIR}/head.js` }] },
      { id: 'beside', inputs: [{ path: `${DIR}/head.js` }] },
    ]);

    // The same records stamped by another FireForge: on a tree they were made on and on a later one, neither stands.
    await writeRecords('0.0.1');
    expect(await owedControls(await made.load(), await head(made.root))).toMatchObject([
      { id: 'manifest', reason: 'changed', detail: 'FireForge changed since it was last caught' },
      { id: 'beside', reason: 'changed', detail: 'FireForge changed since it was last caught' },
    ]);
    const stamped = await controlStandings(await made.load(), await head(made.root));
    expect(stamped.map((standing) => standing.proof)).toEqual([undefined, undefined]);
    // Another build of the same version is another FireForge too.
    expect(tool).not.toBe(await packageVersion());
    await writeRecords(await packageVersion());
    expect(await owedIds(made)).toEqual(['manifest:changed', 'beside:changed']);
    await writeRecords(tool);
    expect(await owedIds(made)).toEqual(['manifest:tree-changed', 'beside:tree-changed']);
  });
});
