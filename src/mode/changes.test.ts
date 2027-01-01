// SPDX-License-Identifier: EUPL-1.2
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { engineLockPath } from '../engine/workspace.js';
import { acquireLock } from '../kernel/lock.js';
import { hostPaths, JOURNALS } from '../project/project.js';
import { override } from '../source/edit.js';
import {
  makeEngineProject,
  makeSourceProject,
  seedPristine,
  useMachSandbox,
} from '../testing/engine.js';
import { SYNTHETIC_FIREFOX_FILES } from '../testing/firefox.js';
import { initRepo } from '../testing/git.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import {
  checkoutEngine,
  checkoutLacks,
  lintSubject,
  mutationRoots,
  ownedFiles,
} from './changes.js';
import { pinnedPristine } from './pristine.js';

const dir = useTempDir();
useMachSandbox();

const FURNACE = JSON.stringify({
  version: 1,
  custom: {
    'moz-acme-chip': {
      description: 'A chip',
      targetPath: 'toolkit/content/widgets/moz-acme-chip',
      register: true,
      localized: false,
    },
  },
  overrides: {
    'moz-card': {
      type: 'css-only',
      description: 'Brand colours',
      basePath: 'toolkit/content/widgets/moz-card',
      baseVersion: '140.9.0esr',
    },
  },
});

/** The same, with a trailing slash after each directory. */
const SLASHED = FURNACE.replaceAll(/(widgets\/[\w-]+)"/g, '$1/"');

describe('mutationRoots', () => {
  it('names the source root, every component directory with the engine directory it fills, and the shared fragments', async () => {
    const project = await makeSourceProject(dir(), {
      files: {
        'furnace.json': FURNACE,
        'components/custom/moz-acme-chip/moz-acme-chip.css':
          '/* @fireforge-include base.css */\n.chip { gap: 0; }\n',
        'components/shared/base.css': ':host { display: block; }\n',
      },
    });
    const roots = await mutationRoots(project);
    expect(roots.map(({ directory, engine }) => ({ directory, engine }))).toEqual([
      { directory: 'src', engine: '' },
      {
        directory: 'components/custom/moz-acme-chip',
        engine: 'toolkit/content/widgets/moz-acme-chip',
      },
      { directory: 'components/overrides/moz-card', engine: 'toolkit/content/widgets/moz-card' },
      // The fragments have no directory of their own in the engine.
      { directory: 'components/shared', engine: 'components/shared' },
    ]);
    // A source root's file is the engine's file; a component's is what it deploys as.
    expect(roots[0]?.component).toBeUndefined();
    const deployed = await roots[3]?.component?.deploy(
      'base.css',
      Buffer.from(':host { display: none; }\n')
    );
    expect(deployed?.map((file) => [file.path, Buffer.from(file.content).toString()])).toEqual([
      [
        'toolkit/content/widgets/moz-acme-chip/moz-acme-chip.css',
        '/* @fireforge-include base.css */\n:host { display: none; }\n/* @fireforge-end-include base.css */\n.chip { gap: 0; }\n',
      ],
    ]);
  });

  it('names an engine directory without the trailing slash furnace.json may give it', async () => {
    const project = await makeSourceProject(dir(), { files: { 'furnace.json': SLASHED } });
    expect((await mutationRoots(project)).map(({ engine }) => engine)).toEqual([
      '',
      'toolkit/content/widgets/moz-acme-chip',
      'toolkit/content/widgets/moz-card',
      'components/shared',
    ]);
  });

  it('has no source root in patch mode, whose engine is edited in place', async () => {
    const project = await makeEngineProject(dir());
    expect(await mutationRoots(project)).toEqual([]);
  });
});

describe('ownedFiles', () => {
  it('holds the files components deploy with their fragments inlined, and the source root first', async () => {
    const widgets = 'toolkit/content/widgets';
    const project = await makeSourceProject(dir(), {
      files: {
        'furnace.json': FURNACE,
        'components/custom/moz-acme-chip/moz-acme-chip.css':
          '/* @fireforge-include base.css */\n.chip { gap: 0; }\n',
        'components/custom/moz-acme-chip/extra.css': '.component {}\n',
        'components/overrides/moz-card/moz-card.css': ':host { gap: 0; }\n',
        'components/shared/base.css': ':host { color: var(--acme-gone); }\n',
        [`src/${widgets}/moz-acme-chip/extra.css`]: '.owned {}\n',
        'src/browser/own.css': '.own {}\n',
      },
    });
    const owned = await ownedFiles(project);
    const held = await Promise.all(
      owned.paths.map(async (path) => [path, await owned.read(path)] as const)
    );
    expect(held).toHaveLength(4);
    expect(Object.fromEntries(held)).toEqual({
      'browser/own.css': '.own {}\n',
      [`${widgets}/moz-acme-chip/extra.css`]: '.owned {}\n',
      [`${widgets}/moz-acme-chip/moz-acme-chip.css`]:
        '/* @fireforge-include base.css */\n:host { color: var(--acme-gone); }\n/* @fireforge-end-include base.css */\n.chip { gap: 0; }\n',
      [`${widgets}/moz-card/moz-card.css`]: ':host { gap: 0; }\n',
    });
    await writeTree(project.root, { 'furnace.json': SLASHED });
    expect((await ownedFiles(project)).paths).toEqual(owned.paths);
  });
});

describe('checkoutEngine in patch mode', () => {
  it('reads engine/ only while no command changes it and no change was left half-done', async () => {
    const project = await makeEngineProject(dir());
    await initRepo(join(project.root, 'engine'), { 'browser/a.js': 'one\n' });
    const text = async (): Promise<string | undefined> => {
      const engine = await checkoutEngine(project);
      const bytes = await engine?.read('browser/a.js').catch(() => undefined);
      return bytes === undefined ? undefined : Buffer.from(bytes).toString('utf8');
    };
    expect(await text()).toBe('one\n');

    // A command that only reads holds the engine shared: nothing changes under it.
    const reader = await acquireLock(engineLockPath(project), { mode: 'shared' });
    expect(await text()).toBe('one\n');
    await reader.release();

    // A negative control holds it for writing while its mutation is applied.
    const writer = await acquireLock(engineLockPath(project));
    expect(await checkoutEngine(project)).toBeUndefined();
    await writer.release();
    expect(await text()).toBe('one\n');

    // A holder that comes while a file is read: that read is not trusted.
    const engine = await checkoutEngine(project);
    const late = await acquireLock(engineLockPath(project));
    await expect(engine?.read('browser/a.js')).rejects.toMatchObject({ code: 'engine-busy' });
    await late.release();

    // A mutation a killed command left applied.
    await writeTree(project.root, { '.fireforge/journals/negative-control': '{}' });
    expect(await checkoutEngine(project)).toBeUndefined();
    await rm(join(project.root, '.fireforge/journals'), { recursive: true });
    expect(await text()).toBe('one\n');

    // An import or a component deployment that was killed.
    for (const journal of [JOURNALS.engine, JOURNALS.furnaceDeploy]) {
      await writeTree(project.root, { [`.fireforge/${journal}`]: '{}' });
      expect(await checkoutEngine(project)).toBeUndefined();
      await rm(join(project.root, '.fireforge', journal));
    }
  });
});

describe('checkoutEngine in source mode', () => {
  it("reads an override's file as deployed, over upstream and the source root", async () => {
    const css = 'toolkit/content/widgets/moz-card/moz-card.css';
    const project = await makeSourceProject(dir(), {
      files: {
        'furnace.json': JSON.stringify({ ...(JSON.parse(FURNACE) as object), custom: {} }),
        'components/overrides/moz-card/moz-card.css': '.deployed {}\n',
      },
    });
    const read = async (): Promise<string> =>
      Buffer.from((await (await checkoutEngine(project))?.read(css)) ?? '').toString('utf8');
    expect(await read()).toBe('.deployed {}\n');
    await writeTree(project.root, { [`src/${css}`]: '.owned {}\n' });
    expect(await read()).toBe('.deployed {}\n');
  });

  it('is undefined on a host without the pristine source, and reports components that cannot be read', async () => {
    const project = await makeSourceProject(dir(), { files: { 'furnace.json': FURNACE } });
    const missing = { code: 'furnace-component-missing' };
    await expect(checkoutEngine(project)).rejects.toMatchObject(missing);
    await expect(checkoutLacks(project, ['browser/none.js'])).rejects.toMatchObject(missing);
    await rm(project.host.pristine, { recursive: true });
    expect(await checkoutEngine(project)).toBeUndefined();
    expect(await checkoutLacks(project, ['browser/none.js'])).toEqual([]);
  });

  it('answers requests made at once each for itself, also beside one it cannot read', async () => {
    const project = await makeSourceProject(dir(), {
      files: {
        'furnace.json': JSON.stringify({ ...(JSON.parse(FURNACE) as object), overrides: {} }),
        'components/custom/moz-acme-chip/moz-acme-chip.css': '.chip { gap: 0; }\n',
        'src/browser/own.js': 'own\n',
      },
    });
    const engine = await checkoutEngine(project);
    const read = async (path: string): Promise<string | undefined> => {
      const bytes = await engine?.read(path);
      return bytes === undefined ? undefined : Buffer.from(bytes).toString('utf8');
    };
    const wanted = {
      'browser/own.js': 'own\n',
      'toolkit/content/jar.mn': String(SYNTHETIC_FIREFOX_FILES['toolkit/content/jar.mn']),
      'toolkit/content/widgets/moz-acme-chip/moz-acme-chip.css': '.chip { gap: 0; }\n',
      'browser/absent.js': undefined,
      // A directory is no file.
      'toolkit/content': undefined,
    };
    expect(await Promise.all(Object.keys(wanted).map(read))).toEqual(Object.values(wanted));
    const beside = await Promise.allSettled(['../outside.js', 'browser/own.js'].map(read));
    expect(beside).toMatchObject([{ status: 'rejected' }, { status: 'fulfilled', value: 'own\n' }]);
  });
});

describe('lintSubject in source mode', () => {
  it('lists the directories of the engine a workspace would hold', async () => {
    await seedPristine(hostPaths({ FIREFORGE_HOME: join(dir(), 'home') }), {
      'browser/t/gone.js': '',
      'browser/t/kept.js': '',
      'browser/t/deep/a.js': '',
    });
    const project = await makeSourceProject(dir(), {
      files: {
        'furnace.json': JSON.stringify({ ...(JSON.parse(FURNACE) as object), overrides: {} }),
        'components/custom/moz-acme-chip/moz-acme-chip.css': '.chip { gap: 0; }\n',
        'src/browser/t/own/b.js': '',
        'src/browser/t/own.js': '',
      },
    });
    await override(project, await pinnedPristine(project), 'browser/t/gone.js', {
      component: 'cleanup',
      delete: true,
    });
    const { engine } = await lintSubject(project);
    const list = async (path: string): Promise<unknown> => {
      const listed = await engine.list?.(path);
      return (
        listed && { files: [...listed.files].sort(), directories: [...listed.directories].sort() }
      );
    };
    expect(await list('browser/t')).toEqual({
      files: ['kept.js', 'own.js'],
      directories: ['deep', 'own'],
    });
    expect(await list('browser/t/own')).toEqual({ files: ['b.js'], directories: [] });
    expect(await list('toolkit/content/widgets/moz-acme-chip')).toEqual({
      files: ['moz-acme-chip.css'],
      directories: [],
    });
    expect(await list('')).toMatchObject({
      directories: expect.arrayContaining(['browser', 'toolkit']) as string[],
    });
    expect(await list('browser/none')).toBeUndefined();
    expect(await list('browser/t/kept.js')).toBeUndefined();
  });
});

describe('checkoutLacks', () => {
  it('holds a file or directory of the pristine tree, the source root or a component, and tells nothing in patch mode', async () => {
    await seedPristine(hostPaths({ FIREFORGE_HOME: join(dir(), 'home') }), {
      'browser/t/browser.toml': '',
      'browser/t/browser_a.js': '',
    });
    const project = await makeSourceProject(dir(), {
      files: {
        'furnace.json': JSON.stringify({ ...(JSON.parse(FURNACE) as object), overrides: {} }),
        'components/custom/moz-acme-chip/moz-acme-chip.css': '.chip { gap: 0; }\n',
        'src/browser/own/browser_own.js': '',
      },
    });
    const held = [
      'browser/t',
      'browser/t/browser.toml',
      'browser/t/browser_a.js',
      'browser/own',
      'browser/own/browser_own.js',
      'toolkit/content/widgets/moz-acme-chip',
    ];
    const missing = [
      'browser/t/browser_a.js browser/t/browser_b.js',
      'browser/t/browser_none.js',
      'browser/t/brow',
    ];
    expect(await checkoutLacks(project, [...held, ...missing])).toEqual(missing);
    const patches = await makeEngineProject(dir(), {}, 'patches');
    expect(await checkoutLacks(patches, missing)).toEqual([]);
    // A list the shell did not split is too long to be a path: no file system holds it, in either mode.
    const list = Array.from({ length: 200 }, (_, at) => `browser/t/browser_${at}.js`).join(' ');
    expect(await checkoutLacks(project, [...held, list])).toEqual([list]);
    expect(await checkoutLacks(patches, [...held, list])).toEqual([list]);
  });
});
