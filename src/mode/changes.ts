// SPDX-License-Identifier: EUPL-1.2
/**
 * Either storage as the owned-change model, and what the judging modules
 * read beside it: the engine files around the changes and the design-token
 * policy. Group waivers and tiers the configuration declares are merged in
 * here, so they apply whichever mode produced the groups.
 */
import { join, relative } from 'node:path';

import type { FireForgeConfig } from '../config/schema/index.js';
import type { ProjectMode } from '../config/schema/sections.js';
import { listPristineTree, readPristineFiles } from '../engine/pristine.js';
import { engineLockPath, type Workspace } from '../engine/workspace.js';
import { componentHostFiles, loadFurnaceConfig } from '../furnace/config.js';
import { componentFiles } from '../furnace/deploy.js';
import { type ComponentSources, componentSources } from '../furnace/sources.js';
import { defined, errnoCode, ExitCode, FireForgeError } from '../kernel/errors.js';
import { exists, listDir, readBytesIfExists, toPosixPath } from '../kernel/fs.js';
import { readLockStatus } from '../kernel/lock.js';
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
import { engineChanges, queueChanges } from '../queue/changes.js';
import { sourceChanges } from '../source/changes.js';
import { readSourceFile } from '../source/edit.js';
import { pinnedPristine, requireEngine } from './pristine.js';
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
 * @param project - The project
 * @param options - See {@link OwnedScope}
 * @throws `pristine-missing` or `engine-missing` before `download`,
 *   `queue-does-not-apply` for a stored queue that does not replay
 */
export async function ownedChanges(project: Project, options: OwnedScope = {}): Promise<ChangeSet> {
  if (project.mode === 'source') {
    const changes = await sourceChanges(project, await pinnedPristine(project));
    return withConfiguredGroups(project, changes);
  }
  await requireEngine(project);
  const changes =
    options.scope === 'queue' ? await queueChanges(project) : await engineChanges(project);
  return withConfiguredGroups(project, changes);
}

/** A group of the files one Furnace component deploys, as `status --groups` lists it. */
export interface ComponentGroup {
  /** The component's name, which is the group's ID. */
  readonly id: string;
  /** Engine paths the component deploys. */
  readonly paths: readonly string[];
}

/** The files each Furnace component of a source-mode project deploys, read from `components/`. */
async function deployedComponents(
  project: SourceProject
): Promise<{ name: string; files: Map<string, Buffer> }[]> {
  if (!(await exists(project.paths.furnace))) return [];
  return componentFiles(project, await loadFurnaceConfig(project));
}

/**
 * The groups of files a source-mode project's Furnace components deploy.
 *
 * @param project - A source-mode project
 */
export async function componentGroups(project: SourceProject): Promise<ComponentGroup[]> {
  return (await deployedComponents(project)).map(({ name, files }) => ({
    id: name,
    paths: [...files.keys()].sort(),
  }));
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
 *
 * @param project - The project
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
    const paths = [...files.keys()].filter((path) => changes.at(path).length === 0);
    const upstream = new Map(
      (paths.length === 0 ? [] : await listPristineTree(pristine, paths)).map((entry) => [
        entry.path,
        entry,
      ])
    );
    const group: ChangeGroup = {
      id: name,
      sized: false,
      meta: { kind: 'furnace', description: `Files of Furnace component ${name}` },
    };
    const lintIgnore = configuredWaivers(project, group);
    groups.push(lintIgnore.length === 0 ? group : { ...group, lintIgnore });
    for (const path of paths) {
      const content = defined(files.get(path), () => `the deployed content of ${path} is known`);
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
              (await readPristineFiles(pristine, [path])).get(path),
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
 * workspace) the owned files and the files Furnace deploys, over the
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
  return {
    read: async (path) => (await readSourceFile(project, pristine, path)) ?? deployed.get(path),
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
  const journals = await listDir(join(project.paths.stateDir, 'journals'));
  return journals.some((entry) => entry.kind === 'file');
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
 * @param project - The project
 * @returns Undefined when this host lacks what the reading takes: the
 *   pristine source, a patch-mode project's downloaded engine, or an engine
 *   nobody else is changing
 */
export async function checkoutEngine(project: Project): Promise<EngineReader | undefined> {
  try {
    if (project.mode !== 'patches') return await engineReader(project);
    await requireEngine(project);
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
  } catch {
    return undefined;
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
    const files = [
      ...(await listPristineTree(await pinnedPristine(project), paths)).map((entry) => entry.path),
      ...(await deployedComponents(project)).flatMap((component) => [...component.files.keys()]),
    ];
    const lacking: string[] = [];
    for (const path of paths) {
      const held = files.some((file) => file === path || file.startsWith(`${path}/`));
      if (!held && !(await exists(join(project.paths.source, path)))) lacking.push(path);
    }
    return lacking;
  } catch {
    return [];
  }
}

/**
 * Where a project keeps the TypeScript result cache `lint` and `typecheck` share.
 *
 * @param project - The project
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
  const furnace = (await exists(project.paths.furnace))
    ? await loadFurnaceConfig(project)
    : undefined;
  const owned = await ownedChanges(project, options);
  return {
    changes: project.mode === 'source' ? await withComponentFiles(project, owned) : owned,
    engine: await engineReader(project, options.workspace),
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

/** The engine files a project owns and still holds, readable as the project builds them. */
export interface OwnedFiles {
  /** Engine paths, deletions left out. */
  readonly paths: string[];
  /** Reads an engine path from the project's tracked files. */
  read(path: string): Promise<string | undefined>;
}

/**
 * The engine files the project owns and still holds: what token coverage
 * and token lint judge. In patch mode the caller holds the engine still
 * (`withOwnedRead`) while it reads them.
 *
 * @param project - The project
 */
export async function ownedFiles(project: Project): Promise<OwnedFiles> {
  const files = await trackedFiles(project);
  return {
    paths: (await ownedChanges(project))
      .net()
      .filter((change) => change.kind !== 'delete')
      .map((change) => change.path),
    read: (path) => files.read(path),
  };
}
