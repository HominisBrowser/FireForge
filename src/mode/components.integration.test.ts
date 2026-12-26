// SPDX-License-Identifier: EUPL-1.2
/**
 * Where the files a checkout owns and the files its components deploy meet
 * in one engine: a path that changes hands, the two files components are
 * registered in, and a deployment whose command died right after it.
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Workspace } from '../engine/workspace.js';
import { applyComponents } from '../furnace/deploy.js';
import { captureWorktree } from '../git/capture.js';
import { hostPaths, type SourceProject } from '../project/project.js';
import { override, restore } from '../source/edit.js';
import { makeSourceProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import { SYNTHETIC_FIREFOX_FILES as UPSTREAM } from '../testing/firefox.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { foreignFiles } from './foreign.js';
import { pinnedPristine } from './pristine.js';
import { furnaceWorkspace, withWorkspace } from './workspace.js';

const dir = useTempDir();
useMachSandbox();

const JAR = 'toolkit/content/jar.mn';
const ELEMENTS = 'toolkit/content/customElements.js';
const WIDGETS = 'toolkit/content/widgets';
const CHIP = `${WIDGETS}/moz-chip/moz-chip.mjs`;
const CARD_CSS = `${WIDGETS}/moz-card/moz-card.css`;

const module = (tag: string, note = ''): string =>
  `export default class Chip extends HTMLElement {}\ncustomElements.define("${tag}", Chip);\n${note}`;

/** A `furnace.json` with these custom components, by tag and target directory, and overrides of moz-card.css. */
const furnace = (custom: Record<string, string>, overrides: readonly string[] = []): string =>
  JSON.stringify({
    version: 1,
    custom: Object.fromEntries(
      Object.entries(custom).map(([tag, targetPath]) => [
        tag,
        { description: tag, targetPath, register: true, localized: false },
      ])
    ),
    overrides: Object.fromEntries(
      overrides.map((tag) => [
        tag,
        {
          type: 'css-only',
          description: tag,
          basePath: `${WIDGETS}/moz-card`,
          baseVersion: '140.0esr',
        },
      ])
    ),
  });

const CHIP_FILES = {
  'furnace.json': furnace({ 'moz-chip': `${WIDGETS}/moz-chip` }),
  'components/custom/moz-chip/moz-chip.mjs': module('moz-chip'),
};
const CARD_OVERRIDE = {
  'furnace.json': furnace({}, ['moz-card']),
  'components/overrides/moz-card/moz-card.css': ':host { gap: 0; }\n',
};
const NO_COMPONENTS = { 'furnace.json': furnace({}) };

/** What the engine holds at each path after one lease, and the files nobody accounts for. */
async function lease(
  project: SourceProject,
  ...paths: string[]
): Promise<{ held: (string | undefined)[]; foreign: string[] }> {
  return withWorkspace(project, { command: 'build' }, async (workspace) => ({
    held: await Promise.all(
      paths.map((path) => readFile(join(workspace.engineDir, path), 'utf8').catch(() => undefined))
    ),
    foreign: await foreignFiles(workspace, await captureWorktree(workspace.engineDir)),
  }));
}

/** Leases three times: a state that is wrong or refused only on a later lease shows as well. */
async function expectHeld(project: SourceProject, held: Record<string, string>): Promise<void> {
  for (let round = 0; round < 3; round++) {
    expect(await lease(project, ...Object.keys(held))).toEqual({
      held: Object.values(held),
      foreign: [],
    });
  }
}

const start = (files: Record<string, string>): Promise<SourceProject> =>
  makeSourceProject(dir(), { files });

describe('a file that moves between the components and the source root', () => {
  it.each([
    { what: 'as it was', bytes: module('moz-chip') },
    { what: 'changed', bytes: module('moz-chip', '// owned\n') },
  ])("holds the checkout's copy when a component's file moves there $what", async ({ bytes }) => {
    const project = await start(CHIP_FILES);
    await lease(project);
    await rm(join(project.root, 'components'), { recursive: true });
    await writeTree(project.root, { ...NO_COMPONENTS, [`src/${CHIP}`]: bytes });
    await expectHeld(project, { [CHIP]: bytes, [JAR]: String(UPSTREAM[JAR]) });
  });

  it.each([
    { what: 'as it was', bytes: ':host { gap: 0; }\n' },
    { what: 'changed', bytes: ':host { gap: 1px; }\n' },
  ])("holds the checkout's copy when an override moves there $what", async ({ bytes }) => {
    const project = await start(CARD_OVERRIDE);
    await expectHeld(project, { [CARD_CSS]: ':host { gap: 0; }\n' });
    await rm(join(project.root, 'components'), { recursive: true });
    await writeTree(project.root, NO_COMPONENTS);
    await override(project, await pinnedPristine(project), CARD_CSS);
    await writeTree(project.root, { [`src/${CARD_CSS}`]: bytes });
    await expectHeld(project, { [CARD_CSS]: bytes });
  });

  it("holds a component's file that was renamed only in case", async () => {
    const [before, after] = ['Rows.mjs', 'rows.mjs'];
    const components = 'components/custom/moz-chip';
    const project = await start({ ...CHIP_FILES, [`${components}/${before}`]: 'rows\n' });
    await lease(project);
    await rm(join(project.root, components, before));
    await writeTree(project.root, { [`${components}/${after}`]: 'rows\n' });
    await expectHeld(project, { [`${WIDGETS}/moz-chip/${after}`]: 'rows\n' });
  });

  it('gives back the owned file an override lay over, and upstream when nothing is owned', async () => {
    const project = await start(CARD_OVERRIDE);
    const pristine = await pinnedPristine(project);
    await override(project, pristine, CARD_CSS);
    await writeTree(project.root, { [`src/${CARD_CSS}`]: ':host { gap: 2px; }\n' });
    await expectHeld(project, { [CARD_CSS]: ':host { gap: 0; }\n' });
    await writeTree(project.root, NO_COMPONENTS);
    await expectHeld(project, { [CARD_CSS]: ':host { gap: 2px; }\n' });
    await writeTree(project.root, CARD_OVERRIDE);
    await expectHeld(project, { [CARD_CSS]: ':host { gap: 0; }\n' });
    await writeTree(project.root, NO_COMPONENTS);
    await restore(project, CARD_CSS, { discard: true });
    await expectHeld(project, { [CARD_CSS]: String(UPSTREAM[CARD_CSS]) });
  });
});

describe('the files components are registered in', () => {
  it('can be taken into ownership after components registered in them', async () => {
    const project = await start(CHIP_FILES);
    await lease(project);
    const pristine = await pinnedPristine(project);
    for (const path of [JAR, ELEMENTS]) await override(project, pristine, path);
    const { held, foreign } = await lease(project, JAR, ELEMENTS);
    for (const text of held) expect(text).toContain('moz-chip.mjs');
    expect(foreign).toEqual([]);
    await writeFile(join(project.root, 'src', JAR), `${String(UPSTREAM[JAR])}# owned\n`);
    const after = await lease(project, JAR);
    expect(after.held[0]).toContain('# owned');
    expect(after.held[0]).toContain('moz-chip.mjs');
    expect(after.foreign).toEqual([]);
  });

  it("get upstream's lines back when a component that covered them goes or moves", async () => {
    await seedPristine(hostPaths({ FIREFORGE_HOME: join(dir(), 'home') }), {
      [`${WIDGETS}/findbar.js`]: '// upstream\n',
    });
    // One target is upstream's shared widget directory, one a widget upstream has itself, and one
    // component takes the place of an element upstream loads as a subscript.
    const project = await start({
      'furnace.json': furnace({
        'moz-chip': WIDGETS,
        'moz-card': `${WIDGETS}/moz-card`,
        'named-deck': `${WIDGETS}/named-deck`,
      }),
      'components/custom/moz-chip/moz-chip.mjs': module('moz-chip'),
      'components/custom/moz-card/moz-card.mjs': module('moz-card'),
      'components/custom/named-deck/named-deck.mjs': module('named-deck'),
    });
    const { held } = await lease(project, JAR, ELEMENTS);
    for (const line of ['findbar.js', 'moz-card.css', 'moz-toggle.mjs', '(widgets/moz-chip.mjs)'])
      expect(held[0]).toContain(line);
    expect(held[1]).toContain('elements/named-deck.mjs');
    expect(held[1]).not.toContain('elements/named-deck.js');
    await writeTree(project.root, NO_COMPONENTS);
    await expectHeld(project, {
      [JAR]: String(UPSTREAM[JAR]),
      [ELEMENTS]: String(UPSTREAM[ELEMENTS]),
      [`${WIDGETS}/moz-card/moz-card.mjs`]: String(UPSTREAM[`${WIDGETS}/moz-card/moz-card.mjs`]),
    });
  });

  it("keep the checkout's own line for a file in a component's directory", async () => {
    const own =
      '   content/global/elements/moz-chip-own.mjs    (widgets/moz-chip/moz-chip-own.mjs)\n';
    const project = await start({
      ...CHIP_FILES,
      'components/custom/moz-chip/moz-chip-own.mjs': 'export const own = 1;\n',
    });
    await lease(project);
    // The file moves into the source root with a line of its own, and the component stays.
    await rm(join(project.root, 'components/custom/moz-chip/moz-chip-own.mjs'));
    await override(project, await pinnedPristine(project), JAR);
    await writeTree(project.root, {
      [`src/${JAR}`]: `${String(UPSTREAM[JAR])}${own}`,
      [`src/${WIDGETS}/moz-chip/moz-chip-own.mjs`]: 'export const own = 1;\n',
    });
    for (let round = 0; round < 3; round++) {
      const { held, foreign } = await lease(project, JAR, `${WIDGETS}/moz-chip/moz-chip-own.mjs`);
      expect(held[0]).toContain(own);
      expect(held[1]).toBe('export const own = 1;\n');
      expect(foreign).toEqual([]);
    }
  });

  it('lose the line the checkout holds for a module that left its component', async () => {
    const rows = 'widgets/moz-chip/moz-chip-rows.mjs';
    const project = await start({
      ...CHIP_FILES,
      'components/custom/moz-chip/moz-chip-rows.mjs': 'export const rows = 1;\n',
    });
    await override(project, await pinnedPristine(project), JAR);
    await writeTree(project.root, {
      [`src/${JAR}`]: `${String(UPSTREAM[JAR])}   content/global/elements/moz-chip-rows.mjs    (${rows})\n`,
    });
    expect((await lease(project, JAR)).held[0]).toContain(rows);
    await rm(join(project.root, 'components/custom/moz-chip/moz-chip-rows.mjs'));
    for (let round = 0; round < 3; round++) {
      const { held, foreign } = await lease(project, JAR);
      expect(held[0]).not.toContain(rows);
      expect(held[0]).toContain('moz-chip.mjs');
      expect(foreign).toEqual([]);
    }
  });

  it('are put right when edited in the engine, and the edit is foreign until then', async () => {
    const project = await start(CHIP_FILES);
    const edited = await withWorkspace(project, { command: 'build' }, async (workspace) => {
      const file = join(workspace.engineDir, JAR);
      await writeFile(file, `${await readFile(file, 'utf8')}# by hand\n`);
      return foreignFiles(workspace, await captureWorktree(workspace.engineDir));
    });
    expect(edited).toEqual([JAR]);
    const { held, foreign } = await lease(project, JAR);
    expect(held[0]).not.toContain('# by hand');
    expect(foreign).toEqual([]);
  });
});

describe('an engine that no longer holds what the checkout and its components put there', () => {
  const MADE = 'browser/base/content/made.mjs';

  it.each([
    { what: "an owned file with Firefox's text", path: CARD_CSS, now: UPSTREAM[CARD_CSS] },
    { what: 'a created file that is gone', path: MADE },
    { what: "a component's file that is gone", path: CHIP },
    {
      what: "Firefox's list of components, which the checkout owns too",
      path: JAR,
      now: UPSTREAM[JAR],
    },
  ])('names $what', async ({ path, now }) => {
    const project = await start({ ...CHIP_FILES, [`src/${MADE}`]: 'export const made = 1;\n' });
    const pristine = await pinnedPristine(project);
    // The checkout owns the last one without an edit of its own, which is no difference.
    for (const owned of [CARD_CSS, JAR, ELEMENTS]) await override(project, pristine, owned);
    await writeTree(project.root, { [`src/${CARD_CSS}`]: ':host { gap: 2px; }\n' });
    const [before, after] = await withWorkspace(project, { command: 'gate' }, async (workspace) => {
      const { engineDir } = workspace;
      const look = async (): Promise<string[]> =>
        foreignFiles(workspace, await captureWorktree(engineDir));
      const sound = await look();
      await rm(join(engineDir, path));
      if (now !== undefined) await writeTree(engineDir, { [path]: now });
      return [sound, await look()];
    });
    expect(before).toEqual([]);
    expect(after).toEqual([path]);
  });
});

describe('a command killed right after its components were deployed', () => {
  it('leaves a workspace the next command can use, with registration files the checkout owns', async () => {
    const project = await start(CHIP_FILES);
    const pristine = await pinnedPristine(project);
    for (const path of [JAR, ELEMENTS]) await override(project, pristine, path);
    const deployed = async (workspace: Workspace): Promise<void> => {
      await applyComponents(project, furnaceWorkspace(workspace));
    };
    // The deployment is the last thing the command did: nothing after it ran.
    await withWorkspace(project, { command: 'build', deploy: false }, deployed);
    const { held, foreign } = await lease(project, JAR, ELEMENTS);
    for (const text of held) expect(text).toContain('moz-chip.mjs');
    expect(foreign).toEqual([]);
    await writeTree(project.root, NO_COMPONENTS);
    await withWorkspace(project, { command: 'build', deploy: false }, deployed);
    await expectHeld(project, {
      [JAR]: String(UPSTREAM[JAR]),
      [ELEMENTS]: String(UPSTREAM[ELEMENTS]),
    });
  });
});
