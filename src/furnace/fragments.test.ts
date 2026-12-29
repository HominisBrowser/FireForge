// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDir, writeTree } from '../testing/temp.js';
import { expandFragments, reachedFragments } from './fragments.js';

const dir = useTempDir();

describe('expandFragments', () => {
  it('leaves a stylesheet without directives unchanged', async () => {
    expect(await expandFragments(':host { gap: 0; }\n', dir())).toBe(':host { gap: 0; }\n');
  });

  it('inlines each fragment after its directive and fences it, idempotently', async () => {
    const shared = dir();
    await writeTree(shared, { 'base.css': ':host { display: block; }\n' });
    const source = '/* @fireforge-include base.css */\n.a { gap: 0; }\n';
    const once = await expandFragments(source, shared);
    expect(once).toBe(
      [
        '/* @fireforge-include base.css */',
        ':host { display: block; }',
        '/* @fireforge-end-include base.css */',
        '.a { gap: 0; }',
        '',
      ].join('\n')
    );
    expect(await expandFragments(once, shared)).toBe(once);
  });

  it('replaces a stale expansion with the fragment as it is now', async () => {
    const shared = dir();
    await writeTree(shared, { 'base.css': ':host { display: grid; }\n' });
    const stale =
      '/* @fireforge-include base.css */\n:host { display: block; }\n/* @fireforge-end-include base.css */\n';
    expect(await expandFragments(stale, shared)).toContain(':host { display: grid; }');
    expect(await expandFragments(stale, shared)).not.toContain('display: block');
  });

  it('expands a nested include in place and each fragment once per sheet', async () => {
    const shared = dir();
    await writeTree(shared, {
      'label.css': '.label {}\n',
      'band.css': '/* @fireforge-include label.css */\n.band {}\n',
    });
    const source = '/* @fireforge-include band.css */\n/* @fireforge-include label.css */\n';
    const once = await expandFragments(source, shared);
    expect(once).toBe(
      [
        '/* @fireforge-include band.css */',
        '/* @fireforge-include label.css */',
        '.label {}',
        '/* @fireforge-end-include label.css */',
        '.band {}',
        '/* @fireforge-end-include band.css */',
        '/* @fireforge-include label.css */',
        '',
      ].join('\n')
    );
    expect(await expandFragments(once, shared)).toBe(once);
    expect([...(await reachedFragments(source, shared)).keys()]).toEqual(['band.css', 'label.css']);
  });

  it('refuses a missing fragment and a cycle of includes, naming the chain', async () => {
    const shared = dir();
    await writeTree(shared, {
      'outer.css': '/* @fireforge-include inner.css */\n',
      'inner.css': '/* @fireforge-include outer.css */\n',
    });
    await expect(
      expandFragments('/* @fireforge-include gone.css */\n', shared)
    ).rejects.toMatchObject({
      code: 'furnace-fragment-missing',
      message: /"gone\.css" does not exist/,
    });
    // A file outside the fragments directory is no fragment.
    await writeTree(shared, { 'sub/a.css': '', 'secret.css': '.secret {}\n' });
    await expect(
      expandFragments('/* @fireforge-include ../secret.css */\n', join(shared, 'sub'))
    ).rejects.toMatchObject({ code: 'furnace-fragment-missing' });
    await expect(expandFragments('/* @fireforge-include outer.css */\n', shared)).rejects.toThrow(
      'outer.css -> inner.css -> outer.css'
    );
  });
});
