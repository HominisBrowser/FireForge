// SPDX-License-Identifier: EUPL-1.2
/**
 * Test copies: what the test harness needs of a finished build, cloned to a
 * folder of its own under the host's `copies/`. Every link of the build is
 * replaced by a clone of the file it names, so a run from a copy reads nothing
 * of the workspace, which another command can take, edit and build meanwhile.
 *
 * A copy is a {@link Workspace} whose `copy` says what it was made from. It
 * holds the folders of the tests it was made for and no others: what runs in
 * it is planned in the workspace, never from a folder or a pattern in the copy.
 *
 * The process that uses a copy holds a lock for it. A copy whose lock is free
 * was left by a killed command: whoever runs tests removes it before asking
 * for a workspace, which what still runs from the copy can keep held
 * ({@link clearDeadCopies}).
 */
import { availableParallelism } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative } from 'node:path';

import { forgetBuild, registerHelpers } from '../engine/appRecords.js';
import { readHostConfig } from '../engine/hostLocks.js';
import { installTestSymlinks } from '../engine/installManifests.js';
import { OBJDIR_NAME, type Workspace, workspaceAt } from '../engine/workspace.js';
import { captureWorktree } from '../git/capture.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import {
  cloneTree,
  createSymlink,
  ensureDir,
  exists,
  listDir,
  move,
  pathInfo,
  pathSpellings,
  readTextIfExists,
  realPath,
  realPathIfExists,
  remove,
  removeAbandoned,
  sameVolume,
  supportsClone,
  tempPathFor,
  writeFile,
} from '../kernel/fs.js';
import { type HeldLock, type LockHolder, readLockStatus, tryAcquireLock } from '../kernel/lock.js';
import { info, verbose } from '../kernel/log.js';
import { run } from '../kernel/process/spawn.js';
import { interruptedError, isShuttingDown, onShutdown } from '../kernel/signals.js';
import { formatDuration, mapLimit } from '../kernel/time.js';
import { testManifestFlavor } from '../mozbuild/paths.js';
import type { HostPaths } from '../project/project.js';
import { builtBinary, resolveDirectHarness, venvPython } from './directHarness.js';
import { readTestDurations } from './durations.js';
import { reapLeftovers } from './host.js';
import { plannedBrowsers, type Suite, type TestPlan } from './plan.js';
import { buildIdentity } from './runDirectory.js';

/**
 * How long a run must be expected to take to be made from a copy. A copy costs
 * about six seconds to make, three more at the first start of its browser and
 * three to remove: a short run is over sooner in the workspace.
 */
export const COPY_WORTH_MS = 45_000;
/** What a test file counts for whose duration is not known. */
const UNKNOWN_FILE_MS = 5_000;
/** How long a browser takes to start for the harness, which the durations of its files leave out. */
const BROWSER_START_MS = 6_000;
/** How many `cp` work side by side: more finish no sooner. */
const CLONES_AT_ONCE = 6;

/** The engine folders the harness's Python reads, beside those its environment's search path names. */
const HARNESS_FOLDERS = [
  'testing/mozbase',
  'testing/marionette',
  'testing/mochitest',
  'testing/xpcshell',
  'testing/profiles',
  'testing/tools',
  'testing/modules',
  'testing/web-platform/tests/tools',
  'python',
  'build',
  'config',
  'layout/tools/reftest',
  'netwerk/test/httpserver',
  'netwerk/test/http3serverDB',
  'third_party/python',
  'xpcom/idl-parser',
];
/** What earlier runs left among the installed mochitest files. */
const RUN_REMAINS = /^(?:websock\.log|fireforge-tests-|tests\.json$|__pycache__$)/;
/**
 * The name of a copy: the number of its lock. macOS keeps a record of the
 * application at every path it was started from, so a path is used again.
 */
const COPY_NAME = /^\d+$/;

/** A copy in use. */
export interface TestCopy {
  /** What a run from the copy is given. */
  readonly workspace: Workspace;
  /** Removes the copy once its last harness has ended. */
  remove(): Promise<void>;
}

/**
 * How long a run of a plan is expected to take, from what its files took
 * lately: its browsers side by side as far as the host has slots for them, and
 * its xpcshell files as many at once as the host has CPUs.
 */
export function expectedMs(
  plan: Pick<TestPlan, 'tests' | 'repeat' | 'chunks' | 'browsers' | 'dispatches'>,
  durations: ReadonlyMap<string, number>,
  {
    browserSlots = Infinity,
    cpus = availableParallelism(),
  }: { browserSlots?: number | undefined; cpus?: number }
): number {
  const took = (suite: Suite): number[] =>
    plan.tests
      .filter((test) => test.suite === suite)
      .map(({ path }) => durations.get(path) ?? UNKNOWN_FILE_MS);
  const starts = plan.dispatches.filter((entry) => entry.suite === 'mochitest');
  const inBrowsers = [...took('mochitest'), ...starts.map(() => BROWSER_START_MS)];
  const units = took('xpcshell');
  const sum = (all: readonly number[]): number => all.reduce((total, ms) => total + ms, 0);
  const browsers = Math.min(plannedBrowsers(plan) ?? 1, browserSlots);
  return plan.repeat * (sum(inBrowsers) / browsers + Math.max(sum(units) / cpus, ...units));
}

/**
 * Why the tests of a plan can only run in the workspace itself, as the end of
 * a sentence; undefined when they can run from a copy.
 */
export async function copyRefusal(
  workspace: Workspace,
  plan: TestPlan
): Promise<string | undefined> {
  if (process.platform !== 'darwin') return 'only macOS has test copies';
  if (workspace.kind !== 'pool') return 'patch mode has no test copies';
  if (workspace.project.config.test.directHarness === 'off') return 'test.directHarness is "off"';
  if (plan.headed) return 'they run in a window';
  if (plan.coverageDir !== undefined) return 'they write coverage';
  if (plan.dispatches.some((entry) => entry.suite === 'generic')) {
    return 'some of them run through ./mach test';
  }
  const args = plan.machArgs ?? [];
  if (args.some((arg) => arg.startsWith('--app-path='))) return 'they name an application path';
  const parts = [plan, ...(plan.chunks ?? [])];
  const uploads = [
    ...parts.flatMap((part) => [part.uploadDir, part.env?.['MOZ_UPLOAD_DIR']]),
    process.env['MOZ_UPLOAD_DIR'],
  ];
  if (uploads.some((dir) => dir !== undefined && dir !== '' && !isAbsolute(dir))) {
    return 'their artifacts go to a folder inside the engine';
  }
  const homes = [workspace.engineDir, workspace.stateDir];
  const spellings = (await Promise.all(homes.map(pathSpellings))).flat();
  // Where the command was run from says nothing about what it reads.
  const environment = { ...process.env, PWD: undefined, OLDPWD: undefined };
  const said = [
    ...args,
    ...(plan.profileFiles ?? []),
    ...uploads,
    ...Object.values(environment),
    ...parts.flatMap((part) => Object.values(part.env ?? {})),
  ];
  return said.some((value) => spellings.some((dir) => value?.includes(dir) === true))
    ? 'an argument or a variable of the run names a path in the workspace'
    : undefined;
}

const lockOf = (host: HostPaths, number: string | number): string =>
  join(host.locks, `copy-${number}`);

/** Takes a copy away, under another name first: a half-removed one is no copy to anybody. */
async function discard(dir: string): Promise<void> {
  // Records go by the path, so before the copy moves.
  await forgetBuild(join(dir, 'engine', OBJDIR_NAME, 'dist'));
  const gone = tempPathFor(dir);
  await move(dir, gone);
  await remove(gone);
}

/** A copy on this host, and who runs tests from it: nobody once a killed command left it behind. */
export interface ListedCopy {
  readonly dir: string;
  /** The workspace it was made from, as runs from it are named; its folder's name when nobody holds it. */
  readonly name: string;
  readonly holders: LockHolder[];
}

/** The copies of this host. */
export async function listTestCopies(host: HostPaths): Promise<ListedCopy[]> {
  const copies: ListedCopy[] = [];
  for (const { name: number } of await listDir(host.copies)) {
    if (!COPY_NAME.test(number)) continue;
    const { holders } = await readLockStatus(lockOf(host, number));
    // Whoever only clears a copy away names no workspace.
    const own = holders.filter((holder) => holder.info['workspace'] !== undefined);
    const from = own[0]?.info['workspace'];
    copies.push({
      dir: join(host.copies, number),
      name: from === undefined ? number : `${from} (copy)`,
      holders: own,
    });
  }
  return copies;
}

/** Under the lock of a copy: ends what still runs from one a killed command left there, and takes its folder away. */
async function clearLeftover(dir: string): Promise<void> {
  if (!(await exists(dir))) return;
  info(`Removing the test copy ${dir}, which a killed command left behind.`);
  const engineDir = join(dir, 'engine');
  await reapLeftovers({ engineDir, objDir: join(engineDir, OBJDIR_NAME) });
  await discard(dir);
}

/**
 * Removes the copies of killed commands, with what still runs from them. A
 * copy whose lock is held stays as it is.
 */
export async function clearDeadCopies(host: HostPaths): Promise<void> {
  for (const { name: number } of await listDir(host.copies)) {
    if (!COPY_NAME.test(number)) continue;
    const lock = await tryAcquireLock(lockOf(host, number), { groups: false });
    if (lock === undefined) continue;
    const dir = join(host.copies, number);
    try {
      await clearLeftover(dir);
    } catch (error: unknown) {
      verbose(`${dir} stays: ${toError(error).message}`);
    } finally {
      await lock.release();
    }
  }
  await removeAbandoned(host.copies);
}

/** Takes the first free lock of the copies, and with it the folder of that number. */
async function claimCopy(
  workspace: Workspace,
  command: string
): Promise<{ dir: string; lock: HeldLock }> {
  const { host, root } = workspace.project;
  for (let number = 1; ; number += 1) {
    // What a killed command started does not keep its copy: the next clearing ends it.
    const lock = await tryAcquireLock(lockOf(host, number), {
      groups: false,
      info: { command, checkout: root, workspace: workspace.name },
    });
    if (lock !== undefined) return { dir: join(host.copies, String(number)), lock };
  }
}

/** The error of a workspace that changed under the copying. A run in it would judge nothing either. */
const movedWhile = (what: 'engine' | 'build'): FireForgeError =>
  new FireForgeError(
    'engine-moved',
    `The ${what} changed while a test copy was made of it, so no test ran.`,
    { exitCode: ExitCode.INCONCLUSIVE, hint: 'Run it again and leave the workspace alone.' }
  );

/**
 * Makes a copy of a workspace's build for the tests of some plans. The
 * workspace must hold a build of `tree`, and every planned test must have its
 * manifest in the build (`prepareEngine`).
 *
 * @param workspace - The workspace, held by the caller until this returns
 * @param plans - What will run from the copy; {@link copyRefusal} said nothing against any
 * @param options - `tree` is the engine tree the build was judged for; `command` tells others who holds the copy
 * @returns The copy, or undefined when none could be made: the caller then
 *   runs in the workspace. The reason is said here
 * @throws `engine-moved` when the engine or its build changed meanwhile, and an interrupt
 */
export async function makeTestCopy(
  workspace: Workspace,
  plans: readonly TestPlan[],
  options: { tree: string; command: string }
): Promise<TestCopy | undefined> {
  const { host } = workspace.project;
  await clearDeadCopies(host);
  const python = await venvPython(workspace.engineDir, workspace.objDir);
  const unable = await cannotClone(host, workspace, python);
  if (python === undefined || unable !== undefined) {
    verbose(`No test copy is made: ${unable ?? 'the harness has no Python environment'}.`);
    return undefined;
  }
  const { dir, lock } = await claimCopy(workspace, options.command);
  const making = (async () => {
    await clearLeftover(dir);
    const build = await buildIdentity(workspace);
    const copied = copyAt(workspace, dir, { tree: options.tree, build });
    await fillCopy(workspace, copied, plans, dirname(dirname(python)));
    await requireRunnable(copied, plans);
    // What was cloned is the build of `tree` only if neither moved meanwhile.
    if ((await captureWorktree(workspace.engineDir)) !== options.tree) throw movedWhile('engine');
    if ((await buildIdentity(workspace)) !== build) throw movedWhile('build');
    return copied;
  })();
  let removing: Promise<void> | undefined;
  const takeAway = (): Promise<void> =>
    (removing ??= (async () => {
      try {
        // An interrupt ends its `cp`, but it can still make a folder or a link.
        await making.catch(() => undefined);
        if (await exists(dir)) await discard(dir);
      } catch (error: unknown) {
        verbose(`${dir} stays until the next run of tests: ${toError(error).message}`);
      } finally {
        await lock.release();
      }
    })());
  const forget = onShutdown('restore', takeAway);
  const removeCopy = (): Promise<void> => takeAway().finally(forget);
  try {
    return { workspace: await making, remove: removeCopy };
  } catch (error: unknown) {
    await removeCopy();
    if (isShuttingDown()) throw interruptedError('Interrupted while a test copy was made.');
    if (error instanceof FireForgeError && error.code === 'engine-moved') throw error;
    info(
      `No test copy could be made (${toError(error).message}); the tests run in workspace "${workspace.name}" itself.`
    );
    return undefined;
  }
}

/**
 * Runs the tests of a plan from a copy with the workspace given back, when
 * they can run from one and take long enough to be worth it.
 *
 * @param workspace - The workspace, prepared for the plan and held by the caller
 * @param plan - The tests
 * @param options - `tree` is the engine tree the build was judged for;
 *   `release` gives the workspace back once the copy is made and answers
 *   whether it did
 * @param body - The run, given the copy's workspace
 * @returns What `body` returned; undefined when the run is to be made in the
 *   workspace, which the caller holds as before then
 */
export async function withTestCopy<T>(
  workspace: Workspace,
  plan: TestPlan,
  { tree, release }: { tree: string; release: (tree: string) => Promise<boolean> },
  body: (copied: Workspace) => Promise<T>
): Promise<T | undefined> {
  const refusal = await copyRefusal(workspace, plan);
  const { project } = workspace;
  const expected = expectedMs(
    plan,
    await readTestDurations(project),
    await readHostConfig(project.host)
  );
  if (refusal !== undefined || expected < COPY_WORTH_MS) {
    const why = refusal ?? `they should take ${formatDuration(expected)}, too short for a copy`;
    verbose(`The tests run in workspace "${workspace.name}" itself: ${why}.`);
    return undefined;
  }
  const copy = await makeTestCopy(workspace, [plan], { tree, command: 'test' });
  if (copy === undefined) return undefined;
  try {
    if (!(await release(tree))) return undefined;
    info(`The tests run from a copy of the build; workspace "${workspace.name}" is free again.`);
    return await body(copy.workspace);
  } finally {
    await copy.remove();
  }
}

/** Why nothing of this workspace can be cloned into the host's copies, when it cannot. */
async function cannotClone(
  host: HostPaths,
  workspace: Workspace,
  python: string | undefined
): Promise<string | undefined> {
  await ensureDir(host.copies);
  if (!(await supportsClone(host.copies))) return `${host.copies} lies on a disk without clones`;
  const places = [workspace.engineDir, workspace.objDir, python].filter((one) => one !== undefined);
  for (const place of places) {
    if (!(await sameVolume(host.copies, place))) return `${place} lies on another disk`;
  }
  return undefined;
}

/** The copy as a workspace. Its state is the checkout's, so the output of its runs outlives it. */
function copyAt(
  workspace: Workspace,
  dir: string,
  made: { tree: string; build: string }
): Workspace {
  const { project, name, kind, engineDir } = workspace;
  return {
    ...workspaceAt(project, {
      name: `${name} (copy)`,
      kind,
      engineDir: join(dir, 'engine'),
      stateDir: project.paths.stateDir,
      stateFile: project.paths.state,
    }),
    copy: { ...made, workspace: { name, engineDir } },
  };
}

/** Throws when the harness of a plan cannot be started from the copy. */
async function requireRunnable(copied: Workspace, plans: readonly TestPlan[]): Promise<void> {
  for (const plan of plans) {
    for (const suite of ['mochitest', 'xpcshell'] as const) {
      const paths = pathsOf([plan], suite);
      if (paths.length === 0) continue;
      const context = { rawLog: '', marionetteArgs: [] };
      await resolveDirectHarness(copied, plan, { suite, paths, restart: false }, context);
    }
  }
}

/** The test files the plans start in one suite. */
const pathsOf = (plans: readonly TestPlan[], suite: 'mochitest' | 'xpcshell'): string[] => [
  ...new Set(
    plans
      .flatMap((plan) => plan.dispatches)
      .filter((entry) => entry.suite === suite)
      .flatMap((entry) => entry.paths)
  ),
];

/** Clones what the harness reads into the copy, at the same places below its engine. */
async function fillCopy(
  workspace: Workspace,
  copied: Workspace,
  plans: readonly TestPlan[],
  environment: string
): Promise<void> {
  const { engineDir, objDir } = workspace;
  const mochitests = pathsOf(plans, 'mochitest');
  const xpcshell = pathsOf(plans, 'xpcshell');
  const installed =
    (await installTestSymlinks(engineDir, objDir, mochitests, 'mochitest')) &&
    (await installTestSymlinks(engineDir, objDir, xpcshell, 'xpcshell'));
  if (!installed) throw new Error('a file the tests install is not in the build');
  const binary = await builtBinary(workspace, undefined);
  const bundle =
    binary === undefined ? '' : relative(objDir, binary).split('/').slice(0, 2).join('/');
  if (!bundle.endsWith('.app')) throw new Error('the build holds no application bundle');

  const search = await readSearchPath(environment);
  const folders = harnessFolders(
    workspace.engineDir,
    await realPathIfExists(engineDir),
    search.text
  );
  const tests = [...new Set([...mochitests, ...xpcshell].map((path) => posix.dirname(path)))];
  if (tests.includes('.')) throw new Error('a test lies at the top of the engine');
  const wanted = outermost([...folders, ...tests]);
  const served = (await listDir(join(objDir, '_tests/testing/mochitest')))
    .filter((entry) => !RUN_REMAINS.test(entry.name))
    .map((entry) => `_tests/testing/mochitest/${entry.name}`);
  const built = [
    ...served,
    bundle,
    '_tests/xpcshell',
    '_tests/modules',
    'dist/xpi-stage/specialpowers',
    'dist/xpi-stage/mochijar',
    'dist/bin/components',
    'mozinfo.json',
    'config.status',
  ].map((path) => `${OBJDIR_NAME}/${path}`);
  await cloneAll(engineDir, copied.engineDir, [
    ...built,
    ...wanted,
    'mozconfig',
    ...(await manifestsAbove(engineDir, tests, wanted)),
  ]);

  // The environments keep their links, which lead to the interpreter outside the workspace.
  const environments = dirname(environment);
  const ownEnvironments = join(copied.objDir, '_virtualenvs');
  await cloneTree(environment, join(ownEnvironments, 'common'));
  const machPackages = join('mach', search.packages);
  if (await exists(join(environments, machPackages))) {
    await cloneTree(join(environments, machPackages), join(ownEnvironments, machPackages));
  }
  await renamePlaces(
    [
      [engineDir, copied.engineDir],
      [await realPathIfExists(engineDir), copied.engineDir],
      [environments, ownEnvironments],
      [await realPathIfExists(environments), ownEnvironments],
    ],
    [
      join(copied.engineDir, 'mozconfig'),
      join(copied.objDir, 'mozinfo.json'),
      join(copied.objDir, 'config.status'),
      ...(await infoFiles(join(copied.objDir, bundle))),
      join(ownEnvironments, 'common', search.packages, 'mach.pth'),
    ]
  );
  await linkFlatFolder(objDir, copied.objDir, bundle);
  await registerHelpers(join(copied.objDir, 'dist'));
}

/** The search path of the harness's Python environment, and where its packages lie below it. */
async function readSearchPath(environment: string): Promise<{ packages: string; text: string }> {
  for (const { name } of await listDir(join(environment, 'lib'))) {
    const packages = join('lib', name, 'site-packages');
    const text = await readTextIfExists(join(environment, packages, 'mach.pth'));
    if (text !== undefined) return { packages, text };
  }
  throw new Error(`${environment} has no mach.pth`);
}

/** The engine folders the harness reads: the known ones, and what the search path names beside them. */
function harnessFolders(engineDir: string, real: string, searchPath: string): string[] {
  const named = searchPath
    .split('\n')
    .flatMap((line) =>
      [engineDir, real]
        .filter((root) => line.startsWith(`${root}/`))
        .map((root) => line.slice(root.length + 1).trim())
    )
    // A folder above a known one, such as `testing`, is there for that one.
    .filter((path) => !HARNESS_FOLDERS.some((known) => known.startsWith(`${path}/`)));
  return [...HARNESS_FOLDERS, ...named];
}

/** The folders that lie in no other of them. */
function outermost(folders: readonly string[]): string[] {
  const unique = [...new Set(folders)];
  return unique.filter((path) => !unique.some((other) => path.startsWith(`${other}/`)));
}

/** The test manifests of the folders above the tests, which a run reads as well as those beside them. */
async function manifestsAbove(
  engineDir: string,
  tests: readonly string[],
  copied: readonly string[]
): Promise<string[]> {
  const above = new Set<string>();
  for (const folder of tests) {
    for (let dir = posix.dirname(folder); dir !== '.'; dir = posix.dirname(dir)) above.add(dir);
  }
  const outside = [...above].filter(
    (dir) => !copied.some((root) => `${dir}/`.startsWith(`${root}/`))
  );
  const found = await mapLimit(outside, CLONES_AT_ONCE, async (dir) =>
    (await listDir(join(engineDir, dir)))
      .filter((entry) => entry.kind === 'file')
      .map((entry) => `${dir}/${entry.name}`)
      .filter((path) => testManifestFlavor(path) !== undefined)
  );
  return found.flat();
}

/** Clones engine paths into the copy, each folder by a `cp` of its own and the files of one folder by one. */
async function cloneAll(from: string, to: string, paths: readonly string[]): Promise<void> {
  const jobs = new Map<string, string[]>();
  for (const path of paths) {
    const kind = (await pathInfo(join(from, path)))?.kind;
    if (kind === undefined) continue;
    const key = kind === 'file' ? `${posix.dirname(path)}/` : path;
    jobs.set(key, [...(jobs.get(key) ?? []), path]);
  }
  await mapLimit([...jobs.values()], CLONES_AT_ONCE, async (job) => {
    const target = join(to, posix.dirname(job[0] ?? ''));
    await ensureDir(target);
    const { exitCode, stderr } = await run(
      'cp',
      ['-cRL', ...job.map((path) => join(from, path)), `${target}/`],
      { env: { LC_ALL: 'C' } }
    );
    if (exitCode === 0) return;
    const lines = stderr.split('\n').filter((line) => line !== '');
    for (const line of lines.length === 0 ? [`cp ended with ${exitCode}`] : lines) {
      // A build holds links to files it does not make; the harness finds them no more than here.
      const named = /^cp: (.+): No such file or directory$/.exec(line)?.[1];
      if (named === undefined || !(await leadsNowhere(named))) throw new Error(line);
    }
  });
}

/** Whether a path is a link whose target is absent. */
async function leadsNowhere(path: string): Promise<boolean> {
  if ((await pathInfo(path))?.kind !== 'symlink') return false;
  return realPath(path).then(
    () => false,
    () => true
  );
}

/**
 * `dist/bin`: the application as one flat folder, by links into the copy's own
 * bundle. A helper bundle is a folder of its own, as in the build: macOS
 * registers no bundle that is a link.
 */
async function linkFlatFolder(objDir: string, copiedObjDir: string, bundle: string): Promise<void> {
  const contents = join(copiedObjDir, bundle, 'Contents');
  const place = new Map<string, string>();
  for (const part of ['Frameworks', 'Resources', 'MacOS']) {
    for (const { name } of await listDir(join(contents, part))) place.set(name, part);
  }
  for (const { name } of await listDir(join(objDir, 'dist/bin'))) {
    const part = place.get(name);
    if (part === undefined || name === 'components') continue;
    const flat = join(copiedObjDir, 'dist/bin', name);
    if (name.endsWith('.app')) await cloneTree(join(contents, part, name), flat);
    else await createSymlink(join('..', basename(bundle), 'Contents', part, name), flat);
  }
}

/** The Info.plist files of a bundle and its helpers: a developer build says in them where its source is. */
async function infoFiles(bundle: string): Promise<string[]> {
  const programs = await listDir(join(bundle, 'Contents/MacOS'));
  const helpers = programs.filter((entry) => entry.name.endsWith('.app'));
  return [bundle, ...helpers.map((entry) => join(bundle, 'Contents/MacOS', entry.name))].map(
    (app) => join(app, 'Contents/Info.plist')
  );
}

/** Replaces the workspace's places by the copy's in some files of the copy. */
async function renamePlaces(
  places: readonly (readonly [string, string])[],
  files: readonly string[]
): Promise<void> {
  // The longest first: one spelling of a place can hold the other.
  const ordered = [...places].sort(([a], [b]) => b.length - a.length);
  for (const file of files) {
    const text = await readTextIfExists(file);
    if (text === undefined) continue;
    const renamed = ordered.reduce((all, [from, to]) => all.replaceAll(from, to), text);
    if (renamed !== text) await writeFile(file, renamed, { durable: false });
  }
}
