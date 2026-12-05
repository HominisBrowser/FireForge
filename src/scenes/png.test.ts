// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { encodePng, paintPng, type PngSpec } from '../testing/png.js';
import { decodePng, type PngImage, readPng, sameEncoding } from './png.js';

async function decode(bytes: Uint8Array): Promise<PngImage> {
  const file = readPng(bytes);
  if ('problem' in file) throw new Error(file.problem);
  const image = await decodePng(file);
  if ('problem' in image) throw new Error(image.problem);
  return image;
}

async function problemOf(bytes: Uint8Array): Promise<string | undefined> {
  const file = readPng(bytes);
  if ('problem' in file) return file.problem;
  const image = await decodePng(file);
  return 'problem' in image ? image.problem : undefined;
}

/** Rows whose bytes vary in both directions, so every filter predicts something. */
const noise = (bytes: number): Uint8Array =>
  Uint8Array.from({ length: bytes }, (_, index) => (index * 37 + (index >> 3) * 101) & 255);

describe('decodePng', () => {
  it('reads RGBA and RGB pictures as they were stored', async () => {
    const rgba = noise(5 * 4 * 4);
    expect(await decode(encodePng({ width: 5, height: 4, rows: rgba }))).toEqual({
      width: 5,
      height: 4,
      channels: 4,
      data: rgba,
    });
    const rgb = noise(5 * 4 * 3);
    expect(await decode(encodePng({ width: 5, height: 4, colourType: 2, rows: rgb }))).toEqual({
      width: 5,
      height: 4,
      channels: 3,
      data: rgb,
    });
  });

  it.each([0, 1, 2, 3, 4])('undoes filter type %i on every row', async (filter) => {
    for (const [colourType, samples] of [
      [6, 4],
      [2, 3],
      [0, 1],
    ] as const) {
      const rows = noise(7 * 6 * samples);
      const image = await decode(encodePng({ width: 7, height: 6, colourType, rows, filter }));
      if (colourType === 0) {
        expect([...image.data].filter((_, index) => index % 4 === 0)).toEqual([...rows]);
      } else {
        expect(image.data).toEqual(rows);
      }
    }
  });

  it('undoes a different filter on each row, across several data chunks', async () => {
    const rows = noise(9 * 5 * 4);
    const bytes = encodePng({ width: 9, height: 5, rows, filter: [4, 3, 2, 1, 0], split: 3 });
    expect((await decode(bytes)).data).toEqual(rows);
  });

  it('spreads grey samples over red, green and blue, with the alpha they carry', async () => {
    const grey = await decode(
      encodePng({ width: 2, height: 1, colourType: 0, rows: Uint8Array.of(0, 200) })
    );
    expect([...grey.data]).toEqual([0, 0, 0, 255, 200, 200, 200, 255]);
    const withAlpha = await decode(
      encodePng({ width: 2, height: 1, colourType: 4, rows: Uint8Array.of(10, 255, 90, 7) })
    );
    expect([...withAlpha.data]).toEqual([10, 10, 10, 255, 90, 90, 90, 7]);
  });

  it('unpacks samples of fewer than eight bits and scales them to the full range', async () => {
    // Ten one-bit pixels in two bytes: 1010 0000 11.
    const bits = await decode(
      encodePng({
        width: 10,
        height: 1,
        colourType: 0,
        depth: 1,
        rows: Uint8Array.of(0b10100000, 0b11000000),
      })
    );
    expect([...bits.data].filter((_, index) => index % 4 === 0)).toEqual([
      255, 0, 255, 0, 0, 0, 0, 0, 255, 255,
    ]);
    const pairs = await decode(
      encodePng({ width: 4, height: 1, colourType: 0, depth: 2, rows: Uint8Array.of(0b00011011) })
    );
    expect([...pairs.data].filter((_, index) => index % 4 === 0)).toEqual([0, 85, 170, 255]);
  });

  it('looks palette indexes up, with the alpha a tRNS chunk gives the first entries', async () => {
    const image = await decode(
      encodePng({
        width: 3,
        height: 1,
        colourType: 3,
        depth: 4,
        rows: Uint8Array.of(0x01, 0x20),
        palette: Uint8Array.of(255, 0, 0, 0, 255, 0, 0, 0, 255),
        transparency: Uint8Array.of(128),
      })
    );
    expect([...image.data]).toEqual([255, 0, 0, 128, 0, 255, 0, 255, 0, 0, 255, 255]);
  });

  it('makes the one colour a tRNS chunk names transparent', async () => {
    const rgb = await decode(
      encodePng({
        width: 2,
        height: 1,
        colourType: 2,
        rows: Uint8Array.of(1, 2, 3, 9, 9, 9),
        transparency: Uint8Array.of(0, 1, 0, 2, 0, 3),
      })
    );
    expect([...rgb.data]).toEqual([1, 2, 3, 0, 9, 9, 9, 255]);
    const grey = await decode(
      encodePng({
        width: 2,
        height: 1,
        colourType: 0,
        rows: Uint8Array.of(7, 8),
        transparency: Uint8Array.of(0, 7),
      })
    );
    expect([...grey.data]).toEqual([7, 7, 7, 0, 8, 8, 8, 255]);
  });

  const tiny: PngSpec = { width: 2, height: 2, rows: noise(16) };

  it.each<[string, Uint8Array, string]>([
    ['a file of another kind', Buffer.from('GIF89a, not a picture of ours'), 'not a PNG file'],
    ['an empty file', new Uint8Array(), 'not a PNG file'],
    ['a file cut inside a chunk', encodePng(tiny).subarray(0, 45), 'the IDAT chunk is cut short'],
    ['a file cut inside a chunk header', encodePng(tiny).subarray(0, 36), 'a chunk is cut short'],
    [
      'a file cut after its last image chunk',
      encodePng(tiny).subarray(0, encodePng(tiny).length - 12),
      'the IEND chunk is missing',
    ],
    ['a file with nothing after its signature', encodePng(tiny).subarray(0, 8), 'the header chunk'],
    ['16-bit samples', encodePng({ ...tiny, depth: 16, rows: noise(32) }), '16-bit samples'],
    ['an interlaced picture', encodePng({ ...tiny, interlace: 1 }), 'interlaced'],
    ['an unknown colour type', encodePng({ ...tiny, colourType: 5 }), 'colour type 5'],
    ['packed RGB', encodePng({ ...tiny, colourType: 2, depth: 4, rows: noise(6) }), '4-bit'],
    ['a picture of no pixels', encodePng({ ...tiny, width: 0, rows: noise(0) }), 'no pixels'],
    ['a filter type no PNG has', encodePng({ ...tiny, filter: [0, 7] }), 'filter type 7'],
    [
      'a palette picture without its palette',
      encodePng({ ...tiny, colourType: 3, rows: noise(4) }),
      'no palette',
    ],
    [
      'an index past the palette',
      encodePng({ ...tiny, colourType: 3, rows: Uint8Array.of(0, 0, 0, 4), palette: noise(6) }),
      'palette index 4',
    ],
    [
      'more image data than the header says',
      encodePng({ ...tiny, height: 3, rows: noise(24) }).fill(2, 23, 24),
      'does not inflate',
    ],
    [
      'less image data than the header says',
      encodePng({ ...tiny, height: 1, rows: noise(8) }).fill(2, 23, 24),
      'cut short',
    ],
  ])('reports %s as a problem instead of pixels', async (_what, bytes, expected) => {
    expect(await problemOf(bytes)).toContain(expected);
  });

  it('reports a file without image data, and one whose first chunk is not the header', async () => {
    const whole = encodePng(tiny);
    // Signature, header chunk (25 bytes), and the end chunk: the image data is left out.
    const headerOnly = Buffer.concat([whole.subarray(0, 33), whole.subarray(whole.length - 12)]);
    expect(await problemOf(headerOnly)).toBe('no image data');
    const noHeader = Buffer.concat([whole.subarray(0, 8), whole.subarray(33)]);
    expect(await problemOf(noHeader)).toBe('the header chunk is missing');
  });

  it('refuses a picture too large to hold', async () => {
    const huge = encodePng({ ...tiny });
    huge.writeUInt32BE(70_000, 16);
    huge.writeUInt32BE(70_000, 20);
    expect(await problemOf(huge)).toBe('70000x70000 pixels');
  });
});

describe('sameEncoding', () => {
  const read = (bytes: Uint8Array): ReturnType<typeof readPng> => readPng(bytes);
  const paint = (text?: string, shade = 9): Buffer =>
    paintPng(4, 4, (x, y) => [x * 10, y * 10, shade, 255], text === undefined ? {} : { text });

  it('holds for two files that differ only outside their image chunks', () => {
    const [a, b] = [read(paint()), read(paint('written at noon'))];
    expect(paint().equals(paint('written at noon'))).toBe(false);
    expect('problem' in a || 'problem' in b ? false : sameEncoding(a, b)).toBe(true);
  });

  it('fails for other pixels, another size, another palette or another split', () => {
    const base = read(paint());
    const palette = (blue: number): Buffer =>
      encodePng({
        width: 1,
        height: 1,
        colourType: 3,
        rows: Uint8Array.of(0),
        palette: Uint8Array.of(1, 2, blue),
      });
    const pairs: [Uint8Array, Uint8Array][] = [
      [paint(), paint(undefined, 10)],
      [paint(), paintPng(4, 5, () => [0, 0, 0, 255])],
      [palette(3), palette(4)],
      [paint(), paintPng(4, 4, (x, y) => [x * 10, y * 10, 9, 255], { split: 2 })],
    ];
    expect('problem' in base).toBe(false);
    for (const [one, other] of pairs) {
      const [a, b] = [read(one), read(other)];
      expect('problem' in a || 'problem' in b ? true : sameEncoding(a, b)).toBe(false);
    }
  });
});
