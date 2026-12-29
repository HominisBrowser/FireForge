// SPDX-License-Identifier: EUPL-1.2
/**
 * Whether what a materialization wrote into an engine is what a commit holds.
 * Materialization reads the checkout's working tree; a commit is judged by
 * its own objects. When the checkout was switched to another commit and back
 * while a workspace was prepared, the engine holds the other commit's owned
 * files and nothing in the checkout shows it afterwards.
 */
import type { Pristine } from '../engine/pristine.js';
import { listTree, readBlobs } from '../git/objects.js';
import { objectFormat } from '../git/repo.js';
import { parseJson } from '../kernel/json.js';
import type { SourceProject } from '../project/project.js';
import { type MaterializeTarget, readMaterialized } from './materialize.js';
import { blobId } from './objects.js';
import { compareText, GIT_CONTROL_NAMES, overrideRecordSchema } from './records.js';
import { filteredByAttributes, layoutOf } from './tree.js';

/** How many paths a report names. */
const NAMED = 5;

/**
 * The tombstones of `commit`: its delete records of files upstream at the
 * pin. A record that cannot be read is added to `unreadable`.
 */
async function committedTombstones(
  worktree: string,
  metadata: string,
  commit: string,
  pristine: Pristine,
  unreadable: Set<string>
): Promise<Set<string>> {
  const recordRoot = `${metadata}/overrides`;
  const recordPrefix = `${recordRoot}/`;
  const records = new Map<string, string>();
  for (const entry of await listTree(worktree, commit, { paths: [recordRoot] })) {
    if (entry.type !== 'blob' || !entry.path.endsWith('.json')) continue;
    records.set(entry.path.slice(recordPrefix.length, -'.json'.length), entry.oid);
  }
  const blobs = await readBlobs(worktree, [...records.values()]);
  const deletes: string[] = [];
  for (const [path, oid] of records) {
    try {
      const raw = parseJson(blobs.get(oid)?.toString('utf8') ?? '', { source: path });
      if (overrideRecordSchema.parse(raw, { source: path }).kind === 'delete') deletes.push(path);
    } catch {
      unreadable.add(path);
    }
  }
  const upstream =
    deletes.length === 0
      ? []
      : await listTree(pristine.repo, pristine.commit, {
          paths: deletes,
          recursive: false,
        });
  return new Set(upstream.filter((entry) => entry.type === 'blob').map((entry) => entry.path));
}

/**
 * Compares the owned files the last materialization of an engine wrote, from
 * its ledger, with the files `commit` holds under the source root, read from
 * git's object store and not from the working tree: the same set of paths,
 * each with the same blob and mode. The bytes of a file git attributes could
 * change when it is committed (those in the working tree legitimately differ
 * from its blob) are left out of the comparison, as are the contents of the
 * override records. The paths the engine had deleted must be the commit's
 * tombstones, its delete records of files upstream at the pin; a record the
 * commit holds that cannot be read is named as differing.
 *
 * @param project - A source-mode project
 * @param target - The engine and where its ledger lives
 * @param commit - The commit the engine must hold the owned files of
 * @returns What differs, as a sentence; undefined when the engine holds the commit's files
 */
export async function materializedFromCommit(
  project: SourceProject,
  target: MaterializeTarget,
  commit: string
): Promise<string | undefined> {
  const written = await readMaterialized(target);
  if (written === undefined) return 'the workspace has no record of what was written to it';
  const layout = layoutOf(project);
  const sourcePrefix = `${layout.source}/`;
  const committed = new Map<string, { oid: string; mode: string }>();
  for (const entry of await listTree(layout.worktree, commit, { paths: [layout.source] })) {
    if (entry.type !== 'blob' || !entry.path.startsWith(sourcePrefix)) continue;
    const path = entry.path.slice(sourcePrefix.length);
    if (!GIT_CONTROL_NAMES.has(path)) committed.set(path, { oid: entry.oid, mode: entry.mode });
  }
  // The ledger names blobs in the engine's object format, which the project's repository need not have.
  const format = await objectFormat(target.engineDir);
  const contents =
    format === (await objectFormat(layout.worktree))
      ? undefined
      : await readBlobs(
          layout.worktree,
          [...committed.values()].map((entry) => entry.oid)
        );
  const differing = new Set<string>();
  const otherBytes: string[] = [];
  for (const [path, now] of committed) {
    const was = written.files.get(path);
    const bytes = contents?.get(now.oid);
    if (was?.mode !== now.mode) differing.add(path);
    else if (was.blob !== (bytes === undefined ? now.oid : blobId(bytes, format))) {
      otherBytes.push(path);
    }
  }
  for (const path of written.files.keys()) if (!committed.has(path)) differing.add(path);
  if (otherBytes.length > 0) {
    const filtered = await filteredByAttributes(
      layout.worktree,
      otherBytes.map((path) => `${sourcePrefix}${path}`)
    );
    for (const path of otherBytes) {
      if (!filtered.has(`${sourcePrefix}${path}`)) differing.add(path);
    }
  }
  const tombstones = await committedTombstones(
    layout.worktree,
    layout.metadata,
    commit,
    {
      repo: target.engineDir,
      commit: written.pristineCommit,
    },
    differing
  );
  const deleted = new Set(written.deleted);
  for (const path of deleted) if (!tombstones.has(path)) differing.add(path);
  for (const path of tombstones) if (!deleted.has(path)) differing.add(path);
  if (differing.size === 0) return undefined;
  const named = [...differing].sort(compareText);
  return (
    `${named.slice(0, NAMED).join(', ')}${named.length > NAMED ? ` and ${named.length - NAMED} more` : ''} ` +
    `${named.length === 1 ? 'is' : 'are'} not what the commit holds`
  );
}
