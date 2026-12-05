// SPDX-License-Identifier: EUPL-1.2
/**
 * Moving a patch-mode project to source mode: the queue is replayed onto the
 * pristine commit, the resulting tree is adopted as owned files and override
 * records, and `fireforge.json` takes the `mode` and `source` keys plus what
 * the manifest carried per patch (tier, waivers) and the created-file groups
 * that keep each patch's files together in an export.
 *
 * The conversion is in place and needs a committed git tree: everything
 * written is undone on failure, and afterwards `git` is the undo.
 */
import { join, relative } from 'node:path';

import { CONFIG_FILE, configSchema, readConfigDocument } from '../config/index.js';
import { listTree, status as gitStatus, userExcludesFile } from '../git/index.js';
import { defined, ExitCode, FireForgeError } from '../kernel/errors.js';
import { listDir, pathInfo, remove, toPosixPath, writeFile } from '../kernel/fs.js';
import { isRecord, type JsonObject, stringifyJson } from '../kernel/json.js';
import { loadProject, type Project, type SourceProject } from '../project/index.js';
import {
  MANIFEST_FILE,
  type Queue,
  readQueue,
  replayQueue,
  requirePatchMode,
} from '../queue/index.js';
import {
  type Adopted,
  adoptTrees,
  ancestorsOf,
  installMergeDriver,
  requireSourceMode,
  sourceChanges,
} from '../source/index.js';
import { ownedTree } from './export.js';
import { pinnedPristine } from './pristine.js';

const SOURCE_ROOT = 'src';
const METADATA_ROOT = '.fireforge-sources';

/** What {@link migrate} did. */
export type Migration = {
  /** Engine paths now owned, by what the queue did to them. */
  created: string[];
  overridden: string[];
  deleted: string[];
  /** The pristine commit the records name. */
  pristineCommit: string;
};

/**
 * The globs that select each patch's created files: `<dir>/**` for the
 * shallowest directory the project itself created whose files all belong to
 * that patch, else the file. A directory upstream has is never claimed
 * whole, so a file created there later is not swept into the group.
 */
function createdGlobs(
  owners: ReadonlyMap<string, string>,
  upstream: ReadonlySet<string>
): Map<string, string[]> {
  const directoryOwners = new Map<string, Set<string>>();
  for (const [path, owner] of owners) {
    for (const directory of ancestorsOf(path)) {
      directoryOwners.set(directory, (directoryOwners.get(directory) ?? new Set()).add(owner));
    }
  }
  const globs = new Map<string, Set<string>>();
  for (const [path, owner] of owners) {
    const whole = ancestorsOf(path).find(
      (directory) => !upstream.has(directory) && directoryOwners.get(directory)?.size === 1
    );
    globs.set(
      owner,
      (globs.get(owner) ?? new Set()).add(whole === undefined ? path : `${whole}/**`)
    );
  }
  return new Map(
    [...globs].sort(([a], [b]) => (a < b ? -1 : 1)).map(([owner, set]) => [owner, [...set].sort()])
  );
}

/** The object under `key` of a JSON document, or an empty one. */
export function section(document: JsonObject, key: string): JsonObject {
  const value = document[key];
  return isRecord(value) ? value : {};
}

/** The source-mode `fireforge.json` document for the migrated project. */
function migratedConfig(
  document: JsonObject,
  queue: Queue,
  adopted: Adopted,
  pristine: { commit: string; directories: ReadonlySet<string> }
): JsonObject {
  const ownerOf = (path: string): string | undefined =>
    queue.patches.find((patch) => patch.files.includes(path))?.name;
  const createdOwners = new Map(
    adopted.created.flatMap((path) => {
      const owner = ownerOf(path);
      return owner === undefined ? [] : [[path, owner] as const];
    })
  );
  const tiers = new Map(
    queue.patches.flatMap((patch) =>
      patch.tier === undefined ? [] : [[patch.name, patch.tier] as const]
    )
  );
  const upstreamOwners = new Set(
    [...adopted.overridden, ...adopted.deleted].map((path) => ownerOf(path))
  );
  // A patch that changed upstream files and created others becomes two
  // groups, and two groups may not share an ID.
  const createdGroup = (patch: string): string =>
    upstreamOwners.has(patch) ? `${patch}-created` : patch;
  const groups = [...createdGlobs(createdOwners, pristine.directories)].map(([name, paths]) => ({
    name: createdGroup(name),
    paths,
    ...(tiers.has(name) ? { tier: tiers.get(name) } : {}),
  }));
  const componentTiers = Object.fromEntries(
    [...tiers].filter(([name]) => upstreamOwners.has(name))
  );
  const created = new Set(createdOwners.values());
  const waivers = queue.patches.flatMap((patch) =>
    [
      ...(upstreamOwners.has(patch.name) ? [patch.name] : []),
      ...(created.has(patch.name) ? [createdGroup(patch.name)] : []),
    ].flatMap((group) =>
      (patch.lintIgnore ?? []).map((entry) =>
        typeof entry === 'string'
          ? { group, rule: entry, reason: `Carried over from patch ${patch.name}` }
          : {
              group,
              rule: entry.rule,
              ...(entry.max === undefined ? {} : { max: entry.max }),
              reason: entry.reason,
              ...(entry.share === undefined ? {} : { share: entry.share }),
              ...(entry.files === undefined ? {} : { files: entry.files }),
            }
      )
    )
  );
  const exportQueue = {
    ...section(document, 'exportQueue'),
    ...(groups.length === 0 ? {} : { groups }),
    ...(Object.keys(componentTiers).length === 0 ? {} : { componentTiers }),
  };
  const configured = section(document, 'patchLint')['waivers'];
  const patchLint = {
    ...section(document, 'patchLint'),
    ...(waivers.length === 0
      ? {}
      : { waivers: [...(Array.isArray(configured) ? configured : []), ...waivers] }),
  };
  return {
    ...document,
    mode: 'source',
    source: { root: SOURCE_ROOT, metadataRoot: METADATA_ROOT, pristineCommit: pristine.commit },
    ...(Object.keys(exportQueue).length === 0 ? {} : { exportQueue }),
    ...(Object.keys(patchLint).length === 0 ? {} : { patchLint }),
  };
}

/**
 * Refuses a project whose tree has uncommitted changes under `root`: git is
 * the undo of a migration, and it restores only what it tracks. Files the
 * user's own ignore file excludes do not count, as in the gate.
 *
 * @param root - The project directory
 * @param worktree - The top of the git working tree holding it, if any
 * @throws `migrate-needs-clean-tree` (exit code 4)
 */
export async function assertMigrationCommitted(
  root: string,
  worktree: string | undefined
): Promise<void> {
  const refuse = (message: string): FireForgeError =>
    new FireForgeError('migrate-needs-clean-tree', message, {
      exitCode: ExitCode.GIT_ERROR,
      hint: 'Commit the project first: git is the undo of a migration.',
    });
  if (worktree === undefined) throw refuse('The project is not in a git repository.');
  const inside = toPosixPath(relative(worktree, root));
  const dirty = await gitStatus(worktree, {
    excludesFile: await userExcludesFile(worktree),
    ...(inside === '' ? {} : { paths: [inside] }),
  });
  if (dirty.length > 0) {
    throw refuse(
      `The project has ${dirty.length} uncommitted change(s), such as ${dirty[0]?.path ?? ''}.`
    );
  }
}

/**
 * Refuses a source or metadata root that exists and is not an empty
 * directory, and a `patches/` directory holding anything but the queue's own
 * files: git cannot restore an ignored file this migration would overwrite
 * or delete.
 */
async function assertRoomToConvert(root: string, queue: Queue): Promise<void> {
  const refuse = (message: string): FireForgeError =>
    new FireForgeError('migrate-destination-occupied', message, {
      exitCode: ExitCode.INVALID_ARGUMENT,
      hint: 'Move it away (an ignored file is not in git), then run the command again.',
    });
  for (const name of [SOURCE_ROOT, METADATA_ROOT]) {
    const path = join(root, name);
    const info = await pathInfo(path);
    if (info !== undefined && (info.kind !== 'directory' || (await listDir(path)).length > 0)) {
      throw refuse(`${path} exists and is not an empty directory.`);
    }
  }
  const own = new Set([MANIFEST_FILE, ...queue.patches.map((patch) => patch.filename)]);
  const strays = (await listDir(queue.dir)).filter((entry) => !own.has(entry.name));
  if (strays.length > 0) {
    throw refuse(
      `${queue.dir} holds ${strays[0]?.name ?? ''}, which is not part of the patch queue.`
    );
  }
}

/**
 * Converts a patch-mode project to source mode, in place, and proves the
 * result: the tree re-derived from the written owned files and records must
 * equal the tree the queue replays to. `patches/` is removed; `export`
 * writes it again as generated output.
 *
 * @param project - A committed patch-mode project whose pin has been downloaded
 * @throws `patch-mode-required`, `pristine-missing`, `queue-does-not-apply`,
 *   `migrate-needs-clean-tree`, `migrate-destination-occupied`,
 *   `migrate-mismatch` (exit code 6) when the result does not reproduce the queue
 */
export async function migrate(project: Project): Promise<Migration> {
  const patches = requirePatchMode(project);
  const { root } = project;
  await assertMigrationCommitted(root, project.checkout.worktree);
  const pristine = await pinnedPristine(project);
  const queue = await readQueue(patches.paths.patches);
  await assertRoomToConvert(root, queue);
  const tree = await replayQueue(pristine.repo, pristine.commit, queue.dir);
  const { document, text } = await readConfigDocument(root);
  const configPath = join(root, CONFIG_FILE);
  let adopted: Adopted;
  let migrated: SourceProject;
  try {
    adopted = await adoptTrees(
      pristine,
      { repo: pristine.repo, tree },
      {
        destination: root,
        sourceRoot: SOURCE_ROOT,
        metadataRoot: METADATA_ROOT,
        ownerOf: (path) => ({
          component: defined(
            queue.patches.find((patch) => patch.files.includes(path))?.name,
            'a path the replay changed is in a patch'
          ),
        }),
      }
    );
    // Listing a directory's entries proves the directory and every ancestor of it.
    const upstream = await listTree(pristine.repo, pristine.commit, {
      paths: [...new Set(adopted.created.flatMap(ancestorsOf))].map((directory) => `${directory}/`),
      recursive: false,
    });
    const config = migratedConfig(document, queue, adopted, {
      commit: pristine.commit,
      directories: new Set(upstream.flatMap((entry) => ancestorsOf(entry.path))),
    });
    configSchema.parse(config, { source: configPath, code: 'config-invalid' });
    await writeFile(configPath, stringifyJson(config));
    migrated = requireSourceMode(await loadProject(root, { FIREFORGE_HOME: project.host.root }));
    const derived = await ownedTree(pristine, await sourceChanges(migrated, pristine));
    if (derived !== tree) {
      throw new FireForgeError(
        'migrate-mismatch',
        'The owned files and records written do not reproduce the tree the patch queue replays to.',
        { exitCode: ExitCode.PATCH_ERROR, hint: 'Nothing was kept. Report this.' }
      );
    }
  } catch (error: unknown) {
    // Both roots were absent or empty before, so whatever they hold is this migration's.
    await remove(join(root, SOURCE_ROOT));
    await remove(join(root, METADATA_ROOT));
    await writeFile(configPath, text);
    throw error;
  }
  await remove(patches.paths.patches);
  await installMergeDriver(migrated);
  return {
    created: [...adopted.created],
    overridden: [...adopted.overridden],
    deleted: [...adopted.deleted],
    pristineCommit: pristine.commit,
  };
}
