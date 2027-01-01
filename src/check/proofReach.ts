// SPDX-License-Identifier: EUPL-1.2
/**
 * Which changed paths are inputs of a control (`proofs.ts`): what its
 * regular test reaches through the manifests of its directory, those above
 * that list it and the scripts it loads, what the components its diff patches
 * reach, and, where that cannot be bounded, every file beside the test.
 */
import { basename, posix as posixPath } from 'node:path';

import { listTree } from '../git/objects.js';
import { hash } from '../kernel/hash.js';
import { resolveManifestPath } from '../mozbuild/paths.js';
import { installedPaths, listTests } from '../mozbuild/testManifest.js';
import { fragmentIncludes } from '../syntax/fragments.js';
import { functionsReached } from './headFunctions.js';
import {
  asText,
  blobsAt,
  type Context,
  type InputCause,
  type InputChange,
  type Inputs,
  inRepository,
  type Listing,
  type Narrow,
  readingOf,
  type ScriptReading,
  type Side,
  type TestPlace,
  under,
} from './proofContext.js';
import { componentsDir, filesAt, heldFiles, landing, type Root } from './proofMapping.js';
import { matters } from './proofMatters.js';
import { installedFrom, isTestFile, withoutHeaders } from './testDirectory.js';
import {
  harnessPaths,
  type Load,
  manifestShare,
  namesAFile,
  type Script,
  scriptConstants,
  scriptLoads,
} from './testLoads.js';

/** Whether a file is a script another may load. */
const isScript = (path: string): boolean => /\.m?js$/.test(path);

/** Whether a test lies in a directory that holds the one test a control runs alone. */
const alone = (place: TestPlace, path: string): boolean =>
  place.test !== undefined && path.startsWith(`${place.directory}/`);

/** The files and test manifests a tree holds below the roots of a control, read once per judgement. */
function heldIn(context: Context, { roots }: Inputs, tree: string): ReturnType<typeof heldFiles> {
  const key = [tree, ...roots.flatMap(({ directory, engine }) => [directory, engine])].join('\0');
  const known = context.held.get(key);
  if (known !== undefined) return known;
  const reading = heldFiles(context.repository ?? context.project.root, tree, roots);
  context.held.set(key, reading);
  return reading;
}

/** What a changed path is to the control when it counts whatever it holds; undefined when its content decides. */
function whole(inputs: Inputs, held: ReadonlySet<string>, path: string): InputCause | undefined {
  const file = inputs.files.get(path);
  if (file !== undefined) return file;
  for (const [directory, cause] of inputs.directories) if (under([directory], path)) return cause;
  return held.has(path) && inputs.manifestDirectories.includes(posixPath.dirname(path))
    ? 'other'
    : undefined;
}

/** A directory of one tree, read once per judgement; `ahead` reads the texts of its scripts and tests with it. */
function listingAt(
  context: Context,
  inputs: Inputs,
  tree: string,
  directory: string,
  ahead = true
): Promise<Listing> {
  const key = `${tree}\0${directory}\0${ahead ? 'texts' : 'manifests'}`;
  const known = context.listings.get(key);
  if (known !== undefined) return known;
  const reading = (async (): Promise<Listing> => {
    const held = await heldIn(context, inputs, tree);
    const files = [...held.files].filter((path) => path.startsWith(`${directory}/`));
    const manifests = files.filter((path) => held.manifests.has(path));
    // The texts a judgement of this directory reads, in one read.
    const blobs = await blobsAt(
      context,
      tree,
      files.filter(
        (path) =>
          held.manifests.has(path) || (ahead && (isScript(path) || isTestFile(basename(path))))
      )
    );
    return {
      files,
      manifests: new Map(
        manifests.map((path) => {
          const bytes = blobs.get(path);
          return [path, bytes === undefined ? null : asText(bytes)];
        })
      ),
    };
  })();
  context.listings.set(key, reading);
  return reading;
}

/** The manifests above a place that list its test, or without one a test below its directory. */
async function manifestsAbove(
  context: Context,
  inputs: Inputs,
  tree: string,
  { root, directory, test }: TestPlace
): Promise<[string, string | null][]> {
  if (directory === root) return [];
  const { manifests } = await listingAt(context, inputs, tree, root, false);
  return [...manifests].filter(
    ([path, text]) =>
      directory.startsWith(`${posixPath.dirname(path)}/`) &&
      (text === null ||
        listTests(path, text).some((listed) =>
          test === undefined ? listed.startsWith(`${directory}/`) : listed === test
        ))
  );
}

/** The engine path of a manifest that applies to a place, below its directory or above it. */
const engineOf = (place: TestPlace, manifest: string): string =>
  posixPath.join(place.engine, posixPath.relative(place.directory, manifest));

async function sideAt(
  context: Context,
  inputs: Inputs,
  tree: string,
  place: TestPlace
): Promise<Side> {
  const { files, manifests } = await listingAt(context, inputs, tree, place.directory);
  const above = await manifestsAbove(context, inputs, tree, place);
  const bytes =
    place.test === undefined
      ? undefined
      : (await blobsAt(context, tree, [place.test])).get(place.test);
  return {
    files,
    manifests: new Map([...manifests, ...above]),
    test: bytes === undefined ? undefined : asText(bytes),
  };
}

/** A place on a proof's tree and on the gated one; undefined when git could not read it. */
function sidesOf(
  context: Context,
  inputs: Inputs,
  trees: { proof: string; head: string },
  place: TestPlace
): Promise<[Side, Side] | undefined> {
  const key = `${trees.proof}\0${place.directory}\0${place.test ?? ''}`;
  const known = context.places.get(key);
  if (known !== undefined) return known;
  const reading = Promise.all([
    sideAt(context, inputs, trees.proof, place),
    sideAt(context, inputs, trees.head, place),
  ]).then(
    ([before, after]): [Side, Side] => [before, after],
    () => undefined
  );
  context.places.set(key, reading);
  return reading;
}

/** What a place's files and manifests reach beyond what counts whole there. */
interface Reach {
  /** Whether a test beside the control's own counts: the test or a manifest names it, or it cannot be told. */
  names: (path: string) => boolean;
  /** Repository paths that count with everything beneath them. */
  prefixes: string[];
}

/** What a place reaches, judged on both trees; undefined when git could not read it. */
async function reachOf(
  context: Context,
  inputs: Inputs,
  trees: { proof: string; head: string },
  place: TestPlace
): Promise<Reach | undefined> {
  const sides = await sidesOf(context, inputs, trees, place);
  if (sides === undefined) return undefined;
  const manifests = sides.flatMap((side) => [...side.manifests]);
  // A test that cannot be read as text, or is on neither tree, or a manifest that is not text: nothing says what it names.
  const unreadable =
    manifests.some(([, text]) => text === null) ||
    (place.test !== undefined &&
      (sides.some((side) => side.test === null) || sides.every((side) => side.test === undefined)));
  const texts = [
    ...sides.flatMap((side) => (typeof side.test === 'string' ? [side.test] : [])),
    ...manifests.flatMap(([, text]) => (text === null ? [] : [withoutHeaders(text)])),
  ];
  const prefixes = new Set<string>();
  let everything = false;
  for (const [path, text] of manifests) {
    if (text === null) {
      everything = true;
      continue;
    }
    const manifest = engineOf(place, path);
    const { paths, unread } = installedPaths(manifest, text);
    const installed = installedFrom(manifest, paths, unread);
    everything ||= installed.everything;
    for (const prefix of installed.prefixes) {
      const within =
        place.engine === '' || prefix === place.engine || prefix.startsWith(`${place.engine}/`);
      if (within) continue;
      for (const root of inputs.roots) {
        const found = landing(root, prefix === '' ? '.' : prefix);
        if (found !== undefined) prefixes.add(found.directory);
      }
    }
  }
  if (everything) for (const root of inputs.roots) prefixes.add(root.directory);
  return {
    names: (path) => unreadable || texts.some((text) => text.includes(basename(path))),
    prefixes: [...prefixes],
  };
}

/** A name that carries a scheme is an address of the built application, not a file beside the test. */
const SCHEME = /^[a-z][\w+.-]*:/i;

/**
 * What a regular test reaches on two trees, or undefined when that cannot be
 * bounded: the parts that apply to it of the manifests of its directory and
 * of those above that list it (the keys before the first table, `[DEFAULT]`,
 * every `include:` table and its own), what those parts install, and the
 * scripts it loads: `head.js` of its directory, the `head` entries of those
 * parts, and what it and each of these load with `loadSubScript`, followed
 * while each load's name can be placed. A file of the directory that the test
 * or one of those scripts names counts as well. Undefined when the test or a manifest or a loaded
 * script is no text, a script does not parse, a manifest value was not
 * read, a load's name is assembled at run time or names no file that is
 * there, or no manifest of the directory or above lists the test.
 */
async function narrowReach(
  context: Context,
  inputs: Inputs,
  trees: { proof: string; head: string },
  place: TestPlace & { test: string }
): Promise<Narrow | undefined> {
  const sides = await sidesOf(context, inputs, trees, place);
  if (sides === undefined || sides.some((side) => side.test === null)) return undefined;
  if (sides.every((side) => side.test === undefined)) return undefined;
  const shared = manifestReach(inputs, sides, place);
  if (shared === undefined) return undefined;
  const files = new Set([...sides.flatMap((side) => side.files), ...shared.sharedSupportFiles]);
  const head = `${place.directory}/head.js`;
  const scripts = [place.test, ...(files.has(head) ? [head] : []), ...shared.heads];
  const beside = installedBeside(inputs, sides, place);
  const counted = await loadReach(
    context,
    trees,
    { files, beside, roots: inputs.roots, place },
    scripts
  );
  if (counted === undefined) return undefined;
  return { ...counted, prefixes: shared.prefixes, manifests: shared.manifests };
}

/**
 * What the manifests of a test's directory and above give it on two trees:
 * where what they install for it lies, which manifests differ in the part
 * that applies to it, and the heads they name. Undefined when a manifest is
 * no text or does not read, an installed path cannot be placed, or none lists
 * the test.
 */
function manifestReach(
  inputs: Inputs,
  sides: readonly Side[],
  place: TestPlace & { test: string }
):
  | {
      prefixes: string[];
      sharedSupportFiles: string[];
      manifests: Narrow['manifests'];
      heads: string[];
    }
  | undefined {
  const { test } = place;
  const prefixes = new Set<string>();
  const sharedSupportFiles = new Set<string>();
  const manifests: Narrow['manifests'] = new Set();
  const heads: string[] = [];
  let listed = false;
  for (const path of new Set(sides.flatMap((side) => [...side.manifests.keys()]))) {
    const texts = sides.map((side) => side.manifests.get(path));
    if (texts.some((text) => text === null)) return undefined;
    const both = texts.map((text) =>
      typeof text === 'string' ? manifestShare(path, text, test) : undefined
    );
    const shares = both.flatMap((share) => (share === undefined ? [] : [share]));
    if (shares.some((share) => share.unread)) return undefined;
    if (both[0]?.projection !== both[1]?.projection) manifests.add(path);
    const engine = engineOf(place, path);
    for (const share of shares.filter((one) => one.projection !== undefined)) {
      listed = true;
      const installed = installedFrom(engine, share.installed, false);
      if (installed.everything) return undefined;
      if (share.heads.some((one) => /[*?[\]{}@]/.test(one))) return undefined;
      for (const prefix of installed.prefixes) {
        for (const root of inputs.roots) {
          const found = landing(root, prefix === '' ? '.' : prefix);
          if (found !== undefined) prefixes.add(found.directory);
        }
      }
      const optional = installedFrom(engine, share.sharedSupport, false);
      if (optional.everything) return undefined;
      for (const file of optional.prefixes) {
        for (const repoPath of filesAt(inputs.roots, file)) sharedSupportFiles.add(repoPath);
      }
      for (const file of installedFrom(engine, share.heads, false).prefixes) {
        heads.push(...filesAt(inputs.roots, file));
      }
    }
  }
  return listed
    ? {
        prefixes: [...prefixes],
        sharedSupportFiles: [...sharedSupportFiles],
        manifests,
        heads,
      }
    : undefined;
}

/**
 * The files the manifests of a test's directory install beside its tests
 * from outside the directory, by the file name they are installed under,
 * on either tree. The build installs a support file that lies outside the
 * manifest's directory into the tests' directory under its own name, so a
 * load of that name from the running test's directory reaches it. `head`
 * and `tail` entries are taken as well, which can only add files. An entry
 * that is a pattern, or that names a file only by reference (`!`), is not
 * one.
 */
function installedBeside(
  inputs: Inputs,
  sides: readonly Side[],
  place: TestPlace
): Map<string, string[]> {
  const beside = new Map<string, string[]>();
  for (const [path, text] of sides.flatMap((side) => [...side.manifests])) {
    if (text === null) continue;
    const manifest = engineOf(place, path);
    for (const written of installedPaths(manifest, text).paths) {
      if (written.startsWith('!')) continue;
      const engine = resolveManifestPath(manifest, written)?.exact;
      if (engine === undefined) continue;
      const name = posixPath.basename(engine);
      const files = filesAt(inputs.roots, engine);
      beside.set(name, [...new Set([...(beside.get(name) ?? []), ...files])]);
    }
  }
  return beside;
}

/** Where a test's loads are looked for: the files of its directory on either tree, what is installed beside them, and where the checkout lands. */
interface LoadPlace {
  files: ReadonlySet<string>;
  /** Files installed beside the tests from outside the directory, by the name they are installed under. */
  beside: ReadonlyMap<string, readonly string[]>;
  roots: readonly Root[];
  place: TestPlace;
}

/**
 * The files one load reaches: a harness address by its engine path, a name
 * by the files of the test's directory it ends in. An address of the built
 * application (another scheme) is product code, which no proof follows.
 * Undefined when the name cannot be placed.
 */
function placed(load: Load, where: LoadPlace): string[] | undefined {
  if (load.kind === 'unknown') return undefined;
  if (load.kind === 'exact' && SCHEME.test(load.value)) {
    return harnessPaths(load.value).flatMap((engine) => filesAt(where.roots, engine));
  }
  // The slash after a directory found at run time is no root: `${dir}/helper.js`.
  const written = load.kind === 'tail' ? load.value.replace(/^\/+/, '') : load.value;
  const tail = posixPath.normalize(written).replace(/^(?:\.\/)+/, '');
  if (!namesAFile(tail) || tail.startsWith('../')) return undefined;
  const found = [
    ...[...where.files].filter((file) => file.endsWith(`/${tail}`)),
    ...(where.beside.get(tail) ?? []),
  ];
  return found.length === 0 ? undefined : found;
}

/** The known constants a script can use, as a key: those among the names it binds nowhere. */
const usedKey = (reading: ScriptReading, known: ReadonlyMap<string, string | null>): string =>
  JSON.stringify([...known].filter(([name]) => reading.script.free.has(name)));

/** What a script yields under the constants known where it is read, worked out once per key. */
function yielded<T>(
  cache: Map<string, T>,
  reading: ScriptReading,
  known: ReadonlyMap<string, string | null>,
  work: (script: Script) => T | undefined
): T | undefined {
  const key = usedKey(reading, known);
  if (!cache.has(key)) {
    const value = work(reading.script);
    if (value !== undefined) cache.set(key, value);
    return value;
  }
  return cache.get(key);
}

/** Text/markup/script fixture extensions scanned transitively when named from a test or support file. */
const SCANNABLE_FIXTURE = /\.(?:m?js|html?|xhtml|svg|sjs|css)$/i;

/** Follows transitive references across named text/markup/script support fixtures (e.g. `page.html` -> `frame.html` / `child.js`). */
async function scanTransitiveFixtures(
  context: Context,
  trees: { proof: string; head: string },
  where: LoadPlace,
  counted: Narrow['files'],
  alreadyLoaded: ReadonlySet<string>
): Promise<void> {
  let queue = [...counted].filter(
    (path) => !alreadyLoaded.has(path) && SCANNABLE_FIXTURE.test(path)
  );
  while (queue.length > 0) {
    const blobs = await Promise.all(
      [trees.proof, trees.head].map((tree) => blobsAt(context, tree, queue))
    );
    const discovered: string[] = [];
    for (const map of blobs) {
      for (const [, bytes] of map) {
        const text = bytes === undefined ? null : asText(bytes);
        if (text === null) continue;
        for (const candidate of where.files) {
          if (!counted.has(candidate) && text.includes(basename(candidate))) {
            counted.add(candidate);
            if (SCANNABLE_FIXTURE.test(candidate)) discovered.push(candidate);
          }
        }
        for (const engine of harnessPaths(text)) {
          for (const candidate of filesAt(where.roots, engine)) {
            if (!counted.has(candidate)) {
              counted.add(candidate);
              if (SCANNABLE_FIXTURE.test(candidate)) discovered.push(candidate);
            }
          }
        }
      }
    }
    queue = discovered;
  }
}

/**
 * Every file a test reaches through its scripts on two trees: the scripts,
 * what they load (followed while each load can be placed), and the files of
 * the directory or harness addresses their text names (plus transitive fixture
 * references such as `page.html` -> `frame.html` / `child.js`). Undefined when
 * a script is no text, does not parse, or loads what cannot be placed.
 */
async function loadReach(
  context: Context,
  trees: { proof: string; head: string },
  where: LoadPlace,
  scripts: readonly string[]
): Promise<Pick<Narrow, 'files' | 'scripts' | 'unread'> | undefined> {
  const counted: Narrow['files'] = new Set();
  // Cache by directory and exact file-set digest so multi-manifest directories never alias.
  const filesDigest = hash([...where.files].sort().join('\0')).slice(0, 16);
  const listed = `${trees.proof}\0${trees.head}\0${where.place.directory}\0${filesDigest}`;
  const named = (reading: ScriptReading, text: string): void => {
    let found = reading.named.get(listed);
    if (found === undefined) {
      found = [...where.files].filter((file) => text.includes(basename(file)));
      for (const engine of harnessPaths(text)) found.push(...filesAt(where.roots, engine));
      reading.named.set(listed, found);
    }
    for (const file of found) counted.add(file);
  };
  const seen = new Set<string>();
  let unread = false;
  // The strings top-level constants of the scripts read so far bind; null for a name bound to different strings.
  const known = new Map<string, string | null>();
  for (let round = [...scripts]; round.length > 0;) {
    const fresh = [...new Set(round)].filter((path) => !seen.has(path));
    for (const path of fresh) seen.add(path);
    const texts = (
      await Promise.all([trees.proof, trees.head].map((tree) => blobsAt(context, tree, fresh)))
    ).flatMap((blobs) => [...blobs].flatMap(([, bytes]) => (bytes === undefined ? [] : [bytes])));
    for (const path of fresh) counted.add(path);
    const next: string[] = [];
    const read: string[] = [];
    for (const bytes of texts) {
      const text = asText(bytes);
      if (text === null) return undefined;
      read.push(text);
    }
    // A script loaded into the same scope as another may use its constants, whichever of the round declares them.
    for (const text of read) {
      const reading = readingOf(context, text);
      if (reading === undefined) continue;
      const constants = yielded(reading.constants, reading, known, (script) =>
        scriptConstants(script, known)
      );
      for (const [name, value] of constants ?? []) {
        const was = known.get(name);
        known.set(name, was === undefined || was === value ? value : null);
      }
    }
    for (const text of read) {
      const reading = readingOf(context, text);
      const loads =
        reading && yielded(reading.loads, reading, known, (script) => scriptLoads(script, known));
      if (reading === undefined || loads === undefined) return undefined;
      named(reading, text);
      for (const load of loads) {
        const files = placed(load, where);
        if (files === undefined) return undefined;
        unread ||= files.length === 0;
        for (const file of files) counted.add(file);
        next.push(...files);
      }
    }
    round = next.filter(isScript);
  }
  await scanTransitiveFixtures(context, trees, where, counted, seen);
  return { files: counted, scripts: seen, unread };
}

/** What a place reaches, cached by proof tree, directory and test; undefined when it cannot be bounded. */
function narrowOf(
  context: Context,
  inputs: Inputs,
  trees: { proof: string; head: string },
  place: TestPlace & { test: string }
): Promise<Narrow | undefined> {
  const key = `${trees.proof}\0${place.directory}\0${place.test}`;
  const known = context.reaches.get(key);
  if (known !== undefined) return known;
  const reading = narrowReach(context, inputs, trees, place).catch(() => undefined);
  context.reaches.set(key, reading);
  return reading;
}

/**
 * What the components a diff patches reach on two trees, as repository
 * paths below which everything counts: each one's directory, the shared
 * fragments its stylesheets include (and those include), and every other
 * component its files name by its directory's name, and so on from there.
 * Undefined when git cannot read a tree, so every component counts.
 */
async function componentReach(
  context: Context,
  inputs: Inputs,
  trees: { proof: string; head: string }
): Promise<string[] | undefined> {
  const repository = context.repository ?? context.project.root;
  const components = inRepository(context, componentsDir(context.project));
  const shared = `${components}/shared`;
  const others = inputs.roots
    .map((root) => root.directory)
    .filter((directory) => directory.startsWith(`${components}/`));
  const reached = new Set<string>();
  const texts = async (tree: string, paths: readonly string[]): Promise<string[]> =>
    [...(await blobsAt(context, tree, paths)).values()].flatMap((bytes) => {
      const text = bytes === undefined ? null : asText(bytes);
      return text === null ? [] : [text];
    });
  const followComponents = context.project.config.gate?.controlComponentReach !== 'direct';
  for (const tree of [trees.proof, trees.head]) {
    const queue = [...inputs.components];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const directory = queue.shift() ?? '';
      if (seen.has(directory)) continue;
      seen.add(directory);
      reached.add(directory);
      const files = (await listTree(repository, tree, { paths: [directory] }))
        .filter((entry) => entry.type === 'blob' && entry.path.startsWith(`${directory}/`))
        .map((entry) => entry.path);
      const pending = await texts(tree, files);
      for (let text = pending.shift(); text !== undefined; text = pending.shift()) {
        if (followComponents) {
          for (const other of others) {
            if (!seen.has(other) && text.includes(basename(other))) queue.push(other);
          }
        }
        const fragments = fragmentIncludes(text)
          .map((name) => `${shared}/${name}`)
          .filter((path) => !seen.has(path));
        for (const fragment of fragments) seen.add(fragment);
        for (const fragment of fragments) reached.add(fragment);
        pending.push(...(await texts(tree, fragments)));
      }
    }
  }
  return [...reached];
}

/** What the components a diff patches reach on two trees, read once per judgement; undefined when it cannot be read. */
function componentsReached(
  context: Context,
  inputs: Inputs,
  trees: { proof: string; head: string }
): Promise<string[] | undefined> {
  const key = `${trees.proof}\0${[...inputs.components].sort().join('\0')}`;
  let reading = context.componentReaches.get(key);
  if (reading === undefined) {
    reading = componentReach(context, inputs, trees).catch(() => undefined);
    context.componentReaches.set(key, reading);
  }
  return reading;
}

/** Whether a changed path is an input at one place; undefined when the place cannot be read at all. */
async function countsAt(
  context: Context,
  inputs: Inputs,
  trees: { proof: string; head: string },
  place: TestPlace
): Promise<((path: string) => boolean) | undefined> {
  const { test } = place;
  const narrow =
    test === undefined ? undefined : await narrowOf(context, inputs, trees, { ...place, test });
  if (narrow !== undefined) {
    return (path) =>
      narrow.files.has(path) || narrow.manifests.has(path) || under(narrow.prefixes, path);
  }
  // What cannot be bounded counts as the directory does: every file beside the test but another test it does not name.
  const reach = await reachOf(context, inputs, trees, place);
  if (reach === undefined) return undefined;
  return (path) =>
    (alone(place, path) && (!isTestFile(basename(path)) || reach.names(path))) ||
    under(reach.prefixes, path);
}

/** What two places reach of a changed path together: functions of it, or the whole file when either does. */
const joined = (
  one: string[] | 'whole' | undefined,
  other: string[] | 'whole'
): string[] | 'whole' =>
  one === 'whole' || other === 'whole' ? 'whole' : [...new Set([...(one ?? []), ...other])];

/** The changed functions of a path that a place reaches, or the whole file. */
async function functionsAt(
  context: Context,
  inputs: Inputs,
  trees: { proof: string; head: string },
  { place, path }: { place: TestPlace; path: string }
): Promise<string[] | 'whole'> {
  const { test } = place;
  if (!context.byFunction || test === undefined) return 'whole';
  const narrow = await narrowOf(context, inputs, trees, { ...place, test });
  if (narrow === undefined) return 'whole';
  return (await functionsReached(context, trees, narrow, { test, path })) ?? 'whole';
}

/** The changed paths that count for a control, in the order of `changed`. */
export async function countedInputs(
  context: Context,
  inputs: Inputs,
  trees: { proof: string; head: string },
  changed: readonly string[]
): Promise<InputChange[]> {
  // A tree git cannot read adds none: its places cannot be read either, and count with their whole root.
  const manifests = new Set<string>();
  for (const tree of [trees.proof, trees.head]) {
    const held = await heldIn(context, inputs, tree).catch(() => undefined);
    for (const path of held?.manifests ?? []) manifests.add(path);
  }
  const open = changed.filter((path) => whole(inputs, manifests, path) === undefined);
  const reached = new Map<string, string[] | 'whole'>();
  const components = inRepository(context, componentsDir(context.project));
  if (inputs.components.size > 0 && open.some((path) => under([components], path))) {
    const reach = await componentsReached(context, inputs, trees);
    for (const path of open) {
      if (under(reach ?? [components], path)) reached.set(path, 'whole');
    }
  }
  // What is read of a place is read only when something that could be one of its inputs changed.
  if (open.length > 0) {
    for (const place of inputs.places) {
      const counts = await countsAt(context, inputs, trees, place);
      for (const path of open) {
        // A place that cannot be read: whatever lies in its root could be an input.
        const counted = counts === undefined ? under([place.root], path) : counts(path);
        if (counted) {
          const functions = await functionsAt(context, inputs, trees, { place, path });
          reached.set(path, joined(reached.get(path), functions));
        }
      }
    }
  }
  const counted: InputChange[] = [];
  for (const path of changed) {
    const cause =
      whole(inputs, manifests, path) ?? (reached.get(path)?.length ? 'other' : undefined);
    if (cause === undefined) continue;
    // Some inputs are read for whether their change can reach the test at all.
    const reach = (): Promise<string[] | undefined> => componentsReached(context, inputs, trees);
    if (!(await matters(context, inputs, trees, { path, cause }, reach))) continue;
    const functions = reached.get(path);
    counted.push(Array.isArray(functions) ? { path, functions } : { path });
  }
  return counted;
}
