// SPDX-License-Identifier: EUPL-1.2
/**
 * What a test run will do: the requested paths resolved to the test files
 * their manifests list, each with the harness that runs it, cut into the mach
 * invocations the dispatch mode asks for.
 *
 * A request names test files, test directories, test manifests or globs.
 * Every test file handed to mach is named explicitly, so a directory never
 * sweeps in a sibling that shares its prefix (mach resolves paths by string
 * prefix). A named file that is not a test is refused before anything runs,
 * naming the tests that read it when a manifest lists it as support: a
 * harness handed a support file finds nothing, and xpcshell exits without
 * stopping the servers it started.
 */
import { join, posix } from 'node:path';

import { usageError } from '../cli/command.js';
import { OBJDIR_NAME } from '../engine/workspace.js';
import { errnoCode, ExitCode, FireForgeError } from '../kernel/errors.js';
import { listDir, pathInfo, readTextIfExists, walkFiles } from '../kernel/fs.js';
import { globToRegExp } from '../kernel/glob.js';
import { readJsonIfExists } from '../kernel/json.js';
import { s } from '../kernel/schema.js';
import { escapeRegExp, firstFew } from '../kernel/text.js';
import { conditionHolds, type ConditionValue } from '../mozbuild/condition.js';
import { mozBuildTestManifests } from '../mozbuild/mozbuild.js';
import { type TestFlavor, testManifestFlavor } from '../mozbuild/paths.js';
import {
  listTests,
  type ManifestKey,
  parseTestManifest,
  supportUsers,
  type TestManifest,
} from '../mozbuild/testManifest.js';

/** The harness family a test belongs to, and the mach command that runs it. */
export type Suite = 'mochitest' | 'xpcshell' | 'generic';

/**
 * How mochitest files share browsers: one browser per file, one browser for
 * all, or one browser per file with the harness told that it runs each file
 * on its own. xpcshell runs every file in a process of its own, so its files
 * always go to one invocation.
 */
export type DispatchMode = 'shards' | 'one-browser' | 'standalone';

/** One mach invocation. */
export interface PlannedDispatch {
  suite: Suite;
  /** Engine-relative paths handed to mach, in order. */
  paths: string[];
  /** Pass mochitest's `--restart-between-tests`. */
  restart: boolean;
}

/** A command a lane runs after a clean harness exit to judge what the harness produced. */
export interface Validator {
  /** Argument vector, placeholders already expanded. */
  command: readonly string[];
  /** Working directory, usually the project root. */
  cwd: string;
  /** The test file a gate runs again, when the command judges such a run: its `FIREFORGE_RERUN`. */
  rerun?: string;
}

/** What a caller asks of a test run. */
export interface TestRequest {
  /** Engine-relative test files, directories, manifests or globs. */
  paths: readonly string[];
  /** Engine-relative paths or globs left out of what `paths` selects. */
  exclude?: readonly string[];
  /** Engine-relative mochitest files or globs that always run in their own browser, even under `one-browser`. */
  runAlone?: readonly string[];
  /** Default `shards`. */
  dispatch?: DispatchMode;
  /** Run with a visible window, holding the host's display lock. Default headless. */
  headed?: boolean;
  /** Run the whole plan this many times; every repetition must pass. */
  repeat?: number;
  /** Seed that permutes the order of mochitest invocations; mochitest also shuffles inside one. */
  shuffle?: number;
  /** Further mach arguments, from the allowlist {@link checkMachArgument} enforces. */
  machArgs?: readonly string[];
  /** Environment of the harness. */
  env?: Readonly<Record<string, string>>;
  /** Directory the harness writes its artifacts to (`MOZ_UPLOAD_DIR`). */
  uploadDir?: string;
  /** Directory for the harnesses' per-test JavaScript coverage (`--jscov-dir-prefix`). */
  coverageDir?: string;
  /** Run after every repetition exited clean; a nonzero exit is red. */
  validate?: Validator;
  /** Run the harness, and the browser under it, at background priority. */
  throttle?: boolean;
  /** Absolute files or directories copied into the test profile's root, each under its base name. */
  profileFiles?: readonly string[];
  /**
   * The most browsers the tests are spread over, each working through a chunk
   * of them while the others work through theirs. Default 1: one harness at a
   * time, in the order planned.
   */
  browsers?: number;
  /** Optional per-test-file historical duration weights (ms) used to balance browser chunks by time. */
  weights?: ReadonlyMap<string, number>;
}

/**
 * The tests one browser of a split run works through, and the invocations it
 * makes for them one after another.
 */
export interface PlannedChunk {
  /** Its place among the chunks, from 1. */
  index: number;
  /** The chunk's test files, sorted, with their suites. */
  tests: { path: string; suite: Suite }[];
  /** The invocations of one repetition, in order. */
  dispatches: PlannedDispatch[];
  /** The harness environment of this chunk, in place of the plan's, for a caller whose chunks write apart. */
  env?: Readonly<Record<string, string>>;
  /** The directory this chunk's harness writes its artifacts to, in place of the plan's. */
  uploadDir?: string;
  /** Run after the chunk's harness exited clean, to judge what that chunk produced. */
  validate?: Validator;
}

/** A resolved, validated test run. */
export interface TestPlan extends TestRequest {
  /** Every test file the run covers, sorted, with its suite. */
  tests: { path: string; suite: Suite }[];
  /** Requested files the run does not start, since their manifest rules them out: they need a window it has not, or are `elsewhere`. */
  leftOut?: string[];
  /** Those of `leftOut` that are for another build or system. */
  elsewhere?: string[];
  /**
   * The invocations of one repetition, in order; for a split plan, those of
   * its chunks, chunk after chunk.
   */
  dispatches: PlannedDispatch[];
  repeat: number;
  headed: boolean;
  /** The chunks of a plan split over browsers: two or more, or absent. */
  chunks?: PlannedChunk[];
}

/** A refusal before anything ran: exit code 1, its code a stable class. */
export function refusal(code: string, message: string, hint?: string): FireForgeError {
  return new FireForgeError(code, message, {
    exitCode: ExitCode.GENERAL_ERROR,
    ...(hint === undefined ? {} : { hint }),
  });
}

/** How far above a file its manifest may sit, as `fixtures/` sits below one. */
const MANIFEST_DEPTH = 4;
/** A reftest or crashtest manifest, which `mach test` runs by path. */
const REFTEST_LIST = /(?:^|\/)(?:reftest|crashtests)[\w.-]*\.list$/;
const GLOB = /[*?]/;

/** Skips object directories and VCS metadata in an engine walk. */
const skipBuildOutput = (path: string, kind: string): boolean =>
  kind === 'directory' && /(?:^|\/)(?:obj-[^/]*|\.git|\.hg|node_modules)$/.test(path);

/** A file name a test manifest can have. */
export const MANIFEST_FILE = /\.(?:toml|ini)$/;

/** A test manifest near a file, read and parsed. */
interface NearManifest {
  path: string;
  text: string;
  parsed: TestManifest;
  /** The test files it lists. */
  tests: ReadonlySet<string>;
}

/**
 * Reads each manifest once, and knows which files are test manifests:
 * a name that says so, or a manifest a moz.build in its directory or above
 * lists in a test-manifest variable (`eval.toml` under
 * `BROWSER_CHROME_MANIFESTS`).
 */
export class Manifests {
  private readonly texts = new Map<string, string | undefined>();
  private readonly listed = new Map<string, Promise<Map<string, TestFlavor>>>();
  private readonly beside = new Map<string, Promise<NearManifest[]>>();

  constructor(private readonly engineDir: string) {}

  async read(path: string): Promise<string | undefined> {
    if (!this.texts.has(path)) {
      this.texts.set(path, await readTextIfExists(join(this.engineDir, path)));
    }
    return this.texts.get(path);
  }

  /** The test manifests the moz.build of one directory lists, by path. */
  private listedIn(dir: string): Promise<Map<string, TestFlavor>> {
    let listed = this.listed.get(dir);
    if (listed === undefined) {
      const mozBuild = dir === '' ? 'moz.build' : `${dir}/moz.build`;
      listed = this.read(mozBuild).then(
        (text) =>
          new Map(
            text === undefined
              ? []
              : mozBuildTestManifests(mozBuild, text).map((entry) => [entry.path, entry.flavor])
          )
      );
      this.listed.set(dir, listed);
    }
    return listed;
  }

  /** The flavour of a test manifest, or undefined when the path is not one. */
  async flavor(path: string): Promise<TestFlavor | undefined> {
    const named = testManifestFlavor(path);
    if (named !== undefined || !MANIFEST_FILE.test(path)) return named;
    for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
      const top = dir === '.' || dir === '';
      const flavor = (await this.listedIn(top ? '' : dir)).get(path);
      if (flavor !== undefined || top) return flavor;
    }
  }

  /** Whether a path is a manifest `mach test` runs: a test manifest or a reftest list. */
  async isManifest(path: string): Promise<boolean> {
    return REFTEST_LIST.test(path) || (await this.flavor(path)) !== undefined;
  }

  /** The suite that runs the tests a manifest lists. */
  async suite(manifest: string): Promise<Suite> {
    if (REFTEST_LIST.test(manifest)) return 'generic';
    return (await this.flavor(manifest)) === 'xpcshell' ? 'xpcshell' : 'mochitest';
  }

  /** The test manifests in one directory. */
  private async inDirectory(dir: string): Promise<NearManifest[]> {
    const found: NearManifest[] = [];
    for (const { name, kind } of await listDir(join(this.engineDir, dir))) {
      const path = `${dir}/${name}`;
      if (kind !== 'file' || (await this.flavor(path)) === undefined) continue;
      const text = await this.read(path);
      if (text === undefined) continue;
      const parsed = parseTestManifest(path, text);
      found.push({ path, text, parsed, tests: new Set(listTests(path, text)) });
    }
    return found;
  }

  /** The test manifests in a file's directory and the few above it. */
  async near(path: string): Promise<NearManifest[]> {
    const found: NearManifest[] = [];
    let dir = posix.dirname(path);
    for (let depth = 0; depth < MANIFEST_DEPTH && dir !== '.' && dir !== ''; depth += 1) {
      const beside = this.beside.get(dir) ?? this.inDirectory(dir);
      this.beside.set(dir, beside);
      found.push(...(await beside));
      dir = posix.dirname(dir);
    }
    return found;
  }

  /** The test manifests near a test that list it, the nearest first. */
  async listing(test: string): Promise<NearManifest[]> {
    return (await this.near(test)).filter((manifest) => manifest.tests.has(test));
  }
}

/** The tests a manifest lists, with its suite. */
async function manifestTests(
  manifests: Manifests,
  manifest: string
): Promise<{ path: string; suite: Suite }[]> {
  if (REFTEST_LIST.test(manifest)) return [{ path: manifest, suite: 'generic' }];
  const text = await manifests.read(manifest);
  if (text === undefined) return [];
  const suite = await manifests.suite(manifest);
  return listTests(manifest, text).map((path) => ({ path, suite }));
}

/** A named file: a test some nearby manifest lists, or a refusal saying what it is. */
async function resolveFile(
  manifests: Manifests,
  path: string
): Promise<{ path: string; suite: Suite } | FireForgeError> {
  const near = await manifests.near(path);
  for (const manifest of near) {
    if (manifest.tests.has(path)) {
      return { path, suite: await manifests.suite(manifest.path) };
    }
  }
  const users = supportUsers(path, near);
  if (users.length > 0) {
    return refusal(
      'not-a-test',
      `${path} is a support file, not a test: its manifest lists it for ${firstFew(users, 5)}.`,
      'Name those tests instead.'
    );
  }
  return refusal(
    'not-a-test',
    `${path} is not a test: no test manifest beside it lists it.`,
    'Name a test file a manifest lists, a test directory or a test manifest; ' +
      'Add the test to its manifest (e.g. browser.toml or xpcshell.toml) and ensure the manifest is listed in moz.build.'
  );
}

/** Every test the manifests under a directory, or a few above it, list inside it. */
async function resolveDirectory(
  engineDir: string,
  manifests: Manifests,
  dir: string
): Promise<{ path: string; suite: Suite }[]> {
  const files = await walkFiles(join(engineDir, dir), skipBuildOutput);
  const found: { path: string; suite: Suite }[] = [];
  for (const file of files) {
    const manifest = `${dir}/${file}`;
    if (!(await manifests.isManifest(manifest))) continue;
    for (const test of await manifestTests(manifests, manifest)) {
      if (test.path.startsWith(`${dir}/`)) found.push(test);
    }
  }
  // A manifest above the directory can list tests inside it.
  for (const manifest of await manifests.near(`${dir}/`)) {
    for (const test of await manifestTests(manifests, manifest.path)) {
      if (test.path.startsWith(`${dir}/`)) found.push(test);
    }
  }
  return found;
}

/**
 * Whether a normalized request is a glob, which the planner expands instead
 * of looking it up.
 *
 * @param path - A request as {@link normalizeRequest} returns it
 */
export const isGlob = (path: string): boolean => GLOB.test(path);

/**
 * The directory a glob selects below: its leading segments that hold no
 * wildcard, joined; empty when the first segment has one.
 *
 * @param glob - A normalized request that is a glob
 */
export function globBase(glob: string): string {
  const segments = glob.split('/');
  const first = segments.findIndex((segment) => GLOB.test(segment));
  return (first === -1 ? segments : segments.slice(0, first)).join('/');
}

/** The engine files a glob matches, walking only below its fixed prefix. */
async function expandGlob(engineDir: string, glob: string): Promise<string[]> {
  const base = globBase(glob);
  const pattern = globToRegExp(glob);
  const files = await walkFiles(join(engineDir, base), skipBuildOutput);
  return files
    .map((file) => (base === '' ? file : `${base}/${file}`))
    .filter((file) => pattern.test(file));
}

/**
 * An engine-relative request as the planner reads it: slashes, no leading
 * `engine/`, no trailing slash.
 *
 * @param path - A declared test file, directory, manifest or glob
 * @throws `invalid-argument` for a path outside the engine
 */
export function normalizeRequest(path: string): string {
  const clean = posix
    .normalize(path.replaceAll('\\', '/').replace(/^engine\//, ''))
    .replace(/\/+$/, '');
  if (
    clean === '' ||
    clean === '.' ||
    clean === '..' ||
    clean.startsWith('../') ||
    clean.startsWith('/')
  ) {
    throw usageError(`${path} is not an engine-relative path`);
  }
  return clean;
}

/** The refusal of a requested path the engine does not hold; `unsplit` when it reads as several. */
function missingPath(path: string, unsplit: boolean): FireForgeError {
  return unsplit
    ? refusal(
        'test-path-missing',
        `${path} does not exist in the engine: the one argument seems to hold several paths, which the shell did not split`,
        'Pass each path as an argument of its own: in zsh an unquoted variable is not split, so write ${=FILES} or use an array.'
      )
    : refusal(
        'test-path-missing',
        `${path} does not exist in the engine`,
        'Paths are engine-relative (such as browser/base/content/test/...). A test that comes from the owned changes appears once they are applied to the workspace.'
      );
}

/**
 * Refuses a requested path the engine does not hold, as {@link resolveTests}
 * does, for a caller that can tell before it has a workspace. A glob is left
 * to the planner, which expands it.
 *
 * @param paths - Engine-relative files, directories, manifests or globs
 * @param lacks - Of the paths it is given, those the engine does not hold
 * @throws `test-path-missing`
 */
export async function refuseMissingPaths(
  paths: readonly string[],
  lacks: (paths: string[]) => Promise<string[]>
): Promise<void> {
  const [path] = await lacks(paths.map(normalizeRequest).filter((path) => !GLOB.test(path)));
  if (path !== undefined) throw missingPath(path, /\s/.test(path));
}

/**
 * Resolves requested paths to the test files they select.
 *
 * @param engineDir - The workspace's engine
 * @param paths - Engine-relative files, directories, manifests or globs
 * @param exclude - Paths or globs left out
 * @param manifests - The plan's reader of manifests
 * @throws `not-a-test` for a named file no manifest lists as a test, `test-path-missing` for a
 *   path that does not exist, `no-tests` when a path selects nothing
 */
export async function resolveTests(
  engineDir: string,
  paths: readonly string[],
  exclude: readonly string[] = [],
  manifests = new Manifests(engineDir)
): Promise<{ path: string; suite: Suite }[]> {
  const selected = new Map<string, Suite>();
  for (const raw of paths) {
    const path = normalizeRequest(raw);
    let tests: { path: string; suite: Suite }[];
    if (GLOB.test(path)) {
      tests = [];
      for (const file of await expandGlob(engineDir, path)) {
        const resolved = await resolveFile(manifests, file);
        if (!(resolved instanceof FireForgeError)) tests.push(resolved);
      }
    } else {
      // A path too long for the file system is a list the shell did not split, as one with whitespace is.
      const info = await pathInfo(join(engineDir, path)).catch((error: unknown) => {
        if (errnoCode(error) === 'ENAMETOOLONG') return 'unsplit' as const;
        throw error;
      });
      if (info === 'unsplit' || info === undefined) {
        throw missingPath(path, info === 'unsplit' || /\s/.test(path));
      }
      if (info.kind === 'directory') tests = await resolveDirectory(engineDir, manifests, path);
      else if (await manifests.isManifest(path)) {
        tests = await manifestTests(manifests, path);
      } else {
        const resolved = await resolveFile(manifests, path);
        if (resolved instanceof FireForgeError) throw resolved;
        tests = [resolved];
      }
    }
    if (tests.length === 0) {
      throw refusal('no-tests', `${path} selects no test that a test manifest lists.`);
    }
    for (const test of tests) selected.set(test.path, test.suite);
  }
  const excluded = pathMatchers(exclude);
  const tests = [...selected]
    .filter(([path]) => !excluded.some((pattern) => pattern.test(path)))
    .map(([path, suite]) => ({ path, suite }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (tests.length === 0) throw refusal('no-tests', 'The exclusions leave no test to run.');
  return tests;
}

/** Compiles paths and globs into matchers; a path matches what lies below it, too. */
function pathMatchers(patterns: readonly string[]): RegExp[] {
  return patterns
    .map(normalizeRequest)
    .map((entry) =>
      GLOB.test(entry) ? globToRegExp(entry) : new RegExp(`^${escapeRegExp(entry)}(?:/|$)`)
    );
}

/**
 * Cuts resolved tests into the invocations of one repetition: xpcshell files
 * in one, generic manifests in one, and mochitest files as the mode asks: all
 * in one invocation (except any `runAlone` files, each given a browser of its
 * own), or an invocation each, which for `standalone` also tells the harness
 * that it runs each file on its own.
 *
 * @param tests - Resolved tests, sorted
 * @param mode - The dispatch mode
 * @param runAlone - Mochitest files or globs that must never share a browser
 */
export function planDispatches(
  tests: readonly { path: string; suite: Suite }[],
  mode: DispatchMode,
  runAlone?: readonly string[]
): PlannedDispatch[] {
  const of = (suite: Suite): string[] =>
    tests.filter((test) => test.suite === suite).map((test) => test.path);
  const mochitest = of('mochitest');
  const dispatches: PlannedDispatch[] = [];
  if (mode === 'shards' || mode === 'standalone') {
    // A harness that restarts between files also restarts its servers for each, checking and
    // binding its ports again; one invocation per file puts every such start in a turn of its own.
    for (const path of mochitest) {
      dispatches.push({ suite: 'mochitest', paths: [path], restart: mode === 'standalone' });
    }
  } else if (mochitest.length > 0) {
    const alonePatterns = pathMatchers(runAlone ?? []);
    const shared: string[] = [];
    const isolated: string[] = [];
    for (const path of mochitest) {
      if (alonePatterns.some((pattern) => pattern.test(path))) isolated.push(path);
      else shared.push(path);
    }
    if (shared.length > 0) dispatches.push({ suite: 'mochitest', paths: shared, restart: false });
    for (const path of isolated) {
      dispatches.push({ suite: 'mochitest', paths: [path], restart: false });
    }
  }
  for (const suite of ['xpcshell', 'generic'] as const) {
    const paths = of(suite);
    if (paths.length > 0) dispatches.push({ suite, paths, restart: false });
  }
  return dispatches;
}

/**
 * The groups of test files a split keeps in one browser, in plan order, so
 * that cutting never changes which files share a browser where the harness
 * gives each directory one: every mochitest file by itself where the mode
 * gives each a browser of its own, the mochitest files of one directory
 * together where one browser runs them all, and the xpcshell files as one
 * group, since their harness runs them side by side itself.
 */
function chunkUnits(
  tests: readonly { path: string; suite: Suite }[],
  mode: DispatchMode
): { path: string; suite: Suite }[][] {
  const mochitest = tests.filter((test) => test.suite === 'mochitest');
  const units: { path: string; suite: Suite }[][] = [];
  if (mode === 'one-browser') {
    const directories = new Map<string, { path: string; suite: Suite }[]>();
    for (const test of mochitest) {
      const directory = posix.dirname(test.path);
      const files = directories.get(directory) ?? [];
      files.push(test);
      directories.set(directory, files);
    }
    units.push(...directories.values());
  } else {
    units.push(...mochitest.map((test) => [test]));
  }
  const xpcshell = tests.filter((test) => test.suite === 'xpcshell');
  if (xpcshell.length > 0) units.push(xpcshell);
  return units;
}

/** Resolves per-unit weights: historical durations in ms when available, else unit file count. */
function unitWeights(
  units: readonly { path: string; suite: Suite }[][],
  weights: ReadonlyMap<string, number> | undefined
): number[] {
  if (weights === undefined || weights.size === 0) return units.map((unit) => unit.length);
  const known = [...weights.values()].sort((a, b) => a - b);
  const fallback = known[Math.floor(known.length / 2)] ?? 1_000;
  return units.map((unit) =>
    Math.max(
      1,
      Math.round(unit.reduce((sum, test) => sum + (weights.get(test.path) ?? fallback), 0))
    )
  );
}

/**
 * Cuts resolved tests into the chunks that many browsers work through side
 * by side. The chunks follow each other in plan order and each is a run of
 * whole units ({@link chunkUnits}). When `weights` is supplied, chunks are
 * balanced by total expected duration rather than raw file count.
 */
export function cutChunks(
  tests: readonly { path: string; suite: Suite }[],
  mode: DispatchMode,
  browsers: number,
  weights?: ReadonlyMap<string, number>
): { path: string; suite: Suite }[][] {
  const whole = [[...tests]];
  if (browsers < 2 || tests.some((test) => test.suite === 'generic')) return whole;
  const units = chunkUnits(tests, mode);
  const count = Math.min(browsers, units.length);
  if (count < 2) return whole;
  const sizes = unitWeights(units, weights);
  /** Total weight of the units before each unit. */
  const before = [0];
  for (const size of sizes) before.push((before.at(-1) ?? 0) + size);
  const held = (from: number, to: number): number => (before[to] ?? 0) - (before[from] ?? 0);
  /** Whether a greedy cut with no chunk above `cap` needs no more chunks than allowed. */
  const fits = (cap: number): boolean => {
    let chunks = 0;
    let filled = Number.POSITIVE_INFINITY;
    for (const size of sizes) {
      if (filled + size > cap) {
        chunks += 1;
        filled = 0;
      }
      filled += size;
    }
    return chunks <= count;
  };
  let cap = Math.max(...sizes);
  let high = before.at(-1) ?? tests.length;
  while (cap < high) {
    const middle = Math.floor((cap + high) / 2);
    if (fits(middle)) high = middle;
    else cap = middle + 1;
  }
  // least[c][i]: the least sum of squared sizes of the first i units in c chunks, none above the cap.
  const least = Array.from({ length: count + 1 }, () =>
    new Array<number>(units.length + 1).fill(Number.POSITIVE_INFINITY)
  );
  const cutAt = Array.from({ length: count + 1 }, () =>
    new Array<number>(units.length + 1).fill(0)
  );
  (least[0] ?? [])[0] = 0;
  for (let chunks = 1; chunks <= count; chunks += 1) {
    for (let end = chunks; end <= units.length; end += 1) {
      for (let start = chunks - 1; start < end; start += 1) {
        const size = held(start, end);
        const sum = (least[chunks - 1]?.[start] ?? Number.POSITIVE_INFINITY) + size * size;
        if (size <= cap && sum < (least[chunks]?.[end] ?? 0)) {
          (least[chunks] ?? [])[end] = sum;
          (cutAt[chunks] ?? [])[end] = start;
        }
      }
    }
  }
  const cut: { path: string; suite: Suite }[][] = [];
  for (let chunks = count, end = units.length; chunks > 0; chunks -= 1) {
    const start = cutAt[chunks]?.[end] ?? 0;
    cut.unshift(units.slice(start, end).flat());
    end = start;
  }
  return cut;
}

/**
 * Permutes a list deterministically by a seed, without changing it.
 *
 * @param items - What to permute
 * @param seed - The seed
 */
export function shuffled<T>(items: readonly T[], seed: number): T[] {
  const result = [...items];
  let state = 2166136261;
  for (const character of String(seed))
    state = Math.imul(state ^ character.charCodeAt(0), 16777619);
  state = state >>> 0 || 1;
  for (let index = result.length - 1; index > 0; index--) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const other = Math.floor(((state >>> 0) / 2 ** 32) * (index + 1));
    [result[index], result[other]] = [result[other] as T, result[index] as T];
  }
  return result;
}

/**
 * The mach arguments a caller may add. FireForge owns the log, the profile,
 * the browser's control port, the test list and the run shape; a pref whose
 * value names no path, the per-test timeout and the xpcshell application
 * directory are the caller's.
 *
 * @param arg - One argument
 * @throws `invalid-argument` for anything else
 */
export function checkMachArgument(arg: string): void {
  const pref = /^--setpref=([A-Za-z][A-Za-z0-9_.-]*)=[A-Za-z0-9_.:+,@%-]*$/.exec(arg)?.[1];
  if (pref !== undefined && !pref.startsWith('marionette.')) return;
  if (/^--timeout=\d+$/.test(arg) || /^--app-path=\/\S+$/.test(arg)) return;
  throw usageError(
    `--mach-arg ${arg} is not accepted`,
    'Pass --setpref=<name>=<value> (outside marionette.*), --timeout=<seconds> or --app-path=<absolute path>.'
  );
}

/** Environment names a caller never sets: FireForge marks its harness processes with these. */
const OWNED_ENV = /^FIREFORGE_/;

function checkEnvName(name: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || OWNED_ENV.test(name)) {
    throw usageError(
      `--env cannot set ${name}`,
      'Names are letters, digits and _; FIREFORGE_* is reserved.'
    );
  }
}

/**
 * The harness environment `NAME=VALUE` assignments give, later ones winning.
 *
 * @param assignments - Each `NAME=VALUE`
 * @throws `invalid-argument` for an assignment without a name or a name the caller may not set
 */
export function envAssignments(assignments: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const assignment of assignments) {
    const at = assignment.indexOf('=');
    if (at <= 0) throw usageError(`--env ${assignment} is not NAME=VALUE`);
    const name = assignment.slice(0, at);
    checkEnvName(name);
    env[name] = assignment.slice(at + 1);
  }
  return env;
}

/**
 * How many browsers a request spreads its tests over, once it may.
 *
 * @throws `invalid-argument` for several browsers with a window or with coverage
 */
export function checkBrowsers(
  request: Pick<TestRequest, 'browsers' | 'headed' | 'coverageDir'>
): number {
  const browsers = request.browsers ?? 1;
  if (!Number.isSafeInteger(browsers) || browsers < 1) {
    throw usageError('--browsers must be at least 1');
  }
  if (browsers > 1 && request.headed === true) {
    throw usageError(
      '--browsers above 1 needs headless runs',
      'A window holds the display, which one browser has at a time.'
    );
  }
  if (browsers > 1 && request.coverageDir !== undefined) {
    throw usageError(
      '--coverage needs one browser at a time',
      'The harnesses of several browsers would write their coverage into one directory.'
    );
  }
  return browsers;
}

/** The condition expressions of a `skip-if` or `run-if` manifest key: the strings of a TOML value, the lines of an INI one. */
function manifestConditions(format: 'toml' | 'ini', key: ManifestKey): string[] {
  if (format === 'toml') {
    return key.items.map((item) => item.value.trim()).filter((value) => value !== '');
  }
  return key.lines;
}

/** Whether what is known makes a manifest rule a test out: one of its `skip-if` conditions holds, or none of its `run-if` ones can. */
function ruledOut(
  { path, parsed }: NearManifest,
  testPath: string,
  known: ReadonlyMap<string, ConditionValue>
): boolean {
  const dir = posix.dirname(path);
  let defaultRunIf: string[] | undefined;
  let ownRunIf: string[] | undefined;
  for (const section of parsed.sections) {
    const isOwn =
      section.kind === 'test' &&
      section.name !== undefined &&
      posix.normalize(posix.join(dir, section.name)) === testPath;
    const isDefault = section.kind === 'preamble' || section.kind === 'default';
    if (!isDefault && !isOwn) continue;
    for (const key of section.keys) {
      if (key.name === 'skip-if') {
        const exprs = manifestConditions(parsed.format, key);
        if (exprs.some((expr) => conditionHolds(expr, known) === true)) return true;
      } else if (key.name === 'run-if') {
        const exprs = manifestConditions(parsed.format, key);
        if (isOwn) ownRunIf = exprs;
        else defaultRunIf = exprs;
      }
    }
  }
  // `run-if` entries are ORed; a test's own `run-if` replaces `[DEFAULT]`'s.
  const effectiveRunIf = ownRunIf ?? defaultRunIf;
  return (
    effectiveRunIf !== undefined &&
    effectiveRunIf.length > 0 &&
    effectiveRunIf.every((expr) => conditionHolds(expr, known) === false)
  );
}

/** The system as manifests name it, for an engine that was never configured. */
const SYSTEMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'mac',
  linux: 'linux',
  win32: 'win',
};

/** What the build records of itself and the machine (`mozinfo.json`), by the names manifests use. */
async function buildFacts(engineDir: string): Promise<Map<string, ConditionValue>> {
  const facts = new Map<string, ConditionValue>();
  const system = SYSTEMS[process.platform];
  if (system !== undefined) facts.set('os', system);
  const file = join(engineDir, OBJDIR_NAME, 'mozinfo.json');
  const recorded = await readJsonIfExists(file, s.record(s.unknown())).catch(() => undefined);
  for (const [name, value] of Object.entries(recorded ?? {})) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      facts.set(name, value);
    }
  }
  // The harness decides this one anew, by the version of macOS.
  facts.delete('crashreporter');
  return facts;
}

/** The files of a request a run leaves out, by why their manifest rules them out. */
interface RuledOut {
  /** They need a window, and the run has none. */
  windowed: string[];
  /** They are not for this build or this system, with or without a window. */
  elsewhere: string[];
}

/** Those of `alone` their manifest rules out: the harness runs a mochitest file it is given alone whatever its manifest says. */
async function findRuledOut(
  engineDir: string,
  manifests: Manifests,
  alone: readonly string[],
  headed: boolean
): Promise<RuledOut> {
  const facts = await buildFacts(engineDir);
  const withWindow = new Map([...facts, ['headless', false] as const]);
  const without = new Map([...facts, ['headless', true] as const]);
  const found: RuledOut = { windowed: [], elsewhere: [] };
  for (const path of alone) {
    const [owner] = await manifests.listing(path);
    if (owner === undefined) continue;
    // A file only for headless runs is ruled out with a window alone, and no reason to leave it out here.
    const headless = ruledOut(owner, path, without);
    if (headless && ruledOut(owner, path, withWindow)) found.elsewhere.push(path);
    else if (headless && !headed) found.windowed.push(path);
  }
  return found;
}

/**
 * The files a run leaves out of those it gives a browser of their own. When
 * that would leave none, those that need a window run as asked, and so do
 * files for another system that the request names one by one.
 *
 * @throws `no-tests` when a directory, a manifest or a glob selects only files for another build or system
 */
async function filesLeftOut(
  engineDir: string,
  manifests: Manifests,
  tests: readonly { path: string; suite: Suite }[],
  request: TestRequest
): Promise<RuledOut> {
  const mode = request.dispatch ?? 'shards';
  const windowed: string[] = [];
  const elsewhere: string[] = [];
  let left = tests;
  let found: string[];
  // Without the files found, the rest is cut anew, which can leave another file alone in its browser.
  do {
    const alone = cutChunks(left, mode, request.browsers ?? 1, request.weights)
      .flatMap((part) => planDispatches(part, mode, request.runAlone))
      .filter(({ suite, paths }) => suite === 'mochitest' && paths.length === 1)
      .flatMap(({ paths }) => paths);
    const more = await findRuledOut(engineDir, manifests, alone, request.headed === true);
    windowed.push(...more.windowed);
    elsewhere.push(...more.elsewhere);
    found = [...more.windowed, ...more.elsewhere];
    left = left.filter(({ path }) => !found.includes(path));
  } while (found.length > 0 && left.length > 0);
  if (windowed.length + elsewhere.length < tests.length) return { windowed, elsewhere };
  if (windowed.length > 0) return { windowed: [], elsewhere };
  const named = new Set(request.paths.map(normalizeRequest));
  const unnamed = elsewhere.filter((path) => !named.has(path));
  if (unnamed.length < elsewhere.length) return { windowed, elsewhere: unnamed };
  throw refusal(
    'no-tests',
    `The manifests rule out every selected test on this build and system: ${firstFew(elsewhere, 5)}`,
    'Run them where their skip-if and run-if conditions allow it, or name a single file to run it all the same.'
  );
}

/** Validates suite-specific flags (`--shuffle`, `--coverage`, `--profile-file`) against planned dispatches. */
function validateSuiteOptions(request: TestRequest, dispatches: readonly PlannedDispatch[]): void {
  if (request.shuffle !== undefined && !dispatches.some((entry) => entry.suite === 'mochitest')) {
    throw usageError('--shuffle permutes mochitest files; the request selects none');
  }
  if (request.coverageDir !== undefined && dispatches.some((entry) => entry.suite === 'generic')) {
    throw usageError(
      '--coverage needs mochitest or xpcshell tests; reftest manifests have no coverage'
    );
  }
  if (
    (request.profileFiles ?? []).length > 0 &&
    dispatches.some((entry) => entry.suite !== 'mochitest')
  ) {
    throw usageError(
      '--profile-file needs mochitest files only',
      'The xpcshell and reftest harnesses take no file for their profile.'
    );
  }
}

/**
 * Resolves requested test paths, leaves out the files that would get a browser
 * of their own although their manifest rules them out, unless nothing else is
 * left to run, and cuts browser chunks and dispatches.
 */
export async function planTests(engineDir: string, request: TestRequest): Promise<TestPlan> {
  if (request.paths.length === 0) throw usageError('Name at least one test path');
  for (const arg of request.machArgs ?? []) checkMachArgument(arg);
  for (const name of Object.keys(request.env ?? {})) checkEnvName(name);
  const repeat = request.repeat ?? 1;
  if (!Number.isSafeInteger(repeat) || repeat < 1) throw usageError('--repeat must be at least 1');
  const browsers = checkBrowsers(request);
  const manifests = new Manifests(engineDir);
  let tests = await resolveTests(engineDir, request.paths, request.exclude, manifests);
  const mode = request.dispatch ?? 'shards';
  const { windowed, elsewhere } = await filesLeftOut(engineDir, manifests, tests, request);
  const leftOut = tests
    .map(({ path }) => path)
    .filter((path) => windowed.includes(path) || elsewhere.includes(path));
  tests = tests.filter(({ path }) => !leftOut.includes(path));
  const cut = cutChunks(tests, mode, browsers, request.weights);
  const chunks =
    cut.length < 2
      ? undefined
      : cut.map((part, index) => ({
          index: index + 1,
          tests: part,
          dispatches: planDispatches(part, mode, request.runAlone),
        }));
  const dispatches =
    chunks?.flatMap((chunk) => chunk.dispatches) ?? planDispatches(tests, mode, request.runAlone);
  validateSuiteOptions(request, dispatches);
  return {
    ...request,
    tests,
    ...(leftOut.length === 0 ? {} : { leftOut }),
    ...(elsewhere.length === 0 ? {} : { elsewhere }),
    dispatches,
    repeat,
    headed: request.headed === true,
    ...(chunks === undefined ? {} : { chunks }),
  };
}
