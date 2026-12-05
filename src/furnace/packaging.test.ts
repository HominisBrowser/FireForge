// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import type { DirEntry } from '../kernel/fs.js';
import { elementUrlFiles, packagedElements, undeployedEntries } from './packaging.js';

const custom = {
  description: '',
  targetPath: 'toolkit/content/widgets/moz-acme-x',
  register: true,
  localized: true,
};
const file = (name: string): DirEntry => ({ name, kind: 'file' });

describe('undeployedEntries', () => {
  it('names what a custom component does not deploy: other kinds of file, a foreign Fluent file, a subdirectory', () => {
    const entries: DirEntry[] = [
      file('moz-acme-x.mjs'),
      file('moz-acme-x-part.css'),
      file('moz-acme-x.ftl'),
      file('moz-acme-x-extra.ftl'),
      file('moz-acme-x.js'),
      file('.gitkeep'),
      { name: 'vendor', kind: 'directory' },
    ];
    expect(undeployedEntries(entries, 'moz-acme-x', { custom })).toEqual([
      'moz-acme-x-extra.ftl',
      'moz-acme-x.js',
      'vendor/',
    ]);
    // A component that shares a feature Fluent file deploys none of its own.
    expect(
      undeployedEntries([file('moz-acme-x.ftl')], 'moz-acme-x', {
        custom: { ...custom, sharedFtl: 'browser/acme.ftl' },
      })
    ).toEqual(['moz-acme-x.ftl']);
  });

  it('follows the kind of an override', () => {
    const entries = [file('override.json'), file('moz-button.css'), file('moz-button.mjs')];
    expect(undeployedEntries(entries, 'moz-button', { override: { type: 'full' } })).toEqual([]);
    expect(undeployedEntries(entries, 'moz-button', { override: { type: 'css-only' } })).toEqual([
      'moz-button.mjs',
    ]);
  });
});

describe('elementUrlFiles', () => {
  it('reads the files a module names by element URL, outside comments and run-time URLs', () => {
    const text = [
      'import "chrome://global/content/elements/moz-card.mjs";',
      'const sheet = "chrome://global/content/elements/moz-acme-x.css";',
      '// chrome://global/content/elements/commented.mjs',
      '/* chrome://global/content/elements/blocked.mjs */',
      'const built = `chrome://global/content/elements/${tag}.mjs`;',
      'const part = `chrome://global/content/elements/moz-${tag}.mjs`;',
      'const base = "chrome://global/content/elements/";',
      'const prefix = "chrome://global/content/elements/moz-acme";',
      'const again = "chrome://global/content/elements/moz-card.mjs";',
    ].join('\n');
    expect(elementUrlFiles('moz-acme-x.mjs', text)).toEqual(['moz-card.mjs', 'moz-acme-x.css']);
  });

  it('reads a stylesheet, its comments left out', () => {
    const text =
      '/* @import url("chrome://global/content/elements/old.css"); */\n' +
      '@import url("chrome://global/content/elements/moz-card.css");\n' +
      ':host { background: url(chrome://global/content/elements/moz-acme-x-icon.svg); }\n';
    expect(elementUrlFiles('moz-acme-x.css', text)).toEqual([
      'moz-card.css',
      'moz-acme-x-icon.svg',
    ]);
  });
});

describe('packagedElements', () => {
  it('lists the files a jar manifest packages as elements', () => {
    const jar = [
      'toolkit.jar:',
      '%  content global %content/global/ contentaccessible=yes',
      '   content/global/customElements.js',
      '   content/global/elements/moz-card.mjs    (widgets/moz-card/moz-card.mjs)',
      '*  content/global/elements/moz-toggle.css  (widgets/moz-toggle/moz-toggle.css)',
      '#ifdef XP_MACOSX',
      '   content/global/elements/mac-only.mjs    (widgets/mac-only.mjs)',
      '#endif',
    ].join('\n');
    expect([...packagedElements(jar)]).toEqual(['moz-card.mjs', 'moz-toggle.css', 'mac-only.mjs']);
  });
});
