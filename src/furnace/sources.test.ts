// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { makeFurnaceFixture } from '../testing/furnace.js';
import { useTempDir } from '../testing/temp.js';
import { loadFurnaceConfig } from './config.js';
import { type ComponentSources, componentSources } from './sources.js';

const dir = useTempDir();

const FURNACE = {
  version: 1,
  componentPrefix: 'moz-',
  ftlBasePath: 'toolkit/locales/en-US/toolkit/global',
  custom: {
    'moz-acme-chip': {
      description: 'A chip',
      targetPath: 'toolkit/content/widgets/moz-acme-chip',
      register: true,
      localized: true,
    },
    'moz-acme-row': {
      description: 'A row',
      targetPath: 'toolkit/content/widgets/moz-acme-row',
      register: true,
      localized: false,
    },
  },
  overrides: {
    'moz-card': {
      type: 'css-only',
      description: 'The card, restyled',
      basePath: 'toolkit/content/widgets/moz-card',
      baseVersion: '153.7.0esr',
    },
  },
};

const FILES = {
  'components/custom/moz-acme-chip/moz-acme-chip.mjs': 'export {};\n',
  'components/custom/moz-acme-chip/moz-acme-chip.css':
    ':host { color: red; }\n/* @fireforge-include base.css */\n/* @fireforge-include band.css */\n',
  'components/custom/moz-acme-chip/moz-acme-chip.ftl': 'chip-label = Chip\n',
  'components/custom/moz-acme-chip/notes.txt': 'not deployed\n',
  'components/custom/moz-acme-row/moz-acme-row.mjs': 'export {};\n',
  'components/custom/moz-acme-row/moz-acme-row.css':
    '/* @fireforge-include base.css */\n.row { gap: 0; }\n',
  'components/overrides/moz-card/moz-card.css': '.card { gap: 0; }\n',
  'components/overrides/moz-card/moz-card.mjs': 'export {};\n',
  'components/shared/base.css': ':host { display: block; }\n',
  'components/shared/unused.css': ':host { display: none; }\n',
  'components/shared/band.css': '/* @fireforge-include deep.css */\n',
  'components/shared/deep.css': '.deep { gap: 0; }\n',
};

async function sources(): Promise<Map<string, ComponentSources>> {
  const fixture = await makeFurnaceFixture(dir(), { furnace: FURNACE, files: FILES });
  const config = await loadFurnaceConfig(fixture.project);
  return new Map(
    componentSources(fixture.project, config).map((entry) => [entry.directory, entry])
  );
}

const bytes = (text: string): Buffer => Buffer.from(text);
const texts = (files: readonly { path: string; content: Uint8Array }[]): Record<string, string> =>
  Object.fromEntries(files.map((file) => [file.path, Buffer.from(file.content).toString('utf8')]));

describe('componentSources', () => {
  it('names each directory of sources with the engine directory it deploys into', async () => {
    const all = await sources();
    expect([...all.keys()]).toEqual([
      'custom/moz-acme-chip',
      'custom/moz-acme-row',
      'overrides/moz-card',
      'shared',
    ]);
    expect(all.get('custom/moz-acme-chip')?.engine).toBe('toolkit/content/widgets/moz-acme-chip');
    expect(all.get('overrides/moz-card')?.engine).toBe('toolkit/content/widgets/moz-card');
    expect(all.get('shared')?.engine).toBeUndefined();
  });

  it('deploys a stylesheet text with its fragments inlined, whatever the text', async () => {
    const chip = (await sources()).get('custom/moz-acme-chip');
    expect(
      texts((await chip?.deploy('moz-acme-chip.css', bytes('.a { gap: 1px; }\n'))) ?? [])
    ).toEqual({ 'toolkit/content/widgets/moz-acme-chip/moz-acme-chip.css': '.a { gap: 1px; }\n' });
    expect(
      texts(
        (await chip?.deploy(
          'moz-acme-chip.css',
          bytes('/* @fireforge-include base.css */\n.a { gap: 1px; }\n')
        )) ?? []
      )
    ).toEqual({
      'toolkit/content/widgets/moz-acme-chip/moz-acme-chip.css': [
        '/* @fireforge-include base.css */',
        ':host { display: block; }',
        '/* @fireforge-end-include base.css */',
        '.a { gap: 1px; }',
        '',
      ].join('\n'),
    });
    await expect(
      chip?.deploy('moz-acme-chip.css', bytes('/* @fireforge-include gone.css */\n'))
    ).rejects.toMatchObject({ code: 'furnace-fragment-missing' });
  });

  it('copies a module as it is, sends a Fluent file to the Fluent directory, and takes nothing else', async () => {
    const all = await sources();
    const chip = all.get('custom/moz-acme-chip');
    expect(
      texts((await chip?.deploy('moz-acme-chip.mjs', bytes('export const a = 1;\n'))) ?? [])
    ).toEqual({
      'toolkit/content/widgets/moz-acme-chip/moz-acme-chip.mjs': 'export const a = 1;\n',
    });
    expect(texts((await chip?.deploy('moz-acme-chip.ftl', bytes('a = b\n'))) ?? [])).toEqual({
      'toolkit/locales/en-US/toolkit/global/moz-acme-chip.ftl': 'a = b\n',
    });
    expect(await chip?.deploy('notes.txt', bytes('x'))).toEqual([]);
    const card = all.get('overrides/moz-card');
    expect(
      texts((await card?.deploy('moz-card.css', bytes('.card { gap: 2px; }\n'))) ?? [])
    ).toEqual({
      'toolkit/content/widgets/moz-card/moz-card.css': '.card { gap: 2px; }\n',
    });
    // A css-only override deploys no module.
    expect(await card?.deploy('moz-card.mjs', bytes('export {};\n'))).toEqual([]);
    expect(Buffer.from((await chip?.read('moz-acme-chip.ftl')) ?? []).toString()).toBe(
      'chip-label = Chip\n'
    );
    expect(await chip?.read('absent.css')).toBeUndefined();
  });

  it('carries a fragment text into every stylesheet that includes the fragment', async () => {
    const shared = (await sources()).get('shared');
    const reached = texts(
      (await shared?.deploy('base.css', bytes(':host { display: grid; }\n'))) ?? []
    );
    expect(Object.keys(reached).sort()).toEqual([
      'toolkit/content/widgets/moz-acme-chip/moz-acme-chip.css',
      'toolkit/content/widgets/moz-acme-row/moz-acme-row.css',
    ]);
    expect(reached['toolkit/content/widgets/moz-acme-row/moz-acme-row.css']).toBe(
      [
        '/* @fireforge-include base.css */',
        ':host { display: grid; }',
        '/* @fireforge-end-include base.css */',
        '.row { gap: 0; }',
        '',
      ].join('\n')
    );
    expect(reached['toolkit/content/widgets/moz-acme-chip/moz-acme-chip.css']).toContain(
      ':host { color: red; }\n/* @fireforge-include base.css */\n:host { display: grid; }'
    );
    // A fragment reached through another fragment reaches its includers too.
    const deep = texts((await shared?.deploy('deep.css', bytes('.deep { gap: 1px; }\n'))) ?? []);
    expect(Object.keys(deep)).toEqual(['toolkit/content/widgets/moz-acme-chip/moz-acme-chip.css']);
    expect(deep['toolkit/content/widgets/moz-acme-chip/moz-acme-chip.css']).toContain(
      '/* @fireforge-include deep.css */\n.deep { gap: 1px; }\n/* @fireforge-end-include deep.css */'
    );
    expect(await shared?.deploy('unused.css', bytes('x'))).toEqual([]);
    expect(shared?.unused).toBe('no component stylesheet includes');
    expect(shared?.isSharedFragments).toBe(true);
    // Deploying with fragmentOverrides composes sibling mutated fragments into one expansion.
    const composed = texts(
      (await shared?.deploy(
        'base.css',
        bytes(':host { display: none; }\n'),
        new Map([
          ['base.css', ':host { display: none; }\n'],
          ['deep.css', '.deep { gap: 9px; }\n'],
        ])
      )) ?? []
    );
    expect(composed['toolkit/content/widgets/moz-acme-chip/moz-acme-chip.css']).toContain(
      ':host { display: none; }'
    );
    expect(composed['toolkit/content/widgets/moz-acme-chip/moz-acme-chip.css']).toContain(
      '.deep { gap: 9px; }'
    );
  });
});
