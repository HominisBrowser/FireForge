// SPDX-License-Identifier: EUPL-1.2
/**
 * Reading the pixels of a PNG, as far as screenshots need it: samples of up
 * to 8 bits in every colour type, not interlaced. Anything else (16-bit
 * samples, Adam7, a damaged file) is a {@link PngProblem}, and the caller
 * compares such a file byte for byte.
 *
 * Reading is split in two so that a comparison can stop early: the chunks of
 * a file are found without inflating anything ({@link readPng}), and two
 * files whose image chunks are the same bytes hold the same pixels
 * ({@link sameEncoding}). Chunk checksums are not verified: the inflater
 * checks the image data, and a wrong byte elsewhere shows as a difference.
 */
import { promisify } from 'node:util';
import { inflate } from 'node:zlib';

const inflateAsync = promisify(inflate);

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Pictures above this many pixels are not decoded: one would hold a quarter of a gigabyte. */
const MAX_PIXELS = 1 << 26;

/** Samples per pixel of each colour type, as the file stores them. */
const SAMPLES: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Why a file's pixels were not read. */
export interface PngProblem {
  problem: string;
}

/** The chunks of a PNG that decide its pixels. */
export interface PngFile {
  width: number;
  height: number;
  /** Bits per sample: 1, 2, 4 or 8. */
  depth: number;
  /** 0 grey, 2 RGB, 3 palette, 4 grey with alpha, 6 RGBA. */
  colourType: number;
  /** The `PLTE` chunk: three bytes per entry. */
  palette: Uint8Array | undefined;
  /** The `tRNS` chunk: an alpha per palette entry, or the one transparent colour. */
  transparency: Uint8Array | undefined;
  /** The `IDAT` chunks, in order. */
  data: Uint8Array[];
}

/** The pixels of a picture, row by row from the top left. */
export interface PngImage {
  width: number;
  height: number;
  /** Bytes per pixel in `data`: 3 (red, green, blue) or 4 (with alpha). */
  channels: 3 | 4;
  data: Uint8Array;
}

const problem = (text: string): PngProblem => ({ problem: text });

/** The chunks of a file by type, before the header is read. */
interface Chunks {
  header: Buffer | undefined;
  palette: Uint8Array | undefined;
  transparency: Uint8Array | undefined;
  data: Uint8Array[];
}

function readChunks(file: Buffer): Chunks | PngProblem {
  const chunks: Chunks = {
    header: undefined,
    palette: undefined,
    transparency: undefined,
    data: [],
  };
  let ended = false;
  for (let offset = SIGNATURE.length; offset < file.length;) {
    if (offset + 8 > file.length) return problem('a chunk is cut short');
    const length = file.readUInt32BE(offset);
    const type = file.toString('latin1', offset + 4, offset + 8);
    const start = offset + 8;
    if (start + length + 4 > file.length) return problem(`the ${type} chunk is cut short`);
    const content = file.subarray(start, start + length);
    if (chunks.header === undefined && type !== 'IHDR') break;
    if (type === 'IHDR') chunks.header = content;
    else if (type === 'PLTE') chunks.palette = content;
    else if (type === 'tRNS') chunks.transparency = content;
    else if (type === 'IDAT') chunks.data.push(content);
    else if (type === 'IEND') {
      ended = true;
      break;
    }
    offset = start + length + 4;
  }
  return ended || chunks.header === undefined ? chunks : problem('the IEND chunk is missing');
}

/**
 * Finds the chunks of a PNG that decide its pixels, inflating nothing.
 *
 * @param bytes - The file
 */
export function readPng(bytes: Uint8Array): PngFile | PngProblem {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (file.length < SIGNATURE.length || !file.subarray(0, SIGNATURE.length).equals(SIGNATURE)) {
    return problem('not a PNG file');
  }
  const chunks = readChunks(file);
  if ('problem' in chunks) return chunks;
  const { header, palette, transparency, data } = chunks;
  if (header?.length !== 13) return problem('the header chunk is missing');
  const [width, height] = [header.readUInt32BE(0), header.readUInt32BE(4)];
  const [depth = 0, colourType = 0, , , interlace = 0] = header.subarray(8);
  if (SAMPLES[colourType] === undefined) return problem(`colour type ${colourType}`);
  const packed = colourType === 0 || colourType === 3;
  if (depth !== 8 && !(packed && (depth === 1 || depth === 2 || depth === 4))) {
    return problem(`${depth}-bit samples of colour type ${colourType}`);
  }
  if (interlace !== 0) return problem('interlaced');
  if (width === 0 || height === 0) return problem('no pixels');
  if (width * height > MAX_PIXELS) return problem(`${width}x${height} pixels`);
  if (colourType === 3 && (palette === undefined || palette.length % 3 !== 0)) {
    return problem('no palette');
  }
  if (data.length === 0) return problem('no image data');
  return { width, height, depth, colourType, palette, transparency, data };
}

const sameBytes = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean =>
  a === undefined || b === undefined ? a === b : Buffer.compare(a, b) === 0;

/**
 * Whether two files encode their pixels with the same bytes, so that they
 * hold the same picture whatever else differs (a text chunk, a time stamp).
 *
 * @param a - One file
 * @param b - The other
 */
export function sameEncoding(a: PngFile, b: PngFile): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.depth === b.depth &&
    a.colourType === b.colourType &&
    sameBytes(a.palette, b.palette) &&
    sameBytes(a.transparency, b.transparency) &&
    a.data.length === b.data.length &&
    a.data.every((chunk, index) => sameBytes(chunk, b.data[index]))
  );
}

/**
 * Undoes the row filters of inflated image data.
 *
 * @param raw - Each row as its filter type followed by `rowBytes` filtered bytes
 * @param rowBytes - Bytes per row
 * @param step - Bytes per pixel, at least 1: the distance to the byte "to the left"
 * @returns The rows without their filter bytes, or the filter type no PNG has
 */
function unfilter(raw: Uint8Array, rowBytes: number, step: number): Uint8Array | PngProblem {
  const height = raw.length / (rowBytes + 1);
  const out = new Uint8Array(rowBytes * height);
  // Each takes where the filtered row starts in `raw` and where the row goes in `out`.
  const sub = (from: number, row: number, halved: boolean): void => {
    for (let i = 0; i < step; i += 1) out[row + i] = raw[from + i] as number;
    for (let i = step; i < rowBytes; i += 1) {
      const left = out[row + i - step] as number;
      out[row + i] = (raw[from + i] as number) + (halved ? left >> 1 : left);
    }
  };
  const up = (from: number, row: number): void => {
    const above = row - rowBytes;
    for (let i = 0; i < rowBytes; i += 1) {
      out[row + i] = (raw[from + i] as number) + (out[above + i] as number);
    }
  };
  const average = (from: number, row: number): void => {
    const above = row - rowBytes;
    for (let i = 0; i < step; i += 1) {
      out[row + i] = (raw[from + i] as number) + ((out[above + i] as number) >> 1);
    }
    for (let i = step; i < rowBytes; i += 1) {
      const mean = ((out[row + i - step] as number) + (out[above + i] as number)) >> 1;
      out[row + i] = (raw[from + i] as number) + mean;
    }
  };
  const paeth = (from: number, row: number): void => {
    const above = row - rowBytes;
    for (let i = 0; i < step; i += 1) {
      out[row + i] = (raw[from + i] as number) + (out[above + i] as number);
    }
    for (let i = step; i < rowBytes; i += 1) {
      const a = out[row + i - step] as number;
      const b = out[above + i] as number;
      const c = out[above + i - step] as number;
      const estimate = a + b - c;
      const toA = Math.abs(estimate - a);
      const toB = Math.abs(estimate - b);
      const toC = Math.abs(estimate - c);
      out[row + i] =
        (raw[from + i] as number) + (toA <= toB && toA <= toC ? a : toB <= toC ? b : c);
    }
  };
  for (let y = 0; y < height; y += 1) {
    const from = y * (rowBytes + 1) + 1;
    const row = y * rowBytes;
    const filter = raw[from - 1] as number;
    if (filter > 4) return problem(`filter type ${filter}`);
    // The row above the first is all zero, which turns each filter into a simpler one.
    const first = y === 0;
    if (filter === 0 || (first && filter === 2)) out.set(raw.subarray(from, from + rowBytes), row);
    else if (filter === 1 || (first && filter === 4)) sub(from, row, false);
    else if (filter === 2) up(from, row);
    else if (first) sub(from, row, true);
    else if (filter === 3) average(from, row);
    else paeth(from, row);
  }
  return out;
}

/** The samples of rows packed at less than a byte each, one per byte. */
function unpack(rows: Uint8Array, file: PngFile, rowBytes: number): Uint8Array {
  const { width, height, depth } = file;
  if (depth === 8) return rows;
  const samples = new Uint8Array(width * height);
  const mask = (1 << depth) - 1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const bit = x * depth;
      const byte = rows[y * rowBytes + (bit >> 3)] as number;
      samples[y * width + x] = (byte >> (8 - depth - (bit & 7))) & mask;
    }
  }
  return samples;
}

/** Grey samples, with or without alpha, as red, green, blue and alpha. */
function fromGrey(samples: Uint8Array, file: PngFile): Uint8Array {
  const pixels = file.width * file.height;
  const data = new Uint8Array(pixels * 4);
  const withAlpha = file.colourType === 4;
  // A sample of fewer bits is spread over the whole range: 1 of two bits is a third of white.
  const scale = 255 / ((1 << file.depth) - 1);
  const key = file.transparency?.[1];
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const sample = samples[withAlpha ? pixel * 2 : pixel] as number;
    const grey = Math.round(sample * scale);
    data[pixel * 4] = grey;
    data[pixel * 4 + 1] = grey;
    data[pixel * 4 + 2] = grey;
    data[pixel * 4 + 3] = withAlpha ? (samples[pixel * 2 + 1] as number) : sample === key ? 0 : 255;
  }
  return data;
}

/** Palette indexes as red, green, blue and alpha, or the index the palette does not hold. */
function fromPalette(samples: Uint8Array, file: PngFile): Uint8Array | PngProblem {
  const palette = file.palette ?? new Uint8Array();
  const pixels = file.width * file.height;
  const data = new Uint8Array(pixels * 4);
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const index = samples[pixel] as number;
    if (index * 3 + 2 >= palette.length) return problem(`palette index ${index}`);
    data[pixel * 4] = palette[index * 3] as number;
    data[pixel * 4 + 1] = palette[index * 3 + 1] as number;
    data[pixel * 4 + 2] = palette[index * 3 + 2] as number;
    data[pixel * 4 + 3] = file.transparency?.[index] ?? 255;
  }
  return data;
}

/** RGB pixels with the one colour a `tRNS` chunk names made transparent. */
function keyed(rows: Uint8Array, key: Uint8Array): Uint8Array {
  const pixels = rows.length / 3;
  const data = new Uint8Array(pixels * 4);
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const red = rows[pixel * 3] as number;
    const green = rows[pixel * 3 + 1] as number;
    const blue = rows[pixel * 3 + 2] as number;
    data[pixel * 4] = red;
    data[pixel * 4 + 1] = green;
    data[pixel * 4 + 2] = blue;
    data[pixel * 4 + 3] = red === key[1] && green === key[3] && blue === key[5] ? 0 : 255;
  }
  return data;
}

/**
 * The pixels of a file {@link readPng} read.
 *
 * @param file - The file's chunks
 */
export async function decodePng(file: PngFile): Promise<PngImage | PngProblem> {
  const { width, height, depth, colourType } = file;
  const samples = SAMPLES[colourType] ?? 1;
  const rowBytes = Math.ceil((width * samples * depth) / 8);
  const expected = (rowBytes + 1) * height;
  let raw: Uint8Array;
  try {
    // The size is known from the header, so a file that inflates to more is refused, not held.
    raw = await inflateAsync(Buffer.concat(file.data), { maxOutputLength: expected });
  } catch {
    return problem('image data that does not inflate');
  }
  if (raw.length !== expected) return problem('image data that is cut short');
  const rows = unfilter(raw, rowBytes, Math.max(1, (samples * depth) >> 3));
  if ('problem' in rows) return rows;
  if (colourType === 6) return { width, height, channels: 4, data: rows };
  if (colourType === 2) {
    return file.transparency !== undefined && file.transparency.length >= 6
      ? { width, height, channels: 4, data: keyed(rows, file.transparency) }
      : { width, height, channels: 3, data: rows };
  }
  if (colourType === 3) {
    const data = fromPalette(unpack(rows, file, rowBytes), file);
    return 'problem' in data ? data : { width, height, channels: 4, data };
  }
  const grey = colourType === 4 ? rows : unpack(rows, file, rowBytes);
  return { width, height, channels: 4, data: fromGrey(grey, file) };
}
