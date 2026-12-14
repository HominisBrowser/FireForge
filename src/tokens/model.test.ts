// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { parseCss } from '../syntax/css.js';
import {
  baseRoot,
  blockPath,
  declaredTokens,
  readTokenFile,
  tokenFilePath,
  tokenSettings,
} from './model.js';

describe('declaredTokens and baseRoot', () => {
  it('collects the names declared in any block, not names in comments or references', () => {
    expect([...declaredTokens(`/* --x: 1 */ a { color: var(--y); --z: 1; }`)]).toEqual(['--z']);
  });

  it('finds the base :root among top-level rules only and formats block paths', () => {
    const sheet = parseCss(
      '@media (x) { :root { --a: 1; } }\n:root, :host {\n  --b: 2;\n}\n:root[a] { --c: 3; }\n'
    );
    const root = baseRoot(sheet);
    expect(root?.open).toBe(1);
    expect(blockPath(root)).toBe(':root, :host');
    expect(blockPath(undefined)).toBe('(file scope)');
  });
});

describe('tokenSettings and readTokenFile', () => {
  it('resolves defaults from binaryName and overrides from furnace keys', async () => {
    expect(tokenSettings(undefined, 'acme')).toEqual({
      file: 'browser/themes/shared/acme-tokens.css',
      prefix: '--acme-',
      exempt: new Set(),
      platformPrefixes: ['--moz-'],
      siblingSheets: {},
    });
    expect(tokenFilePath('acme', { tokenFile: 'a/t.css' })).toBe('a/t.css');
    const files = {
      read: (path: string) => Promise.resolve(path === 'a.css' ? ':root {}' : undefined),
    };
    expect(await readTokenFile(files, 'a.css')).toBe(':root {}');
    await expect(readTokenFile(files, 'b.css')).rejects.toMatchObject({
      code: 'token-file-missing',
    });
  });
});
