// SPDX-License-Identifier: EUPL-1.2
/**
 * A negative control's mutation laid over a copy-on-write clone of the built
 * application, instead of applied to the engine.
 *
 * A development build installs most front-end files as symlinks into the
 * engine source, so the application reads them straight from the source
 * tree. A clone of the application bundle in which the links of the mutated
 * files are replaced by mutated copies is then a browser with the mutation
 * and nothing else changed: the engine is not touched, nothing is built and
 * nothing has to be put back. A harness is pointed at the clone
 * ({@link appArguments}), and any number of clones of one workspace run at
 * once.
 *
 * Whether a mutation can travel this way is read from what the build
 * installed, never guessed from a file's name: every place the install
 * manifests name for the file must be a symlink inside the application, and
 * the bundle must hold each of those places as a symlink to that file. A
 * file the build copies or preprocesses, one it also installs for the tests,
 * one no manifest names (a compiled source, a test file), a mutation that
 * adds or removes a file, a harness the clone cannot be handed to, and a
 * file system that makes no copy-on-write clones all take the engine.
 *
 * The limit: a clone holds a mutated file only where the manifests say the
 * build puts it. A file that reaches the browser another way (through the
 * source tree by path, or included into a preprocessed file) is not mutated
 * there, so the control's caller believes a clone only when it reads
 * `caught`.
 */
import { basename, join, relative } from 'node:path';

import { type InstallIndex, installsOf, readInstallIndex } from '../engine/installManifests.js';
import type { Workspace } from '../engine/workspace.js';
import { FireForgeError, invariant, toError } from '../kernel/errors.js';
import {
  cloneTree,
  ensureDir,
  exists,
  isInside,
  listDir,
  makeTempDir,
  pathInfo,
  readLink,
  realPath,
  remove,
  sameVolume,
  supportsClone,
  writeFile,
  writeLink,
} from '../kernel/fs.js';
import { warn } from '../kernel/log.js';
import type { Suite, TestPlan } from './plan.js';

/** The application a run's harnesses start in place of the one the build left. */
export interface RunApp {
  /** The bundle the harnesses start. */
  dir: string;
  /** The bundle of the object directory it stands in for. */
  built: string;
  /** The name of the browser binary inside a bundle. */
  binary: string;
}

/** One engine file a mutation changes: its bytes before and with the mutation (undefined: absent). */
export interface OverlayFile {
  /** Engine-relative. */
  path: string;
  original: Uint8Array | undefined;
  mutated: Uint8Array | undefined;
}

/** A mutation that can be laid over a clone of the application. */
export interface OverlayPlan {
  app: Omit<RunApp, 'dir'>;
  /** Identity of the workspace build this plan was computed against. */
  build: string;
  /** Per mutated file, the paths inside the bundle that hold it. */
  places: Map<string, string[]>;
}

/** Why a mutation takes the engine. */
export interface OverlayRefusal {
  refused: string;
}

/** Makes `target` a copy-on-write clone of the bundle `source`, or throws `clone-unsupported`. */
export type Cloner = (source: string, target: string) => Promise<void>;

/** The mach argument by which a caller names the application directory itself: the clone is not handed to such a run. */
const APP_PATH = '--app-path';

const insideBundle = (...parts: string[]): string => join('Contents', ...parts);

/** The xpcshell of a bundle, which an xpcshell harness is pointed at. */
const xpcshellOf = (bundle: string): string => join(bundle, insideBundle('MacOS', 'xpcshell'));

/**
 * The arguments that point a harness at an application other than the one
 * the build left. The mochitest harness takes the browser binary and finds
 * the application's resources beside it; the xpcshell harness takes the
 * bundle's own xpcshell and finds them the same way, and an application
 * directory FireForge names for it is named inside the same bundle.
 *
 * @param app - The application
 * @param suite - The harness
 * @param appPath - The `--app-path` argument FireForge would pass for the built application
 */
export function appArguments(app: RunApp, suite: Suite, appPath: readonly string[]): string[] {
  if (suite === 'mochitest') {
    return [`--appname=${join(app.dir, insideBundle('MacOS', app.binary))}`];
  }
  const moved = appPath.map((argument) => {
    const [name = '', path = ''] = argument.split(/=(.*)/s);
    return isInside(app.built, path)
      ? `${name}=${join(app.dir, relative(app.built, path))}`
      : argument;
  });
  return [`--xpcshell=${xpcshellOf(app.dir)}`, ...moved];
}

/** The bundle of an object directory that holds the browser binary. */
async function builtBundle(workspace: Workspace): Promise<Omit<RunApp, 'dir'> | undefined> {
  if (process.platform !== 'darwin') return undefined;
  const dist = join(workspace.objDir, 'dist');
  const binary = workspace.project.config.binaryName;
  for (const entry of await listDir(dist)) {
    if (entry.kind !== 'directory' || !entry.name.endsWith('.app')) continue;
    const built = join(dist, entry.name);
    if (await exists(join(built, insideBundle('MacOS', binary)))) return { built, binary };
  }
  return undefined;
}

/** Why the clone cannot be handed to the harnesses of a plan, or undefined when it can. */
async function harnessRefusal(
  plan: TestPlan,
  app: Omit<RunApp, 'dir'>
): Promise<string | undefined> {
  const other = plan.dispatches.find(
    (entry) => entry.suite !== 'mochitest' && entry.suite !== 'xpcshell'
  );
  if (other !== undefined) {
    return `${other.paths[0] ?? 'a test'} runs in a harness that is not pointed at another application`;
  }
  const chosen = (plan.machArgs ?? []).find(
    (argument) => argument === APP_PATH || argument.startsWith(`${APP_PATH}=`)
  );
  if (chosen !== undefined) return `the run names its application directory itself (${chosen})`;
  const shell = plan.dispatches.some((entry) => entry.suite === 'xpcshell');
  if (shell && !(await exists(xpcshellOf(app.built)))) {
    return 'the built application holds no xpcshell to point the harness at';
  }
  return undefined;
}

/** The install manifests of an object directory as last read, and the build they were read for. */
const indexes = new Map<string, { build: string; index: Promise<InstallIndex | undefined> }>();

/** The install manifests of the workspace's build, read once per build. */
function installIndex(workspace: Workspace, build: string): Promise<InstallIndex | undefined> {
  const known = indexes.get(workspace.objDir);
  if (known?.build === build) return known.index;
  const index = readInstallIndex(workspace.engineDir, workspace.objDir);
  indexes.set(workspace.objDir, { build, index });
  return index;
}

/** Whether a path inside the bundle is a symlink that ends at the source file. */
async function linksTo(place: string, source: string): Promise<boolean> {
  try {
    if ((await pathInfo(place))?.kind !== 'symlink') return false;
    return (await realPath(place)) === (await realPath(source));
  } catch {
    return false;
  }
}

/** The places of one mutated file inside the bundle, or why it takes the engine. */
async function placesOf(
  workspace: Workspace,
  index: InstallIndex,
  bundle: string,
  file: OverlayFile
): Promise<string[] | OverlayRefusal> {
  const { path } = file;
  if (file.original === undefined) return { refused: `the mutation adds ${path}` };
  if (file.mutated === undefined) return { refused: `the mutation removes ${path}` };
  const installs = installsOf(index, path);
  if (installs.length === 0) {
    return {
      refused: `no install manifest of the build names ${path}: a compiled or generated file, a file of the tests, or one the build does not install`,
    };
  }
  const bin = join(workspace.objDir, 'dist', 'bin');
  const places: string[] = [];
  for (const install of installs) {
    const { destination } = install;
    const where =
      destination === undefined
        ? 'a place this FireForge cannot name'
        : relative(workspace.objDir, destination);
    if (install.atTest) return { refused: `${path} is a file of the tests (${where})` };
    if (!install.symlink) {
      return {
        refused: `the build copies or preprocesses ${path} (${where}), so the application holds no link to replace`,
      };
    }
    if (destination === undefined || !isInside(bin, destination)) {
      return {
        refused: `the build also installs ${path} outside the application (${where}), where a harness or a test reads it from the object directory`,
      };
    }
    const place = insideBundle('Resources', relative(bin, destination));
    if (!(await linksTo(join(bundle, place), join(workspace.engineDir, path)))) {
      return {
        refused: `the application does not hold ${place} as a link to ${path}, so a copy of the file would stay without the mutation`,
      };
    }
    places.push(place);
  }
  return [...new Set(places)];
}

/**
 * Judges whether a mutation can be laid over a clone of the workspace's
 * built application for the tests of a plan.
 *
 * @param workspace - The workspace, with a build that matches its engine
 * @param plan - The tests the mutation is run under
 * @param files - The engine files the mutation changes
 * @param build - The identity of the workspace's build, so the install manifests are read once per build
 * @returns Where the clone holds each file, or why the mutation takes the engine
 */
export async function planOverlay(
  workspace: Workspace,
  plan: TestPlan,
  files: readonly OverlayFile[],
  build: string
): Promise<OverlayPlan | OverlayRefusal> {
  const app = await builtBundle(workspace);
  if (app === undefined) {
    return { refused: 'the build left no macOS application bundle to clone' };
  }
  const harness = await harnessRefusal(plan, app);
  if (harness !== undefined) return { refused: harness };
  if (files.length === 0) return { refused: 'the mutation changes no file' };
  const index = await installIndex(workspace, build);
  if (index === undefined) {
    return { refused: 'the object directory holds no install manifests to judge the mutation by' };
  }
  const places = new Map<string, string[]>();
  for (const file of files) {
    const found = await placesOf(workspace, index, app.built, file);
    if (!Array.isArray(found)) return found;
    places.set(file.path, found);
  }
  return { app, build, places };
}

/** The clones this process has at work, which {@link pruneOverlays} leaves. */
const live = new Set<string>();

/** Where the clones of a workspace lie: beside its engine, on the volume of its object directory. */
const overlaysDir = (workspace: Workspace): string => join(workspace.stateDir, 'overlays');

/**
 * Removes the clones an earlier command left in a workspace: a command that
 * was killed removes nothing itself. Call it while holding the workspace.
 *
 * @param workspace - The workspace
 * @returns How many were removed
 */
export async function pruneOverlays(workspace: Workspace): Promise<number> {
  let removed = 0;
  for (const entry of await listDir(overlaysDir(workspace))) {
    const dir = join(overlaysDir(workspace), entry.name);
    if (live.has(dir)) continue;
    try {
      await remove(dir);
      removed += 1;
    } catch (error: unknown) {
      warn(
        `A clone of the application an earlier run left was not removed (${dir}): ${toError(error).message}`
      );
    }
  }
  return removed;
}

/** A clone made by the file system alone: one that would cost a copy is refused. */
const cloneBundle: Cloner = async (source, target) => {
  await cloneTree(source, target);
};

/** A persistent pool of copy-on-write application clones reused across controls of one workspace. */
export interface OverlayPool {
  /** Acquires a clean clone matching `built` and `build`, creating one lazily when none is idle. */
  acquire(
    built: string,
    build: string,
    clone: Cloner
  ): Promise<{ dir: string; appDir: string } | OverlayRefusal>;
  /** Returns a clone to the pool after its mutated symlinks are restored, or discards it if broken. */
  release(
    slot: { dir: string; appDir: string },
    built: string,
    build: string,
    healthy: boolean
  ): Promise<void>;
  /** Removes every pooled clone on disk. */
  close(): Promise<void>;
}

/** Creates a reusable copy-on-write overlay clone pool for one workspace. */
export function createOverlayPool(workspace: Workspace): OverlayPool {
  const idle = new Map<string, { dir: string; appDir: string }[]>();
  const all = new Set<string>();
  let checkedParent: { parent: string; built: string; ok: boolean; reason?: string } | undefined;
  const poolKey = (built: string, build: string): string => `${built}\0${build}`;

  const removeSlot = async (dir: string): Promise<void> => {
    live.delete(dir);
    all.delete(dir);
    await remove(dir).catch((error: unknown) => {
      warn(`The clone of the application was not removed (${dir}): ${toError(error).message}`);
    });
  };

  return {
    async acquire(built, build, clone) {
      const bucket = idle.get(poolKey(built, build));
      const reused = bucket?.pop();
      if (reused !== undefined) return reused;
      const parent = overlaysDir(workspace);
      const none = 'the file system makes no copy-on-write clone of the application';
      if (checkedParent?.parent !== parent || checkedParent.built !== built) {
        await ensureDir(parent);
        const ok = (await supportsClone(parent)) && (await sameVolume(parent, built));
        checkedParent = ok
          ? { parent, built, ok: true }
          : { parent, built, ok: false, reason: `${none} at ${parent}` };
      }
      if (!checkedParent.ok) return { refused: checkedParent.reason ?? none };
      const dir = await makeTempDir('app-', parent);
      live.add(dir);
      all.add(dir);
      const appDir = join(dir, basename(built));
      try {
        await clone(built, appDir);
      } catch (error: unknown) {
        await removeSlot(dir);
        if (!(error instanceof FireForgeError) || error.code !== 'clone-unsupported') throw error;
        return { refused: `${none} (${error.message})` };
      }
      return { dir, appDir };
    },
    async release(slot, built, build, healthy) {
      if (!healthy) {
        await removeSlot(slot.dir);
        return;
      }
      const key = poolKey(built, build);
      const bucket = idle.get(key) ?? [];
      bucket.push(slot);
      idle.set(key, bucket);
    },
    async close() {
      idle.clear();
      await Promise.all([...all].map((dir) => removeSlot(dir)));
    },
  };
}

/** Applies mutated copies into a clone directory and returns each replaced symlink's original target. */
async function applyOverlayFiles(
  workspace: Workspace,
  appDir: string,
  overlay: OverlayPlan,
  files: readonly OverlayFile[]
): Promise<{ target: string; link: string }[]> {
  const originals: { target: string; link: string }[] = [];
  for (const file of files) {
    const { mutated } = file;
    const places = overlay.places.get(file.path) ?? [];
    invariant(mutated !== undefined && places.length > 0, () => `no place for ${file.path}`);
    const mode = (await pathInfo(join(workspace.engineDir, file.path)))?.mode;
    for (const place of places) {
      const target = join(appDir, place);
      const link = await readLink(target);
      originals.push({ target, link });
      // The write replaces the link itself and never follows it into the engine.
      await writeFile(target, mutated, {
        durable: false,
        ...(mode === undefined ? {} : { mode }),
      });
      invariant(
        (await pathInfo(target))?.kind === 'file',
        () => `the clone still links ${place} to the engine`
      );
    }
  }
  return originals;
}

/**
 * Runs `body` with a clone of the built application that holds the mutated
 * files. When `pool` is given, clones are reused across controls by restoring
 * only the mutated symlinks between runs instead of cloning and deleting the
 * whole bundle every time.
 */
export async function withOverlay<T>(
  workspace: Workspace,
  overlay: OverlayPlan,
  files: readonly OverlayFile[],
  body: (app: RunApp) => Promise<T>,
  options: Cloner | { clone?: Cloner | undefined; pool?: OverlayPool | undefined } = cloneBundle
): Promise<T | OverlayRefusal> {
  const clone = typeof options === 'function' ? options : (options.clone ?? cloneBundle);
  const pool = typeof options === 'function' ? undefined : options.pool;
  const { built } = overlay.app;
  if (pool !== undefined) {
    const slot = await pool.acquire(built, overlay.build, clone);
    if ('refused' in slot) return slot;
    let originals: { target: string; link: string }[] = [];
    let healthy = false;
    try {
      originals = await applyOverlayFiles(workspace, slot.appDir, overlay, files);
      const result = await body({ ...overlay.app, dir: slot.appDir });
      healthy = true;
      return result;
    } finally {
      let restored = healthy;
      for (const { target, link } of originals) {
        try {
          await writeLink(target, link);
        } catch {
          restored = false;
        }
      }
      await pool.release(slot, built, overlay.build, restored);
    }
  }
  const parent = overlaysDir(workspace);
  await ensureDir(parent);
  const none = 'the file system makes no copy-on-write clone of the application';
  // A clone shares blocks with its source: across volumes the copy tool would copy every byte instead.
  if (!(await supportsClone(parent)) || !(await sameVolume(parent, built))) {
    return { refused: `${none} at ${parent}` };
  }
  const dir = await makeTempDir('app-', parent);
  live.add(dir);
  try {
    const app: RunApp = { ...overlay.app, dir: join(dir, basename(built)) };
    try {
      await clone(built, app.dir);
    } catch (error: unknown) {
      if (!(error instanceof FireForgeError) || error.code !== 'clone-unsupported') throw error;
      return { refused: `${none} (${error.message})` };
    }
    await applyOverlayFiles(workspace, app.dir, overlay, files);
    return await body(app);
  } finally {
    live.delete(dir);
    await remove(dir).catch((error: unknown) => {
      warn(`The clone of the application was not removed (${dir}): ${toError(error).message}`);
    });
  }
}
