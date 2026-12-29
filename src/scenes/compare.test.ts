// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { encodePng, GREY, paintPng, type Pixel, shot } from '../testing/png.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { compareScenes, describeCounts, diffPixels, sceneNames } from './compare.js';
import type { PngImage } from './png.js';

const dir = useTempDir();

/** A picture of one colour, with other colours at the places named `x,y`. */
const picture = (
  width: number,
  height: number,
  spots: Readonly<Record<string, Pixel>> = {},
  base: Pixel = GREY
): PngImage => {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data.set(spots[`${x},${y}`] ?? base, (y * width + x) * 4);
  }
  return { width, height, channels: 4, data };
};

const TOLERANCE = { channel: 24, ratio: 0.0005 };

async function compare(
  before: Readonly<Record<string, Uint8Array | string>>,
  after: Readonly<Record<string, Uint8Array | string>>,
  settings: Partial<Parameters<typeof compareScenes>[2]> = {}
): ReturnType<typeof compareScenes> {
  await writeTree(join(dir(), 'before'), before);
  await writeTree(join(dir(), 'after'), after);
  return compareScenes(join(dir(), 'before'), join(dir(), 'after'), {
    tolerance: TOLERANCE,
    ...settings,
  });
}

describe('diffPixels', () => {
  it.each<[string, Pixel, number, number]>([
    ['a channel at the tolerance', [124, 100, 100, 255], 24, 0],
    ['red past the tolerance', [125, 100, 100, 255], 24, 1],
    ['green past the tolerance, darker', [100, 75, 100, 255], 24, 1],
    ['blue past the tolerance', [100, 100, 125, 255], 24, 1],
    ['alpha past the tolerance', [100, 100, 100, 230], 24, 1],
    ['any difference at tolerance 0', [100, 101, 100, 255], 0, 1],
    ['the same pixel at tolerance 0', [100, 100, 100, 255], 0, 0],
    ['the largest difference at tolerance 255', [255, 0, 255, 0], 255, 0],
  ])('counts %s as expected', (_what, pixel, channel, expected) => {
    const result = diffPixels(picture(3, 3), picture(3, 3, { '1,1': pixel }), channel);
    expect(result.pixels).toBe(expected);
    expect(result.box).toEqual(expected === 0 ? null : [1, 1, 1, 1]);
  });

  it('gives the smallest rectangle that holds every differing pixel', () => {
    const red: Pixel = [255, 0, 0, 255];
    const after = picture(8, 6, { '2,1': red, '6,1': red, '4,4': red });
    expect(diffPixels(picture(8, 6), after, 24)).toEqual({ pixels: 3, box: [2, 1, 5, 4] });
  });

  it('never counts a pixel inside a mask, also where masks overlap or leave the picture', () => {
    const red: Pixel = [255, 0, 0, 255];
    const after = picture(8, 6, { '1,1': red, '2,1': red, '3,1': red, '7,5': red, '0,3': red });
    const masked = diffPixels(picture(8, 6), after, 24, [
      [1, 1, 2, 1],
      [2, 0, 1, 3],
      [6, 4, 50, 50],
    ]);
    expect(masked).toEqual({ pixels: 2, box: [0, 1, 4, 3] });
    expect(diffPixels(picture(8, 6), after, 24, [[0, 0, 8, 6]])).toEqual({ pixels: 0, box: null });
  });

  it('reads a picture without alpha as opaque', () => {
    const rgb: PngImage = {
      width: 2,
      height: 1,
      channels: 3,
      data: Uint8Array.of(1, 2, 3, 4, 5, 6),
    };
    const opaque: PngImage = {
      width: 2,
      height: 1,
      channels: 4,
      data: Uint8Array.of(1, 2, 3, 255, 4, 5, 6, 255),
    };
    const clear: PngImage = { ...opaque, data: Uint8Array.of(1, 2, 3, 255, 4, 5, 6, 0) };
    expect(diffPixels(rgb, opaque, 0).pixels).toBe(0);
    expect(diffPixels(opaque, rgb, 0).pixels).toBe(0);
    expect(diffPixels(rgb, clear, 0)).toEqual({ pixels: 1, box: [1, 0, 1, 1] });
    expect(diffPixels(rgb, { ...rgb, data: Uint8Array.of(1, 2, 3, 4, 5, 7) }, 0).pixels).toBe(1);
  });
});

describe('compareScenes', () => {
  const red: Pixel = [255, 0, 0, 255];

  it('classifies every scene of either set', async () => {
    const result = await compare(
      {
        'same.png': shot(),
        'retold.png': shot({}, { text: 'written at noon' }),
        'changed.png': shot(),
        'resized.png': shot(),
        'removed.png': shot(),
        'notes.txt': 'not a scene',
        'deep/inside.png': shot(),
        '.png': shot(),
      },
      {
        'same.png': shot(),
        'retold.png': shot({}, { text: 'written at night' }),
        'changed.png': shot({ '3,2': red, '5,6': red }),
        'resized.png': paintPng(21, 10, () => GREY),
        'added.png': shot({ '0,0': red }),
      }
    );
    expect(result).toMatchObject({
      before: join(dir(), 'before'),
      after: join(dir(), 'after'),
      tolerance: TOLERANCE,
      counts: {
        before: 5,
        after: 5,
        same: 2,
        changed: 1,
        resized: 1,
        added: 1,
        removed: 1,
        renamed: 0,
        volatile: 0,
      },
      differing: 4,
      changed: [{ name: 'changed', ratio: 0.01, pixels: 2, box: [3, 2, 3, 5], size: [20, 10] }],
      resized: [{ name: 'resized', before: [20, 10], after: [21, 10] }],
      added: ['added'],
      removed: ['removed'],
      renamed: [],
      volatile: [],
    });
    expect(describeCounts(result.counts)).toBe(
      '1 changed, 1 resized, 1 added, 1 removed, 0 renamed, 0 small, 0 volatile'
    );
    expect(await sceneNames(join(dir(), 'before'))).toEqual([
      'changed',
      'removed',
      'resized',
      'retold',
      'same',
    ]);
    expect(await sceneNames(join(dir(), 'missing'))).toEqual([]);
  });

  it('calls a scene changed only above the tolerated share of pixels', async () => {
    // One pixel of 200 is a share of 0.005.
    const one = { 'a.png': shot({ '1,1': red }) };
    expect(
      (await compare({ 'a.png': shot() }, one, { tolerance: { channel: 24, ratio: 0.005 } })).counts
    ).toMatchObject({ same: 0, changed: 0, small: 1 });
    expect(
      (await compare({ 'a.png': shot() }, one, { tolerance: { channel: 24, ratio: 0.0049 } }))
        .changed
    ).toMatchObject([{ name: 'a', ratio: 0.005, pixels: 1 }]);
    // A difference every channel tolerates is none, however many pixels have it.
    const tinted = paintPng(20, 10, () => [110, 100, 90, 255]);
    expect((await compare({ 'a.png': shot() }, { 'a.png': tinted })).counts.same).toBe(1);
  });

  describe('differences below the tolerated share', () => {
    // 1000 x 1000 pixels: one pixel is a share of 0.000001, far below the tolerated 0.0005.
    const wide = (spot: (x: number, y: number) => boolean): Buffer =>
      paintPng(1000, 1000, (x, y) => (spot(x, y) ? red : GREY));
    const plain = wide(() => false);

    it('counts a scene changed when its differing pixels fill one region, whatever their share of the picture', async () => {
      // A 10 x 10 block is a share of 0.0001 of the picture and fills all of its rectangle.
      const block = wide((x, y) => x >= 100 && x < 110 && y >= 200 && y < 210);
      const result = await compare({ 'label.png': plain }, { 'label.png': block });
      expect(result.changed).toMatchObject([
        { name: 'label', pixels: 100, box: [100, 200, 10, 10], size: [1000, 1000] },
      ]);
      expect(result.small).toEqual([]);
      expect(result.differing).toBe(1);
    });

    it('lists a scene with too few differing pixels, or too scattered ones, as small and counts it as none that differs', async () => {
      // 49 pixels fill their rectangle but are fewer than a block of 8 x 8.
      const few = wide((x, y) => x >= 5 && x < 12 && y >= 5 && y < 12);
      // 100 pixels on a diagonal fill 0.01 of the rectangle that holds them.
      const spread = wide((x, y) => x === y && x % 10 === 0);
      const result = await compare(
        { 'few.png': plain, 'spread.png': plain, 'same.png': plain },
        { 'few.png': few, 'spread.png': spread, 'same.png': plain }
      );
      expect(result.changed).toEqual([]);
      expect(result.small).toMatchObject([
        { name: 'spread', pixels: 100, box: [0, 0, 991, 991] },
        { name: 'few', pixels: 49, box: [5, 5, 7, 7] },
      ]);
      expect(result.counts).toMatchObject({ same: 1, changed: 0, small: 2 });
      expect(result.differing).toBe(0);
      expect(describeCounts(result.counts)).toBe(
        '0 changed, 0 resized, 0 added, 0 removed, 0 renamed, 2 small, 0 volatile'
      );
    });

    it('leaves a volatile scene that differs by a small amount among the scenes that are the same', async () => {
      const few = wide((x, y) => x < 3 && y < 3);
      const result = await compare(
        { 'about-1.png': plain },
        { 'about-1.png': few },
        {
          volatile: ['about-*'],
        }
      );
      expect(result.counts).toMatchObject({ same: 1, small: 0, volatile: 0 });
      expect(result.volatile).toEqual([]);
    });

    it('lists a volatile scene that was renamed and differs by a small amount as renamed', async () => {
      const renamed = await compare(
        { 'about-old.png': plain },
        { 'about-1.png': wide((x, y) => x < 3 && y < 3) },
        { volatile: ['about-*'], renames: { 'about-old': 'about-1' } }
      );
      expect(renamed.renamed).toEqual([{ from: 'about-old', to: 'about-1' }]);
      expect(renamed.counts).toMatchObject({ same: 0, small: 0, renamed: 1 });
    });

    it('never counts a pixel inside a mask toward a small difference', async () => {
      const few = wide((x, y) => x < 3 && y < 3);
      const result = await compare(
        { 'a.png': plain },
        { 'a.png': few },
        {
          masks: [{ scene: 'a', rect: [0, 0, 3, 3] }],
        }
      );
      expect(result.counts).toMatchObject({ same: 1, small: 0 });
    });
  });

  it('sees through a different encoding of the same pixels', async () => {
    const pixels = (filter: number): Buffer =>
      paintPng(20, 10, (x, y) => [x * 9, y * 20, (x * y) & 255, 255], { filter });
    expect(pixels(0).equals(pixels(4))).toBe(false);
    expect((await compare({ 'a.png': pixels(0) }, { 'a.png': pixels(4) })).counts.same).toBe(1);
  });

  it('leaves masked pixels out, for the scenes the mask names', async () => {
    const clock = { '18,0': red, '19,0': red };
    const result = await compare(
      { 'home.png': shot(), 'menu.png': shot() },
      { 'home.png': shot(clock), 'menu.png': shot(clock) },
      { masks: [{ scene: 'ho*', rect: [18, 0, 2, 1] }] }
    );
    expect(result.counts).toMatchObject({ same: 1, changed: 1 });
    expect(result.changed).toMatchObject([{ name: 'menu', pixels: 2, box: [18, 0, 2, 1] }]);
  });

  it('lists volatile scenes apart, whatever happened to them, and counts none of them', async () => {
    const result = await compare(
      {
        'about-1.png': shot(),
        'about-2.png': shot(),
        'about-3.png': shot(),
        'about-5.png': shot(),
      },
      {
        'about-1.png': shot({ '0,0': red }),
        'about-2.png': paintPng(4, 4, () => GREY),
        'about-4.png': shot(),
        'about-5.png': shot(),
      },
      { volatile: ['about-*'] }
    );
    expect(result.differing).toBe(0);
    expect(result.counts).toMatchObject({ same: 1, changed: 0, added: 0, removed: 0, volatile: 4 });
    expect(result.volatile).toEqual([
      { name: 'about-1', kind: 'changed', ratio: 0.005, box: [0, 0, 1, 1] },
      { name: 'about-2', kind: 'resized', ratio: null, box: null },
      { name: 'about-3', kind: 'removed', ratio: null, box: null },
      { name: 'about-4', kind: 'added', ratio: null, box: null },
    ]);
  });

  it('pairs a removed and an added scene of the same bytes as one renamed scene', async () => {
    const [menu, panel, tile] = [shot({ '1,1': red }), shot({ '2,2': red }), shot({ '3,3': red })];
    const result = await compare(
      {
        'dark-menu.png': menu,
        'panel-light.png': panel,
        'panel-old.png': panel,
        'tile.png': tile,
        'gone.png': shot({ '4,4': red }),
        'about-1.png': shot(),
      },
      {
        'menu-dark.png': menu,
        // Of two pictures with the bytes, the name sharing the longest start or end is taken.
        'a-panel.png': panel,
        'panel.png': panel,
        // Of two that share as much, the first by name; the other was added.
        'tile-2.png': tile,
        'tile-1.png': tile,
        'fresh.png': shot({ '5,5': red }),
        'about-2.png': shot(),
      },
      { volatile: ['about-*'] }
    );
    expect(result.renamed).toEqual([
      { from: 'dark-menu', to: 'menu-dark' },
      { from: 'panel-light', to: 'panel' },
      { from: 'panel-old', to: 'a-panel' },
      { from: 'tile', to: 'tile-1' },
    ]);
    expect(result.removed).toEqual(['gone']);
    expect(result.added).toEqual(['fresh', 'tile-2']);
    expect(result.counts).toMatchObject({ added: 2, removed: 1, renamed: 4, volatile: 2 });
    expect(result.differing).toBe(3);
  });

  describe('declared renames', () => {
    const renames = { 'menu-old': 'menu' };

    it('shows a scene that was renamed and changed as one changed row with the name before', async () => {
      const result = await compare(
        { 'menu-old.png': shot(), 'home.png': shot() },
        { 'menu.png': shot({ '1,1': red }), 'home.png': shot() },
        { renames }
      );
      expect(result.changed).toMatchObject([{ name: 'menu', from: 'menu-old', pixels: 1 }]);
      expect(result.added).toEqual([]);
      expect(result.removed).toEqual([]);
      expect(result.counts).toMatchObject({
        changed: 1,
        added: 0,
        removed: 0,
        renamed: 0,
        same: 1,
      });
      expect(result.differing).toBe(1);
      expect(result.findings).toEqual([]);
    });

    it('counts a renamed scene whose picture did not change as renamed, whatever its bytes', async () => {
      const result = await compare(
        { 'menu-old.png': shot() },
        { 'menu.png': shot({}, { text: 'another encoding of the same picture' }) },
        { renames }
      );
      expect(result.renamed).toEqual([{ from: 'menu-old', to: 'menu' }]);
      expect(result.differing).toBe(0);
      expect(result.counts).toMatchObject({ renamed: 1, same: 0, added: 0, removed: 0 });
    });

    it('keeps the name before on a renamed scene that was resized or differs only a little', async () => {
      const wide = paintPng(40, 10, () => GREY);
      const result = await compare(
        { 'menu-old.png': shot(), 'tab-old.png': shot() },
        { 'menu.png': wide, 'tab.png': shot({ '1,1': red }) },
        { renames: { ...renames, 'tab-old': 'tab' }, tolerance: { channel: 24, ratio: 0.5 } }
      );
      expect(result.resized).toMatchObject([{ name: 'menu', from: 'menu-old' }]);
      expect(result.small).toMatchObject([{ name: 'tab', from: 'tab-old' }]);
    });

    it('makes a finding of a rename that does not apply, and leaves the scenes to the ordinary rules', async () => {
      const result = await compare(
        {
          'still-old.png': shot(),
          'no-new-old.png': shot({ '2,2': red }),
          'taken-old.png': shot({ '3,3': red }),
          'taken.png': shot(),
        },
        {
          'still-old.png': shot(),
          'still.png': shot({ '1,1': red }),
          'done.png': shot({ '4,4': red }),
          'taken.png': shot(),
        },
        {
          renames: {
            'still-old': 'still',
            'no-new-old': 'no-new',
            'done-old': 'done',
            'taken-old': 'taken',
          },
        }
      );
      expect(result.findings).toEqual([
        'The rename of done-old to done does not apply: the baseline has no scene named done-old, so the entry has done its work.',
        'The rename of no-new-old to no-new does not apply: no scene named no-new was written.',
        'The rename of still-old to still does not apply: still-old still exists under its old name.',
        'The rename of taken-old to taken does not apply: the baseline already has a scene named taken.',
      ]);
      expect(result.added).toEqual(['done', 'still']);
      expect(result.removed).toEqual(['no-new-old', 'taken-old']);
      expect(result.changed).toEqual([]);
    });

    it('lists a renamed volatile scene under its new name with the picture before', async () => {
      const result = await compare(
        { 'about-old.png': shot() },
        { 'about-1.png': shot({ '1,1': red }) },
        { renames: { 'about-old': 'about-1' }, volatile: ['about-*'] }
      );
      expect(result.volatile).toMatchObject([
        { name: 'about-1', kind: 'changed', from: 'about-old' },
      ]);
      expect(result.differing).toBe(0);
    });
  });

  it('compares a file it cannot decode byte for byte, and says so', async () => {
    const interlaced = (shade: number): Buffer =>
      encodePng({ width: 1, height: 1, rows: Uint8Array.of(shade, 0, 0, 255), interlace: 1 });
    const result = await compare(
      {
        'kept.png': interlaced(1),
        'moved.png': interlaced(1),
        'broken-before.png': 'not a picture',
        'broken-after.png': shot(),
        'damaged.png': shot(),
      },
      {
        'kept.png': interlaced(1),
        'moved.png': interlaced(2),
        'broken-before.png': shot(),
        'broken-after.png': 'not a picture either',
        // Readable up to its rows, one of which names a filter no PNG has.
        'damaged.png': paintPng(20, 10, () => GREY, { filter: 7 }),
      }
    );
    expect(result.counts).toMatchObject({ same: 1, changed: 4 });
    const notes = Object.fromEntries(result.changed.map((scene) => [scene.name, scene.note]));
    expect(notes).toEqual({
      'broken-after':
        'the picture after was not decoded (not a PNG file); the files were compared byte for byte',
      'broken-before':
        'the picture before was not decoded (not a PNG file); the files were compared byte for byte',
      damaged:
        'the picture after was not decoded (filter type 7); the files were compared byte for byte',
      moved:
        'the picture before was not decoded (interlaced); the files were compared byte for byte',
    });
    expect(result.changed.every((scene) => scene.ratio === null && scene.box === null)).toBe(true);
  });

  it('lists the changed scenes largest change first, with files compared by bytes before them', async () => {
    const spots = (count: number): Record<string, Pixel> =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`${index},0`, red]));
    const result = await compare(
      { 'a.png': shot(), 'b.png': shot(), 'c.png': shot(), 'd.png': shot() },
      { 'a.png': shot(spots(2)), 'b.png': shot(spots(9)), 'c.png': 'junk', 'd.png': shot(spots(5)) }
    );
    expect(result.changed.map((scene) => scene.name)).toEqual(['c', 'b', 'd', 'a']);
  });

  it('compares two empty sets as nothing', async () => {
    const result = await compare({}, {});
    expect(result.counts.after).toBe(0);
    expect(result.differing).toBe(0);
  });
});
