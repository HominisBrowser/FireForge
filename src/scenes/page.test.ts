// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { ScenesDocument } from './compare.js';
import { renderScenesPage, sceneOf } from './page.js';

const OUT = join('/work', 'gate', 'lane-captures');
const STORE = join('/home', 'scenes', 'repo', 'abc', 'captures');

const document = (parts: Partial<ScenesDocument> = {}): ScenesDocument => ({
  schemaVersion: 1,
  lane: 'captures',
  commit: 'c'.repeat(40),
  tree: 't'.repeat(40),
  baseline: '7750c016a7f8aaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  before: STORE,
  after: join(OUT, 'captures'),
  tolerance: { channel: 24, ratio: 0.0005 },
  counts: {
    before: 6,
    after: 6,
    same: 1,
    changed: 2,
    resized: 1,
    added: 1,
    removed: 1,
    renamed: 0,
    small: 0,
    volatile: 1,
  },
  differing: 5,
  changed: [
    { name: 'broken', ratio: null, pixels: null, box: null, size: null, note: 'compared by bytes' },
    { name: 'menu <open> & "more"', ratio: 0.25, pixels: 50, box: [5, 2, 10, 4], size: [20, 10] },
  ],
  resized: [{ name: 'panel', before: [20, 10], after: [20, 12] }],
  added: ['fresh'],
  removed: ['gone'],
  renamed: [],
  small: [],
  findings: [],
  volatile: [{ name: 'about', kind: 'changed', ratio: 0.004, box: [0, 0, 1, 1] }],
  page: join(OUT, 'scenes.html'),
  ...parts,
});

describe('renderScenesPage', () => {
  const page = renderScenesPage(document(), OUT);

  it('is one file that loads nothing but the pictures', () => {
    expect(page.startsWith('<!doctype html>')).toBe(true);
    expect(page).not.toMatch(/<script|<link|@import|url\(|https?:/);
    expect(page.match(/<img /g)).toHaveLength(10);
    expect(page.match(/loading="lazy"/g)).toHaveLength(10);
  });

  it('names the pictures after relative to itself, and those before where they are', () => {
    expect(page).toContain('src="captures/fresh.png"');
    expect(page).toContain(`src="${pathToFileURL(join(STORE, 'gone.png')).href}"`);
    expect(page).toContain('src="captures/menu%20%3Copen%3E%20%26%20%22more%22.png"');
    expect(page).not.toContain(pathToFileURL(join(STORE, 'fresh.png')).href);
    expect(page).not.toContain('src="captures/gone.png"');
  });

  it('shows changed scenes first with their figures, and the volatile ones folded away last', () => {
    expect(page).toContain(
      '6 scenes compared with 7750c016a7f8: 2 changed, 1 resized, 1 added, 1 removed, 0 renamed, 0 small, 1 volatile, 1 the same.'
    );
    const order = ['id="changed"', 'broken', 'menu &lt;open&gt;', 'id="resized"', 'id="added"'];
    const places = [...order, 'id="removed"', '<details id="volatile">'].map((text) =>
      page.indexOf(text)
    );
    expect(places.every((place) => place > 0)).toBe(true);
    expect([...places].sort((a, b) => a - b)).toEqual(places);
    expect(page).toContain('<h3>menu &lt;open&gt; &amp; &quot;more&quot;</h3>');
    expect(page).toContain('25% of the pixels differ (50), within 10×4 at 5,2; 20×10');
    expect(page).toContain('compared by bytes');
    expect(page).toContain('resized from 20×10 to 20×12');
    expect(page).toContain('volatile; 0.4% of the pixels differ');
    expect(page).toContain('style="left:25.000%;top:20.000%;width:50.000%;height:40.000%"');
    expect(page.slice(page.indexOf('<details')).match(/<img /g)).toHaveLength(2);
  });

  it('says so when nothing differs, and names a set compared without a commit by its directory', () => {
    const none = renderScenesPage(
      document({
        lane: null,
        baseline: null,
        differing: 0,
        changed: [],
        resized: [],
        added: [],
        removed: [],
        volatile: [
          { name: 'new', kind: 'added', ratio: null, box: null },
          { name: 'old', kind: 'removed', ratio: null, box: null },
        ],
      }),
      join('/elsewhere')
    );
    expect(none).toContain('<title>Scenes</title>');
    expect(none).toContain('No scene differs.');
    expect(none).toContain(`compared with ${STORE}`);
    expect(none).toContain('volatile; added');
    expect(none).toContain(`src="${pathToFileURL(join(OUT, 'captures', 'new.png')).href}"`);
    expect(none.match(/<img /g)).toHaveLength(2);
    expect(none).not.toContain('id="changed"');
  });

  it('shows a renamed scene as one row with both names and one picture, after the scenes that differ', () => {
    const renamed = renderScenesPage(
      document({ renamed: [{ from: 'dark-x', to: 'x-dark' }] }),
      OUT
    );
    const row = renamed.split('\n').find((line) => line.includes('dark-x')) ?? '';
    expect(row).toContain('<h3>dark-x → x-dark</h3>');
    expect(row.match(/<img /g)).toHaveLength(1);
    expect(row).toContain('src="captures/x-dark.png"');
    expect(renamed).toContain('<a href="#renamed">Renamed (1)</a>');
    expect(renamed.indexOf('id="removed"')).toBeLessThan(renamed.indexOf('<h2 id="renamed">'));
    expect(renamed.indexOf('<h2 id="renamed">')).toBeLessThan(renamed.indexOf('<details'));
    expect(page).not.toContain('id="renamed"');
  });
});

describe('sceneOf', () => {
  const variants = ['dark', 'forced', '800x600', 'small-800x600'];

  it('takes one trailing declared variant off a name, the longest that fits', () => {
    expect(sceneOf('notice-ask', variants)).toEqual({ scene: 'notice-ask', variant: undefined });
    expect(sceneOf('notice-ask-focus-ring-dark', variants)).toEqual({
      scene: 'notice-ask-focus-ring',
      variant: 'dark',
    });
    expect(sceneOf('mascot-dark-searching', variants).scene).toBe('mascot-dark-searching');
    expect(sceneOf('panel-dark-forced', variants)).toEqual({
      scene: 'panel-dark',
      variant: 'forced',
    });
    expect(sceneOf('settings-small-800x600', variants)).toEqual({
      scene: 'settings',
      variant: 'small-800x600',
    });
    expect(sceneOf('-dark', variants).scene).toBe('-dark');
    expect(sceneOf('undark', variants).scene).toBe('undark');
  });
});

describe('renderScenesPage with small differences', () => {
  const small = [
    { name: 'label', ratio: 0.0001, pixels: 49, box: [5, 5, 7, 7], size: [1000, 1000] },
  ];
  const page = renderScenesPage(
    document({ counts: { ...document().counts, small: 1 }, small }),
    OUT
  );

  it('lists them after the scenes that differ, with the region outlined, and counts them', () => {
    expect(page).toContain('<h2 id="small">Small differences (1)</h2>');
    expect(page).toContain(
      'small difference: 0.01% of the pixels differ (49), within 7×7 at 5,5; 1000×1000'
    );
    expect(page.indexOf('id="small"')).toBeGreaterThan(page.indexOf('id="removed"'));
    expect(page).toContain('0 renamed, 1 small, 1 volatile');
    expect(page).toContain('<a href="#small">Small differences (1)</a>');
    expect(page.match(/<img /g)).toHaveLength(12);
  });

  it('states the rule that tells a small difference from a change', () => {
    expect(page).toContain(
      'at least 64 of them differ and fill 5% or more of the rectangle holding them'
    );
  });
});

describe('renderScenesPage with renamed scenes', () => {
  const page = renderScenesPage(
    document({
      changed: [
        {
          name: 'menu',
          from: 'menu-old',
          ratio: 0.25,
          pixels: 50,
          box: [5, 2, 10, 4],
          size: [20, 10],
        },
      ],
      resized: [],
      added: [],
      removed: [],
      findings: ['The rename of a to b does not apply: b was not written.'],
    }),
    OUT
  );

  it('shows the picture of the old name before the one of the new name, and says so', () => {
    expect(page).toContain(`src="${pathToFileURL(join(STORE, 'menu-old.png')).href}"`);
    expect(page).toContain('src="captures/menu.png"');
    expect(page).toContain('renamed from menu-old; 25% of the pixels differ (50)');
  });

  it('states a rename that did not apply', () => {
    expect(page).toContain(
      '<p class="finding">The rename of a to b does not apply: b was not written.</p>'
    );
  });

  it('renders a browseable gallery when no baseline exists and marks historically unstable scenes', () => {
    const gallery = renderScenesPage(
      document({
        baseline: null,
        before: null,
        counts: {
          before: 0,
          after: 2,
          same: 0,
          changed: 0,
          resized: 0,
          added: 0,
          removed: 0,
          renamed: 0,
          small: 0,
          volatile: 0,
        },
        differing: 0,
        changed: [],
        resized: [],
        added: [],
        removed: [],
      }),
      OUT,
      { names: ['home', 'menu'] }
    );
    expect(gallery).toContain('2 captured scene(s); no baseline to compare them with.');
    expect(gallery).toContain('src="captures/home.png"');
    expect(gallery).toContain('src="captures/menu.png"');

    const withHistory = renderScenesPage(
      document({
        history: { panel: { sets: 5, distinct: 3 } },
      }),
      OUT
    );
    expect(withHistory).toContain('historically unstable (3 distinct hashes across 5 stored runs)');
  });
});

describe('renderScenesPage with variants', () => {
  const page = renderScenesPage(
    document({
      counts: {
        before: 6,
        after: 7,
        same: 3,
        changed: 2,
        resized: 0,
        added: 1,
        removed: 0,
        renamed: 1,
        small: 0,
        volatile: 1,
      },
      differing: 3,
      changed: [
        { name: 'notice-ask-dark', ratio: 0.25, pixels: 50, box: [5, 2, 10, 4], size: [20, 10] },
        { name: 'panel', ratio: 0.1, pixels: 20, box: [0, 0, 5, 4], size: [20, 10] },
      ],
      resized: [],
      added: ['panel-forced'],
      removed: [],
      renamed: [{ from: 'ask-notice-forced', to: 'notice-ask-forced' }],
      volatile: [{ name: 'about-dark', kind: 'changed', ratio: 0.004, box: [0, 0, 1, 1] }],
    }),
    OUT,
    {
      variants: ['dark', 'forced'],
      names: [
        'about',
        'about-dark',
        'notice-ask',
        'notice-ask-dark',
        'notice-ask-forced',
        'panel',
        'panel-forced',
      ],
    }
  );
  const rows = page.split('\n').filter((line) => line.startsWith('<article>'));

  it('shows one row per scene: the pictures that differ, and the names of the ones that are the same', () => {
    expect(rows).toHaveLength(4);
    const [notice = ''] = rows;
    // The renamed look is in its own row, and is not named as the same.
    expect(notice).toContain('<h3>notice-ask</h3><p class="figures">the same: notice-ask</p>');
    expect(rows[2]).toContain('<h3>ask-notice-forced → notice-ask-forced</h3>');
    expect(notice).toContain(
      '<h4>notice-ask-dark</h4><p class="figures">25% of the pixels differ (50), within 10×4 at 5,2; 20×10</p>'
    );
    expect(notice.match(/<section>/g)).toHaveLength(1);
    expect(notice.match(/<img /g)).toHaveLength(2);
    expect(notice).toContain('src="captures/notice-ask-dark.png"');
    expect(notice).toContain('style="left:25.000%;top:20.000%;width:50.000%;height:40.000%"');
  });

  it('puts the pictures of a row in the declared order, whatever happened to each', () => {
    const [, panel = '', , about = ''] = rows;
    expect(panel.startsWith('<article><h3>panel</h3><div class="looks">')).toBe(true);
    expect(panel.indexOf('<h4>panel</h4>')).toBeLessThan(panel.indexOf('<h4>panel-forced</h4>'));
    expect(panel).toContain('added: not in the set before');
    expect(about).toContain('<h3>about</h3><p class="figures">the same: about</p>');
    expect(page.indexOf('<details id="volatile">')).toBeLessThan(page.indexOf(about));
  });

  it('counts the pictures as without variants, and the rows beside them', () => {
    expect(page).toContain(
      '2 changed, 0 resized, 1 added, 0 removed, 1 renamed, 0 small, 1 volatile, 3 the same; 3 differ in 2 row(s).</p>'
    );
    expect(page).toContain('<h2 id="changed">Rows that differ (2)</h2>');
    expect(page).toContain('<summary>Volatile (1)</summary>');
    expect(page).not.toMatch(/id="(resized|added|removed)"/);
  });
});
