// SPDX-License-Identifier: EUPL-1.2
/**
 * Scenes in the gate: a lane that declares `scenes` has the screenshots it
 * wrote compared with those of the verified commit, and a gate that ends
 * verified stores them for the commits after it.
 *
 * The baseline of a comparison is the set stored for the commit
 * `refs/fireforge/verified` points at, else the set of the nearest ancestor of
 * HEAD that has one. The comparison is written into the lane's output
 * directory as `scenes.json` and `scenes.html`. It never judges the lane: a
 * comparison that cannot be made is one line and a document that says why,
 * and what a changed scene costs is decided by the acceptance the lane names
 * (`gateAccept.ts`).
 */
import { basename, dirname, join, relative, resolve } from 'node:path';

import { usageError } from '../cli/command.js';
import {
  ARTIFACTS_PLACEHOLDER,
  DEFAULT_SCENE_TOLERANCE,
  type GateScenes,
  leadingPlaceholder,
} from '../config/schema/gate.js';
import { countAhead, isAncestor, resolveRevision } from '../git/repo.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { pathInfo, remove, writeFile } from '../kernel/fs.js';
import { hashFile } from '../kernel/hash.js';
import { readJsonIfExists, writeJson } from '../kernel/json.js';
import { info, warn } from '../kernel/log.js';
import { mapLimit } from '../kernel/time.js';
import type { Project } from '../project/project.js';
import {
  compareScenes,
  describeCounts,
  sceneFile,
  sceneNames,
  type ScenesDocument,
  scenesDocument,
} from '../scenes/compare.js';
import { renderScenesPage } from '../scenes/page.js';
import { type StoredSet, storedSets, storeScenes } from '../scenes/store.js';
import { gateDir, type GateEntry, VERIFIED_REF } from './record.js';

const DOCUMENT_FILE = 'scenes.json';
const PAGE_FILE = 'scenes.html';

/** A lane with the scenes it declares. */
interface ScenesLane {
  id: string;
  scenes: GateScenes;
}

/**
 * The lanes of the project's gate that declare scenes, in the order declared.
 *
 * @param project - The project
 */
export function scenesLanes(project: Project): ScenesLane[] {
  return (project.config.gate?.lanes ?? []).flatMap((lane) =>
    lane.scenes === undefined ? [] : [{ id: lane.id, scenes: lane.scenes }]
  );
}

/** Where a lane wrote its scenes, given its output directory. */
export const scenesDir = (lane: ScenesLane, artifacts: string): string =>
  join(
    artifacts,
    lane.scenes.dir.slice((leadingPlaceholder(lane.scenes.dir) ?? ARTIFACTS_PLACEHOLDER).length)
  );

/** The stored set a lane's scenes are compared with, or undefined when the store holds none that fits. */
async function findBaseline(
  project: Project,
  lane: string,
  sets?: readonly StoredSet[]
): Promise<StoredSet | undefined> {
  const { worktree, commonDir } = project.checkout;
  if (worktree === undefined || commonDir === undefined) return undefined;
  const available = sets ?? (await storedSets(project.host, commonDir, lane));
  if (available.length === 0) return undefined;
  const verified = await resolveRevision(worktree, VERIFIED_REF, 'commit');
  const headCommit = await resolveRevision(worktree, 'HEAD', 'commit');
  const atVerified = available.find((set) => set.commit === verified);
  if (
    atVerified !== undefined &&
    verified !== undefined &&
    (verified === headCommit || (await isAncestor(worktree, verified, 'HEAD').catch(() => false)))
  ) {
    return atVerified;
  }
  let nearest: { set: StoredSet; distance: number } | undefined;
  for (const set of available) {
    // A commit the repository no longer holds is no ancestor.
    if (!(await isAncestor(worktree, set.commit, 'HEAD').catch(() => false))) continue;
    const distance = await countAhead(worktree, set.commit, 'HEAD');
    if (nearest === undefined || distance < nearest.distance) nearest = { set, distance };
  }
  return nearest?.set;
}

/**
 * Validates an explicit `--against <commit|dir>` target up front for feedback
 * runs before leasing a workspace, rejecting missing targets, missing stored
 * sets, or directories overlapping `.fireforge/gate/feedback*`.
 */
export async function validateAgainstBaseline(
  project: Project,
  selectedSceneLaneIds: readonly string[],
  against: string
): Promise<void> {
  const dir = resolve(project.root, against);
  if ((await pathInfo(dir))?.kind === 'directory') {
    const feedbackRoot = resolve(project.paths.stateDir, 'gate');
    const rel = relative(feedbackRoot, dir);
    if (!rel.startsWith('..') && /^feedback(?:-\d+)?(?:[/\\]|$)/.test(rel)) {
      throw new FireForgeError(
        'invalid-argument',
        `--against "${against}" points inside the active feedback directory (${dir}), which this run overwrites.`,
        {
          exitCode: ExitCode.INVALID_ARGUMENT,
          hint: 'Copy the baseline captures outside .fireforge/gate/feedback* before passing --against.',
        }
      );
    }
    return;
  }
  const { worktree } = project.checkout;
  const commit =
    worktree === undefined ? undefined : await resolveRevision(worktree, against, 'commit');
  if (commit === undefined) {
    throw new FireForgeError(
      'invalid-argument',
      `--against "${against}" is neither an existing directory nor a git commit.`,
      { exitCode: ExitCode.INVALID_ARGUMENT }
    );
  }
  const commonDir = project.checkout.commonDir;
  for (const laneId of selectedSceneLaneIds) {
    const sets = commonDir === undefined ? [] : await storedSets(project.host, commonDir, laneId);
    if (!sets.some((set) => set.commit === commit)) {
      throw new FireForgeError(
        'invalid-argument',
        `No stored scene set for ${commit.slice(0, 12)} on lane:${laneId}.`,
        {
          exitCode: ExitCode.INVALID_ARGUMENT,
          hint: 'Pass a commit verified with stored scenes, or a directory containing PNG captures.',
        }
      );
    }
  }
}

/** Resolves an explicit `--against` target (directory path or git revision with a stored set) or falls back to {@link findBaseline}. */
async function resolveBaseline(
  project: Project,
  lane: string,
  sets: readonly StoredSet[],
  against?: string
): Promise<{ commit: string | null; dir: string; label: string } | undefined> {
  if (against === undefined) {
    const found = await findBaseline(project, lane, sets);
    return found === undefined
      ? undefined
      : { commit: found.commit, dir: found.dir, label: found.commit.slice(0, 12) };
  }
  const dir = resolve(project.root, against);
  if ((await pathInfo(dir))?.kind === 'directory') {
    return { commit: null, dir, label: dir };
  }
  const { worktree } = project.checkout;
  const commit =
    worktree === undefined ? undefined : await resolveRevision(worktree, against, 'commit');
  if (commit === undefined) {
    throw new Error(`--against "${against}" is neither an existing directory nor a git commit`);
  }
  const found = sets.find((set) => set.commit === commit);
  if (found === undefined) {
    throw new Error(`no stored scene set for ${commit.slice(0, 12)} on lane:${lane}`);
  }
  return { commit: found.commit, dir: found.dir, label: found.commit.slice(0, 12) };
}

/** Checks differing scenes against recent stored sets to flag historically unstable scenes. */
async function sceneHistory(
  sets: readonly StoredSet[],
  names: readonly string[]
): Promise<Record<string, { sets: number; distinct: number }> | undefined> {
  if (sets.length < 2 || names.length === 0) return undefined;
  const unstable: Record<string, { sets: number; distinct: number }> = {};
  await mapLimit(names, 4, async (name) => {
    const hashes = new Set<string>();
    let seen = 0;
    for (const set of sets) {
      const digest = await hashFile(sceneFile(set.dir, name)).catch(() => undefined);
      if (digest === undefined) continue;
      seen += 1;
      hashes.add(digest);
    }
    if (seen >= 2 && hashes.size >= 2) unstable[name] = { sets: seen, distinct: hashes.size };
  });
  return Object.keys(unstable).length === 0 ? undefined : unstable;
}

const NO_COUNTS = {
  same: 0,
  changed: 0,
  resized: 0,
  added: 0,
  removed: 0,
  renamed: 0,
  small: 0,
  volatile: 0,
};

/** A document for scenes that were compared with nothing. */
const uncompared = (
  after: string,
  count: number
): Omit<ScenesDocument, 'lane' | 'commit' | 'tree'> => ({
  schemaVersion: 1,
  baseline: null,
  before: null,
  after,
  tolerance: { ...DEFAULT_SCENE_TOLERANCE },
  counts: { before: 0, after: count, ...NO_COUNTS },
  differing: 0,
  changed: [],
  resized: [],
  added: [],
  removed: [],
  renamed: [],
  small: [],
  findings: [],
  volatile: [],
  page: null,
});

/** What {@link compareInto} made of a lane's scenes, and whether it could keep it. */
interface Compared {
  /** The comparison, or the document that says why there is none. */
  document: ScenesDocument;
  /** Why the document or the page could not be written; undefined when both were. */
  unsaved?: string;
}

/**
 * Compares the scenes a lane wrote with their baseline and writes the
 * document and the page into the lane's output directory. It never throws:
 * a comparison that cannot be made is a document that says why, and a
 * document that cannot be written is `unsaved`.
 */
async function compareInto(
  project: Project,
  lane: ScenesLane,
  artifacts: string,
  head: { commit: string; tree: string } | undefined,
  against?: string
): Promise<Compared> {
  const after = scenesDir(lane, artifacts);
  const identity = { lane: lane.id, commit: head?.commit ?? null, tree: head?.tree ?? null };
  const tolerance = { ...lane.scenes.tolerance };
  // A page of an earlier comparison of these scenes shows nothing that is true of this one.
  await remove(join(artifacts, PAGE_FILE)).catch(() => undefined);
  let document: ScenesDocument;
  let page: string | undefined;
  let names: string[] = [];
  try {
    const sets =
      project.checkout.commonDir === undefined
        ? []
        : await storedSets(project.host, project.checkout.commonDir, lane.id);
    const baseline = await resolveBaseline(project, lane.id, sets, against);
    names = await sceneNames(after);
    const count = names.length;
    if (count === 0) warn(`scenes: lane:${lane.id} wrote no PNG file directly into ${after}`);
    if (baseline === undefined) {
      page = count > 0 ? join(artifacts, PAGE_FILE) : undefined;
      document = { ...uncompared(after, count), ...identity, tolerance, page: page ?? null };
      info(
        `scenes: ${count} scene(s) and no baseline to compare them with` +
          (page === undefined ? '' : `; gallery ${page}`) +
          `; this run's set becomes the baseline once its commit is verified`
      );
    } else {
      const comparison = await compareScenes(baseline.dir, after, lane.scenes);
      const checkedNames = [
        ...new Set([
          ...comparison.changed.map((s) => s.name),
          ...comparison.resized.map((s) => s.name),
          ...comparison.small.map((s) => s.name),
        ]),
      ];
      const history = await sceneHistory(sets, checkedNames);
      page = join(artifacts, PAGE_FILE);
      document = {
        schemaVersion: 1,
        ...identity,
        baseline: baseline.commit,
        ...comparison,
        page,
        ...(history === undefined ? {} : { history }),
      };
      const unstableCount = history === undefined ? 0 : Object.keys(history).length;
      const unstableNote =
        unstableCount === 0 ? '' : `, ${unstableCount} historically unstable across stored runs`;
      info(
        `scenes: ${comparison.counts.after} compared with ${baseline.label}: ${describeCounts(comparison.counts)}${unstableNote}; page ${page}`
      );
      for (const finding of comparison.findings) warn(`scenes: lane:${lane.id}: ${finding}`);
    }
  } catch (error: unknown) {
    const why = toError(error).message.split('\n')[0] ?? '';
    info(`scenes: the scenes of lane:${lane.id} were not compared: ${why}`);
    document = { ...uncompared(after, 0), ...identity, tolerance, error: why };
    page = undefined;
  }
  try {
    if (page !== undefined) {
      const { variants } = lane.scenes;
      const rows =
        variants === undefined
          ? document.before === null && document.baseline === null
            ? { names }
            : undefined
          : { variants, names };
      await writeFile(page, renderScenesPage(document, artifacts, rows), { durable: false });
    }
    await writeJson(join(artifacts, DOCUMENT_FILE), document);
    return { document };
  } catch (error: unknown) {
    return { document, unsaved: toError(error).message.split('\n')[0] ?? '' };
  }
}

/**
 * Compares the scenes a lane just wrote with their baseline and writes the
 * document and the page into the lane's output directory. It never throws:
 * a comparison that cannot be made is said in one line and a document that
 * says why.
 *
 * @param project - The project
 * @param lane - The lane and its `scenes` declaration
 * @param artifacts - The lane's output directory
 * @param head - The commit and tree a full gate judges; absent for a feedback run
 * @param against - Optional baseline commit or directory override (feedback runs)
 * @returns What the lane's entry says about its scenes, or undefined when they were not compared or the comparison could not be kept
 */
export async function compareLaneScenes(
  project: Project,
  lane: ScenesLane,
  artifacts: string,
  head: { commit: string; tree: string } | undefined,
  against?: string
): Promise<GateEntry['scenes']> {
  const { document, unsaved } = await compareInto(project, lane, artifacts, head, against);
  if (unsaved !== undefined) {
    info(`scenes: the scenes of lane:${lane.id} were not compared: ${unsaved}`);
    return undefined;
  }
  return summaryOf(document, artifacts);
}

/**
 * Compares the scenes a lane wrote although the lane is red, for a person
 * who reads them to judge the red. The comparison carries no commit and no
 * tree, as a feedback run's does, so nothing that judges a commit reads it,
 * and the lane's entry says nothing about it. A lane that wrote no scene
 * leaves the output directory as it is. It never throws.
 *
 * @param project - The project
 * @param lane - The lane and its `scenes` declaration
 * @param artifacts - The lane's output directory
 * @param against - Optional baseline commit or directory override (feedback runs)
 */
export async function compareRedLaneScenes(
  project: Project,
  lane: ScenesLane,
  artifacts: string,
  against?: string
): Promise<void> {
  try {
    if ((await sceneNames(scenesDir(lane, artifacts))).length === 0) return;
  } catch {
    return;
  }
  const { unsaved } = await compareInto(project, lane, artifacts, undefined, against);
  if (unsaved !== undefined)
    info(`scenes: the scenes of lane:${lane.id} were not kept: ${unsaved}`);
}

/** The comparison a full gate of a commit wrote for one lane in this checkout. */
export interface HeadScenes {
  lane: string;
  /** The acceptance the lane's comparison decides. */
  acceptance?: string;
  document: ScenesDocument;
}

/**
 * The scene comparisons the gate of a commit wrote in this checkout, one per
 * lane that declares scenes and has one for this commit and tree.
 *
 * @param project - The project
 * @param head - The commit and its tree
 */
export async function headScenes(
  project: Project,
  head: { commit: string; tree: string }
): Promise<HeadScenes[]> {
  const found: HeadScenes[] = [];
  for (const lane of scenesLanes(project)) {
    const path = join(gateDir(project, head.commit), `lane-${lane.id}`, DOCUMENT_FILE);
    const document = await readJsonIfExists(path, scenesDocument).catch(() => undefined);
    if (document?.commit !== head.commit || document.tree !== head.tree) continue;
    found.push({
      lane: lane.id,
      ...(lane.scenes.acceptance === undefined ? {} : { acceptance: lane.scenes.acceptance }),
      document,
    });
  }
  return found;
}

/** What a lane's entry says about its scenes, as {@link compareLaneScenes} returns it. */
function summaryOf(document: ScenesDocument, artifacts: string): GateEntry['scenes'] {
  if (document.error !== undefined) return undefined;
  const baseline = document.baseline ?? document.before ?? undefined;
  return {
    ...(baseline === undefined ? {} : { baseline }),
    differing: document.differing,
    counts: document.counts,
    ...(document.page === null ? {} : { page: `${basename(artifacts)}/${PAGE_FILE}` }),
  };
}

/** How a lane's detail ends once its scenes are known. */
export function sceneSuffix(scenes: GateEntry['scenes']): string {
  return scenes === undefined
    ? ', scenes not compared'
    : scenes.baseline === undefined
      ? ', no scene baseline'
      : `, scenes-changed=${scenes.differing}` +
        (scenes.counts.renamed === 0 ? '' : `, scenes-renamed=${scenes.counts.renamed}`) +
        (scenes.counts.small === 0 ? '' : `, scenes-small=${scenes.counts.small}`);
}

/** The ending of a lane's detail that its scenes decide. */
const SCENE_SUFFIX =
  /, (?:scenes not compared|no scene baseline|scenes-changed=\d+(?:, scenes-renamed=\d+)?(?:, scenes-small=\d+)?)$/;

/** What {@link refreshScenes} made of the comparisons. */
export interface RefreshedScenes {
  /** The entries, with the scenes of every lane whose comparison is as it stands now. */
  entries: GateEntry[];
  /** The comparison in force for each lane it compared again, as the judgement of acceptances takes it: from here, not from the file. */
  fresh: Map<string, ScenesDocument>;
  /** The lanes whose comparison made again could not be kept, with the reason. */
  unsaved: { lane: string; why: string }[];
}

/**
 * Makes the scene comparisons a gate is about to use the ones that apply
 * now. A comparison a lane made earlier (a recorded pass, a resumed run, a
 * lane that ran while another commit was verified) names the baseline that
 * applied then; when the baseline that applies now is another one, or the
 * comparison failed, the lane's kept captures are compared again and the
 * document and the page are replaced. The entries say what the documents say.
 * A comparison made again is handed back as it is, so that what it shows is
 * judged even where it cannot be written; the document it replaces is then
 * removed, and the lane is listed as unsaved.
 *
 * @param project - The project
 * @param head - The commit and its tree
 * @param entries - The entries of the gate's run or of its recorded result
 */
export async function refreshScenes(
  project: Project,
  head: { commit: string; tree: string },
  entries: readonly GateEntry[]
): Promise<RefreshedScenes> {
  const refreshed = [...entries];
  const fresh = new Map<string, ScenesDocument>();
  const unsaved: RefreshedScenes['unsaved'] = [];
  for (const lane of scenesLanes(project)) {
    const index = refreshed.findIndex((entry) => entry.id === `lane:${lane.id}`);
    const entry = refreshed[index];
    if (entry?.status !== 'pass') continue;
    const artifacts = join(gateDir(project, head.commit), entry.artifacts ?? `lane-${lane.id}`);
    const path = join(artifacts, DOCUMENT_FILE);
    const kept = await readJsonIfExists(path, scenesDocument).catch(() => undefined);
    if (kept?.commit !== head.commit || kept.tree !== head.tree) continue;
    const captures = scenesDir(lane, artifacts);
    let document = kept;
    const baseline = await findBaseline(project, lane.id).catch(() => undefined);
    if (kept.error !== undefined || (baseline?.commit ?? null) !== kept.baseline) {
      let saveError: string | undefined;
      if (kept.counts.after > 0 && (await sceneNames(captures)).length === 0) {
        // The captures the comparison was made from are gone: nothing can say what changed.
        const gone = 'the captures of the run are no longer there to compare again';
        document = { ...kept, error: gone, baseline: null, differing: 0, page: null };
        await remove(join(artifacts, PAGE_FILE)).catch(() => undefined);
        await writeJson(path, document).catch((error: unknown) => {
          saveError = toError(error).message.split('\n')[0] ?? '';
        });
        info(`scenes: the scenes of lane:${lane.id} were not compared: ${gone}`);
      } else {
        info(
          `scenes: the comparison of lane:${lane.id} named ${kept.error === undefined ? (kept.baseline?.slice(0, 12) ?? 'no baseline') : 'an error'}; comparing the kept captures again`
        );
        const again = await compareInto(project, lane, artifacts, head);
        ({ document, unsaved: saveError } = again);
      }
      fresh.set(lane.id, document);
      if (saveError !== undefined) {
        // What is on disk is the comparison that no longer applies: it must not be read as current.
        await remove(path).catch(() => undefined);
        unsaved.push({ lane: lane.id, why: saveError });
        info(
          `scenes: the comparison of lane:${lane.id} could not be saved (${saveError}); what it shows is judged, and the acceptance it decides stays owed`
        );
      }
    }
    const scenes = summaryOf(document, artifacts);
    const updated: GateEntry = {
      ...entry,
      detail: entry.detail.replace(SCENE_SUFFIX, sceneSuffix(scenes)),
    };
    if (scenes === undefined) delete updated.scenes;
    else updated.scenes = scenes;
    refreshed[index] = updated;
  }
  return { entries: refreshed, fresh, unsaved };
}

/** What a person looked at in one lane's comparison, and what a recorded acceptance binds. */
export interface ReviewedScenes {
  lane: string;
  baseline: string | null;
  changed: string[];
  resized: string[];
  added: string[];
  removed: string[];
  /**
   * The digest of the capture file of every changed, resized and added scene,
   * by name. Every name is an own key, `__proto__` included: read it with
   * {@link digestOf}.
   */
  digests: Record<string, string>;
}

/** The digest `reviewedScenes` gives a capture it cannot read: never equal to a reviewed one. */
export const UNREADABLE_CAPTURE = 'unreadable';

/**
 * What a comparison shows a person: the baseline, the scenes that differ and
 * a digest of each capture that exists to be looked at.
 *
 * @param lane - The lane's ID
 * @param document - Its comparison
 */
export async function reviewedScenes(
  lane: string,
  document: ScenesDocument
): Promise<ReviewedScenes> {
  const changed = document.changed.map((scene) => scene.name);
  const resized = document.resized.map((scene) => scene.name);
  const digests: Record<string, string> = Object.fromEntries(
    await Promise.all(
      [...changed, ...resized, ...document.added].map(
        async (name) =>
          [
            name,
            await hashFile(sceneFile(document.after, name)).catch(() => UNREADABLE_CAPTURE),
          ] as const
      )
    )
  );
  return {
    lane,
    baseline: document.baseline,
    changed,
    resized,
    added: [...document.added],
    removed: [...document.removed],
    digests,
  };
}

/** The digest recorded for a scene, or undefined when there is none: never one the prototype holds. */
const digestOf = (digests: Readonly<Record<string, string>>, name: string): string | undefined =>
  Object.hasOwn(digests, name) ? digests[name] : undefined;

/** The scenes the two lists name differently, each with the list it is in. */
function listDifference(
  recorded: Readonly<Record<'changed' | 'resized' | 'added' | 'removed', readonly string[]>>,
  current: Readonly<Record<'changed' | 'resized' | 'added' | 'removed', readonly string[]>>
): string[] {
  const label = (
    lists: Readonly<Record<'changed' | 'resized' | 'added' | 'removed', readonly string[]>>
  ): Set<string> =>
    new Set(
      (['changed', 'resized', 'added', 'removed'] as const).flatMap((kind) =>
        lists[kind].map((name) => `${name} (${kind})`)
      )
    );
  const [before, now] = [label(recorded), label(current)];
  return [
    ...[...now].filter((entry) => !before.has(entry)).map((entry) => `${entry} now`),
    ...[...before].filter((entry) => !now.has(entry)).map((entry) => `${entry} no longer`),
  ];
}

/**
 * Why a recorded decision about a lane's scenes does not cover the comparison
 * in force, or undefined when it does: it names the same baseline and the
 * same scenes with the same capture files.
 *
 * @param recorded - What the decision recorded for the lane; undefined when it recorded nothing
 * @param current - What the comparison in force shows
 */
export function scenesDifference(
  recorded: Partial<ReviewedScenes> | undefined,
  current: ReviewedScenes
): string | undefined {
  const shown = current.changed.length + current.resized.length + current.added.length;
  if (recorded === undefined) {
    return current.baseline === null && shown + current.removed.length === 0
      ? undefined
      : 'the decision records no scenes';
  }
  const problems: string[] = [];
  if ((recorded.baseline ?? null) !== current.baseline) {
    problems.push(
      `it was made against ${recorded.baseline?.slice(0, 12) ?? 'no baseline'}, and the comparison is with ${current.baseline?.slice(0, 12) ?? 'no baseline'}`
    );
  }
  const lists = { changed: [], resized: [], added: [], removed: [], ...recorded };
  const names = listDifference(lists, current);
  if (names.length > 0) problems.push(`other scenes differ: ${names.join(', ')}`);
  const digests = recorded.digests ?? {};
  const reported = (name: string): boolean => names.some((entry) => entry.startsWith(`${name} (`));
  const other = Object.keys(current.digests).filter(
    (name) =>
      !reported(name) &&
      (digestOf(current.digests, name) === UNREADABLE_CAPTURE ||
        digestOf(digests, name) !== digestOf(current.digests, name))
  );
  if (other.length > 0) {
    problems.push(`the capture file of ${other.join(', ')} is not the one that was looked at`);
  }
  return problems.length === 0 ? undefined : problems.join('; ');
}

/**
 * Stores the scenes of every lane that passed in the gate of a commit that
 * was just verified. A set that cannot be stored is one warning: the verdict
 * stands, and later commits compare with an older set.
 *
 * @param project - The project
 * @param commit - The verified commit
 * @param entries - The entries of its gate
 */
export async function storeVerifiedScenes(
  project: Project,
  commit: string,
  entries: readonly GateEntry[]
): Promise<void> {
  const repository = project.checkout.commonDir;
  if (repository === undefined) return;
  for (const lane of scenesLanes(project)) {
    const entry = entries.find((candidate) => candidate.id === `lane:${lane.id}`);
    if (entry?.status !== 'pass') continue;
    const artifacts = join(gateDir(project, commit), entry.artifacts ?? `lane-${lane.id}`);
    try {
      const stored = await storeScenes(project.host, {
        repository,
        commit,
        lane: lane.id,
        from: scenesDir(lane, artifacts),
      });
      info(
        `scenes: stored ${stored.scenes} scene(s) of lane:${lane.id}; later commits are compared with them`
      );
    } catch (error: unknown) {
      warn(
        `scenes: the scenes of lane:${lane.id} were not stored, so later commits are compared with an older set: ${toError(error).message.split('\n')[0] ?? ''}`
      );
    }
  }
}

/**
 * Compares the scenes of two directories, with the tolerance, the masks, the
 * volatile scenes and the variants of the project's first lane that declares
 * scenes.
 *
 * @param project - The project the command runs in, when it runs in one
 * @param dirs - The two directories, `out`: where to write the page, and `variants`: the ones to show in one row instead of the lane's
 * @returns The comparison as a document
 * @throws `invalid-argument` (exit code 8) for a path that is not a directory
 */
export async function diffScenes(
  project: Project | undefined,
  dirs: { before: string; after: string; out?: string | undefined; variants?: readonly string[] }
): Promise<ScenesDocument> {
  for (const dir of [dirs.before, dirs.after]) {
    if ((await pathInfo(dir))?.kind !== 'directory') {
      throw usageError(`${dir} is not a directory`, 'Name two directories that hold PNG files.');
    }
  }
  const lane = project === undefined ? undefined : scenesLanes(project)[0];
  const comparison = await compareScenes(
    dirs.before,
    dirs.after,
    lane?.scenes ?? { tolerance: { ...DEFAULT_SCENE_TOLERANCE } }
  );
  const document: ScenesDocument = {
    schemaVersion: 1,
    lane: null,
    commit: null,
    tree: null,
    baseline: null,
    ...comparison,
    page: dirs.out ?? null,
  };
  if (dirs.out !== undefined) {
    const variants = dirs.variants?.length ? dirs.variants : lane?.scenes.variants;
    const rows =
      variants === undefined ? undefined : { variants, names: await sceneNames(dirs.after) };
    await writeFile(dirs.out, renderScenesPage(document, dirname(dirs.out), rows), {
      durable: false,
    });
  }
  return document;
}

/**
 * A comparison as the lines a person reads: the counts, then every scene
 * that differs with its figures.
 *
 * @param document - The comparison
 */
export function renderScenes(document: ScenesDocument): string[] {
  const share = (ratio: number): string => `${(ratio * 100).toFixed(3)}%`;
  const named = (scene: { name: string; from?: string | undefined }): string =>
    scene.from === undefined ? scene.name : `${scene.name} (renamed from ${scene.from})`;
  return [
    `${document.counts.after} scene(s) compared with ${document.counts.before} before: ${describeCounts(document.counts)}.`,
    ...document.changed.map((scene) =>
      scene.ratio === null
        ? `changed   ${named(scene)}  ${scene.note ?? ''}`.trimEnd()
        : `changed   ${named(scene)}  ${share(scene.ratio)} of the pixels` +
          (scene.box === null ? '' : `, within [${scene.box.join(', ')}]`)
    ),
    ...document.resized.map(
      (scene) => `resized   ${named(scene)}  ${scene.before.join('x')} to ${scene.after.join('x')}`
    ),
    ...document.added.map((name) => `added     ${name}`),
    ...document.removed.map((name) => `removed   ${name}`),
    ...document.renamed.map((pair) => `renamed   ${pair.from} to ${pair.to}`),
    ...document.small.map(
      (scene) =>
        `small     ${named(scene)}  ${share(scene.ratio)} of the pixels, within [${scene.box.join(', ')}]`
    ),
    ...document.volatile.map((scene) => `volatile  ${scene.name}  ${scene.kind}`),
    ...document.findings.map((finding) => `finding   ${finding}`),
    ...(document.page === null ? [] : [`Page: ${document.page}`]),
  ];
}
