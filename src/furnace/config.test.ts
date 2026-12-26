// SPDX-License-Identifier: EUPL-1.2
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { componentHostFiles, jarSource, parseFurnaceConfig } from './config.js';

const fixturePath = join(import.meta.dirname, '__fixtures__/realistic.furnace.json');

const base = { version: 1 };
const custom = (entry: object): object => ({
  ...base,
  custom: {
    'moz-x': {
      description: '',
      targetPath: 'toolkit/content/widgets/moz-x',
      register: true,
      localized: false,
      ...entry,
    },
  },
});

function refusal(document: object): string {
  try {
    parseFurnaceConfig(document, 'furnace.json');
  } catch (error: unknown) {
    return (error as Error).message;
  }
  throw new Error('expected a refusal');
}

describe('the furnace.json schema', () => {
  it('accepts a real fork configuration', async () => {
    const config = parseFurnaceConfig(JSON.parse(await readFile(fixturePath, 'utf8')), 'fixture');
    expect(Object.keys(config.custom)).toHaveLength(6);
    expect(config.custom['moz-acme-shared']?.kind).toBe('library');
    expect(config.validationExceptions?.[0]?.file).toBe('moz-acme-editor-codemirror.mjs');
  });

  it('fills in the sections a minimal file omits', () => {
    expect(parseFurnaceConfig(base, 'f')).toMatchObject({ stock: [], overrides: {}, custom: {} });
  });

  it.each([
    [custom({ kind: 'library' }), /is a library, which defines no element/],
    [custom({ sharedFtl: 'browser/x.ftl' }), /sharedFtl, which requires localized/],
    [custom({ targetPath: '../outside' }), /relative path without "\.\."/],
    [custom({ composes: ['moz-nowhere'] }), /composes unknown component "moz-nowhere"/],
    [custom({ regster: true }), /Did you mean "register"/],
    [
      {
        ...base,
        custom: {
          'moz-a': {
            description: '',
            targetPath: 'a',
            register: true,
            localized: false,
            composes: ['moz-b'],
          },
          'moz-b': {
            description: '',
            targetPath: 'b',
            register: true,
            localized: false,
            composes: ['moz-a'],
          },
        },
      },
      /composes cycle: moz-a -> moz-b -> moz-a/,
    ],
    [
      {
        ...base,
        validationExceptions: [
          { component: 'a', check: 'c', reason: 'r', tag: 't', file: 'f.mjs' },
        ],
      },
      /a tag or a file, not both/,
    ],
    [
      {
        ...base,
        validationExceptions: [
          { component: 'a', check: 'c', reason: 'r' },
          { component: 'a', check: 'c', reason: 'again' },
        ],
      },
      /repeats the validation exception for a \[c\]/,
    ],
    [{ ...base, typecheckTagMap: 'types.ts' }, /\.d\.ts/],
    [{ ...base, stock: ['button'] }, /custom element name/],
    [
      {
        ...base,
        custom: {
          widget: { description: '', targetPath: 'w', register: true, localized: false },
        },
      },
      /custom element name/,
    ],
    [{ ...base, optInChecks: ['everything'] }, /icon-button-label/],
  ])('refuses %j', (document, message) => {
    expect(refusal(document)).toMatch(message);
  });

  it.each([
    ['widgets/moz-b', false],
    ['widgets/moz-a', true],
    ['widgets/moz-a/', true],
    ['widgets/Moz-A', true],
  ])('refuses a second component in widgets/moz-a: %s, %s', (targetPath, refused) => {
    const entry = {
      description: '',
      targetPath: 'widgets/moz-a',
      register: true,
      localized: false,
    };
    const custom = { 'moz-a': entry, 'moz-b': { ...entry, targetPath } };
    const parse = (): unknown => parseFurnaceConfig({ ...base, custom }, 'f');
    if (refused) expect(parse).toThrow(/custom "moz-a" and custom "moz-b" the same targetPath/);
    else expect(parse).not.toThrow();
  });
});

describe('names and paths', () => {
  it.each([
    ['moz-my-widget', true],
    ['my-widget2', true],
    ['widget', false],
    ['moz--double', false],
    ['moz-trailing-', false],
    ['Moz-upper', false],
  ])('%s is a tag: %s', (name, ok) => {
    const parse = (): unknown => parseFurnaceConfig({ ...base, stock: [name] }, 'f');
    if (ok) expect(parse).not.toThrow();
    else expect(parse).toThrow(/custom element name/);
  });

  it('derives the jar source directory', () => {
    expect(jarSource('toolkit/content/widgets/moz-x')).toBe('widgets/moz-x');
  });

  it.each(['widgets/moz-x', 'widgets/moz-x/'])('names the host files in %s', (targetPath) => {
    const custom = { description: '', targetPath, register: true, localized: false };
    const config = parseFurnaceConfig({ ...base, custom: { 'moz-x': custom } }, 'f');
    expect(componentHostFiles(config)).toEqual([
      'widgets/moz-x/moz-x.mjs',
      'widgets/moz-x/moz-x.css',
    ]);
  });
});
