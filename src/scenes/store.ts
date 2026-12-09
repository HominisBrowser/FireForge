// SPDX-License-Identifier: EUPL-1.2
/**
 * The scenes of verified commits, kept per host so that every worktree of a
 * repository compares with the same pictures:
 * `<host>/scenes/<repository>/<commit>/<lane>/`, holding the PNG files and
 * `set.json`.
 *
 * A set is complete when it has its `set.json`, which is written last into a
 * directory that is then renamed into place: a reader finds a whole set or
 * none. The newest {@link KEPT_SETS} sets of a lane are kept. A set that goes
 * is renamed away before it is deleted, so a comparison reading it fails as a
 * whole instead of finding half of its scenes.
 */
import { join } from 'node:path';

import { FireForgeError, toError } from '../kernel/errors.js';
import {
  copyFile,
  ensureDir,
  listDir,
  move,
  pathInfo,
  remove,
  TEMP_PATH_PATTERN,
  tempPathFor,
} from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { readJsonIfExists, writeJson } from '../kernel/json.js';
import { s } from '../kernel/schema.js';
import { mapLimit } from '../kernel/time.js';
import type { HostPaths } from '../project/project.js';
import { sceneFile, sceneNames } from './compare.js';

/** Sets kept per repository and lane. */
const KEPT_SETS = 3;

/** Files copied at once. */
const IN_FLIGHT = 8;

/** A staging directory this old belongs to a store that died. */
const ABANDONED_MS = 24 * 60 * 60 * 1000;

const SET_FILE = 'set.json';

const setSchema = s.object({
  schemaVersion: s.literal(1),
  /** The git directory shared by the repository's worktrees. */
  repository: s.string(),
  commit: s.string({ min: 1 }),
  lane: s.string({ min: 1 }),
  storedAt: s.string(),
  /** How many scenes the set holds. */
  scenes: s.int({ min: 0 }),
});

/** The scenes of one lane as a verified commit produced them. */
export interface StoredSet {
  commit: string;
  lane: string;
  /** The directory holding the PNG files. */
  dir: string;
  storedAt: string;
  scenes: number;
}

type Store = Pick<HostPaths, 'scenes'>;

/** A repository's directory in the store: named after the git directory its worktrees share. */
const repositoryDir = (host: Store, repository: string): string =>
  join(host.scenes, hash(repository).slice(0, 16));

/**
 * The complete sets stored for a lane of a repository, newest first.
 *
 * @param host - The host's locations
 * @param repository - The git directory shared by the repository's worktrees
 * @param lane - The lane's ID
 * @throws When a stored record cannot be read or does not parse: a damaged set is not an absent one
 */
export async function storedSets(
  host: Store,
  repository: string,
  lane: string
): Promise<StoredSet[]> {
  const root = repositoryDir(host, repository);
  const found: StoredSet[] = [];
  for (const entry of await listDir(root)) {
    if (entry.kind !== 'directory') continue;
    const dir = join(root, entry.name, lane);
    const set = await readJsonIfExists(join(dir, SET_FILE), setSchema);
    if (set?.commit !== entry.name || set.lane !== lane) continue;
    found.push({ commit: set.commit, lane, dir, storedAt: set.storedAt, scenes: set.scenes });
  }
  return found.sort((a, b) => (a.storedAt < b.storedAt ? 1 : a.storedAt > b.storedAt ? -1 : 0));
}

/** Takes a directory out of the store: out of sight at once, then deleted. */
async function discard(dir: string): Promise<void> {
  if ((await pathInfo(dir)) === undefined) return;
  const aside = tempPathFor(dir);
  await move(dir, aside);
  await remove(aside);
}

/** Drops the sets of a lane past the ones kept, and what a store that died left behind. */
async function prune(host: Store, repository: string, lane: string): Promise<string[]> {
  const root = repositoryDir(host, repository);
  const dropped: string[] = [];
  for (const old of (await storedSets(host, repository, lane)).slice(KEPT_SETS)) {
    await discard(old.dir);
    dropped.push(old.commit);
  }
  for (const commit of await listDir(root)) {
    if (commit.kind !== 'directory') continue;
    const dir = join(root, commit.name);
    for (const entry of await listDir(dir)) {
      if (!TEMP_PATH_PATTERN.test(entry.name)) continue;
      const age = Date.now() - ((await pathInfo(join(dir, entry.name)))?.mtimeMs ?? Date.now());
      if (age > ABANDONED_MS) await remove(join(dir, entry.name));
    }
  }
  return dropped;
}

/** What {@link storeScenes} keeps. */
export interface SceneSet {
  /** The git directory shared by the repository's worktrees. */
  repository: string;
  /** The verified commit. */
  commit: string;
  /** The lane's ID. */
  lane: string;
  /** The directory the lane wrote its scenes to. */
  from: string;
}

/**
 * Stores the scenes of a lane as a verified commit produced them, replacing a
 * set stored for the same commit, and drops the lane's oldest sets past the
 * three kept. Each file is a copy-on-write clone where the file system makes
 * them, a copy elsewhere.
 *
 * @param host - The host's locations
 * @param set - See {@link SceneSet}
 * @returns The stored set, and the commits whose sets were dropped
 * @throws `scenes-store-failed` when the directory is missing or a file cannot be copied
 */
export async function storeScenes(
  host: Store,
  set: SceneSet
): Promise<StoredSet & { dropped: string[] }> {
  const { repository, commit, lane, from } = set;
  const target = join(repositoryDir(host, repository), commit, lane);
  const staging = tempPathFor(target);
  try {
    if ((await pathInfo(from))?.kind !== 'directory') {
      throw new FireForgeError('scenes-store-failed', `${from} is not a directory`);
    }
    const names = await sceneNames(from);
    await ensureDir(staging);
    await mapLimit(names, IN_FLIGHT, (name) =>
      copyFile(sceneFile(from, name), sceneFile(staging, name), { durable: false })
    );
    const storedAt = new Date().toISOString();
    await writeJson(join(staging, SET_FILE), {
      schemaVersion: 1,
      repository,
      commit,
      lane,
      storedAt,
      scenes: names.length,
    });
    await discard(target);
    await move(staging, target);
    const dropped = await prune(host, repository, lane).catch(() => []);
    return { commit, lane, dir: target, storedAt, scenes: names.length, dropped };
  } catch (error: unknown) {
    await remove(staging).catch(() => undefined);
    if (error instanceof FireForgeError && error.code === 'scenes-store-failed') throw error;
    throw new FireForgeError(
      'scenes-store-failed',
      `The scenes of ${lane} were not stored: ${toError(error).message}`,
      { cause: error, hint: 'The next verified gate stores its scenes again.' }
    );
  }
}
