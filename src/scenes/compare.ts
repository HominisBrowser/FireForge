// SPDX-License-Identifier: EUPL-1.2
/**
 * Comparing two sets of scenes: the PNG files directly in two directories,
 * each named after its file.
 *
 * A scene present in both sets is the same, has changed, or was resized. Two
 * files with the same bytes, or the same image chunks, are the same without
 * being decoded. Otherwise the pixels decide: a pixel differs when one of its
 * channels differs by more than the tolerance, pixels inside a mask never
 * count, and the scene has changed when more than the tolerated share of its
 * pixels differ, or when the differing pixels are dense in one region
 * ({@link DENSE}): a reworded label is a small block of pixels in a large
 * picture, where antialiasing noise is spread thin over it. A scene with
 * differing pixels that is neither is `small`: listed so that the look can
 * rule it in or out, and never counted as differing. A file that cannot be
 * decoded is compared byte for byte. A scene named volatile is compared like
 * any other and listed apart; it never counts as differing.
 *
 * A scene only one set has was added or removed, unless the settings rename
 * it ({@link SceneSettings.renames}) or a removed and an added file hold the
 * same bytes: the two are then one scene under two names,
 * `renamed`, which does not count as differing either. A removed scene pairs
 * with one added scene at most: of several with its bytes, the one whose name
 * shares the most leading or trailing characters with it, then the first by
 * name. A volatile scene pairs with none.
 *
 * A rename the settings declare compares the picture of the old name with
 * that of the new one, as one scene under its new name with the old name kept
 * in `from`: unchanged it is `renamed`, otherwise it is changed, small or
 * resized like any other. A rename that does not apply (the old name still
 * exists, or the baseline has none, or the new name was not written or already
 * exists in the baseline) is a finding and is left out.
 *
 * Scenes are read one at a time, a few in flight, so memory is bounded by the
 * largest pictures and not by the size of a set.
 */
import { join } from 'node:path';

import { listDir, readBytes } from '../kernel/fs.js';
import { matchesAnyGlob, matchesGlob } from '../kernel/glob.js';
import { hashFile } from '../kernel/hash.js';
import { type Infer, s } from '../kernel/schema.js';
import { mapLimit } from '../kernel/time.js';
import { decodePng, type PngImage, readPng, sameEncoding } from './png.js';

/** Scenes compared at once: each holds two decoded pictures. */
const IN_FLIGHT = 4;

const EXTENSION = '.png';

/**
 * When differing pixels below the tolerated share still make a scene
 * `changed`: at least `pixels` of them, and at least `density` of the
 * rectangle that holds them all differ. Noise spread over a picture fills
 * almost none of its rectangle; a changed word or icon fills a tenth of it or
 * more.
 */
export const DENSE = { pixels: 64, density: 0.05 } as const;

const rect = s.array(s.int({ min: 0 }), { min: 4, max: 4 });
const size = s.array(s.int({ min: 1 }), { min: 2, max: 2 });

const changedScene = s.object({
  name: s.string(),
  /** The share of the scene's pixels that differ, or null for files compared byte for byte. */
  ratio: s.union(s.number({ min: 0, max: 1 }), s.literal(null)),
  /** How many pixels differ, or null. */
  pixels: s.union(s.int({ min: 0 }), s.literal(null)),
  /** The smallest rectangle holding every differing pixel, as `[x, y, width, height]`, or null. */
  box: s.union(rect, s.literal(null)),
  /** `[width, height]` of the scene, or null. */
  size: s.union(size, s.literal(null)),
  /** Why the files were compared byte for byte. */
  note: s.string().optional(),
  /** The name the baseline holds the scene under, when a rename declared in the settings applied. */
  from: s.string().optional(),
});

const resizedScene = s.object({
  name: s.string(),
  before: size,
  after: size,
  from: s.string().optional(),
});

const smallScene = s.object({
  name: s.string(),
  /** The share of the scene's pixels that differ. */
  ratio: s.number({ min: 0, max: 1 }),
  pixels: s.int({ min: 1 }),
  box: rect,
  size,
  from: s.string().optional(),
});

const volatileScene = s.object({
  name: s.string(),
  kind: s.enum(['changed', 'resized', 'added', 'removed']),
  ratio: s.union(s.number({ min: 0, max: 1 }), s.literal(null)),
  box: s.union(rect, s.literal(null)),
  from: s.string().optional(),
});

/** How many scenes each side held and how they compare. */
export const sceneCounts = s.object({
  before: s.int({ min: 0 }),
  after: s.int({ min: 0 }),
  same: s.int({ min: 0 }),
  changed: s.int({ min: 0 }),
  resized: s.int({ min: 0 }),
  added: s.int({ min: 0 }),
  removed: s.int({ min: 0 }),
  /** Scenes whose picture stands under another name: neither added nor removed. */
  renamed: s.int({ min: 0 }).default(0),
  /** Scenes with differing pixels that are too few and too scattered to count as changed. */
  small: s.int({ min: 0 }).default(0),
  volatile: s.int({ min: 0 }),
});

/** The document a comparison is written as: `scenes.json`, and `scenes diff --json`. */
export const scenesDocument = s.object({
  schemaVersion: s.literal(1),
  /** The gate lane the scenes are of, or null outside a gate. */
  lane: s.union(s.string(), s.literal(null)),
  /** The commit and tree a full gate compared, or null. */
  commit: s.union(s.string(), s.literal(null)),
  tree: s.union(s.string(), s.literal(null)),
  /** The commit whose stored set the scenes were compared with, or null when there was none. */
  baseline: s.union(s.string(), s.literal(null)),
  /** The directories compared; `before` is null when there was nothing to compare with. */
  before: s.union(s.string(), s.literal(null)),
  after: s.string(),
  tolerance: s.object({
    channel: s.int({ min: 0, max: 255 }),
    ratio: s.number({ min: 0, max: 1 }),
  }),
  counts: sceneCounts,
  /** Changed, resized, added and removed scenes together: what a person is asked to look at. */
  differing: s.int({ min: 0 }),
  changed: s.array(changedScene),
  resized: s.array(resizedScene),
  added: s.array(s.string()),
  removed: s.array(s.string()),
  /** The scenes whose file has the same bytes under another name, by the name before. */
  renamed: s.array(s.object({ from: s.string(), to: s.string() })).default([]),
  /** The scenes that differ below what counts as changed, largest first: not among `differing`. */
  small: s.array(smallScene).default([]),
  /** Why a declared rename was not applied, one line each. */
  findings: s.array(s.string()).default([]),
  volatile: s.array(volatileScene),
  /** The page showing the scenes side by side, or null when none was written. */
  page: s.union(s.string(), s.literal(null)),
  /** Differing scenes that also varied across stored runs, keyed by scene name. */
  history: s
    .record(
      s.object({
        /** Number of stored sets checked that contained this scene. */
        sets: s.int({ min: 2 }),
        /** Number of distinct file hashes seen across those stored sets. */
        distinct: s.int({ min: 2 }),
      })
    )
    .optional(),
  /** Why the comparison could not be made; the lists are then empty. */
  error: s.string().optional(),
});

/** A comparison as it is written. */
export type ScenesDocument = Infer<typeof scenesDocument>;

/** What two sets of scenes come to. */
export type SceneComparison = Pick<
  ScenesDocument,
  | 'before'
  | 'after'
  | 'tolerance'
  | 'counts'
  | 'differing'
  | 'changed'
  | 'resized'
  | 'added'
  | 'removed'
  | 'renamed'
  | 'small'
  | 'findings'
  | 'volatile'
>;

/** How scenes are compared: a lane's `scenes` declaration has this shape. */
export interface SceneSettings {
  tolerance: { channel: number; ratio: number };
  /** Rectangles `[x, y, width, height]` left out of the scenes whose name matches `scene`. */
  masks?: readonly { scene: string; rect: readonly number[] }[] | undefined;
  /** Globs of scenes that vary from run to run. */
  volatile?: readonly string[] | undefined;
  /** Scenes that took another name: the name in the baseline, then the name now. */
  renames?: Readonly<Record<string, string>> | undefined;
}

/**
 * The scenes of a directory: the name of every PNG file directly in it,
 * sorted. A directory that does not exist has none.
 *
 * @param dir - The directory
 */
export async function sceneNames(dir: string): Promise<string[]> {
  return (await listDir(dir))
    .filter(
      (entry) =>
        entry.kind === 'file' &&
        entry.name.endsWith(EXTENSION) &&
        entry.name.length > EXTENSION.length
    )
    .map((entry) => entry.name.slice(0, -EXTENSION.length));
}

/**
 * The file of a scene.
 *
 * @param dir - The directory of the set
 * @param name - The scene
 */
export const sceneFile = (dir: string, name: string): string => join(dir, `${name}${EXTENSION}`);

/** The stretches `[from, to)` of row `y` that no mask covers. */
function openSpans(
  masks: readonly (readonly number[])[],
  y: number,
  width: number
): [number, number][] {
  const covered = masks
    .filter(([, top = 0, , height = 0]) => y >= top && y < top + height)
    .map(([left = 0, , wide = 0]): [number, number] => [left, left + wide])
    .sort((a, b) => a[0] - b[0]);
  const spans: [number, number][] = [];
  let x = 0;
  for (const [from, to] of covered) {
    if (from > x) spans.push([x, Math.min(from, width)]);
    x = Math.max(x, to);
  }
  if (x < width) spans.push([x, width]);
  return spans;
}

/**
 * Counts the pixels in which two pictures of the same size differ.
 *
 * @param a - One picture
 * @param b - The other
 * @param channel - A pixel differs when one of its channels differs by more than this
 * @param masks - Rectangles `[x, y, width, height]` whose pixels never count
 * @returns The number of differing pixels and the smallest rectangle holding them all
 */
export function diffPixels(
  a: PngImage,
  b: PngImage,
  channel: number,
  masks: readonly (readonly number[])[] = []
): { pixels: number; box: [number, number, number, number] | null } {
  const { width, height } = a;
  const [stepA, stepB] = [a.channels, b.channels];
  const [dataA, dataB] = [a.data, b.data];
  let pixels = 0;
  let [left, top, right, bottom] = [width, height, -1, -1];
  const whole: [number, number][] = [[0, width]];
  for (let y = 0; y < height; y += 1) {
    const rowA = y * width * stepA;
    const rowB = y * width * stepB;
    // Most rows of two screenshots are the same bytes, which costs one native comparison.
    if (
      stepA === stepB &&
      Buffer.compare(
        dataA.subarray(rowA, rowA + width * stepA),
        dataB.subarray(rowB, rowB + width * stepB)
      ) === 0
    ) {
      continue;
    }
    for (const [from, to] of masks.length === 0 ? whole : openSpans(masks, y, width)) {
      for (let x = from; x < to; x += 1) {
        const at = rowA + x * stepA;
        const bt = rowB + x * stepB;
        const alphaA = stepA === 4 ? (dataA[at + 3] as number) : 255;
        const alphaB = stepB === 4 ? (dataB[bt + 3] as number) : 255;
        if (
          Math.abs((dataA[at] as number) - (dataB[bt] as number)) > channel ||
          Math.abs((dataA[at + 1] as number) - (dataB[bt + 1] as number)) > channel ||
          Math.abs((dataA[at + 2] as number) - (dataB[bt + 2] as number)) > channel ||
          Math.abs(alphaA - alphaB) > channel
        ) {
          pixels += 1;
          if (x < left) left = x;
          if (x > right) right = x;
          if (y < top) top = y;
          bottom = y;
        }
      }
    }
  }
  return {
    pixels,
    box: pixels === 0 ? null : [left, top, right - left + 1, bottom - top + 1],
  };
}

type Changed = ScenesDocument['changed'][number];
type Resized = ScenesDocument['resized'][number];
type Small = ScenesDocument['small'][number];

/** How one scene present in both sets compares. */
type Finding =
  | { kind: 'same' }
  | ({ kind: 'changed' } & Omit<Changed, 'name'>)
  | ({ kind: 'small' } & Omit<Small, 'name'>)
  | ({ kind: 'resized' } & Omit<Resized, 'name'>);

/** Whether `pixels` differing pixels fill enough of the rectangle that holds them to be a change. */
function isDense(pixels: number, box: readonly [number, number, number, number]): boolean {
  return pixels >= DENSE.pixels && pixels / (box[2] * box[3]) >= DENSE.density;
}

/** Two files that differ and whose pixels were not read. */
const byBytes = (which: string, why: string): Finding => ({
  kind: 'changed',
  ratio: null,
  pixels: null,
  box: null,
  size: null,
  note: `${which} was not decoded (${why}); the files were compared byte for byte`,
});

/** Compares the scene `name` of the set after with the scene `was` of the set before. */
async function compareScene(
  name: string,
  was: string,
  dirs: { before: string; after: string },
  settings: SceneSettings
): Promise<Finding> {
  const [before, after] = await Promise.all([
    readBytes(sceneFile(dirs.before, was)),
    readBytes(sceneFile(dirs.after, name)),
  ]);
  if (before.equals(after)) return { kind: 'same' };
  const [fileA, fileB] = [readPng(before), readPng(after)];
  if ('problem' in fileA) return byBytes('the picture before', fileA.problem);
  if ('problem' in fileB) return byBytes('the picture after', fileB.problem);
  if (fileA.width !== fileB.width || fileA.height !== fileB.height) {
    return {
      kind: 'resized',
      before: [fileA.width, fileA.height],
      after: [fileB.width, fileB.height],
    };
  }
  if (sameEncoding(fileA, fileB)) return { kind: 'same' };
  const [imageA, imageB] = await Promise.all([decodePng(fileA), decodePng(fileB)]);
  if ('problem' in imageA) return byBytes('the picture before', imageA.problem);
  if ('problem' in imageB) return byBytes('the picture after', imageB.problem);
  const masks = (settings.masks ?? [])
    .filter((mask) => matchesGlob(name, mask.scene))
    .map((mask) => mask.rect);
  const { pixels, box } = diffPixels(imageA, imageB, settings.tolerance.channel, masks);
  if (box === null) return { kind: 'same' };
  const ratio = pixels / (imageA.width * imageA.height);
  const found = { ratio, pixels, box, size: [imageA.width, imageA.height] as [number, number] };
  return ratio > settings.tolerance.ratio || isDense(pixels, box)
    ? { kind: 'changed', ...found }
    : { kind: 'small', ...found };
}

/** How many characters two names share at their start, or at their end when those are more. */
function sharedLength(a: string, b: string): number {
  const run = (at: (text: string, index: number) => string | undefined): number => {
    let length = 0;
    while (length < Math.min(a.length, b.length) && at(a, length) === at(b, length)) length += 1;
    return length;
  };
  return Math.max(
    run((text, index) => text[index]),
    run((text, index) => text[text.length - 1 - index])
  );
}

/** Takes each removed scene whose bytes an added scene holds out of both lists, as one renamed scene. */
async function pairRenamed(result: SceneComparison, before: string, after: string): Promise<void> {
  if (result.removed.length === 0 || result.added.length === 0) return;
  const digests = (dir: string, names: string[]): Promise<string[]> =>
    mapLimit(names, IN_FLIGHT, (name) => hashFile(sceneFile(dir, name)));
  const [gone, come] = [await digests(before, result.removed), await digests(after, result.added)];
  const free = new Map(result.added.map((name, index) => [name, come[index]]));
  result.removed = result.removed.filter((from, index) => {
    const [to] = [...free.keys()]
      .filter((name) => free.get(name) === gone[index])
      .sort((a, b) => sharedLength(from, b) - sharedLength(from, a) || (a < b ? -1 : 1));
    if (to === undefined) return true;
    free.delete(to);
    result.renamed.push({ from, to });
    return false;
  });
  result.added = [...free.keys()];
}

/**
 * Which declared renames apply, as the new name to the old, and why each
 * other one does not.
 */
function planRenames(
  renames: Readonly<Record<string, string>>,
  old: ReadonlySet<string>,
  now: ReadonlySet<string>
): { applied: Map<string, string>; findings: string[] } {
  const applied = new Map<string, string>();
  const findings: string[] = [];
  for (const [from, to] of Object.entries(renames).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const why = now.has(from)
      ? `${from} still exists under its old name`
      : !old.has(from)
        ? `the baseline has no scene named ${from}, so the entry has done its work`
        : !now.has(to)
          ? `no scene named ${to} was written`
          : old.has(to)
            ? `the baseline already has a scene named ${to}`
            : undefined;
    if (why === undefined) applied.set(to, from);
    else findings.push(`The rename of ${from} to ${to} does not apply: ${why}.`);
  }
  return { applied, findings };
}

/**
 * Compares the scenes of two directories.
 *
 * @param before - The directory of the set to compare with
 * @param after - The directory of the set that is judged
 * @param settings - The tolerance, the masks and the volatile scenes
 * @returns The scenes that differ, each list sorted by name, the changed ones largest change first
 */
export async function compareScenes(
  before: string,
  after: string,
  settings: SceneSettings
): Promise<SceneComparison> {
  const [old, now] = [new Set(await sceneNames(before)), new Set(await sceneNames(after))];
  const renames = planRenames(settings.renames ?? {}, old, now);
  const renamedAway = new Set(renames.applied.values());
  const names = [...new Set([...old, ...now])].filter((name) => !renamedAway.has(name)).sort();
  const isVolatile = (name: string): boolean => matchesAnyGlob(name, settings.volatile ?? []);
  const result: SceneComparison = {
    before,
    after,
    tolerance: { channel: settings.tolerance.channel, ratio: settings.tolerance.ratio },
    counts: {
      before: old.size,
      after: now.size,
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
    renamed: [],
    small: [],
    findings: renames.findings,
    volatile: [],
  };
  const findings = await mapLimit(names, IN_FLIGHT, async (name) =>
    renames.applied.has(name)
      ? compareScene(name, renames.applied.get(name) ?? name, { before, after }, settings)
      : !old.has(name)
        ? { kind: 'added' as const }
        : !now.has(name)
          ? { kind: 'removed' as const }
          : compareScene(name, name, { before, after }, settings)
  );
  findings.forEach((finding, index) => {
    const name = names[index] ?? '';
    const was = renames.applied.get(name);
    const from = was === undefined ? {} : { from: was };
    if (was !== undefined && finding.kind === 'same') {
      // The picture is the same under the new name: a rename, which owes no look.
      result.renamed.push({ from: was, to: name });
      return;
    }
    // A volatile scene is expected to differ a little: only a change worth counting is listed.
    if (finding.kind === 'same' || (finding.kind === 'small' && isVolatile(name))) {
      result.counts.same += 1;
    } else if (finding.kind === 'small') {
      result.small.push({
        name,
        ratio: finding.ratio,
        pixels: finding.pixels,
        box: finding.box,
        size: finding.size,
        ...from,
      });
    } else if (isVolatile(name)) {
      result.volatile.push({
        name,
        kind: finding.kind,
        ratio: finding.kind === 'changed' ? finding.ratio : null,
        box: finding.kind === 'changed' ? finding.box : null,
        ...from,
      });
    } else if (finding.kind === 'changed') {
      result.changed.push({
        name,
        ratio: finding.ratio,
        pixels: finding.pixels,
        box: finding.box,
        size: finding.size,
        ...(finding.note === undefined ? {} : { note: finding.note }),
        ...from,
      });
    } else if (finding.kind === 'resized') {
      result.resized.push({ name, before: finding.before, after: finding.after, ...from });
    } else {
      result[finding.kind].push(name);
    }
  });
  await pairRenamed(result, before, after);
  result.renamed.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  // Files compared byte for byte have no figure and need a look most of all.
  result.changed.sort((a, b) => (b.ratio ?? 2) - (a.ratio ?? 2));
  result.small.sort((a, b) => b.ratio - a.ratio);
  for (const kind of [
    'changed',
    'resized',
    'added',
    'removed',
    'renamed',
    'small',
    'volatile',
  ] as const) {
    result.counts[kind] = result[kind].length;
  }
  result.differing =
    result.counts.changed + result.counts.resized + result.counts.added + result.counts.removed;
  return result;
}

/**
 * The counts of a comparison as a person reads them:
 * `12 changed, 1 resized, 4 added, 0 removed, 3 renamed, 2 small, 24 volatile`.
 *
 * @param counts - From the comparison
 */
export function describeCounts(counts: ScenesDocument['counts']): string {
  return `${counts.changed} changed, ${counts.resized} resized, ${counts.added} added, ${counts.removed} removed, ${counts.renamed} renamed, ${counts.small} small, ${counts.volatile} volatile`;
}
