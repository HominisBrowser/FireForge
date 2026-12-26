// SPDX-License-Identifier: EUPL-1.2
/**
 * The decisions only a person can make: which declared acceptances a commit owes, and recording
 * one. docs/gate.md has the rules.
 *
 * An acceptance stands for the tree it was recorded on. One that a lane names in
 * `scenes.acceptance` is decided by the scene comparison of the gate, and stands only for the
 * baseline, the scenes and the capture files its person looked at. While there is no comparison in
 * this checkout, the `paths` of the acceptance decide. An acceptance that rests on a deep entry is
 * owed only by a gate that ran the deep entries, against what changed since the last deep pass.
 */
import { userInfo } from 'node:os';

import { usageError } from '../cli/command.js';
import { changedPaths } from '../git/diff.js';
import { isAncestor, resolveRevision, userName } from '../git/repo.js';
import { FireForgeError } from '../kernel/errors.js';
import { matchesAnyGlob } from '../kernel/glob.js';
import type { Project } from '../project/project.js';
import type { ScenesDocument } from '../scenes/compare.js';
import { deepEntryIds } from './gateEntries.js';
import { cleanHead, type Head } from './gateHead.js';
import { inputsHash } from './gateInputs.js';
import {
  type HeadScenes,
  headScenes,
  reviewedScenes,
  scenesDifference,
  scenesLanes,
} from './gateScenes.js';
import {
  type Acceptance,
  DEEP_REF,
  readAcceptances,
  readResult,
  recordAcceptance,
  VERIFIED_REF,
} from './record.js';

/** The first few of an acceptance's or entry's globs, and how many more there are: a project may list dozens. */
export const namedPaths = (paths: readonly string[]): string =>
  paths.length <= 3
    ? paths.join(', ')
    : `${paths.slice(0, 3).join(', ')} and ${paths.length - 3} more`;

/** A declared acceptance the commit does not owe, and why. */
export interface NotOwed {
  id: string;
  why: string;
}

/**
 * What the scene comparisons of a commit say about an acceptance: owed, not
 * owed and why, or undefined when they do not decide it.
 */
function decidedByScenes(
  found: readonly HeadScenes[],
  lanes: readonly string[]
): { owed: true } | { owed: false; why: string } | undefined {
  // A comparison that failed shows nothing, and nothing excuses the acceptance.
  if (
    lanes.some((lane) => found.find((entry) => entry.lane === lane)?.document.error !== undefined)
  ) {
    return { owed: true };
  }
  const compared = lanes.flatMap((lane) => {
    const document = found.find((entry) => entry.lane === lane)?.document;
    // Two sets without a scene show a person nothing: the lane wrote none, and that excuses nothing.
    return document === undefined ||
      document.baseline === null ||
      document.counts.before + document.counts.after === 0
      ? []
      : [{ lane, baseline: document.baseline, differing: document.differing }];
  });
  if (compared.some((entry) => entry.differing > 0)) return { owed: true };
  // A lane that was not compared, or had nothing to compare with, excuses nothing.
  if (lanes.length === 0 || compared.length < lanes.length) return undefined;
  const against = compared.map((entry) => `lane:${entry.lane} with ${entry.baseline.slice(0, 12)}`);
  return {
    owed: false,
    why: `the scene comparison of ${against.join(' and of ')} found no scene that changed`,
  };
}

/** What a commit's tree still needs from people. */
export interface AcceptanceState {
  /** Declared acceptances that are owed and that nobody has recorded for the tree, by ID. */
  pending: string[];
  /** Declared acceptances nobody recorded and that the change does not owe. */
  notOwed: NotOwed[];
  /** Pending acceptances that a person recorded for other scenes than the comparison in force shows, with how they differ. */
  reopened: NotOwed[];
  /** Pending acceptances whose scene comparison was made again and could not be saved, with why: nobody can look at what it shows. */
  unsaved: NotOwed[];
}

/** What the gate that is judging a commit knows of its scene comparisons beyond what the files say. */
export interface SceneJudgement {
  /** The comparisons it made again, by lane: the ones in force, whatever the lane's file holds. */
  fresh?: ReadonlyMap<string, ScenesDocument> | undefined;
  /** The lanes whose comparison made again could not be saved, with why. */
  unsaved?: readonly { lane: string; why: string }[] | undefined;
}

type DeclaredAcceptance = NonNullable<NonNullable<Project['config']['gate']>['acceptance']>[number];

/** The declared entries an acceptance stands on: its evidence, and the lanes whose scenes decide it. */
function standsOn(project: Project, acceptance: DeclaredAcceptance): string[] {
  return [
    ...(acceptance.evidence ?? []),
    ...scenesLanes(project)
      .filter((lane) => lane.scenes.acceptance === acceptance.id)
      .map((lane) => `lane:${lane.id}`),
  ];
}

/** The paths changed since the commit of a ref; undefined when there is none, it is no ancestor, or they cannot be read. */
async function changedSince(head: Head, base: string | undefined): Promise<string[] | undefined> {
  if (base === undefined) return undefined;
  try {
    if (!(await isAncestor(head.repository, base, head.commit))) return undefined;
    return await changedPaths(head.repository, base, head.commit);
  } catch {
    return undefined;
  }
}

/**
 * Why a recorded acceptance of scene comparisons does not cover the
 * comparisons in force, or undefined when it does (or when no comparison was
 * made in this checkout, which says nothing against it).
 */
async function reopenedBecause(
  project: Project,
  id: string,
  recorded: Acceptance,
  scenes: readonly HeadScenes[]
): Promise<string | undefined> {
  for (const lane of scenesLanes(project).filter((entry) => entry.scenes.acceptance === id)) {
    const document = scenes.find((entry) => entry.lane === lane.id)?.document;
    if (document === undefined) continue;
    if (document.error !== undefined) {
      return `the scene comparison of lane:${lane.id} failed: ${document.error}`;
    }
    const why = scenesDifference(
      recorded.scenes?.find((entry) => entry.lane === lane.id),
      await reviewedScenes(lane.id, document)
    );
    if (why !== undefined) return `lane:${lane.id}: ${why}`;
  }
  return undefined;
}

/**
 * The scene comparisons in force, from the lanes' files, with the ones the
 * judging gate made again in their place.
 */
async function comparisonsInForce(
  project: Project,
  head: Head,
  fresh: SceneJudgement['fresh']
): Promise<HeadScenes[]> {
  const found = (await headScenes(project, head)).filter((entry) => !fresh?.has(entry.lane));
  const again = scenesLanes(project).flatMap((lane) => {
    const document = fresh?.get(lane.id);
    return document === undefined
      ? []
      : [
          {
            lane: lane.id,
            ...(lane.scenes.acceptance === undefined ? {} : { acceptance: lane.scenes.acceptance }),
            document,
          },
        ];
  });
  return [...found, ...again];
}

/** The scene comparisons the acceptances name, or none when no lane names one. */
async function sceneComparisons(project: Project, head: Head): Promise<HeadScenes[]> {
  return scenesLanes(project).some((lane) => lane.scenes.acceptance !== undefined)
    ? headScenes(project, head)
    : [];
}

/** The paths that changed since the verified commit and since the last deep pass; undefined where they cannot be told. */
export interface ChangedPaths {
  verified: readonly string[] | undefined;
  sinceDeep: readonly string[] | undefined;
}

/**
 * The declared entries a gate must run whatever paths they declare, because
 * an acceptance the commit may owe stands on them: a person can only accept
 * on what this gate produced. An acceptance already recorded for the tree
 * (and covering the scenes in force), one whose own `paths` no changed path
 * matches, and one that stands on a deep entry a landing gate leaves out, ask
 * for nothing. The `paths` of an acceptance that stands on a deep entry are
 * matched against the change since the last deep pass.
 *
 * @param project - The project
 * @param head - The commit
 * @param changed - The paths changed since the verified commit and since the last deep pass
 * @param deep - Whether the gate runs the deep entries
 * @returns By entry ID, the acceptance that stands on it
 */
export async function acceptanceNeeds(
  project: Project,
  head: Head,
  changed: ChangedPaths,
  deep: boolean
): Promise<Map<string, string>> {
  const needed = new Map<string, string>();
  const declared = project.config.gate?.acceptance ?? [];
  if (declared.length === 0) return needed;
  const recorded = new Map(Object.entries(await readAcceptances(head.repository, head.tree)));
  const deepIds = new Set(deepEntryIds(project));
  const left = deep ? new Set<string>() : deepIds;
  const scenes = await sceneComparisons(project, head);
  for (const entry of declared) {
    const kept = recorded.get(entry.id);
    if (
      kept !== undefined &&
      (await reopenedBecause(project, entry.id, kept, scenes)) === undefined
    ) {
      continue;
    }
    const stands = standsOn(project, entry);
    if (stands.some((id) => left.has(id))) continue;
    const { paths } = entry;
    const since = stands.some((id) => deepIds.has(id)) ? changed.sinceDeep : changed.verified;
    const owedByPaths =
      paths === undefined ||
      since === undefined ||
      since.some((path) => matchesAnyGlob(path, paths, { basename: true }));
    if (!owedByPaths) continue;
    for (const id of stands) if (!needed.has(id)) needed.set(id, entry.id);
  }
  return needed;
}

/**
 * The declared acceptances a commit still needs, and the ones its change
 * does not owe.
 *
 * @param project - The project
 * @param head - The commit
 * @param verified - The verified commit, or null when there is none; read from the ref when omitted
 * @param options - `deep` says the gate of the commit ran the deep entries; `deepRef` is the
 *   commit of the last deep pass (null: none), read from the ref when omitted
 */
export async function acceptanceState(
  project: Project,
  head: Head,
  verified?: string | null,
  options: { deep?: boolean; deepRef?: string | null } & SceneJudgement = {}
): Promise<AcceptanceState> {
  const declared = project.config.gate?.acceptance ?? [];
  const state: AcceptanceState = {
    pending: [],
    notOwed: [],
    reopened: [],
    unsaved: [],
  };
  if (declared.length === 0) return state;
  const recorded = new Map(Object.entries(await readAcceptances(head.repository, head.tree)));
  const base =
    verified === undefined
      ? await resolveRevision(head.repository, VERIFIED_REF, 'commit')
      : (verified ?? undefined);
  const deepRef =
    options.deepRef === undefined
      ? await resolveRevision(head.repository, DEEP_REF, 'commit')
      : (options.deepRef ?? undefined);
  // Read once, and only for an acceptance that has paths. A comparison that cannot be made excuses nothing.
  let sinceVerified: Promise<string[] | undefined> | undefined;
  let sinceDeep: Promise<string[] | undefined> | undefined;
  const verifiedChange = (): Promise<string[] | undefined> =>
    (sinceVerified ??= changedSince(head, base));
  const deepChange = (): Promise<string[] | undefined> =>
    (sinceDeep ??= changedSince(head, deepRef));
  const lanes = scenesLanes(project).filter((lane) => lane.scenes.acceptance !== undefined);
  const scenes = lanes.length === 0 ? [] : await comparisonsInForce(project, head, options.fresh);
  const deepIds = new Set(deepEntryIds(project));
  const left = new Set(options.deep === true ? [] : deepIds);
  for (const entry of declared) {
    const stands = standsOn(project, entry);
    const onDeep = stands.some((id) => deepIds.has(id));
    // A comparison that could not be saved cannot be looked at, whatever it shows.
    const lost = (options.unsaved ?? []).filter((item) =>
      lanes.some((lane) => lane.id === item.lane && lane.scenes.acceptance === entry.id)
    );
    if (lost.length > 0) {
      state.pending.push(entry.id);
      state.unsaved.push({
        id: entry.id,
        why: lost
          .map(
            (item) => `the scene comparison of lane:${item.lane} could not be saved (${item.why})`
          )
          .join('; '),
      });
      continue;
    }
    const kept = recorded.get(entry.id);
    const reopen =
      kept === undefined ? undefined : await reopenedBecause(project, entry.id, kept, scenes);
    if (kept !== undefined && reopen === undefined) continue;
    const owe = (): void => {
      state.pending.push(entry.id);
      if (reopen !== undefined) state.reopened.push({ id: entry.id, why: reopen });
    };
    const unseen = stands.filter((id) => left.has(id));
    if (unseen.length > 0) {
      state.notOwed.push({
        id: entry.id,
        why: `it stands on ${unseen.join(', ')}, which only a deep run runs ("fireforge gate --deep")`,
      });
      continue;
    }
    const decided = decidedByScenes(
      scenes,
      lanes.filter((lane) => lane.scenes.acceptance === entry.id).map((lane) => lane.id)
    );
    if (decided !== undefined) {
      if (decided.owed) owe();
      else state.notOwed.push({ id: entry.id, why: decided.why });
      continue;
    }
    if (entry.paths === undefined) {
      owe();
      continue;
    }
    // What the deep run is the first to show is judged against the last deep pass, the rest against the verified commit.
    const changed = await (onDeep ? deepChange() : verifiedChange());
    const { paths } = entry;
    if (
      changed === undefined ||
      changed.some((path) => matchesAnyGlob(path, paths, { basename: true }))
    ) {
      owe();
    } else {
      state.notOwed.push({
        id: entry.id,
        why: `no path changed since ${onDeep ? 'the last deep pass' : 'the verified commit'} matches its paths (${namedPaths(paths)})`,
      });
    }
  }
  return state;
}

/** The command that runs the named entries: a deep run when a landing gate leaves one of them out. */
function gateOf(project: Project, ids: readonly string[]): string {
  const deep = deepEntryIds(project);
  return `fireforge gate${ids.some((id) => deep.includes(id)) ? ' --deep' : ''}`;
}

/**
 * What a person accepts with an acceptance that scene comparisons decide: per
 * lane, the scenes that differed. Undefined for an acceptance no lane names.
 *
 * @throws `gate-scenes-missing` when the gate of the commit has not compared a lane's scenes in this checkout,
 *   `gate-scenes-failed` when a comparison it made failed
 */
async function acceptedScenes(
  project: Project,
  head: Head,
  id: string
): Promise<Acceptance['scenes']> {
  const lanes = scenesLanes(project).filter((lane) => lane.scenes.acceptance === id);
  if (lanes.length === 0) return undefined;
  const gate = gateOf(
    project,
    lanes.map((lane) => `lane:${lane.id}`)
  );
  const found = await headScenes(project, head);
  const missing = lanes.filter((lane) => !found.some((entry) => entry.lane === lane.id));
  if (missing.length > 0) {
    const named = missing.map((lane) => `lane:${lane.id}`).join(', ');
    throw new FireForgeError(
      'gate-scenes-missing',
      `"${id}" is decided by the scene comparison of ${named}, which the gate has not made for this commit in this checkout, so there is nothing to have looked at.`,
      {
        hint: `Run "${gate}" here first, look at the page it names (scenes.html in the lane's output directory), then accept.`,
      }
    );
  }
  const decided = found.filter((entry) => lanes.some((lane) => lane.id === entry.lane));
  const failed = decided.find((entry) => entry.document.error !== undefined);
  if (failed !== undefined) {
    throw new FireForgeError(
      'gate-scenes-failed',
      `"${id}" is decided by the scene comparison of lane:${failed.lane}, which failed for this commit (${failed.document.error ?? ''}), so there is nothing to have looked at.`,
      {
        hint: `Run "${gate}" here again: it compares the lane's kept captures once more. Then look at the page it names, and accept.`,
      }
    );
  }
  return Promise.all(decided.map(({ lane, document }) => reviewedScenes(lane, document)));
}

/** What `gate accept` recorded. */
export interface AcceptResult {
  id: string;
  commit: string;
  tree: string;
  acceptance: Acceptance;
  /** Acceptances the tree still needs. */
  pending: string[];
  /** The entries that were red in the run recorded for the commit, which no acceptance makes good. */
  failed: string[];
  /** Whether that run was a deep run: only another "gate --deep" then takes its pass to the deep ref. */
  deep: boolean;
}

/**
 * Records a person's decision for the checked-out commit's tree.
 *
 * @param project - The project
 * @param id - A declared acceptance
 * @param decision - The note, and who decides when not the repository's `user.name` or the login name
 * @throws `invalid-argument` for an undeclared ID, `gate-dirty-tree`,
 *   `gate-evidence-missing` (exit code 1) when a lane the acceptance stands
 *   on has no recorded pass for this tree in this checkout,
 *   `gate-scenes-missing` (exit code 1) when a scene comparison decides the
 *   acceptance and the gate of this commit has not made it in this checkout,
 *   `gate-scenes-failed` (exit code 1) when that comparison failed
 */
export async function acceptGate(
  project: Project,
  id: string,
  decision: { note: string; by?: string | undefined }
): Promise<AcceptResult> {
  const declared = project.config.gate?.acceptance ?? [];
  const entry = declared.find((candidate) => candidate.id === id);
  if (entry === undefined) {
    throw usageError(
      `The gate declares no acceptance "${id}"`,
      declared.length === 0
        ? 'fireforge.json declares none under "gate.acceptance".'
        : `Declared: ${declared.map((candidate) => candidate.id).join(', ')}.`
    );
  }
  const head = await cleanHead(project);
  const evidence = entry.evidence ?? [];
  if (evidence.length > 0) {
    const gate = gateOf(project, evidence);
    const result = await readResult(project, head.commit, head.tree);
    // The evidence is what a run of the gate as declared now produced, with the files it names as they are.
    if (result !== undefined && result.declaration !== (await inputsHash(project))) {
      throw new FireForgeError(
        'gate-evidence-missing',
        `The gate run recorded for this commit was made under another "gate" declaration, or with other contents of a control diff or console allow file it names, so it is no evidence for "${id}".`,
        { hint: `Run "${gate}" here again, look at what it produced, then accept.` }
      );
    }
    // A control that was carried did not run: there is nothing of it to have looked at. A lane
    // that stood on an earlier pass counts only with that pass's output brought here.
    const ran = (name: string): boolean => {
      const entry = result?.entries.find((candidate) => candidate.id === name);
      return (
        entry?.status === 'pass' &&
        entry.carried === undefined &&
        (entry.stood === undefined || entry.artifacts !== undefined)
      );
    };
    const missing = evidence.filter((name) => !ran(name));
    if (missing.length > 0) {
      const carried = missing.some(
        (name) => result?.entries.find((entry) => entry.id === name)?.carried !== undefined
      );
      throw new FireForgeError(
        'gate-evidence-missing',
        `"${id}" stands on ${missing.join(', ')}, which ${missing.length === 1 ? 'has' : 'have'} no recorded pass for this commit in this checkout.` +
          (carried
            ? ' A control that was carried did not run, so it left nothing to look at.'
            : ''),
        { hint: `Run "${gate}" here first, look at what it produced, then accept.` }
      );
    }
  }
  const scenes = await acceptedScenes(project, head, id);
  const acceptance = {
    by: decision.by ?? (await userName(head.repository)) ?? userInfo().username,
    at: new Date().toISOString(),
    note: decision.note,
    commit: head.commit,
    ...(scenes === undefined ? {} : { scenes }),
  };
  await recordAcceptance(head.repository, head.tree, id, acceptance);
  const ran = await readResult(project, head.commit, head.tree);
  const deep = ran?.deep === true;
  return {
    id,
    commit: head.commit,
    tree: head.tree,
    acceptance,
    pending: (await acceptanceState(project, head, undefined, { deep })).pending,
    failed: (ran?.entries ?? [])
      .filter((entry) => entry.status === 'fail' && entry.blocked === undefined)
      .map((entry) => entry.id),
    deep,
  };
}
