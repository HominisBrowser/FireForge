// SPDX-License-Identifier: EUPL-1.2
/**
 * The project every command starts from: where it is, its validated
 * configuration, its mode, and every well-known location named once.
 */
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { CONFIG_FILE, loadConfig } from '../config/load.js';
import type { FireForgeConfig } from '../config/schema/index.js';
import type { SourceConfig } from '../config/schema/sections.js';
import { defined, ExitCode, FireForgeError } from '../kernel/errors.js';
import { exists, pathInfo, readTextIfExists, realPath, toPosixPath } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import type { Transaction } from '../kernel/journal.js';

/** Locations inside the project directory that both modes have. */
export interface ProjectPaths {
  /** The project directory. */
  readonly root: string;
  /** `fireforge.json`. */
  readonly config: string;
  /** `furnace.json`, the component configuration (it need not exist). */
  readonly furnace: string;
  /** `.fireforge/`: project state, never committed. */
  readonly stateDir: string;
  /** `.fireforge/state.json`, read through `readState`. */
  readonly state: string;
  /** `patches/`: the patch queue, or a source-mode export's default output. */
  readonly patches: string;
  /** `components/`: Furnace component sources. */
  readonly components: string;
  /** `configs/`: mozconfig fragments. */
  readonly configs: string;
}

/** Locations of a patch-mode project. */
export interface PatchPaths extends ProjectPaths {
  /** `engine/`: the Firefox checkout edited in place, the project's one workspace. */
  readonly engine: string;
}

/** Locations of a source-mode project. */
export interface SourcePaths extends ProjectPaths {
  /** `source.root`: `<source>/<path>` supplies engine file `<path>`. */
  readonly source: string;
  /** `source.metadataRoot`: the upstream identity of every overridden upstream file. */
  readonly sourceMetadata: string;
}

/** Per-host state shared by every project and checkout of one user. */
export interface HostPaths {
  /** `~/.fireforge`, or `FIREFORGE_HOME`. */
  readonly root: string;
  /** Pristine repositories, one per pin. */
  readonly pristine: string;
  /** The workspace pool. */
  readonly workspaces: string;
  /** Host locks (display, build). */
  readonly locks: string;
  /** Downloaded archives. */
  readonly cache: string;
  /** The screenshots of verified commits, per repository. */
  readonly scenes: string;
}

interface ProjectBase {
  readonly root: string;
  readonly host: HostPaths;
  readonly checkout: Checkout;
}

/** A patch-mode project. */
export interface PatchProject extends ProjectBase {
  readonly mode: 'patches';
  readonly config: FireForgeConfig;
  readonly paths: PatchPaths;
}

/** A source-mode project. Its configuration always carries the `source` block. */
export interface SourceProject extends ProjectBase {
  readonly mode: 'source';
  readonly config: FireForgeConfig & { readonly mode: 'source'; readonly source: SourceConfig };
  readonly paths: SourcePaths;
}

/** A loaded project. Only the `mode` module branches on which kind it is. */
export type Project = PatchProject | SourceProject;

/** Environment variables FireForge reads. */
export type Environment = Readonly<Record<string, string | undefined>>;

/**
 * The locations both modes share, for a project directory.
 *
 * @param root - The project directory
 */
export function projectPaths(root: string): ProjectPaths {
  const stateDir = join(root, '.fireforge');
  return {
    root,
    config: join(root, CONFIG_FILE),
    furnace: join(root, 'furnace.json'),
    stateDir,
    state: join(stateDir, 'state.json'),
    patches: join(root, 'patches'),
    components: join(root, 'components'),
    configs: join(root, 'configs'),
  };
}

/**
 * The per-host state locations: `FIREFORGE_HOME` when set, else `~/.fireforge`.
 *
 * @param env - The environment to read `FIREFORGE_HOME` from
 * @throws `fireforge-home-invalid` (exit code 2) when it is set to a relative path
 */
export function hostPaths(env: Environment = process.env): HostPaths {
  const configured = env['FIREFORGE_HOME'];
  if (configured !== undefined && configured !== '' && !isAbsolute(configured)) {
    throw new FireForgeError(
      'fireforge-home-invalid',
      `FIREFORGE_HOME must be an absolute path (got "${configured}")`,
      { exitCode: ExitCode.CONFIG_ERROR, hint: 'Set it to an absolute directory, or unset it.' }
    );
  }
  const root =
    configured === undefined || configured === '' ? join(homedir(), '.fireforge') : configured;
  return {
    root,
    pristine: join(root, 'pristine'),
    workspaces: join(root, 'workspaces'),
    locks: join(root, 'locks'),
    cache: join(root, 'cache'),
    scenes: join(root, 'scenes'),
  };
}

/**
 * The project directory: `cwd` or the nearest directory above it holding
 * `fireforge.json`.
 *
 * @param cwd - Where the command was run
 * @throws `project-not-found` (exit code 2) when no directory up to the file-system root has one
 */
export async function findProjectRoot(cwd: string): Promise<string> {
  for (let current = resolve(cwd); ; current = dirname(current)) {
    if (await exists(join(current, CONFIG_FILE))) return current;
    if (dirname(current) === current) break;
  }
  throw new FireForgeError(
    'project-not-found',
    `No ${CONFIG_FILE} in ${resolve(cwd)} or any directory above it`,
    {
      exitCode: ExitCode.CONFIG_ERROR,
      hint: 'Run the command inside a project, or create one with "fireforge setup".',
    }
  );
}

/**
 * Finds and loads the project containing `cwd`: its validated configuration,
 * its locations, the host locations and the git checkout it sits in.
 *
 * @param cwd - Where the command was run
 * @param env - The environment of the invocation
 * @throws `project-not-found`, `config-missing` or `config-invalid` (exit code 2)
 */
export async function loadProject(cwd: string, env: Environment = process.env): Promise<Project> {
  const root = await findProjectRoot(cwd);
  const config = await loadConfig(root);
  const base = { root, host: hostPaths(env), checkout: await readCheckout(root) };
  const paths = projectPaths(root);
  if (config.mode === 'patches') {
    return { ...base, mode: 'patches', config, paths: { ...paths, engine: join(root, 'engine') } };
  }
  const source = defined(config.source, 'the schema requires a source block in source mode');
  return {
    ...base,
    mode: 'source',
    config: { ...config, mode: 'source', source },
    paths: {
      ...paths,
      source: join(root, source.root),
      sourceMetadata: join(root, source.metadataRoot),
    },
  };
}

/**
 * Paths a person named, as engine-relative ones: in source mode a leading
 * `<source.root>/` is dropped, so repository paths work beside engine paths.
 *
 * @param project - The project
 * @param paths - The paths as named
 */
export function engineRelative(project: Project, paths: readonly string[]): string[] {
  const clean = paths.map((path) => toPosixPath(path).replace(/^(?:\.\/)+/, ''));
  if (project.mode !== 'source') return clean;
  const prefix = `${project.config.source.root}/`;
  return clean.map((path) => (path.startsWith(prefix) ? path.slice(prefix.length) : path));
}

/**
 * {@link loadProject} for a command that also works outside a project.
 *
 * @param cwd - Where the command was run
 * @param env - The environment of the invocation
 * @returns The project, or undefined when `cwd` is in none; every other loading error propagates
 */
export async function loadProjectIfAny(
  cwd: string,
  env: Environment = process.env
): Promise<Project | undefined> {
  try {
    return await loadProject(cwd, env);
  } catch (error: unknown) {
    if (error instanceof FireForgeError && error.code === 'project-not-found') return undefined;
    throw error;
  }
}

/** A path as the configuration writes it, resolved to the tree it names. */
export interface ConfiguredPath {
  /** `engine`: an engine file; `project`: a file of the project directory. */
  readonly tree: 'engine' | 'project';
  /** Relative to that tree's root; empty for the root itself. */
  readonly path: string;
}

/**
 * Which file a path written in the configuration names: `engine/<path>` is
 * engine file `<path>`, wherever the engine is; anything else is relative to
 * the project directory.
 *
 * @param path - A relative path as configured
 */
export function configuredPath(path: string): ConfiguredPath {
  const normalized = path.replace(/^(?:\.\/)+/, '');
  if (normalized === 'engine') return { tree: 'engine', path: '' };
  return normalized.startsWith('engine/')
    ? { tree: 'engine', path: normalized.slice('engine/'.length) }
    : { tree: 'project', path: normalized };
}

/** Well-known journal filenames shared by transaction writers and `doctor --recover`. */
export const JOURNALS = {
  engine: 'engine.journal',
  queue: 'queue.journal',
  trackedEdit: 'tracked-edit.journal',
  sourceEdit: 'source.journal',
  sourceMaterialize: 'source-materialize.journal',
  furnaceEdit: 'furnace-edit.journal',
  furnaceDeploy: 'furnace-deployment.journal',
} as const;

/** Well-known lock filenames matching {@link JOURNALS} so `doctor` cannot drift from writers. */
export const LOCKS = {
  trackedEdit: 'tracked-edit.lock',
  sourceEdit: 'source.lock',
  furnaceEdit: 'furnace-edit.lock',
  furnaceDeploy: 'furnace.lock',
} as const;

/** The git checkout holding a project. */
export interface Checkout {
  /** Top directory of the working tree, or undefined when the project is not in git. */
  readonly worktree: string | undefined;
  /** This worktree's git directory: `.git`, or `.git/worktrees/<name>` for a linked worktree. */
  readonly gitDir: string | undefined;
  /** The repository's git directory, shared by all its worktrees. */
  readonly commonDir: string | undefined;
  /**
   * Stable identity of this checkout (16 hex digits): derived from the
   * worktree's git directory, or from the project root outside git. Use it
   * to recognise "the checkout that used this last".
   */
  readonly key: string;
}

function keyOf(path: string): string {
  return hash(path).slice(0, 16);
}

/** The nearest directory at or above `start` holding a `.git` entry. */
async function findWorktree(
  start: string
): Promise<{ root: string; isDirectory: boolean } | undefined> {
  for (let current = resolve(start); ; current = dirname(current)) {
    const info = await pathInfo(join(current, '.git'));
    if (info !== undefined) return { root: current, isDirectory: info.kind === 'directory' };
    if (dirname(current) === current) return undefined;
  }
}

function brokenCheckout(worktree: string, why: string): FireForgeError {
  return new FireForgeError('checkout-broken', `The git checkout at ${worktree} ${why}`, {
    exitCode: ExitCode.GIT_ERROR,
    hint: 'Run "git worktree repair" in the main checkout.',
  });
}

/**
 * Describes the git checkout a project sits in.
 *
 * @param projectRoot - The project directory
 * @throws `checkout-broken` (exit code 4) when a `.git` file points nowhere
 */
export async function readCheckout(projectRoot: string): Promise<Checkout> {
  const found = await findWorktree(projectRoot);
  if (found === undefined) {
    const key = keyOf(await realPath(projectRoot));
    return { worktree: undefined, gitDir: undefined, commonDir: undefined, key };
  }
  const dotGit = join(found.root, '.git');
  if (found.isDirectory) {
    const gitDir = await realPath(dotGit);
    return { worktree: found.root, gitDir, commonDir: gitDir, key: keyOf(gitDir) };
  }
  const pointer = /^gitdir:\s*(.+?)\s*$/m.exec((await readTextIfExists(dotGit)) ?? '')?.[1];
  if (pointer === undefined)
    throw brokenCheckout(found.root, 'has a .git file without a gitdir line');
  const target = resolve(found.root, pointer);
  if ((await pathInfo(target))?.kind !== 'directory') {
    throw brokenCheckout(found.root, `points at ${target}, which does not exist`);
  }
  const gitDir = await realPath(target);
  const common = (await readTextIfExists(join(gitDir, 'commondir')))?.trim();
  const commonDir = common === undefined ? gitDir : await realPath(resolve(gitDir, common));
  return {
    worktree: found.root,
    gitDir,
    commonDir,
    key: keyOf(gitDir),
  };
}

/**
 * Engine files the project tracks. Writes and removals go through the
 * caller's journal transaction, so an edit of several files lands whole or
 * not at all.
 */
export interface TrackedFiles {
  /** The tracked text of an engine file, or undefined when there is none. */
  read(enginePath: string): Promise<string | undefined>;
  /** Whether the engine has the file, as text or not. */
  exists(enginePath: string): Promise<boolean>;
  /**
   * Writes an engine file's tracked copy as part of `tx`, recording whatever the mode needs.
   * With `expected`, the write is refused (`tracked-file-moved`) unless the
   * file still holds that text (null: unless it does not exist), so an edit
   * planned over a read never erases a change made after it.
   */
  write(
    tx: Transaction,
    enginePath: string,
    content: string,
    options?: { expected?: string | null }
  ): Promise<void>;
  /** Removes an engine file the project added, as part of `tx`. */
  remove(tx: Transaction, enginePath: string): Promise<void>;
  /** The absolute path of the tracked copy, for paths written relative to it. */
  locate(enginePath: string): string;
}
