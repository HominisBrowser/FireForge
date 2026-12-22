// SPDX-License-Identifier: EUPL-1.2
/**
 * A caught control stands while its own inputs are unchanged, in whichever
 * worktree of the repository asks.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { packageVersion, proofSemanticsVersion } from '../cli/version.js';
import { writeBlobs } from '../git/objects.js';
import { hash } from '../kernel/hash.js';
import { writeJson } from '../kernel/json.js';
import { loadProject, type Project } from '../project/project.js';
import type { ControlOutcome, ControlResult } from '../test/control.js';
import { CONTROLS_REF, readControlProofs } from '../test/controlProofs.js';
import { cleanCheckout, controlPin, recordControlRun } from '../test/controlRecord.js';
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
async function fixture(
  controls: readonly object[] = [CONTROL, CHIP],
  gate: object = {}
): Promise<SourceFixture> {
  const made = await createSourceFixture(dir(), {
    config: { gate: { documents: ['docs/**'], controls, ...gate } },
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

/** The controls owed once `files` are committed, each with its changed inputs. */
async function owedBy(
  f: SourceFixture,
  files: Record<string, string | Buffer>
): Promise<Record<string, string[]>> {
  await f.write(files);
  await f.commit(Object.keys(files).join(', '));
  return Object.fromEntries(
    (await owedControls(await f.load(), await head(f.root))).map((entry) => [
      entry.id,
      (entry.inputs ?? []).map((input) => input.path),
    ])
  );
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

  it('defers a control owed only for what it shares, and none whose own diff, test or patched file changed', async () => {
    const f = await fixture();
    const deferred = async (): Promise<string[]> =>
      (await owedControls(await f.load(), await head(f.root))).map(
        (entry) => `${entry.id}:${entry.reason}${entry.deferred === true ? ':deferred' : ''}`
      );
    // Never caught: there is no proof the change could leave untouched.
    expect(await deferred()).toEqual(['manifest:never-run', 'chip:never-run']);
    await ran(await f.load(), CONTROL);
    await ran(await f.load(), CHIP);
    const change = async (files: Record<string, string>): Promise<string[]> => {
      await f.write(files);
      await f.commit(Object.keys(files).join(', '));
      return deferred();
    };
    const headOnly = await change({ 'src/browser/test/head.js': '// head, edited\n' });
    expect(headOnly).toEqual(['manifest:tree-changed:deferred']);
    // A deep run that does not catch it leaves it owed, and still not to a landing.
    await ran(await f.load(), CONTROL, 'missed');
    expect(await deferred()).toEqual(['manifest:missed:deferred']);
    // Once its own test changes as well, the change affects it directly, the miss included.
    const own = await change({ 'src/browser/test/browser_manifest.js': '// test, edited\n' });
    expect(own).toEqual(['manifest:missed']);
    await ran(await f.load(), CONTROL);
    expect(await change({ 'src/browser/manifest.txt': 'first\nsecond\nthird\n' })).toEqual([
      'manifest:tree-changed',
    ]);
    await ran(await f.load(), CONTROL);
    // The file of a component a diff patches is as direct as one under the source root.
    expect(await change({ 'components/custom/moz-chip/moz-chip.css': 'a\nmore\n' })).toEqual([
      'chip:tree-changed',
    ]);
    await ran(await f.load(), CHIP);
    expect(await change({ 'components/custom/moz-chip/moz-chip.mjs': '// new\n' })).toEqual([
      'chip:tree-changed:deferred',
    ]);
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
        deferred: true,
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

  it('counts the patched component, what it includes and the components it names, not every component', async () => {
    const badge = (name: string): object => ({
      description: name,
      targetPath: `toolkit/content/widgets/${name}`,
      register: true,
      localized: false,
    });
    const furnace = JSON.parse(FURNACE) as { custom: Record<string, object> };
    const twoComponents = JSON.stringify({
      ...furnace,
      custom: {
        ...furnace.custom,
        'moz-badge': badge('moz-badge'),
        'moz-label': badge('moz-label'),
      },
    });
    const f = await fixture();
    await f.write({
      'furnace.json': twoComponents,
      'components/custom/moz-chip/moz-chip.mjs': 'html`<moz-badge></moz-badge>`;\n',
      'components/custom/moz-chip/moz-chip.css': 'a\n/* @fireforge-include base.css */\n',
      'components/shared/base.css': '/* @fireforge-include deeper.css */\n',
      'components/shared/deeper.css': 'p {}\n',
      'components/shared/unused.css': 'q {}\n',
      'components/custom/moz-badge/moz-badge.css': 'b {}\n',
      'components/custom/moz-label/moz-label.css': 'l {}\n',
    });
    await f.commit('three components');
    await ran(await f.load(), CONTROL);
    await ran(await f.load(), CHIP);
    // Another component that nothing of the chip names, and a fragment it does not include.
    expect(
      await owedBy(f, {
        'components/custom/moz-label/moz-label.css': 'l { color: red }\n',
        'components/shared/unused.css': 'q { color: red }\n',
      })
    ).toEqual({});
    // The component the chip names, a fragment it includes and one that fragment includes.
    for (const path of [
      'components/custom/moz-badge/moz-badge.css',
      'components/shared/base.css',
      'components/shared/deeper.css',
    ]) {
      const kept = path.endsWith('base.css') ? '/* @fireforge-include deeper.css */\n' : '';
      expect(await owedBy(f, { [path]: `${kept}/* edited */\n` })).toEqual({ chip: [path] });
      await ran(await f.load(), CHIP);
    }
    // Once the chip names the label, the label counts too.
    const mjs = 'components/custom/moz-chip/moz-chip.mjs';
    expect(
      await owedBy(f, { [mjs]: 'html`<moz-badge></moz-badge><moz-label></moz-label>`;\n' })
    ).toEqual({ chip: [mjs] });
    await ran(await f.load(), CHIP);
    expect(await owedBy(f, { 'components/custom/moz-label/moz-label.css': 'l {}\n' })).toEqual({
      chip: ['components/custom/moz-label/moz-label.css'],
    });
  });

  it('counts a furnace.json change only where it can reach the patched component', async () => {
    const entry = (name: string, extra: object = {}): object => ({
      description: name,
      targetPath: `toolkit/content/widgets/${name}`,
      register: true,
      localized: false,
      ...extra,
    });
    const base = JSON.parse(FURNACE) as Record<string, unknown> & {
      custom: Record<string, object>;
    };
    const furnace = (
      custom: Record<string, object> = {},
      top: Record<string, unknown> = {}
    ): string =>
      JSON.stringify({
        ...base,
        ...top,
        custom: {
          ...base.custom,
          'moz-badge': entry('moz-badge'),
          'moz-label': entry('moz-label'),
          ...custom,
        },
      });
    const f = await fixture();
    await f.write({
      'furnace.json': furnace(),
      'components/custom/moz-chip/moz-chip.mjs': 'html`<moz-badge></moz-badge>`;\n',
      'components/custom/moz-badge/moz-badge.css': 'b {}\n',
      'components/custom/moz-label/moz-label.css': 'l {}\n',
    });
    await f.commit('three components');
    await ran(await f.load(), CONTROL);
    await ran(await f.load(), CHIP);
    // A key no deployment reads, and the entry of a component the chip does not reach: nothing is owed.
    expect(
      await owedBy(f, {
        'furnace.json': furnace(
          { 'moz-label': entry('moz-label', { description: 'a label', register: false }) },
          { runtimeVariables: ['--moz-chip-width'], validationExceptions: [] }
        ),
      })
    ).toEqual({});
    // The entry of a component the chip names, of the chip itself, one that now deploys where one it names does,
    // and a key a deployment reads: each owes the chip.
    for (const [custom, top] of [
      [{ 'moz-badge': entry('moz-badge', { localized: true }) }, {}],
      [{ 'moz-chip': { ...(base.custom['moz-chip'] ?? {}), register: false } }, {}],
      [
        { 'moz-label': entry('moz-label', { targetPath: 'toolkit/content/widgets/moz-badge' }) },
        {},
      ],
      [{}, { ftlBasePath: 'toolkit/locales/en-US/toolkit/other' }],
    ] as [Record<string, object>, Record<string, unknown>][]) {
      // Each from the three components as committed, proven.
      await owedBy(f, { 'furnace.json': furnace() });
      await ran(await f.load(), CHIP);
      expect(await owedBy(f, { 'furnace.json': furnace(custom, top) })).toEqual({
        chip: ['furnace.json'],
      });
    }
  });

  it('tracks only directly patched components and their shared fragments when controlComponentReach is direct', async () => {
    const f = await fixture();
    const raw = JSON.parse(await readFile(join(f.root, 'fireforge.json'), 'utf8')) as {
      gate: Record<string, unknown>;
    };
    const base = JSON.parse(FURNACE) as Record<string, unknown> & {
      custom: Record<string, object>;
    };
    await f.write({
      'fireforge.json': JSON.stringify({
        ...raw,
        gate: { ...raw.gate, controlComponentReach: 'direct' },
      }),
      'furnace.json': JSON.stringify({
        ...base,
        custom: {
          ...base.custom,
          'moz-badge': {
            description: 'badge',
            targetPath: 'toolkit/content/widgets/moz-badge',
            register: true,
            localized: false,
          },
        },
      }),
      'components/shared/base.css': '/* base */\n',
      'components/custom/moz-chip/moz-chip.mjs': 'html`<moz-badge></moz-badge>`;\n',
      'components/custom/moz-chip/moz-chip.css': 'a\n/* @fireforge-include base.css */\n',
      'components/custom/moz-badge/moz-badge.css': 'b {}\n',
    });
    await f.commit('direct component reach');
    await ran(await f.load(), CONTROL);
    await ran(await f.load(), CHIP);
    // Changing a transitively named widget (moz-badge) does not owe chip under direct reach.
    expect(
      await owedBy(f, { 'components/custom/moz-badge/moz-badge.css': 'b { color: red; }\n' })
    ).toEqual({});
    // Changing chip's own directly included shared fragment still owes chip.
    expect(await owedBy(f, { 'components/shared/base.css': '/* edited */\n' })).toEqual({
      chip: ['components/shared/base.css'],
    });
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
        deferred: true,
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

  it('defers no control an acceptance names as evidence, unless it is a deep one', async () => {
    const f = await fixture([CONTROL, { ...CONTROL, id: 'nightly', deep: true }], {
      acceptance: [
        { id: 'look', reason: 'Look at it', evidence: ['control:manifest', 'control:nightly'] },
      ],
    });
    await ran(await f.load(), CONTROL);
    await ran(await f.load(), { ...CONTROL, id: 'nightly' });
    await f.write({ 'src/browser/test/head.js': '// head, edited\n' });
    await f.commit('a support file of the test');
    const owed = await owedControls(await f.load(), await head(f.root));
    expect(owed.map(({ id, deferred }) => [id, deferred])).toEqual([
      ['manifest', undefined],
      ['nightly', true],
    ]);
  });

  it('lets a newer run here that was not caught outweigh an older proof', async () => {
    const f = await fixture();
    await ran(await f.load(), CONTROL);
    await ran(await f.load(), CHIP);
    await ran(await f.load(), CONTROL, 'missed');
    expect(await owedIds(f)).toEqual(['manifest:missed']);
    // Without a committed tree to compare with, nothing says the miss is not of the change at hand.
    const [uncommitted] = await owedControls(await f.load(), undefined);
    expect(uncommitted).toMatchObject({ id: 'manifest', reason: 'missed' });
    expect(uncommitted).not.toHaveProperty('deferred');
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

  const proveAgain = async (f: SourceFixture, controls = [CONTROL, BESIDE]): Promise<void> => {
    for (const control of controls) await ran(await f.load(), control);
    expect(await owedIds(f)).toEqual([]);
  };

  const both = (path: string): Record<string, string[]> => ({
    manifest: [path],
    beside: [path],
  });

  it('counts the part of a manifest of the directory that applies to the test', async () => {
    const f = await besideFixture();
    const path = `${DIR}/browser.toml`;
    // Another test added to the manifest, another test given keys, a comment: no control's part changed.
    for (const edit of [
      `${TOML}\n["browser_new.js"]\nskip-if = ["debug"]\n`,
      TOML.replace('tags = "slow"', 'tags = "fast"\nrun-if = ["opt"]'),
      TOML.replace('[DEFAULT]', '# the defaults\n[DEFAULT]'),
    ]) {
      expect(await owedBy(f, { [path]: edit })).toEqual({});
    }
    // The test's own table, and its removal from the manifest: that control only.
    expect(
      await owedBy(f, {
        [path]: TOML.replace('["browser_manifest.js"]', '["browser_manifest.js"]\ntags = "x"'),
      })
    ).toEqual({ manifest: [path] });
    await proveAgain(f);
    expect(await owedBy(f, { [path]: TOML.replace('["browser_beside.js"]\n', '') })).toEqual({
      beside: [path],
    });
    await proveAgain(f);
    // The defaults, an include, the keys before the first table, and a manifest that does not read: every control.
    for (const edit of [
      TOML.replace('[DEFAULT]', '[DEFAULT]\nprefs = ["a=1"]'),
      `${TOML}\n["include:more.toml"]\n`,
      `subsuite = "a11y"\n${TOML}`,
      `${TOML}skip-if = [\n  "debug",\n`,
      `${TOML}this line is no key\n`,
    ]) {
      expect(await owedBy(f, { [path]: edit })).toEqual(both(path));
      await proveAgain(f);
    }
    expect(await owedBy(f, { [path]: TOML })).toEqual(both(path));
  });

  it('counts what the test loads, and not the other files of its directory', async () => {
    const loading: Record<string, string> = {
      [`${DIR}/browser.toml`]: TOML.replace(
        '["browser_beside.js"]',
        '["browser_beside.js"]\nhead = "head_beside.js"'
      ),
      [`${DIR}/browser_beside.js`]:
        'add_task(async function beside() { Services.scriptloader.loadSubScript(getRootDirectory(gTestPath) + "head_chained.js", this); });\n',
      [`${DIR}/head_beside.js`]:
        'Services.scriptloader.loadSubScript("chrome://mochitests/content/browser/browser/shared/head_far.js", this);\n',
      [`${DIR}/head_chained.js`]: 'const DATA = "file_data.json";\n',
      [`${DIR}/file_data.json`]: '{}\n',
      'src/browser/shared/head_far.js': 'loadSubScript(`${dir}head_farther.js`);\n',
      [`${DIR}/head_farther.js`]: '// loaded through a head outside the directory\n',
    };
    const f = await besideFixture(loading);
    // The head of the directory: every test of it loads that.
    expect(await owedBy(f, { [`${DIR}/head.js`]: '// edited\n' })).toEqual(both(`${DIR}/head.js`));
    await proveAgain(f);
    // A head its table names, what that loads by its harness address, and on through that one, a script the
    // test loads by a name it ends with, and a file one of them names: each edited with what it loads kept.
    let round = 0;
    for (const path of [
      `${DIR}/head_beside.js`,
      'src/browser/shared/head_far.js',
      `${DIR}/head_farther.js`,
      `${DIR}/head_chained.js`,
      `${DIR}/file_data.json`,
    ]) {
      round++;
      const edited = `${loading[path] ?? ''}// edited ${round}\n`;
      expect(await owedBy(f, { [path]: edited })).toEqual({ beside: [path] });
      await proveAgain(f);
    }
    // A head nothing loads, a helper only another test loads, a file of a subdirectory no one reaches.
    expect(
      await after(f, {
        [`${DIR}/head_lonely.js`]: '// edited\n',
        [`${DIR}/head_other.js`]: '// edited\n',
        [`${DIR}/data/unread.txt`]: 'new\n',
      })
    ).toEqual([]);
  });

  it("places a name loaded from the running test's directory among the support files installed beside it", async () => {
    // A shared head loads its companions from the running test's directory; the manifest installs them there
    // from the shared directory, under their own names.
    const shared = 'src/browser/shared';
    const loading: Record<string, string> = {
      [`${DIR}/browser.toml`]: TOML.replace(
        'support-files = ["head.js", "file_page.html", "browser_listed.js"]',
        'support-files = ["head.js", "file_page.html", "browser_listed.js", "../shared/head_input.js", "!/browser/shared/head_shared.js"]'
      ).replace(
        '["browser_other.js"]',
        '["browser_other.js"]\nsupport-files = ["../shared/head_paint.js"]'
      ),
      [`${DIR}/head.js`]:
        'Services.scriptloader.loadSubScript("chrome://mochitests/content/browser/browser/shared/head_shared.js", this);\n',
      [`${shared}/head_shared.js`]:
        'Services.scriptloader.loadSubScript(getRootDirectory(gTestPath) + "head_input.js", this);\n',
      [`${shared}/head_input.js`]: '// what the shared head loads beside the running test\n',
      [`${shared}/head_paint.js`]: "// installed beside the tests by another test's table\n",
    };
    const f = await besideFixture(loading, [BESIDE]);
    const input = `${shared}/head_input.js`;
    expect(await owedBy(f, { [input]: `${loading[input] ?? ''}// edited\n` })).toEqual({
      beside: [input],
    });
    await proveAgain(f, [BESIDE]);
    // What the test does not load: a head of the directory nothing loads, a file installed it does not read.
    expect(
      await after(f, {
        [`${DIR}/head_lonely.js`]: '// edited\n',
        [`${shared}/head_paint.js`]: '// edited\n',
      })
    ).toEqual([]);
    // A name installed by no manifest and held by no file of the directory still cannot be placed.
    const missing = await besideFixture(
      {
        ...loading,
        [`${shared}/head_shared.js`]:
          'Services.scriptloader.loadSubScript(getRootDirectory(gTestPath) + "head_gone.js", this);\n',
      },
      [BESIDE]
    );
    const lonely = `${DIR}/head_lonely.js`;
    expect(await owedBy(missing, { [lonely]: '// edited\n' })).toEqual({ beside: [lonely] });
  });

  it('follows a load whose address a top-level constant of a loaded script holds', async () => {
    // The head names where a harness lies once, and the harness loads its parts by the same constant.
    const harness = 'src/browser/harness';
    const files: Record<string, string> = {
      [`${DIR}/head.js`]: [
        'const HARNESS = "chrome://mochitests/content/browser/browser/harness/";',
        'Services.scriptloader.loadSubScript(HARNESS + "head_capture.js", this);',
        '',
      ].join('\n'),
      [`${harness}/head_capture.js`]:
        'Services.scriptloader.loadSubScript(HARNESS + "head_capture_more.js", this);\n',
      [`${harness}/head_capture_more.js`]: '// a part of the harness\n',
      [`${harness}/head_unloaded.js`]: '// what the harness does not load\n',
    };
    const f = await besideFixture(files);
    const more = `${harness}/head_capture_more.js`;
    expect(await owedBy(f, { [more]: '// edited\n' })).toEqual(both(more));
    await proveAgain(f);
    expect(
      await after(f, {
        [`${DIR}/head_lonely.js`]: '// edited\n',
        [`${harness}/head_unloaded.js`]: '// edited\n',
      })
    ).toEqual([]);
    // A harness that binds the name itself, here as a parameter, cannot be followed.
    const shadowed = await besideFixture(
      {
        ...files,
        [`${harness}/head_capture.js`]:
          'function load(HARNESS) { loadSubScript(HARNESS + "head_capture_more.js", this); }\n',
      },
      [BESIDE]
    );
    const lonely = `${DIR}/head_lonely.js`;
    expect(await owedBy(shadowed, { [lonely]: '// edited\n' })).toEqual({ beside: [lonely] });
  });

  it('follows a load in a spawned function by the string the spawn passes it', async () => {
    const harness = 'src/browser/harness';
    const files: Record<string, string> = {
      [`${DIR}/head.js`]: [
        'const FACTS = "chrome://mochitests/content/browser/browser/harness/head_facts.js";',
        'async function facts(browser) {',
        '  return SpecialPowers.spawn(browser, [FACTS], async (url) => {',
        '    Services.scriptloader.loadSubScript(url, {});',
        '  });',
        '}',
        '',
      ].join('\n'),
      [`${harness}/head_facts.js`]: '// loaded in the content process\n',
    };
    const f = await besideFixture(files);
    const facts = `${harness}/head_facts.js`;
    expect(await owedBy(f, { [facts]: '// edited\n' })).toEqual(both(facts));
    await proveAgain(f);
    expect(await after(f, { [`${DIR}/head_lonely.js`]: '// edited\n' })).toEqual([]);
  });

  it('counts the whole directory when what the test loads cannot be placed', async () => {
    const lonely = `${DIR}/head_lonely.js`;
    const cases: Record<string, string>[] = [
      // A name assembled at run time.
      { [`${DIR}/browser_beside.js`]: 'loadSubScript(HELPERS[0]);\n' },
      { [`${DIR}/browser_beside.js`]: 'loadSubScript(`${dir}${name}`);\n' },
      // A name that ends in no file of the directory.
      { [`${DIR}/browser_beside.js`]: 'loadSubScript(dir + "head_missing.js");\n' },
      // A test that does not parse.
      { [`${DIR}/browser_beside.js`]: 'add_task(async function ( {\n' },
      // A test no manifest of the directory lists.
      { [`${DIR}/browser.toml`]: TOML.replace('["browser_beside.js"]\n', '') },
    ];
    for (const files of cases) {
      const f = await besideFixture(files, [BESIDE]);
      expect(await owedBy(f, { [lonely]: '// edited\n' })).toEqual({ beside: [lonely] });
    }
  });

  it('owes a control with the input named, and the first three in its detail', async () => {
    const f = await besideFixture();
    const path = `${DIR}/browser.toml`;
    expect(
      await after(f, { [path]: TOML.replace('[DEFAULT]', '[DEFAULT]\nprefs = ["a=1"]') })
    ).toEqual([
      {
        id: 'manifest',
        reason: 'tree-changed',
        detail: `its inputs changed since it was last seen caught: ${path}`,
        inputs: [{ path }],
        inputCount: 1,
        deferred: true,
      },
      {
        id: 'beside',
        reason: 'tree-changed',
        detail: `its inputs changed since it was last seen caught: ${path}`,
        inputs: [{ path }],
        inputCount: 1,
        deferred: true,
      },
    ]);
    await proveAgain(f);
    // In the order git lists them: browser_manifest.js loads browser_loaded.js, data/test_sub.html, and head.js, plus its own diff.
    const heads = [
      'src/browser/manifest.txt',
      `${DIR}/browser_loaded.js`,
      `${DIR}/data/test_sub.html`,
      `${DIR}/head.js`,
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
    // A concrete file in [DEFAULT] support-files counts only for tests that reference it, not unrelated tests in the folder.
    const listed = `${DIR}/browser_listed.js`;
    expect(await owedBy(f, { [listed]: '// edited\n' })).toEqual({});
    // A test that names the [DEFAULT] support-file (e.g. a shared .sjs or helper) IS owed when it changes, while siblings stay standing.
    await f.write({
      [`${DIR}/browser_manifest.js`]:
        'add_task(async function manifest() { loadSubScript(`${dir}browser_loaded.js`); loadSubScript("data/test_sub.html"); const u = "file_page.html"; });\n',
    });
    await f.commit('reference file_page.html in manifest test');
    await proveAgain(f);
    expect(await owedBy(f, { [`${DIR}/file_page.html`]: '<p>updated</p>\n' })).toEqual({
      manifest: [`${DIR}/file_page.html`],
    });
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
    // Not what has no way to reach the test: a file that is no manifest of an ancestor, a file of a
    // subdirectory the test does not reach, or a manifest above the source root.
    expect(
      await after(f, {
        'src/browser/data.toml': 'a = 1\n',
        'src/browser/test/data/ignored.js': '// edited\n',
        'moz.build': '# the top of the repository\n',
        'browser.toml': '["x.js"]\n',
      })
    ).toEqual([]);
  });

  it('counts a moz.build change only where it can reach the test or the patched module', async () => {
    const here = `${DIR}/moz.build`;
    const above = 'src/browser/moz.build';
    const build: Record<string, string> = {
      [here]: 'BROWSER_CHROME_MANIFESTS += ["browser.toml"]\n',
      [above]: [
        'DIRS += ["test"]',
        'EXTRA_JS_MODULES += [',
        '    "Thing.sys.mjs",',
        ']',
        'BROWSER_CHROME_MANIFESTS += ["other/browser.toml"]',
        '',
      ].join('\n'),
      'controls/beside.diff': diffOf('src/browser/Thing.sys.mjs', 'a', 'b'),
      'src/browser/Thing.sys.mjs': 'a\n',
    };
    const f = await besideFixture(build);
    const withModule = (name: string): string =>
      (build[above] ?? '').replace('    "Thing.sys.mjs",', `    "${name}",\n    "Thing.sys.mjs",`);
    // A module another file is, and a manifest of another directory: neither reaches either test.
    expect(
      await after(f, {
        [above]: withModule('Other.sys.mjs').replace('other/browser.toml', 'else/browser.toml'),
        [here]: `${build[here] ?? ''}EXTRA_JS_MODULES += ["Here.sys.mjs"]\n`,
      })
    ).toEqual([]);
    // The manifest of the tests' own directory listed again: both. The module the diff patches: its control.
    expect(
      await owedBy(f, { [here]: 'BROWSER_CHROME_MANIFESTS += ["browser.toml", "more.toml"]\n' })
    ).toEqual(both(here));
    await proveAgain(f);
    expect(
      await owedBy(f, { [above]: withModule('Other.sys.mjs').replace('"Thing.sys.mjs",', '') })
    ).toEqual({ beside: [above] });
    await proveAgain(f);
    // A statement that is no such list, and a list moved into a block: both, whatever they name.
    expect(
      await owedBy(f, { [above]: withModule('Other.sys.mjs').replace('["test"]', '["test", "x"]') })
    ).toEqual(both(above));
    await proveAgain(f);
    expect(
      await owedBy(f, {
        [here]: 'if CONFIG["OS"] == "mac":\n    BROWSER_CHROME_MANIFESTS += ["browser.toml"]\n',
      })
    ).toEqual(both(here));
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
    // A glob (everything below its fixed directory), a rooted path from the engine's top, and a tail apply to every test.
    for (const path of [
      'src/browser/globbed/sub/data.txt',
      'src/browser/globbed/new.html',
      'src/browser/rooted/file_r.js',
      'src/browser/tail_x.js',
    ]) {
      expect(await owedBy(f, edited(path))).toEqual(both(path));
      await proveAgain(f);
    }
    // A concrete relative [DEFAULT] support-file outside the directory counts only when referenced by a test.
    expect(await owedBy(f, edited('src/browser/shared/file_fixture.html'))).toEqual({});
    // What no manifest names stands.
    expect(await owedBy(f, edited('src/browser/shared/file_other.html'))).toEqual({});
  });

  it('counts the whole source root where an installed path climbs out of the engine', async () => {
    const f = await besideFixture({
      [`${DIR}/browser.toml`]: TOML.replace('[DEFAULT]', '[DEFAULT]\ntail = "../../../../../x.js"'),
    });
    expect(await owedBy(f, { 'src/anywhere/file.txt': 'x\n' })).toEqual(
      both('src/anywhere/file.txt')
    );
    // Not beyond the source root.
    await proveAgain(f);
    expect(await owedBy(f, { 'docs/guide.txt': 'more\n' })).toEqual({});
    // In the table of another test it installs nothing for these two.
    const path = `${DIR}/browser.toml`;
    expect(await owedBy(f, { [path]: `${TOML}support-files = ["../../../../../x.js"]\n` })).toEqual(
      both(path)
    );
    await proveAgain(f);
    expect(await owedBy(f, { 'src/anywhere/file.txt': 'y\n' })).toEqual({});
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
    // A file of the directory that no test loads: every form that selects from the directory, and the test whose
    // file is no file, so nothing says what it loads; not a regular test that does not reach it.
    const helper = `${DIR}/head_lonely.js`;
    expect(Object.keys(await owedBy(f, { [helper]: '// edited\n' }))).toEqual([
      'glob',
      'directory',
      'manifest-form',
      'cases',
    ]);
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

  // A directory with a line break in its name cannot be named to git's blob reader. Windows
  // refuses a line break in any file name, so no such directory can exist there.
  it.skipIf(process.platform === 'win32')(
    'counts everything under the source root when a directory cannot be read',
    async () => {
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
    }
  );

  it('judges a proof record that names no inputs under the same rule, and takes none of another FireForge', async () => {
    const made = await createSourceFixture(dir(), {
      config: { gate: { documents: ['docs/**'], controls: [CONTROL, BESIDE] } },
    });
    await made.write({ ...DIFFS, 'src/browser/manifest.txt': 'first\nsecond\n', ...FILES });
    await made.commit('two controls beside each other');
    const caughtOn = await head(made.root);
    const tool = await proofSemanticsVersion();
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
    // Clean 0.64.x proof tags carry under semantics version 1; dirty 0.64.x tags do not.
    await writeRecords('0.64.0+g6572fd861327');
    if (tool === '1') {
      expect(await owedIds(made)).toEqual(['manifest:tree-changed', 'beside:tree-changed']);
      const carried = await controlStandings(await made.load(), caughtOn);
      expect(carried).toMatchObject([
        { id: 'manifest', proof: { tree: caughtOn.tree, source: 'local' } },
        { id: 'beside', proof: { tree: caughtOn.tree, source: 'shared' } },
      ]);
    }
    await writeRecords('0.64.0+g6572fd861327.dirty.12345678');
    expect(await owedIds(made)).toEqual(['manifest:changed', 'beside:changed']);
    const dirtyStandings = await controlStandings(await made.load(), caughtOn);
    expect(dirtyStandings.map((standing) => standing.proof)).toEqual([undefined, undefined]);

    // Another build of the same version is another FireForge too.
    expect(tool).not.toBe(await packageVersion());
    await writeRecords(await packageVersion());
    expect(await owedIds(made)).toEqual(['manifest:changed', 'beside:changed']);
    await writeRecords(tool);
    expect(await owedIds(made)).toEqual(['manifest:tree-changed', 'beside:tree-changed']);
  });

  it('prefers an ancestor proof input diff over a newer non-ancestor proof so rebased branches preserve inputs for deepControlsOnChange', async () => {
    const made = await createSourceFixture(dir(), {
      config: { gate: { documents: ['docs/**'], controls: [CONTROL] } },
    });
    await made.write({ ...DIFFS, 'src/browser/manifest.txt': 'first\nsecond\n', ...FILES });
    await made.commit('base with control');
    const ancestor = await head(made.root);
    const tool = await proofSemanticsVersion();
    const pin = controlPin(await made.load());
    const diffHash = hash(Buffer.from(DIFFS['controls/manifest.diff']));

    // Create a sibling branch (simulating pre-rebase tip) that will not be an ancestor of HEAD.
    await git(made.root, ['checkout', '-b', 'pre-rebase']);
    await made.write({ 'src/browser/manifest.txt': 'first\npre-rebase\n' });
    await made.commit('pre-rebase');
    const preRebase = await head(made.root);

    // Advance main touching the patched file (simulating rebase onto main).
    await git(made.root, ['checkout', 'main']);
    await made.write({ 'src/browser/manifest.txt': 'first\nrebased\n' });
    await made.commit('rebased onto main');

    const baseProof = {
      diff: diffHash,
      test: CONTROL.test,
      assertions: CONTROL.assertions,
      headed: false,
      tool,
      pin,
    };
    const [blob = ''] = await writeBlobs(made.root, [
      Buffer.from(
        JSON.stringify({
          version: 1,
          proofs: {
            [CONTROL.id]: [
              {
                ...baseProof,
                tree: preRebase.tree,
                commit: preRebase.commit,
                at: '2026-01-02T00:00:00.000Z',
              },
              {
                ...baseProof,
                tree: ancestor.tree,
                commit: ancestor.commit,
                at: '2026-01-01T00:00:00.000Z',
              },
            ],
          },
        })
      ),
    ]);
    await git(made.root, ['update-ref', CONTROLS_REF, blob]);

    const owed = await owedControls(await made.load(), await head(made.root));
    expect(owed).toMatchObject([
      {
        id: CONTROL.id,
        reason: 'tree-changed',
        detail: expect.stringContaining(
          'caught on a commit outside this history; since the last caught ancestor proof'
        ) as string,
        inputs: [{ path: 'src/browser/manifest.txt' }],
      },
    ]);

    // An older proof on a *non-ancestor* commit with a different diff must NOT override the newer non-ancestor refusal.
    const [nonAncBlob = ''] = await writeBlobs(made.root, [
      Buffer.from(
        JSON.stringify({
          version: 1,
          proofs: {
            [CONTROL.id]: [
              {
                ...baseProof,
                tree: preRebase.tree,
                commit: preRebase.commit,
                at: '2026-01-03T00:00:00.000Z',
              },
              {
                ...baseProof,
                diff: '0'.repeat(64),
                tree: preRebase.tree,
                commit: preRebase.commit,
                at: '2026-01-02T00:00:00.000Z',
              },
            ],
          },
        })
      ),
    ]);
    await git(made.root, ['update-ref', CONTROLS_REF, nonAncBlob]);
    const nonAncOwed = await owedControls(await made.load(), await head(made.root));
    expect(nonAncOwed).toMatchObject([
      {
        id: CONTROL.id,
        reason: 'tree-changed',
        detail: expect.stringContaining('not in the history of this one') as string,
      },
    ]);
    expect(nonAncOwed[0]?.inputs).toBeUndefined();

    // An older *ancestor* proof with a different diff DOES supply an informative `changed` refusal.
    const [ancDiffBlob = ''] = await writeBlobs(made.root, [
      Buffer.from(
        JSON.stringify({
          version: 1,
          proofs: {
            [CONTROL.id]: [
              {
                ...baseProof,
                tree: preRebase.tree,
                commit: preRebase.commit,
                at: '2026-01-03T00:00:00.000Z',
              },
              {
                ...baseProof,
                diff: '0'.repeat(64),
                tree: ancestor.tree,
                commit: ancestor.commit,
                at: '2026-01-01T00:00:00.000Z',
              },
            ],
          },
        })
      ),
    ]);
    await git(made.root, ['update-ref', CONTROLS_REF, ancDiffBlob]);
    expect(await owedControls(await made.load(), await head(made.root))).toMatchObject([
      {
        id: CONTROL.id,
        reason: 'changed',
        cause: 'diff',
        detail: expect.stringContaining('since the last caught ancestor proof') as string,
      },
    ]);
  });

  it('matches expectCrash compatibility in shared proofs and normalized test paths in local runs', async () => {
    const crashControl = {
      id: 'crash-one',
      diff: 'controls/manifest.diff',
      test: `${DIR}/browser_one.js`,
      expectCrash: true,
    };
    const made = await createSourceFixture(dir(), {
      config: { gate: { documents: ['docs/**'], controls: [crashControl] } },
    });
    await made.write({ ...DIFFS, 'src/browser/manifest.txt': 'first\nsecond\n', ...FILES });
    await made.commit('base');
    const caughtOn = await head(made.root);
    const tool = await proofSemanticsVersion();
    const pin = controlPin(await made.load());
    const diffHash = hash(Buffer.from(DIFFS['controls/manifest.diff']));

    // Shared proof missing expectCrash must NOT stand for an expectCrash control.
    const [wrongBlob = ''] = await writeBlobs(made.root, [
      Buffer.from(
        JSON.stringify({
          version: 1,
          proofs: {
            'crash-one': [
              {
                diff: diffHash,
                test: crashControl.test,
                assertions: [],
                headed: false,
                tree: caughtOn.tree,
                commit: caughtOn.commit,
                tool,
                pin,
                at: '2026-01-02T00:00:00.000Z',
              },
            ],
          },
        })
      ),
    ]);
    await git(made.root, ['update-ref', CONTROLS_REF, wrongBlob]);
    expect(await owedControls(await made.load(), caughtOn)).toMatchObject([
      { id: 'crash-one', reason: 'changed', cause: 'declaration' },
    ]);

    // Shared proof with expectCrash: true stands.
    const [rightBlob = ''] = await writeBlobs(made.root, [
      Buffer.from(
        JSON.stringify({
          version: 1,
          proofs: {
            'crash-one': [
              {
                diff: diffHash,
                test: crashControl.test,
                assertions: [],
                expectCrash: true,
                headed: false,
                tree: caughtOn.tree,
                commit: caughtOn.commit,
                tool,
                pin,
                at: '2026-01-03T00:00:00.000Z',
              },
            ],
          },
        })
      ),
    ]);
    await git(made.root, ['update-ref', CONTROLS_REF, rightBlob]);
    expect(await owedControls(await made.load(), caughtOn)).toEqual([]);

    // Local run recorded with a leading "./" test path matches the declared control via normalization.
    await git(made.root, ['update-ref', '-d', CONTROLS_REF]);
    await writeJson(join(made.root, '.fireforge', 'gate', 'controls.json'), {
      version: 1,
      runs: [
        {
          at: '2026-01-04T00:00:00.000Z',
          source: 'test',
          id: 'crash-one',
          diff: { path: crashControl.diff, hash: diffHash },
          tests: [`./${crashControl.test}`],
          expect: [],
          expectCrash: true,
          against: { commit: caughtOn.commit, tree: caughtOn.tree },
          outcome: 'caught',
          red: [],
          unexpected: [],
          headed: false,
          plain: true,
          tool,
          pin,
        },
      ],
    });
    expect(await owedControls(await made.load(), caughtOn)).toEqual([]);
  });
});
