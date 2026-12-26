// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import {
  categoryOf,
  formatManifest,
  type Manifest,
  manifestProblems,
  parseManifest,
  type PatchEntry,
  patchFilename,
} from './manifest.js';

const ESR = { product: 'firefox-esr' as const, version: '140.9.0esr' };
const NEXT = { product: 'firefox-esr' as const, version: '141.0esr' };

function entry(order: number, name: string, extra: Partial<PatchEntry> = {}): PatchEntry {
  return { order, name, description: '', firefox: ESR, ...extra };
}

describe('derived names', () => {
  it.each([
    [{ order: 1, name: 'ui-sidebar' }, '001-ui-sidebar.patch'],
    [{ order: 42, name: 'branding' }, '042-branding.patch'],
    [{ order: 1234, name: 'infra-ci-hooks' }, '1234-infra-ci-hooks.patch'],
  ])('%j is stored in %s', (input, filename) => {
    expect(patchFilename(input)).toBe(filename);
  });

  it.each([
    ['ui-sidebar', 'ui'],
    ['branding', 'branding'],
    ['infra-ci-hooks', 'infra'],
  ])('%s is in category %s', (name, category) => {
    expect(categoryOf(name)).toBe(category);
  });
});

describe('formatManifest', () => {
  it('writes keys in a fixed order, rows by order, and hoists the common stamp', () => {
    const manifest: Manifest = {
      patches: [
        entry(2, 'ui-b', { firefox: NEXT, tier: 'branding', description: 'Second' }),
        entry(1, 'ui-a', { lintIgnore: ['large-patch-lines'] }),
        entry(3, 'ui-c'),
      ],
      retired: [{ order: 9, name: 'ui-old', reason: 'merged' }],
    };
    expect(formatManifest(manifest)).toBe(
      `${JSON.stringify(
        {
          version: 2,
          firefox: ESR,
          patches: [
            { order: 1, name: 'ui-a', lintIgnore: ['large-patch-lines'] },
            { order: 2, name: 'ui-b', description: 'Second', firefox: NEXT, tier: 'branding' },
            { order: 3, name: 'ui-c' },
          ],
          retired: [{ order: 9, name: 'ui-old', reason: 'merged' }],
        },
        null,
        2
      )}\n`
    );
  });

  it('round-trips through parseManifest', () => {
    const manifest: Manifest = {
      source: { snapshot: 'abc' },
      patches: [
        entry(1, 'ui-a', {
          stagedDependencies: [{ file: 'jar.mn', creates: 'x.js', reason: 'staged' }],
          lintIgnore: [
            { rule: 'large-patch-files', max: 9, reason: 'one unit', share: 'product' },
            { rule: 'raw-color-value', reason: 'vendored', files: ['vendor-*.js'] },
            { rule: 'file-too-large', max: 900, reason: 'bundle', files: ['browser/bundle.js'] },
          ],
        }),
        entry(5, 'ui-b', { firefox: NEXT }),
      ],
      retired: [],
    };
    expect(parseManifest(JSON.parse(formatManifest(manifest)), 'patches.json')).toEqual(manifest);
  });
});

describe('parseManifest', () => {
  it.each([
    [
      'duplicate orders',
      {
        version: 2,
        firefox: ESR,
        patches: [
          { order: 1, name: 'ui-a' },
          { order: 1, name: 'ui-b' },
        ],
      },
      'share order 1',
    ],
    [
      'duplicate names',
      {
        version: 2,
        firefox: ESR,
        patches: [
          { order: 1, name: 'ui-a' },
          { order: 2, name: 'ui-a' },
        ],
      },
      'two patches are named ui-a',
    ],
    [
      'a retired order a patch holds',
      {
        version: 2,
        firefox: ESR,
        patches: [{ order: 1, name: 'ui-a' }],
        retired: [{ order: 1, name: 'ui-x' }],
      },
      'retired order 1',
    ],
    ['a bad name', { version: 2, firefox: ESR, patches: [{ order: 1, name: 'UI_A' }] }, 'name'],
    ['a missing stamp', { version: 2, patches: [{ order: 1, name: 'ui-a' }] }, 'no Firefox stamp'],
    [
      'a narrowed waiver with neither a ceiling nor files',
      {
        version: 2,
        firefox: ESR,
        patches: [{ order: 1, name: 'ui-a', lintIgnore: [{ rule: 'jsdoc', reason: 'r' }] }],
      },
      '"patches[0].lintIgnore[0]" must be a non-empty string, or an object',
    ],
    [
      'an unknown key',
      { version: 2, firefox: ESR, patches: [{ order: 1, name: 'ui-a', filesAffected: [] }] },
      'not a known key',
    ],
  ])('refuses %s', (_label, document, message) => {
    expect(() => parseManifest(document, 'patches.json')).toThrow(message);
  });

  it('refuses the version-1 format and says how to get a readable queue', () => {
    const document = { version: 1, patches: [{ filename: '001-ui-a.patch', order: 1 }] };
    expect(() => parseManifest(document, 'patches.json')).toThrow(
      expect.objectContaining({
        code: 'queue-manifest-invalid',
        message: expect.stringContaining('"version"') as unknown,
        hint: expect.stringContaining('fireforge export') as unknown,
      }) as Error
    );
  });
});

describe('manifestProblems', () => {
  it('accepts a consistent manifest', () => {
    expect(
      manifestProblems({ patches: [entry(1, 'ui-a'), entry(2, 'ui-b')], retired: [] })
    ).toEqual([]);
  });
});
