// SPDX-License-Identifier: EUPL-1.2
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { escapeRegExp } from '../kernel/text.js';
import {
  cliVersion,
  formatVersion,
  isCompatibleProofTool,
  packageRoot,
  packageVersion,
} from './version.js';

describe('version', () => {
  it.each([
    [undefined, '1.2.3'],
    [{ shortCommit: 'abc123def456', dirty: false }, '1.2.3+gabc123def456'],
    [{ shortCommit: 'abc123def456', dirty: true }, '1.2.3+gabc123def456.dirty'],
    [
      { shortCommit: 'abc123def456', dirty: true, dirtyHash: '0f0f0f0f' },
      '1.2.3+gabc123def456.dirty.0f0f0f0f',
    ],
  ])('formats %j', (identity, expected) => {
    expect(formatVersion('1.2.3', identity)).toBe(expected);
  });

  it('finds the package this code belongs to', async () => {
    const root = await packageRoot();
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
      version: string;
      bin: { fireforge: string };
    };
    expect(manifest.bin.fireforge).toBeDefined();
    expect(await packageVersion()).toBe(manifest.version);
    expect(await cliVersion()).toMatch(
      new RegExp(
        `^${escapeRegExp(manifest.version)}(\\+g[0-9a-f]{12}(\\.dirty(\\.[0-9a-f]{8})?)?)?$`
      )
    );
  });

  it('accepts clean 0.64.x proof tool tags under semantics version 1 and rejects dirty or others', () => {
    expect(isCompatibleProofTool('1', '1')).toBe(true);
    expect(isCompatibleProofTool('0.64.0', '1')).toBe(true);
    expect(isCompatibleProofTool('0.64.0+g6572fd861327', '1')).toBe(true);
    expect(isCompatibleProofTool('0.64.3+gabcdef012345', '1')).toBe(true);
    expect(isCompatibleProofTool('0.64.0+g6572fd861327.dirty', '1')).toBe(false);
    expect(isCompatibleProofTool('0.64.0+g6572fd861327.dirty.12345678', '1')).toBe(false);
    expect(isCompatibleProofTool('0.63.0', '1')).toBe(false);
    expect(isCompatibleProofTool('0.64.0', '2')).toBe(false);
    expect(isCompatibleProofTool('0.64.0', '1+gabcdef012345.dirty.12345678')).toBe(false);
    expect(isCompatibleProofTool(undefined, '1')).toBe(false);
  });
});
