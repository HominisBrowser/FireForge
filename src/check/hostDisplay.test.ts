// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { displayAwake, readDisplayAwake } from './hostDisplay.js';

const rootDomain = (lid: 'Yes' | 'No', capabilities = 15): string =>
  [
    '+-o IOPMrootDomain  <class IOPMrootDomain>',
    '    {',
    `      "System Capabilities" = ${capabilities}`,
    `      "AppleClamshellState" = ${lid}`,
    '    }',
  ].join('\n');

const display = (name: string, rows: readonly string[]): string =>
  [`        ${name}:`, ...rows.map((row) => `          ${row}`)].join('\n');

const profile = (...displays: string[]): string =>
  ['Graphics/Displays:', '', '    Apple M4 Max:', '', '      Displays:', ...displays, ''].join(
    '\n'
  );

const BUILT_IN = ['Main Display: Yes', 'Online: Yes', 'Connection Type: Internal'];
const EXTERNAL = ['Resolution: 3840 x 2160', 'Online: Yes', 'Connection Type: Thunderbolt'];

describe('displayAwake', () => {
  it('reads an online display that does not sleep as awake', () => {
    expect(displayAwake(rootDomain('No'), profile(display('Color LCD', BUILT_IN)))).toBe(true);
  });

  it('reads a sleeping display, and graphics that are off, as no display awake', () => {
    const asleep = profile(display('Color LCD', [...BUILT_IN, 'Display Asleep: Yes']));
    expect(displayAwake(rootDomain('No'), asleep)).toBe(false);
    expect(displayAwake(rootDomain('No', 13), profile(display('Color LCD', BUILT_IN)))).toBe(false);
  });

  it('takes a closed lid as taking out the built-in panel only', () => {
    const builtIn = display('Color LCD', BUILT_IN);
    expect(displayAwake(rootDomain('Yes'), profile(builtIn))).toBe(false);
    expect(displayAwake(rootDomain('Yes'), profile(builtIn, display('Studio', EXTERNAL)))).toBe(
      true
    );
    expect(
      displayAwake(
        rootDomain('Yes'),
        profile(builtIn, display('Studio', [...EXTERNAL, 'Display Asleep: Yes']))
      )
    ).toBe(false);
  });

  it('gives no answer when nothing readable says either way', () => {
    expect(displayAwake(undefined, undefined)).toBeUndefined();
    expect(displayAwake(rootDomain('No'), undefined)).toBeUndefined();
    // No online display that this reader recognises: a host without one, or a profile it cannot read.
    expect(displayAwake(rootDomain('No'), profile())).toBeUndefined();
    expect(displayAwake(rootDomain('Yes'), profile())).toBeUndefined();
    expect(displayAwake(rootDomain('Yes'), 'unrecognised output')).toBeUndefined();
    expect(displayAwake(undefined, profile(display('Color LCD', BUILT_IN)))).toBe(true);
  });
});

describe('readDisplayAwake', () => {
  it('gives no answer off macOS', async () => {
    expect(await readDisplayAwake('linux')).toBeUndefined();
    expect(await readDisplayAwake('win32')).toBeUndefined();
  });

  it.runIf(process.platform === 'darwin')('answers on this host or says it cannot', async () => {
    expect([true, false, undefined]).toContain(await readDisplayAwake());
  });
});
