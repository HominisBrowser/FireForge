// SPDX-License-Identifier: EUPL-1.2
/**
 * How an engine source file reaches the built browser, read from the object
 * directory's install manifests (`_build_manifests/install/*` and
 * `faster/install_*`).
 *
 * A manifest is a version line followed by entries whose fields are
 * separated by `\x1f`: type 1 installs a symlink to an absolute source, 2
 * copies it, 7 preprocesses it, and 5 and 6 are the pattern forms of 1 and 2
 * (`base`, `pattern`, `destination directory`). Outside Windows most chrome
 * files of a development build are symlinks back into the engine, so an edit
 * to one is already what the browser reads. `_test_files` is rewritten and
 * installed by `mach test` itself on every run.
 *
 * Every answer errs toward "packaged": an entry whose install base is
 * unknown, or a symlink that does not resolve to the source, counts as a copy.
 */
import { join } from 'node:path';

import {
  listDir,
  pathInfo,
  readText,
  readTextIfExists,
  realPath,
  toPosixPath,
} from '../kernel/fs.js';
import { globToRegExp } from '../kernel/glob.js';

/** How a source file reaches the built browser. */
export type Delivery =
  /** Every installed copy is a symlink to the source: an edit is already live. */
  | 'live'
  /** Installed only by `mach test` when a run starts. */
  | 'at-test'
  /** At least one installed copy is a real copy, or cannot be checked. */
  | 'packaged'
  /** No install manifest names it. */
  | 'unlisted';

/** One place the build installs a source file at. */
export interface Install {
  /** Whether the build installs a symlink to the source, and not a copy or a preprocessed file. */
  symlink: boolean;
  /** Absolute installed path, or undefined when the manifest's install base is unknown. */
  destination: string | undefined;
  /** Whether `mach test` installs it when a run starts: a file of the tests, not of the browser. */
  atTest: boolean;
}

interface PatternInstall extends Install {
  /** Engine-relative directory the pattern applies beneath. */
  base: string;
  pattern: RegExp;
}

/** The parsed install manifests of one object directory. */
export interface InstallIndex {
  files: Map<string, Install[]>;
  patterns: PatternInstall[];
}

const SEPARATOR = '\x1f';
/** Entry types that carry no source file. */
const SOURCELESS = new Set(['3', '4', '8']);
/** The manifest `mach test` installs at the start of every run. */
const TEST_MANIFEST = '_test_files';

function parse(
  index: InstallIndex,
  content: string,
  roots: readonly string[],
  manifest: { base: string | undefined; atTest: boolean }
): void {
  for (const line of content.split('\n').slice(1)) {
    const fields = line.split(SEPARATOR);
    const [type = '', destination = '', source = ''] = fields;
    if (SOURCELESS.has(type) || source === '') continue;
    const absolute = toPosixPath(source);
    const root = roots.find((candidate) => absolute.startsWith(`${candidate}/`));
    if (root === undefined) continue;
    const path = absolute.slice(root.length + 1);
    const at = (relative: string | undefined): string | undefined =>
      manifest.base === undefined || relative === undefined
        ? undefined
        : join(manifest.base, relative);
    if (type === '5' || type === '6') {
      const pattern = fields[3] ?? '';
      if (pattern.split('/').includes('..')) continue;
      index.patterns.push({
        symlink: type === '5',
        base: path,
        pattern: globToRegExp(pattern),
        destination: at(fields[4]),
        atTest: manifest.atTest,
      });
      continue;
    }
    const installs = index.files.get(path) ?? [];
    installs.push({ symlink: type === '1', destination: at(destination), atTest: manifest.atTest });
    index.files.set(path, installs);
  }
}

/** Cached install index per (engineDir, objDir), invalidated when any manifest's mtime or size changes. */
const installIndexCache = new Map<string, { sig: string; index: InstallIndex | undefined }>();
const testManifestCache = new Map<string, { sig: string; index: InstallIndex }>();

async function directorySignature(
  directory: string,
  filter: (name: string) => boolean
): Promise<string> {
  const parts: string[] = [];
  for (const entry of await listDir(directory)) {
    if (entry.kind !== 'file' || !filter(entry.name)) continue;
    const info = await pathInfo(join(directory, entry.name));
    if (info !== undefined) {
      parts.push(`${entry.name}:${info.mtimeMs}:${info.ctimeMs}:${info.size}:${info.ino}`);
    }
  }
  return parts.join('|');
}

/**
 * Reads the install manifests of an object directory, cached by manifest file
 * mtime and size.
 */
export async function readInstallIndex(
  engineDir: string,
  objDir: string
): Promise<InstallIndex | undefined> {
  const isManifest = (name: string): boolean =>
    !name.startsWith('.') && !name.endsWith('.track') && name !== 'Makefile';
  const buildDir = join(objDir, '_build_manifests', 'install');
  const fasterDir = join(objDir, 'faster');
  const makefilePath = join(fasterDir, 'Makefile');
  const [buildSig, fasterSig, makefileInfo] = await Promise.all([
    directorySignature(buildDir, isManifest),
    directorySignature(fasterDir, isManifest),
    pathInfo(makefilePath),
  ]);
  const sig = `${buildSig}#${fasterSig}#${makefileInfo?.mtimeMs ?? ''}:${makefileInfo?.ctimeMs ?? ''}:${makefileInfo?.size ?? ''}:${makefileInfo?.ino ?? ''}`;
  const key = `${engineDir}\0${objDir}`;
  const cached = installIndexCache.get(key);
  if (cached?.sig === sig) return cached.index;

  const roots = [...new Set([toPosixPath(engineDir), toPosixPath(await realPath(engineDir))])];
  const index: InstallIndex = { files: new Map(), patterns: [] };
  const readAll = async (
    directory: string,
    baseOf: (name: string) => string | undefined
  ): Promise<number> => {
    let read = 0;
    for (const entry of await listDir(directory)) {
      const { name } = entry;
      if (entry.kind !== 'file' || !isManifest(name)) continue;
      const base = baseOf(name);
      parse(index, await readText(join(directory, name)), roots, {
        base: base === undefined ? undefined : join(objDir, base),
        atTest: name === TEST_MANIFEST,
      });
      read += 1;
    }
    return read;
  };
  const build = await readAll(buildDir, (name) =>
    name === TEST_MANIFEST || name === '_tests'
      ? '_tests'
      : name.startsWith('dist_')
        ? `dist/${name.slice('dist_'.length)}`
        : undefined
  );
  // The faster backend names each manifest after its install base, which its Makefile lists.
  const makefile = (await readTextIfExists(makefilePath)) ?? '';
  const bases = new Map([['unified_install_dist_bin', 'dist/bin']]);
  for (const base of (/^INSTALL_MANIFESTS\s*=(.*)$/m.exec(makefile)?.[1] ?? '')
    .trim()
    .split(/\s+/)) {
    if (base !== '') bases.set(`install_${base.replaceAll('/', '_')}`, base);
  }
  const faster = await readAll(fasterDir, (name) => bases.get(name));
  const result = build + faster > 0 ? index : undefined;
  installIndexCache.set(key, { sig, index: result });
  return result;
}

async function linksTo(destination: string | undefined, source: string): Promise<boolean> {
  if (destination === undefined) return false;
  try {
    if ((await pathInfo(destination))?.kind !== 'symlink') return false;
    return (await realPath(destination)) === (await realPath(source));
  } catch {
    return false;
  }
}

/**
 * Every place the build installs one engine file at, by a manifest entry of
 * its own or through a pattern.
 *
 * @param index - From {@link readInstallIndex}
 * @param path - Engine-relative path
 */
export function installsOf(index: InstallIndex, path: string): Install[] {
  const installs = [...(index.files.get(path) ?? [])];
  for (const pattern of index.patterns) {
    if (!path.startsWith(`${pattern.base}/`)) continue;
    const rest = path.slice(pattern.base.length + 1);
    if (!pattern.pattern.test(rest)) continue;
    installs.push({
      symlink: pattern.symlink,
      destination: pattern.destination === undefined ? undefined : join(pattern.destination, rest),
      atTest: pattern.atTest,
    });
  }
  return installs;
}

/**
 * How one engine file reaches the built browser.
 *
 * @param index - From {@link readInstallIndex}
 * @param engineDir - The engine
 * @param path - Engine-relative path
 */
export async function deliveryOf(
  index: InstallIndex,
  engineDir: string,
  path: string
): Promise<Delivery> {
  const installs = installsOf(index, path);
  if (installs.length === 0) return 'unlisted';
  if (installs.every((install) => install.atTest)) return 'at-test';
  const source = join(engineDir, path);
  for (const install of installs) {
    if (install.atTest) continue;
    if (!install.symlink || !(await linksTo(install.destination, source))) return 'packaged';
  }
  return 'live';
}

/**
 * The planned test files the object directory does not install under
 * `_tests`: the manifest `mach test` installs from names every test file one
 * by one (or by a pattern), and a file added since the test backend was
 * generated is in none of its entries.
 *
 * @param engineDir - The engine the object directory was built from
 * @param objDir - The object directory
 * @param tests - Engine-relative test files
 * @returns The files no entry names; empty when the object directory has no such manifest, so nothing can be told
 */
export async function testsUnknownToBuild(
  engineDir: string,
  objDir: string,
  tests: readonly string[]
): Promise<string[]> {
  if (tests.length === 0) return [];
  const manifestPath = join(objDir, '_build_manifests', 'install', TEST_MANIFEST);
  const info = await pathInfo(manifestPath);
  if (info === undefined) return [];
  const sig = `${info.mtimeMs}:${info.size}`;
  const key = `${engineDir}\0${objDir}`;
  let index =
    testManifestCache.get(key)?.sig === sig ? testManifestCache.get(key)?.index : undefined;
  if (index === undefined) {
    const content = await readTextIfExists(manifestPath);
    if (content === undefined) return [];
    const roots = [...new Set([toPosixPath(engineDir), toPosixPath(await realPath(engineDir))])];
    index = { files: new Map(), patterns: [] };
    parse(index, content, roots, { base: join(objDir, '_tests'), atTest: true });
    testManifestCache.set(key, { sig, index });
  }
  const resolved = index;
  return tests.filter(
    (test) =>
      !resolved.files.has(test) &&
      !resolved.patterns.some(
        (entry) =>
          test.startsWith(`${entry.base}/`) && entry.pattern.test(test.slice(entry.base.length + 1))
      )
  );
}
