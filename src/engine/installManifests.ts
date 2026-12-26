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
import { join, posix } from 'node:path';

import { ExitCode, FireForgeError } from '../kernel/errors.js';
import {
  createSymlink,
  exists,
  listDir,
  pathInfo,
  readText,
  readTextIfExists,
  realPath,
  remove,
  toPosixPath,
  touchFile,
  walkFiles,
} from '../kernel/fs.js';
import { globToRegExp } from '../kernel/glob.js';
import { info } from '../kernel/log.js';
import { type PathMatcher, resolveManifestPath } from '../mozbuild/paths.js';
import { listTests, supportEntries } from '../mozbuild/testManifest.js';
import { runMach } from './mach.js';
import type { Workspace } from './workspace.js';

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
        // The build writes most bases with a trailing slash.
        base: path.replace(/\/+$/, ''),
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
 * Which files the build also generates others from: `mach build faster` reruns
 * a generator over them, so an edit to one is not live everywhere although
 * the file itself is served by symlink. They are named as prerequisites in
 * the faster backend's Makefile and in the dependency files it includes.
 *
 * @param engineDir - The engine
 * @param objDir - Its object directory
 * @param paths - Engine-relative paths to look for
 */
export async function generatorInputs(
  engineDir: string,
  objDir: string,
  paths: readonly string[]
): Promise<Set<string>> {
  const found = new Set<string>();
  if (paths.length === 0) return found;
  const root = toPosixPath(engineDir);
  const real = toPosixPath(await realPath(engineDir));
  const wanted = new Map<string, string>(
    paths.flatMap((path) => [root, real].map((base) => [`${base}/${path}`, path] as const))
  );
  const scan = (text: string): void => {
    for (const word of text.split(/[\s:]+/)) {
      const path = wanted.get(word);
      if (path !== undefined) found.add(path);
    }
  };
  const makefile = ((await readTextIfExists(join(objDir, 'faster', 'Makefile'))) ?? '')
    .replaceAll('$(TOPSRCDIR)', root)
    .replaceAll('$(TOPOBJDIR)', toPosixPath(objDir))
    .replaceAll('$(MDDEPDIR)', '.deps');
  scan(makefile);
  for (const [, path = ''] of makefile.matchAll(/^EXTRA_MDDEPEND_FILES \+= (\S+)$/gm)) {
    scan((await readTextIfExists(path)) ?? '');
  }
  const preprocessed = join(objDir, 'faster', '.deps');
  for (const { name } of await listDir(preprocessed)) {
    scan((await readTextIfExists(join(preprocessed, name))) ?? '');
  }
  return found;
}

/** Reads and caches the `_test_files` install index for an object directory. */
async function readTestManifestIndex(
  engineDir: string,
  objDir: string
): Promise<{ index: InstallIndex; mtimeMs: number } | undefined> {
  const manifestPath = join(objDir, '_build_manifests', 'install', TEST_MANIFEST);
  const info = await pathInfo(manifestPath);
  if (info === undefined) return undefined;
  const sig = `${info.mtimeMs}:${info.size}`;
  const key = `${engineDir}\0${objDir}`;
  let index =
    testManifestCache.get(key)?.sig === sig ? testManifestCache.get(key)?.index : undefined;
  if (index === undefined) {
    const content = await readTextIfExists(manifestPath);
    if (content === undefined) return undefined;
    const roots = [...new Set([toPosixPath(engineDir), toPosixPath(await realPath(engineDir))])];
    index = { files: new Map(), patterns: [] };
    parse(index, content, roots, { base: join(objDir, '_tests'), atTest: true });
    testManifestCache.set(key, { sig, index });
  }
  return { index, mtimeMs: info.mtimeMs };
}

/** Whether `resolved` installs `path` either directly or through a pattern. */
const indexHas = (resolved: InstallIndex, path: string): boolean =>
  resolved.files.has(path) ||
  resolved.patterns.some(
    (entry) =>
      path.startsWith(`${entry.base}/`) && entry.pattern.test(path.slice(entry.base.length + 1))
  );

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
  const loaded = await readTestManifestIndex(engineDir, objDir);
  if (loaded === undefined) return [];
  return tests.filter((test) => !indexHas(loaded.index, test));
}

/** Test manifest file names that `TestManifestBackend` reads in a test directory. */
const isTestManifestName = (name: string): boolean =>
  (name.endsWith('.toml') || name.endsWith('.ini')) &&
  name !== 'Cargo.toml' &&
  name !== 'pyproject.toml';

/** Per-process record of manifests already regenerated at a given `(mtimeMs, size)` signature so structural mismatches never loop. */
const regeneratedManifests = new Map<string, string>();

/** Records that `manifests` in `engineDir` were just regenerated for `objDir` so unchanged manifests are not retried in a loop. */
export async function markTestManifestsRegenerated(
  engineDir: string,
  objDir: string,
  manifests: readonly string[]
): Promise<void> {
  for (const relManifest of manifests) {
    const info = await pathInfo(join(engineDir, relManifest));
    if (info !== undefined) {
      regeneratedManifests.set(`${objDir}\0${relManifest}`, `${info.mtimeMs}:${info.size}`);
    }
  }
}

/** Whether a manifest lists a concrete `support-files` file present in `engineDir` but absent from `_test_files`. */
async function hasMissingSupportFile(
  engineDir: string,
  dir: string,
  relManifest: string,
  text: string,
  index: InstallIndex
): Promise<boolean> {
  for (const item of supportEntries(relManifest, text)) {
    if (item.key !== 'support-files') continue;
    const written = item.entry;
    if (written.startsWith('!') || /[*?@[\]{}]/.test(written) || written.endsWith('/')) continue;
    const rooted = written.startsWith('/');
    const bare = rooted ? written.replace(/^\/+/, '') : written;
    const resolved = posix.normalize(rooted ? bare : posix.join(dir, bare));
    if (resolved === '' || resolved === '.' || resolved === '..' || resolved.startsWith('../')) {
      continue;
    }
    if (!indexHas(index, resolved)) {
      const targetInfo = await pathInfo(join(engineDir, resolved));
      if (targetInfo?.kind === 'file') return true;
    }
  }
  return false;
}

/**
 * Test manifests of planned test directories that list at least one planned
 * test and have changed since the `TestManifest` backend was last generated,
 * or that list a concrete `support-files` file (excluding `!` deferred
 * installs and directories) present in `engineDir` yet missing from
 * `_build_manifests/install/_test_files`.
 */
export async function staleTestManifests(
  engineDir: string,
  objDir: string,
  tests: readonly string[]
): Promise<string[]> {
  if (tests.length === 0) return [];
  const loaded = await readTestManifestIndex(engineDir, objDir);
  if (loaded === undefined) return [];
  const backendStamp = await pathInfo(join(objDir, 'backend.TestManifestBackend'));
  if (backendStamp === undefined) return [];
  const backendMtimeMs = Math.max(loaded.mtimeMs, backendStamp.mtimeMs);
  const byDir = new Map<string, Set<string>>();
  for (const test of tests) {
    const dir = posix.dirname(test);
    if (dir === '.' || dir === '') continue;
    const set = byDir.get(dir) ?? new Set<string>();
    set.add(test);
    byDir.set(dir, set);
  }
  const stale: string[] = [];
  for (const [dir, planned] of byDir) {
    const absDir = join(engineDir, dir);
    for (const entry of await listDir(absDir)) {
      if (entry.kind !== 'file' || !isTestManifestName(entry.name)) continue;
      const relManifest = `${dir}/${entry.name}`;
      const absManifest = join(absDir, entry.name);
      const text = await readTextIfExists(absManifest);
      if (text === undefined) continue;
      if (!listTests(relManifest, text).some((listed) => planned.has(listed))) continue;
      const stat = await pathInfo(absManifest);
      const sig = stat === undefined ? undefined : `${stat.mtimeMs}:${stat.size}`;
      if (sig !== undefined && regeneratedManifests.get(`${objDir}\0${relManifest}`) === sig) {
        continue;
      }
      if (
        (stat !== undefined && stat.mtimeMs > backendMtimeMs) ||
        (await hasMissingSupportFile(engineDir, dir, relManifest, text, loaded.index))
      ) {
        stale.push(relManifest);
      }
    }
  }
  return stale;
}

/**
 * Generates the test backend when planned tests are unknown to the build or
 * when a manifest listing a planned test is stale, awaiting `idle` first.
 */
export async function ensureTestManifests(
  workspace: Workspace,
  paths: readonly string[],
  idle: () => Promise<void>
): Promise<void> {
  const unknown = await testsUnknownToBuild(workspace.engineDir, workspace.objDir, paths);
  const stale =
    unknown.length === 0
      ? await staleTestManifests(workspace.engineDir, workspace.objDir, paths)
      : [];
  if (unknown.length === 0 && stale.length === 0) {
    await installTestSymlinks(workspace.engineDir, workspace.objDir, paths);
    return;
  }
  await idle();
  const items = unknown.length > 0 ? unknown : stale;
  const shown = `${items.slice(0, 3).join(', ')}${items.length > 3 ? ', ...' : ''}`;
  const label =
    unknown.length > 0
      ? `${unknown.length} planned test file(s) unknown to the build`
      : `${stale.length} changed test manifest(s)`;
  info(`Generating the test backend for ${label} (${shown}) so the harness installs them.`);
  const result = await runMach(workspace, ['build-backend', '--backend', 'TestManifest']);
  if (result.exitCode !== 0) {
    throw new FireForgeError(
      'test-install-failed',
      `mach build-backend --backend TestManifest exited ${result.exitCode}, so the updated test files cannot be installed: ${items.join(', ')}`,
      { exitCode: ExitCode.GENERAL_ERROR, hint: 'Run "fireforge build" and then the tests again.' }
    );
  }
  if (stale.length > 0) {
    await markTestManifestsRegenerated(workspace.engineDir, workspace.objDir, stale);
    await touchFile(join(workspace.objDir, 'backend.TestManifestBackend')).catch(() => undefined);
  }
  await installTestSymlinks(workspace.engineDir, workspace.objDir, paths);
}

/** Ensures `dest` is a symlink pointing to `sourceAbs`, repairing dangling or stale links. */
async function ensureSymlink(sourceAbs: string, dest: string): Promise<boolean> {
  if (await linksTo(dest, sourceAbs)) return true;
  const info = await pathInfo(dest);
  if (info !== undefined) {
    if (info.kind !== 'symlink') return true;
    await remove(dest).catch(() => undefined);
  }
  try {
    await createSymlink(sourceAbs, dest);
    return true;
  } catch {
    return linksTo(dest, sourceAbs);
  }
}

/** Ensures one pattern entry (type 5 symlink or type 6 copy) is installed on disk. */
async function ensurePatternInstalled(
  engineDir: string,
  pattern: PatternInstall
): Promise<boolean> {
  if (pattern.destination === undefined) return true;
  const baseAbs = join(engineDir, pattern.base);
  if (!(await exists(baseAbs))) return true;
  if (!pattern.symlink) {
    // Copy-pattern completeness cannot be guaranteed without verifying every matching source file.
    for (const rel of await walkFiles(baseAbs)) {
      if (!pattern.pattern.test(rel)) continue;
      if ((await pathInfo(join(pattern.destination, rel))) === undefined) return false;
    }
    return exists(pattern.destination);
  }
  let ready = true;
  for (const rel of await walkFiles(baseAbs)) {
    if (!pattern.pattern.test(rel)) continue;
    const dest = join(pattern.destination, rel);
    if (!(await ensureSymlink(join(baseAbs, rel), dest))) ready = false;
  }
  return ready;
}

/** Files a manifest names outside the folder its tests are installed in. */
interface SharedFiles extends PathMatcher {
  /** What their paths begin with: the whole path, or what is before its first wildcard. */
  prefix: string;
}

/** What `written` names outside its manifest's installed folder, or undefined. */
function sharedEntry(manifest: string, key: string, written: string): SharedFiles | undefined {
  // `/path` installs the file of that name beside the manifest at `path` of the install root.
  const rooted = key === 'support-files' && written.startsWith('/');
  // The manifest installs its other support files beside its own tests.
  if (key === 'support-files' && !rooted && !written.startsWith('!/')) return undefined;
  const from = rooted ? posix.basename(written) : written;
  const matcher = resolveManifestPath(manifest, from, { directories: true });
  if (matcher === undefined) return undefined;
  return { ...matcher, prefix: matcher.exact ?? from.replace(/^!\/+/, '').replace(/[*?].*$/, '') };
}

/**
 * The files the manifests of planned tests load from elsewhere: a
 * `support-files` entry written `!/path`, which the manifest that owns the
 * file installs, one written `/path`, and a `head` or `tail`, which may be
 * outside the manifest's own folder.
 */
async function sharedFiles(
  engineDir: string,
  tests: readonly string[],
  dirs: ReadonlySet<string>
): Promise<SharedFiles[]> {
  const planned = new Set(tests);
  const found = new Map<string, SharedFiles>();
  for (const dir of dirs) {
    for (const entry of await listDir(join(engineDir, dir))) {
      if (entry.kind !== 'file' || !isTestManifestName(entry.name)) continue;
      const manifest = `${dir}/${entry.name}`;
      const text = await readTextIfExists(join(engineDir, manifest));
      if (text === undefined) continue;
      if (!listTests(manifest, text).some((listed) => planned.has(listed))) continue;
      for (const { key, entry: written } of supportEntries(manifest, text)) {
        const shared = sharedEntry(manifest, key, written);
        if (shared !== undefined) found.set(`${dir}\0${written}`, shared);
      }
    }
  }
  return [...found.values()];
}

/** Whether a pattern entry may install files `shared` names. */
const patternShares = (
  { base, pattern }: PatternInstall,
  { exact, prefix }: SharedFiles
): boolean =>
  exact === undefined
    ? `${base}/`.startsWith(prefix) || prefix.startsWith(`${base}/`)
    : base === exact ||
      base.startsWith(`${exact}/`) ||
      (exact.startsWith(`${base}/`) && pattern.test(exact.slice(base.length + 1)));

/**
 * Ensures every symlink entry in `_build_manifests/install/_test_files` whose
 * destination lies inside the planned tests' installed directories, and each
 * one for a file of another folder their manifests load, exists on
 * disk. Direct Python harness runs bypass `mach test`'s `install_tests` step,
 * so a newly added `support-files` entry (or a spare workspace that never ran
 * `mach test` for that folder) would otherwise be missing at runtime.
 *
 * Returns `false` when a non-symlink (copied/preprocessed) destination is
 * missing so callers can fall back to `mach`.
 */
export async function installTestSymlinks(
  engineDir: string,
  objDir: string,
  paths: readonly string[],
  suite?: 'mochitest' | 'xpcshell'
): Promise<boolean> {
  if (paths.length === 0) return true;
  const loaded = await readTestManifestIndex(engineDir, objDir);
  if (loaded === undefined) return true;
  const dirs = new Set<string>();
  for (const path of paths) {
    const dir = posix.dirname(path);
    if (dir !== '.' && dir !== '') dirs.add(dir);
  }
  if (dirs.size === 0) return true;
  const roots = [
    ...(suite === 'xpcshell'
      ? []
      : [toPosixPath(join(objDir, '_tests', 'testing', 'mochitest', 'browser'))]),
    ...(suite === 'mochitest' ? [] : [toPosixPath(join(objDir, '_tests', 'xpcshell'))]),
  ];
  // `/path` is relative to the root of the harness, not to that of its browser tests.
  const suiteRoots = roots.map((root) => root.replace(/\/browser$/, ''));
  const prefixes = roots.flatMap((root) => [...dirs].map((dir) => `${root}/${dir}/`));
  const shared = await sharedFiles(engineDir, paths, dirs);
  const inScope = (destination: string, named: (matcher: SharedFiles) => boolean): boolean => {
    const dest = toPosixPath(destination);
    return (
      prefixes.some((prefix) => dest.startsWith(prefix) || `${dest}/` === prefix) ||
      (suiteRoots.some((root) => dest.startsWith(`${root}/`)) && shared.some(named))
    );
  };
  let allReady = true;
  for (const [sourceRel, installs] of loaded.index.files) {
    for (const install of installs) {
      if (install.destination === undefined) continue;
      if (!inScope(install.destination, (matcher) => matcher.matches(sourceRel))) continue;
      if (!install.symlink) {
        if (!(await exists(install.destination))) allReady = false;
        continue;
      }
      const sourceAbs = join(engineDir, sourceRel);
      if (!(await exists(sourceAbs))) continue;
      if (!(await ensureSymlink(sourceAbs, install.destination))) allReady = false;
    }
  }
  for (const pattern of loaded.index.patterns) {
    if (pattern.destination === undefined) continue;
    if (!inScope(pattern.destination, (matcher) => patternShares(pattern, matcher))) continue;
    if (!(await ensurePatternInstalled(engineDir, pattern))) allReady = false;
  }
  return allReady;
}
