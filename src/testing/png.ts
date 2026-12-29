// SPDX-License-Identifier: EUPL-1.2
import { crc32, deflateSync } from 'node:zlib';

/** What {@link encodePng} writes. */
export interface PngSpec {
  width: number;
  height: number;
  /** 0 grey, 2 RGB, 3 palette, 4 grey with alpha, 6 RGBA (the default). */
  colourType?: number;
  /** Bits per sample (default 8). */
  depth?: number;
  /** The rows as the format stores them, unfiltered, one after the other. */
  rows: Uint8Array;
  /** The filter type of every row, or of each row in turn (default 0). Any byte is written as given. */
  filter?: number | readonly number[];
  palette?: Uint8Array;
  transparency?: Uint8Array;
  /** The interlace method written to the header (default 0). */
  interlace?: number;
  /** A text chunk, which changes the file and not the picture. */
  text?: string;
  /** How many `IDAT` chunks the image data is split into (default 1). */
  split?: number;
}

const SAMPLES: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function chunk(type: string, content: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), content]);
  const framed = Buffer.alloc(body.length + 8);
  framed.writeUInt32BE(content.length, 0);
  body.copy(framed, 4);
  framed.writeUInt32BE(crc32(body), body.length + 4);
  return framed;
}

/** One row as a filter of the format leaves it. Filter types the format does not have store the row as it is. */
function filtered(row: Uint8Array, above: Uint8Array, type: number, step: number): Uint8Array {
  const out = new Uint8Array(row.length);
  for (let i = 0; i < row.length; i += 1) {
    const a = i >= step ? (row[i - step] ?? 0) : 0;
    const b = above[i] ?? 0;
    const c = i >= step ? (above[i - step] ?? 0) : 0;
    const estimate = a + b - c;
    const [toA, toB, toC] = [
      Math.abs(estimate - a),
      Math.abs(estimate - b),
      Math.abs(estimate - c),
    ];
    const paeth = toA <= toB && toA <= toC ? a : toB <= toC ? b : c;
    const predicted = [0, a, b, (a + b) >> 1, paeth][type] ?? 0;
    out[i] = (row[i] ?? 0) - predicted;
  }
  return out;
}

/**
 * Encodes a PNG file from unfiltered rows, with the filters, chunks and
 * header fields a test asks for.
 *
 * @param spec - See {@link PngSpec}
 */
export function encodePng(spec: PngSpec): Buffer {
  const { width, height, rows } = spec;
  const colourType = spec.colourType ?? 6;
  const depth = spec.depth ?? 8;
  const samples = SAMPLES[colourType] ?? 1;
  const rowBytes = Math.ceil((width * samples * depth) / 8);
  const step = Math.max(1, (samples * depth) >> 3);
  const raw = Buffer.alloc((rowBytes + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const type = typeof spec.filter === 'number' ? spec.filter : (spec.filter?.[y] ?? 0);
    const row = rows.subarray(y * rowBytes, (y + 1) * rowBytes);
    const above =
      y === 0 ? new Uint8Array(rowBytes) : rows.subarray((y - 1) * rowBytes, y * rowBytes);
    raw[y * (rowBytes + 1)] = type;
    raw.set(filtered(row, above, type, step), y * (rowBytes + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([depth, colourType, 0, 0, spec.interlace ?? 0], 8);
  const data = deflateSync(raw);
  const parts = spec.split ?? 1;
  const size = Math.ceil(data.length / parts);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    ...(spec.text === undefined ? [] : [chunk('tEXt', Buffer.from(`Comment\0${spec.text}`))]),
    ...(spec.palette === undefined ? [] : [chunk('PLTE', spec.palette)]),
    ...(spec.transparency === undefined ? [] : [chunk('tRNS', spec.transparency)]),
    ...Array.from({ length: parts }, (_, index) =>
      chunk('IDAT', data.subarray(index * size, (index + 1) * size))
    ),
    chunk('IEND', new Uint8Array()),
  ]);
}

/** Red, green, blue and alpha. */
export type Pixel = readonly [number, number, number, number];
export const GREY: Pixel = [100, 100, 100, 255];
export const RED: Pixel = [255, 0, 0, 255];

/**
 * An RGBA picture painted pixel by pixel.
 *
 * @param width - Its width
 * @param height - Its height
 * @param paint - The red, green, blue and alpha of the pixel at `x`, `y`
 * @param spec - Further fields of {@link PngSpec}
 */
export function paintPng(
  width: number,
  height: number,
  paint: (x: number, y: number) => Pixel,
  spec: Partial<PngSpec> = {}
): Buffer {
  const rows = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) rows.set(paint(x, y), (y * width + x) * 4);
  }
  return encodePng({ width, height, rows, ...spec });
}

/** A 20x10 grey picture with other colours at the places named `x,y`. */
export const shot = (
  spots: Readonly<Record<string, Pixel>> = {},
  spec: Partial<PngSpec> = {}
): Buffer => paintPng(20, 10, (x, y) => spots[`${x},${y}`] ?? GREY, spec);
