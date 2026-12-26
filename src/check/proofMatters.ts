// SPDX-License-Identifier: EUPL-1.2
/**
 * Whether a changed input of a control can change how its test runs or
 * what its mutation meets (`proofReach.ts`). Some inputs count as a whole
 * file because they can, but most of their changes cannot: a `moz.build`
 * that registers the test's manifest also lists every module of its
 * directory. Those are read on both trees, and a change that reaches
 * nothing of the control's is not counted. Every other input counts
 * whenever it changed, and whatever cannot be read counts.
 */
import { posix as posixPath } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { isRecord, parseJson } from '../kernel/json.js';
import { mozBuildEntryChanges } from '../mozbuild/mozbuild.js';
import {
  asText,
  blobsAt,
  type CausedChange,
  componentsDir,
  type Context,
  type Inputs,
  inRepository,
  under,
} from './proofContext.js';

type Trees = { proof: string; head: string };

/**
 * A file's text on the proof's tree and on the head's: undefined for a tree
 * that does not hold it, null for one where it is no text.
 */
async function textsOf(
  context: Context,
  trees: Trees,
  path: string
): Promise<[string | null | undefined, string | null | undefined]> {
  const read = async (tree: string): Promise<string | null | undefined> => {
    const bytes = (await blobsAt(context, tree, [path])).get(path);
    return bytes === undefined ? undefined : asText(bytes);
  };
  return [await read(trees.proof), await read(trees.head)];
}

/** What changed in one file between the two trees, read once per judgement whatever the control. */
function changeOf<T>(
  context: Context,
  trees: Trees,
  key: string,
  judge: () => Promise<T>
): Promise<T> {
  const known = context.changes.get(`${trees.proof}\0${trees.head}\0${key}`);
  if (known !== undefined) return known as Promise<T>;
  const reading = judge();
  context.changes.set(`${trees.proof}\0${trees.head}\0${key}`, reading);
  return reading;
}

/**
 * Whether a changed input can change how the control's test runs or what
 * its mutation meets. Only the `moz.build` files and `furnace.json` are read
 * for that; every other input matters whenever it changed. Whatever cannot
 * be read matters.
 *
 * @param context - The judgement's context
 * @param inputs - The control's inputs
 * @param trees - The tree the proof was made on and the tree it is weighed for
 * @param change - A changed input of the control, with what it is to it
 * @param reach - What the components the diff patches reach, as repository paths; undefined when it cannot be read
 */
export async function matters(
  context: Context,
  inputs: Inputs,
  trees: Trees,
  change: CausedChange,
  reach: () => Promise<string[] | undefined>
): Promise<boolean> {
  try {
    switch (change.cause) {
      case 'moz.build':
        return await mozBuildMatters(context, inputs, trees, change.path);
      case 'furnace.json':
        return await furnaceMatters(context, inputs, trees, change.path, reach);
      default:
        return true;
    }
  } catch {
    return true;
  }
}

/** Characters that make a list entry a pattern rather than one path. */
const PATTERN = /[*?[\]{}@]/;

/**
 * Whether a `moz.build` change can change how the control's test runs. It
 * can unless the two versions differ only in entries of the lists of test
 * manifests and script modules (`mozBuildEntryChanges`), no changed test
 * manifest lies in the directory of the control's test or one above it
 * (where a manifest could list the test or include its manifest), and no
 * changed script module is a file the control's diff patches. An entry that
 * is a pattern, is rooted, or leaves the directory matters, and so does a
 * `moz.build` one of the trees does not hold or holds as no text.
 */
async function mozBuildMatters(
  context: Context,
  inputs: Inputs,
  trees: Trees,
  path: string
): Promise<boolean> {
  const changes = await changeOf(context, trees, `moz.build\0${path}`, async () => {
    const [before, after] = await textsOf(context, trees, path);
    return typeof before === 'string' && typeof after === 'string'
      ? mozBuildEntryChanges(before, after)
      : undefined;
  });
  if (changes === undefined) return true;
  const directory = posixPath.dirname(path);
  return changes.some((entry) => {
    if (PATTERN.test(entry.value) || /^[!/]/.test(entry.value)) return true;
    const target = posixPath.normalize(posixPath.join(directory, entry.value));
    if (target === '..' || target.startsWith('../')) return true;
    if (!entry.manifest) return inputs.files.get(target) === 'patched';
    const holder = posixPath.dirname(target);
    return inputs.places.some(
      (place) => place.directory === holder || place.directory.startsWith(`${holder}/`)
    );
  });
}

/**
 * The keys of `furnace.json` that no deployment reads: they steer validation,
 * the token checks, how a component is named when it is created and the
 * typing files written into the checkout, not what is written into the
 * engine. `componentPrefix` and `tokenHostDocuments` are not in the schema,
 * and stay here because a stored proof may rest on a commit that sets them.
 */
const UNDEPLOYED: ReadonlySet<string> = new Set([
  'componentPrefix',
  'minComponents',
  'optInChecks',
  'platformPrefixes',
  'runtimeVariables',
  'tokenAllowlist',
  'tokenFile',
  'tokenHostDocuments',
  'tokenPrefix',
  'typecheckJsconfig',
  'typecheckTagMap',
  'validationExceptions',
]);

/** Where a component entry deploys: `targetPath` of a custom one, `basePath` of an override. */
const DEPLOYS_TO: Readonly<Record<string, string>> = {
  custom: 'targetPath',
  overrides: 'basePath',
};

/** Two `furnace.json` documents read as objects, and what differs between them. */
interface FurnaceChange {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  /** The keys a deployment may read that differ. */
  keys: string[];
  /** The entries of `custom` and `overrides` that differ, by `<section>/<name>`. */
  components: string[];
}

/**
 * What differs between two `furnace.json` documents. Undefined when either
 * is not an object, or a component section is not one.
 */
function furnaceChange(before: unknown, after: unknown): FurnaceChange | undefined {
  if (!isRecord(before) || !isRecord(after)) return undefined;
  const keys: string[] = [];
  const components: string[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (UNDEPLOYED.has(key) || isDeepStrictEqual(before[key], after[key])) continue;
    if (DEPLOYS_TO[key] === undefined) {
      keys.push(key);
      continue;
    }
    const was = before[key] ?? {};
    const now = after[key] ?? {};
    if (!isRecord(was) || !isRecord(now)) return undefined;
    for (const name of new Set([...Object.keys(was), ...Object.keys(now)])) {
      if (!isDeepStrictEqual(was[name], now[name])) components.push(`${key}/${name}`);
    }
  }
  return { before, after, keys, components };
}

/**
 * The engine directories a component entry deploys to in either document;
 * undefined when one that holds the entry does not say where as text.
 */
function deploysTo(change: FurnaceChange, component: string): string[] | undefined {
  const [section = '', name = ''] = component.split('/');
  const key = DEPLOYS_TO[section];
  const places: string[] = [];
  for (const document of [change.before, change.after]) {
    const entries = document[section];
    if (key === undefined || !isRecord(entries)) continue;
    const entry = entries[name];
    if (entry === undefined) continue;
    const place = isRecord(entry) ? entry[key] : undefined;
    if (typeof place !== 'string') return undefined;
    places.push(posixPath.normalize(place).replace(/\/+$/, ''));
  }
  return places;
}

/** Whether two engine directories are one, or one holds the other. */
const overlap = (a: string, b: string): boolean =>
  a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`) || a === '.' || b === '.';

/**
 * Whether a `furnace.json` change can change what a control on a component
 * meets. It can unless every key that differs is one no deployment reads,
 * or an entry of `custom` or `overrides` of a component the patched ones do
 * not reach (their directories, what they include and the components they
 * name, on either tree) that deploys, before and after, nowhere a reached
 * one does. It always can for a control that counts every component, when
 * either version does not read as an object, and when what the patched
 * components reach, or where a changed entry deploys, cannot be read.
 */
async function furnaceMatters(
  context: Context,
  inputs: Inputs,
  trees: Trees,
  path: string,
  reach: () => Promise<string[] | undefined>
): Promise<boolean> {
  if (inputs.components.size === 0 || [...inputs.directories.values()].includes('components-all')) {
    return true;
  }
  const change = await changeOf(context, trees, `furnace\0${path}`, async () => {
    const [before, after] = await textsOf(context, trees, path);
    if (typeof before !== 'string' || typeof after !== 'string') return undefined;
    return furnaceChange(
      parseJson(before, { source: 'furnace.json' }),
      parseJson(after, { source: 'furnace.json' })
    );
  });
  if (change === undefined || change.keys.length > 0) return true;
  if (change.components.length === 0) return false;
  const reached = await reach();
  if (reached === undefined) return true;
  const components = inRepository(context, componentsDir(context.project));
  const isReached = (component: string): boolean => under(reached, `${components}/${component}`);
  if (change.components.some(isReached)) return true;
  // An entry of another component that deploys where a reached one does could replace what the mutation lands in.
  const reachedPlaces: string[] = [];
  for (const section of Object.keys(DEPLOYS_TO)) {
    for (const document of [change.before, change.after]) {
      const entries = document[section];
      if (!isRecord(entries)) continue;
      for (const name of Object.keys(entries)) {
        if (!isReached(`${section}/${name}`)) continue;
        const places = deploysTo(change, `${section}/${name}`);
        if (places === undefined) return true;
        reachedPlaces.push(...places);
      }
    }
  }
  return change.components.some((component) => {
    const places = deploysTo(change, component);
    return (
      places === undefined ||
      places.some((place) => reachedPlaces.some((other) => overlap(place, other)))
    );
  });
}
