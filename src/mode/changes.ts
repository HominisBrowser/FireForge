// SPDX-License-Identifier: EUPL-1.2
/**
 * Either storage as the owned-change model, and what the judging modules
 * read beside it: the engine files around the changes and the design-token
 * policy. Group waivers and tiers the configuration declares are merged in
 * here, so they apply whichever mode produced the groups.
 */
import { join, posix, relative } from 'node:path';

import type { FireForgeConfig } from '../config/schema/index.js';
import type { ProjectMode } from '../config/schema/sections.js';
import { pendingJournals } from '../engine/pool.js';
import { engineLockPath, type Workspace } from '../engine/workspace.js';
import {
  componentHostFiles,
  loadFurnaceConfig,
  loadFurnaceConfigIfExists,
  WIDGETS_JAR,
} from '../furnace/config.js';
import { componentFiles } from '../furnace/deploy.js';
import { type ComponentSources, componentSources } from '../furnace/sources.js';
import { listTree, readBlobs } from '../git/objects.js';
import { defined, errnoCode, ExitCode, FireForgeError } from '../kernel/errors.js';
import { exists, readBytesIfExists, toPosixPath } from '../kernel/fs.js';
import { readLockStatus } from '../kernel/lock.js';
import { inBatches } from '../kernel/turns.js';
import type { DirectoryEntries } from '../lint/compiler.js';
import type { EngineReader, TokenPolicy } from '../lint/rule.js';
import {
  type ChangeGroup,
  type ChangeSet,
  createChangeSet,
  type LintIgnoreEntry,
  type OwnedChange,
  textContent,
} from '../project/changes.js';
import type { Project, SourceProject } from '../project/project.js';
import { engineHead } from '../queue/baseline.js';
import { engineChanges, queueChanges } from '../queue/changes.js';
import { sourceChanges } from '../source/changes.js';
import { readSourceFiles } from '../source/edit.js';
import { pinnedPristine } from './pristine.js';
import { trackedFiles } from './tracked.js';

/** Which owned changes are asked for. */
export interface OwnedScope {
  /**
   * `engine` (default): what the engine ends up holding, one step per path.
   * `queue`: the stored patch queue, one step per patch per path. A
   * source-mode project has one view, which both name.
   */
  scope?: 'engine' | 'queue' | undefined;
}

/**
 * What a waiver's `group` may spell to mean a group: its ID, and for a patch
 * also the patch's name (`ui-sidebar` of `012-ui-sidebar.patch`), which a
 * reorder does not change.
 */
function waiverNames(mode: ProjectMode, group: ChangeGroup): string[] {
  return mode === 'patches'
    ? [group.id, group.id.replace(/^\d+-/, '').replace(/\.patch$/, '')]
    : [group.id];
}

function configuredWaivers(project: Project, group: ChangeGroup): LintIgnoreEntry[] {
  const names = waiverNames(project.mode, group);
  return (project.config.patchLint.waivers ?? [])
    .filter((waiver) => names.includes(waiver.group))
    .map((waiver) =>
      waiver.max === undefined && waiver.files === undefined
        ? waiver.rule
        : {
            rule: waiver.rule,
            ...(waiver.max === undefined ? {} : { max: waiver.max }),
            reason: waiver.reason,
            ...(waiver.share === undefined ? {} : { share: waiver.share }),
            ...(waiver.files === undefined ? {} : { files: waiver.files }),
          }
    );
}

function configuredTier(config: FireForgeConfig, group: ChangeGroup): 'branding' | undefined {
  return group.meta['kind'] === 'created'
    ? config.exportQueue.groups?.find((entry) => entry.name === group.id)?.tier
    : config.exportQueue.componentTiers?.[group.id];
}

/** The change set with the configuration's waivers and tiers merged into its groups. */
function withConfiguredGroups(project: Project, changes: ChangeSet): ChangeSet {
  const groups = changes.groups.map((group): ChangeGroup => {
    const lintIgnore = [...(group.lintIgnore ?? []), ...configuredWaivers(project, group)];
    const tier = group.tier ?? configuredTier(project.config, group);
    return {
      ...group,
      ...(tier === undefined ? {} : { tier }),
      ...(lintIgnore.length === 0 ? {} : { lintIgnore }),
    };
  });
  return createChangeSet({
    groups,
    changes: changes.changes,
    ...(changes.diff === undefined ? {} : { diff: changes.diff }),
  });
}

/**
 * The project's owned changes. Patch mode reads the engine's current state
 * (or, with `scope: 'queue'`, the stored queue patch by patch); source mode
 * reads the owned files against the pinned pristine repository and needs no
 * engine.
 *
 * @throws `pristine-missing` or `engine-missing` before `download`,
 *   `queue-does-not-apply` for a stored queue that does not replay
 */
export async function ownedChanges(project: Project, options: OwnedScope = {}): Promise<ChangeSet> {
  if (project.mode === 'source') {
    const changes = await sourceChanges(project, await pinnedPristine(project));
    return withConfiguredGroups(project, changes);
  }
  const changes =
    options.scope === 'queue' ? await queueChanges(project) : await engineChanges(project);
  return withConfiguredGroups(project, changes);
}

/** The files each Furnace component of a source-mode project deploys, read from `components/`. */
export async function deployedComponents(
  project: SourceProject
): ReturnType<typeof componentFiles> {
  if (!(await exists(project.paths.furnace))) return [];
  return componentFiles(project, await loadFurnaceConfig(project));
}

/**
 * A checkout directory whose files an engine holds, for a mutation written
 * against the checkout. A directory of component sources also says what a
 * text of one of its files deploys as, since the engine holds a stylesheet
 * with its fragments inlined and a shared fragment only inside its includers.
 */
export interface MutationSourceRoot {
  /** Project-relative directory. */
  directory: string;
  /**
   * Engine-relative directory the files are found in; empty for the engine's
   * top. The shared fragments have none, and carry their own directory here.
   */
  engine: string;
  component?: Pick<ComponentSources, 'read' | 'deploy' | 'unused' | 'isSharedFragments'>;
}

/**
 * The checkout directories whose files an engine holds, for a mutation
 * written against the checkout: a source-mode project's source root, each
 * Furnace component's directory, and the shared fragments.
 */
export async function mutationRoots(project: Project): Promise<MutationSourceRoot[]> {
  const roots: MutationSourceRoot[] =
    project.mode === 'source' ? [{ directory: project.config.source.root, engine: '' }] : [];
  if (!(await exists(project.paths.furnace))) return roots;
  const furnace = await loadFurnaceConfig(project);
  const components = toPosixPath(relative(project.root, project.paths.components));
  return [
    ...roots,
    ...componentSources(project, furnace).map(
      ({ directory, engine, read, deploy, unused, isSharedFragments }) => ({
        directory: `${components}/${directory}`,
        engine: engine ?? `${components}/${directory}`,
        component: {
          read,
          deploy,
          unused,
          ...(isSharedFragments === true ? { isSharedFragments: true } : {}),
        },
      })
    ),
  ];
}

/**
 * A source-mode change set with the files the project's Furnace components
 * deploy: they are engine files the project supplies, kept under
 * `components/` instead of the source root, and a build holds them like any
 * owned file. Each component is one group, named after it. A path the
 * source root also owns stays the source root's.
 */
async function withComponentFiles(project: SourceProject, changes: ChangeSet): Promise<ChangeSet> {
  const components = await deployedComponents(project);
  if (components.length === 0) return changes;
  const pristine = await pinnedPristine(project);
  const own = (path: string): boolean => changes.at(path).length === 0;
  const deployed = components.flatMap(({ files }) => [...files.keys()]).filter(own);
  const upstream = new Map(
    (deployed.length === 0
      ? []
      : await listTree(pristine.repo, pristine.commit, { paths: deployed })
    ).map((entry) => [entry.path, entry])
  );
  const taken = new Set(changes.groups.map((group) => group.id));
  const groups: ChangeGroup[] = [];
  const added: OwnedChange[] = [];
  for (const { name, files } of components) {
    if (taken.has(name)) {
      throw new FireForgeError(
        'source-group-name-collision',
        `Group "${name}" would hold both owned files and the files of Furnace component ${name}.`,
        {
          exitCode: ExitCode.CONFIG_ERROR,
          hint: "Give the exportQueue group or the override records' component another name.",
        }
      );
    }
    const group: ChangeGroup = {
      id: name,
      sized: false,
      meta: { kind: 'furnace', description: `Files of Furnace component ${name}` },
    };
    const lintIgnore = configuredWaivers(project, group);
    groups.push(lintIgnore.length === 0 ? group : { ...group, lintIgnore });
    for (const [path, content] of files) {
      if (!own(path)) continue;
      const base = {
        path,
        group: name,
        binary: textContent(content) === undefined,
        meta: { furnace: name },
        after: () => Promise.resolve(content),
        mode: '100644' as const,
      };
      const entry = upstream.get(path);
      if (entry === undefined) {
        added.push({ ...base, kind: 'create' });
      } else {
        added.push({
          ...base,
          kind: 'modify',
          previousMode: entry.mode === '100755' ? '100755' : '100644',
          before: async () =>
            defined(
              (await readBlobs(pristine.repo, [entry.oid])).get(entry.oid),
              () => `the pristine tree holds ${path}`
            ),
        });
      }
    }
  }
  return createChangeSet({
    groups: [...changes.groups, ...groups],
    changes: [...changes.changes, ...added],
    ...(changes.diff === undefined ? {} : { diff: changes.diff }),
  });
}

/**
 * Reads engine files as the project builds them: a patch-mode project's
 * `engine/`, a leased workspace's engine, or (source mode without a
 * workspace) the files Furnace deploys, over the owned files, over the
 * pristine blobs.
 *
 * @param project - The project
 * @param workspace - A workspace already holding the project's source, when the caller has one
 */
async function engineReader(project: Project, workspace?: Workspace): Promise<EngineReader> {
  const onDisk = (engineDir: string): EngineReader => ({
    read: (path) => readBytesIfExists(join(engineDir, path)),
  });
  if (project.mode === 'patches') return onDisk(project.paths.engine);
  if (workspace !== undefined) return onDisk(workspace.engineDir);
  const pristine = await pinnedPristine(project);
  const deployed = new Map((await deployedComponents(project)).flatMap(({ files }) => [...files]));
  const read = inBatches((paths) => readSourceFiles(project, pristine, paths));
  return { read: async (path) => deployed.get(path) ?? read(path) };
}

/**
 * Lists the directories of the engine a source-mode project builds, without
 * a workspace: the pristine tree with the owned changes over it. Links and
 * submodules are left out.
 */
async function engineListing(
  project: SourceProject,
  changes: ChangeSet
): Promise<NonNullable<EngineReader['list']>> {
  const { repo, commit } = await pinnedPristine(project);
  type Names = Record<'files' | 'directories', Set<string>>;
  const at = (listing: Map<string, Names>, path: string): Names => {
    const names = listing.get(path) ?? { files: new Set(), directories: new Set() };
    listing.set(path, names);
    return names;
  };
  const parent = (path: string): string => posix.dirname(path).replace(/^\.$/, '');
  const owned = new Map<string, Names>();
  for (const { kind, path } of changes.net()) {
    if (kind === 'delete') continue;
    at(owned, parent(path)).files.add(posix.basename(path));
    for (let directory = parent(path); directory !== ''; directory = parent(directory))
      at(owned, parent(directory)).directories.add(posix.basename(directory));
  }
  const pristine = inBatches(async (directories) => {
    const below = directories.filter((path) => path !== '').map((path) => `${path}/`);
    const entries = [
      ...(below.length === 0
        ? []
        : await listTree(repo, commit, { paths: below, recursive: false })),
      ...(below.length === directories.length
        ? []
        : await listTree(repo, commit, { recursive: false })),
    ];
    const listing = new Map<string, Names>();
    for (const { type, mode, path } of entries) {
      const names = at(listing, parent(path));
      if (type === 'tree') names.directories.add(posix.basename(path));
      else if (mode.startsWith('100') && changes.final(path)?.kind !== 'delete')
        names.files.add(posix.basename(path));
    }
    return listing;
  });
  const merged = async (path: string): Promise<DirectoryEntries | undefined> => {
    const listings = [await pristine(path), owned.get(path)].filter((names) => names !== undefined);
    if (listings.length === 0) return undefined;
    return {
      files: [...new Set(listings.flatMap((names) => [...names.files]))],
      directories: [...new Set(listings.flatMap((names) => [...names.directories]))],
    };
  };
  const known = new Map<string, Promise<DirectoryEntries | undefined>>();
  return (path) => {
    const listed = known.get(path) ?? merged(path);
    known.set(path, listed);
    return listed;
  };
}

/**
 * Whether a patch-mode project's `engine/` may hold bytes that are not the
 * project's: a command holds it for writing (a negative control's mutation
 * is applied while its tests run), or a command that died left a change it
 * had promised to take back.
 */
async function engineInFlux(project: Project): Promise<boolean> {
  const lease = await readLockStatus(engineLockPath(project));
  if (lease.unidentified > 0 || lease.holders.some((holder) => holder.mode === 'exclusive')) {
    return true;
  }
  return (await pendingJournals(project.paths.stateDir)).length > 0;
}

/** Whether an error says only that this host has not downloaded what the project builds on. */
function isHostLack(error: unknown): boolean {
  return (
    error instanceof FireForgeError &&
    ['pristine-missing', 'pristine-unsatisfied', 'engine-missing'].includes(error.code)
  );
}

/**
 * The engine files as this checkout builds them, read without a workspace:
 * what a judgement made before a lease reads, such as whether a negative
 * control's diff fits. A file a component deployment edits in place (a
 * `jar.mn`, `customElements.js`) reads as the checkout holds it, without the
 * deployment's lines.
 *
 * A patch-mode project's `engine/` is read only while nothing can have left
 * another run's bytes in it: a read while a command holds the engine for
 * writing, or beside an interrupted change, is refused, so the caller leaves
 * that judgement to the command that will hold the engine itself.
 *
 * @returns Undefined when this host lacks what the reading takes: the
 *   pristine source, a patch-mode project's downloaded engine, or an engine
 *   nobody else is changing
 */
export async function checkoutEngine(project: Project): Promise<EngineReader | undefined> {
  try {
    if (project.mode !== 'patches') return await engineReader(project);
    await engineHead(project);
    if (await engineInFlux(project)) return undefined;
    const reader = await engineReader(project);
    return {
      read: async (path) => {
        const bytes = await reader.read(path);
        // A holder that came while the file was read may have changed it under the read.
        if (await engineInFlux(project)) {
          throw new FireForgeError('engine-busy', `${path} was read while the engine was changing`);
        }
        return bytes;
      },
    };
  } catch (error: unknown) {
    if (isHostLack(error)) return undefined;
    throw error;
  }
}

/** The longest engine-relative path taken for a path: the strictest limit of the hosts (macOS `PATH_MAX`). */
const ENGINE_PATH_LIMIT = 1024;

/**
 * The engine paths the engine this checkout builds does not hold, as far as
 * that can be told without a workspace. A source-mode project's engine is
 * the pristine tree with the source root's files and the files its
 * components deploy over it; a path is held when it is one of those files
 * or a directory of one. A path too long for the file system names no file
 * in either mode: it is a list of paths the shell did not split. What counts
 * as too long does not depend on the host: a host whose limit is higher than
 * {@link ENGINE_PATH_LIMIT} would otherwise accept the list.
 *
 * @param project - The project
 * @param paths - Engine-relative paths
 * @returns Beyond the paths that are too long, empty when nothing can be
 *   told: a patch-mode project, whose engine is its own directory, or a host
 *   without the pristine source
 */
export async function checkoutLacks(project: Project, paths: readonly string[]): Promise<string[]> {
  const tooLong: string[] = [];
  for (const path of paths) {
    if (path.length > ENGINE_PATH_LIMIT) {
      tooLong.push(path);
      continue;
    }
    const failed = await exists(join(project.root, path)).then(() => undefined, errnoCode);
    if (failed === 'ENAMETOOLONG') tooLong.push(path);
  }
  if (tooLong.length > 0 || project.mode === 'patches' || paths.length === 0) return tooLong;
  try {
    const { repo, commit } = await pinnedPristine(project);
    const files = [
      ...(await listTree(repo, commit, { paths })).map((entry) => entry.path),
      ...(await deployedComponents(project)).flatMap((component) => [...component.files.keys()]),
    ];
    const lacking: string[] = [];
    for (const path of paths) {
      const held = files.some((file) => file === path || file.startsWith(`${path}/`));
      if (!held && !(await exists(join(project.paths.source, path)))) lacking.push(path);
    }
    return lacking;
  } catch (error: unknown) {
    if (isHostLack(error)) return [];
    throw error;
  }
}

/**
 * Where a project keeps the TypeScript result cache `lint` and `typecheck` share.
 */
export function typeCacheDir(project: Project): string {
  return join(project.paths.stateDir, 'cache', 'typescript');
}

/** What `lint` and `typecheck` judge. */
export interface LintSubject {
  readonly changes: ChangeSet;
  readonly engine: EngineReader;
  /** The groups apply one after another (a patch queue). */
  readonly sequential: boolean;
  /** Design-token naming from the component configuration, when it declares a prefix. */
  readonly tokens?: TokenPolicy;
  /** Engine paths of the component host files, which Furnace validation judges. */
  readonly components: readonly string[];
}

/**
 * The owned changes with everything a lint run reads beside them.
 *
 * @param project - The project
 * @param options - See {@link OwnedScope}; `workspace` reads the engine there
 */
export async function lintSubject(
  project: Project,
  options: OwnedScope & { workspace?: Workspace } = {}
): Promise<LintSubject> {
  const furnace = await loadFurnaceConfigIfExists(project);
  const owned = await ownedChanges(project, options);
  const changes = project.mode === 'source' ? await withComponentFiles(project, owned) : owned;
  const engine = await engineReader(project, options.workspace);
  return {
    changes,
    engine:
      project.mode === 'source' && options.workspace === undefined
        ? { ...engine, list: await engineListing(project, changes) }
        : engine,
    sequential: project.mode === 'patches',
    components: furnace === undefined ? [] : componentHostFiles(furnace),
    ...(furnace?.tokenPrefix === undefined
      ? {}
      : {
          tokens: {
            prefix: furnace.tokenPrefix,
            allowlist: furnace.tokenAllowlist ?? [],
            runtimeVariables: furnace.runtimeVariables ?? [],
          },
        }),
  };
}

/** The engine files a project supplies, readable as the project builds them. */
export interface OwnedFiles {
  /** Engine paths, deletions left out. */
  readonly paths: string[];
  /** Reads an engine path as the project supplies it, else from its tracked files. */
  read(path: string): Promise<string | undefined>;
  /** The engine path of each jar target a deployment lists, which the project's own `jar.mn` need not name. */
  readonly packaged: ReadonlyMap<string, string>;
}

/**
 * The engine files the project supplies: those it owns and still holds, and
 * in source mode the ones its Furnace components deploy, as deployed (a path
 * the source root also owns stays the source root's). This is what token
 * coverage and token lint judge. In patch mode the caller holds the engine
 * still (`withOwnedRead`) while it reads them.
 */
export async function ownedFiles(project: Project): Promise<OwnedFiles> {
  const tracked = await trackedFiles(project);
  const changes = await ownedChanges(project);
  const components = project.mode === 'source' ? await deployedComponents(project) : [];
  const deployed = new Map(
    components.flatMap(({ files }) => [...files]).filter(([path]) => changes.at(path).length === 0)
  );
  return {
    paths: [
      ...changes
        .net()
        .filter((change) => change.kind !== 'delete')
        .map((change) => change.path),
      ...deployed.keys(),
    ],
    read: async (path) => deployed.get(path)?.toString('utf8') ?? tracked.read(path),
    packaged: new Map(
      components
        .flatMap(({ jar }) => jar)
        .map(({ target, source }) => [target, posix.join(posix.dirname(WIDGETS_JAR), source)])
    ),
  };
}
