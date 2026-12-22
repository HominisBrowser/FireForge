// SPDX-License-Identifier: EUPL-1.2
/**
 * The deep run: the entries a project marks `deep` are left out of a landing
 * gate and run by `fireforge gate --deep`. A gate that ran them and ended
 * verified moves `refs/fireforge/deep` to the commit, beside the verified
 * ref and under the same rules.
 *
 * `gate.deep` says when a deep run is owed: a path it names changed since
 * the last deep pass, or a path a deep lane or stress run is about (one its
 * `paths` match, or a test file its `files` select), HEAD is more commits ahead of it than allowed, the
 * pass is older than allowed, or the pinned Firefox or the FireForge the
 * project pins changed since. With `gate.deep` declared a deep run is also
 * owed while none has passed, or while the last pass is not an ancestor of
 * HEAD. Without `gate.deep` none is ever owed.
 *
 * Being owed runs nothing by itself: `gate status` reports it, and a release
 * asks for it. When the last deep pass was made is kept for the repository,
 * as a JSON blob the ref `refs/fireforge/deep-state` points at, which every
 * worktree reads and only a new pass writes (`recordDeepPass`).
 */
import { posix as posixPath } from 'node:path';

import { readBlobs, writeBlobs } from '../git/objects.js';
import { updateRefs } from '../git/refs.js';
import { isAncestor, resolveRevision } from '../git/repo.js';
import { git } from '../git/run.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { matchesAnyGlob, matchesGlob } from '../kernel/glob.js';
import { parseJson, stringifyJson } from '../kernel/json.js';
import { warn } from '../kernel/log.js';
import { type Infer, s } from '../kernel/schema.js';
import type { Project } from '../project/project.js';
import { isGlob, normalizeRequest } from '../test/plan.js';
import { declaredEntries, deepEntryIds } from './gateEntries.js';
import type { Head } from './gateHead.js';
import { engineFiles } from './gateLanes.js';
import { rangeChange } from './gateRange.js';
import { DEEP_REF } from './record.js';

const STATE_REF = 'refs/fireforge/deep-state';
const STATE_VERSION = 1;
const DAY_MS = 24 * 60 * 60 * 1000;

const stateSchema = s.object(
  {
    version: s.int(),
    /** The last deep pass: the commit the deep ref was moved to, and when. */
    passed: s.object({ commit: s.string({ min: 1 }), at: s.string() }).optional(),
  },
  { unknownKeys: 'keep' }
);
type DeepState = Infer<typeof stateSchema>;

/** Why a deep run is owed. */
export type DeepReason =
  'never-run' | 'diverged' | 'paths' | 'entry' | 'commits' | 'days' | 'pin' | 'fireforge';

/** Where the deep run of a repository stands for a commit. */
export interface DeepStatus {
  /** Whether `gate.deep` is declared: without it no deep run is ever owed. */
  scheduled: boolean;
  /** The declared deep entries, by ID. */
  entries: string[];
  /** The commit of the last deep pass. */
  commit: string | null;
  /** Commits on HEAD since it; null when there is none or HEAD does not descend from it. */
  ahead: number | null;
  /** When the last deep pass was made (ISO); the commit's own date when no record says. */
  passedAt: string | null;
  /** How old the last deep pass is, in days. */
  ageDays: number | null;
  owed: boolean;
  /** Why it is owed; empty when it is not. */
  reasons: { reason: DeepReason; detail: string }[];
  /** Why where the deep run stands could not be read; every other field is then unknown. */
  error?: string;
}

/** The error for a deep-state record that exists and cannot be read. */
function unreadableState(why: string, cause?: unknown): FireForgeError {
  return new FireForgeError(
    'gate-deep-state-unreadable',
    `The record of the deep run (${STATE_REF}) cannot be read: ${why}.`,
    {
      exitCode: ExitCode.GIT_ERROR,
      hint: `The next deep pass replaces it. Until then "git update-ref -d ${STATE_REF}" removes it, and the last deep pass counts as old as its commit.`,
      ...(cause === undefined ? {} : { cause }),
    }
  );
}

/**
 * The kept time. An absent ref is no record; a ref whose blob is missing,
 * malformed, of another version or holds a time that is not a date is an
 * error.
 */
async function readState(repository: string): Promise<DeepState> {
  const blob = await resolveRevision(repository, STATE_REF);
  if (blob === undefined) return { version: STATE_VERSION };
  let state: DeepState;
  try {
    const content = (await readBlobs(repository, [blob])).get(blob);
    if (content === undefined) throw new Error(`the blob ${blob.slice(0, 12)} is missing`);
    state = stateSchema.parse(parseJson(content.toString('utf8'), { source: STATE_REF }), {
      source: STATE_REF,
    });
  } catch (error: unknown) {
    throw unreadableState(toError(error).message.split('\n')[0] ?? 'malformed', error);
  }
  if (state.version !== STATE_VERSION) {
    throw unreadableState(`it is of version ${state.version}, not ${STATE_VERSION}`);
  }
  const at = state.passed?.at;
  if (at !== undefined && Number.isNaN(Date.parse(at))) {
    throw unreadableState(`passed.at is "${at}", which is not a date`);
  }
  return state;
}

const days = (value: number): string => `${Number(value.toFixed(1))} day(s)`;

/** Whether a lane's declared test file, directory, manifest or glob selects an engine file. */
function selectsTest(declared: string, path: string): boolean {
  let request: string;
  try {
    request = normalizeRequest(declared);
  } catch {
    return false;
  }
  if (isGlob(request)) return matchesGlob(path, request);
  // A manifest selects the tests beside it.
  const base = /\.(?:toml|ini)$/.test(request) ? posixPath.dirname(request) : request;
  return base === '.' || path === base || path.startsWith(`${base}/`);
}

/**
 * The first deep lane or stress run a change is about, and the path: one
 * its `paths` match, or an engine file the checkout holds that its `files`
 * select (none in a patch-mode project, whose tests are not its files).
 */
async function changedEntry(
  project: Project,
  head: Head,
  changed: readonly string[]
): Promise<{ id: string; path: string } | undefined> {
  const entries = declaredEntries(project).filter(
    (entry) => entry.deep && (entry.paths !== undefined || entry.tests !== undefined)
  );
  if (entries.length === 0) return undefined;
  const engine = await engineFiles(project, head, changed);
  for (const { id, paths = [], tests = [] } of entries) {
    const path =
      changed.find((candidate) => matchesAnyGlob(candidate, paths, { basename: true })) ??
      engine.find((candidate) => tests.some((test) => selectsTest(test, candidate)));
    if (path !== undefined) return { id, path };
  }
  return undefined;
}

/** Why a deep run is owed for `head`, by what `gate.deep` declares. */
async function owedReasons(
  project: Project,
  head: Head,
  last: Pick<LastPass, 'commit' | 'descends' | 'ahead' | 'ageDays'>
): Promise<DeepStatus['reasons']> {
  const config = project.config.gate?.deep;
  if (config === undefined) return [];
  const reasons: DeepStatus['reasons'] = [];
  if (last.commit === undefined) {
    reasons.push({ reason: 'never-run', detail: 'no deep run has passed yet' });
  } else if (!last.descends) {
    reasons.push({
      reason: 'diverged',
      detail: `the last deep pass (${last.commit.slice(0, 12)}) is not an ancestor of HEAD`,
    });
  } else if (last.commit !== head.commit) {
    const change = await rangeChange(
      head.repository,
      project.paths.config,
      last.commit,
      head.commit
    );
    const { paths } = config;
    const matching =
      paths === undefined
        ? []
        : change.paths.filter((path) => matchesAnyGlob(path, paths, { basename: true }));
    const [first] = matching;
    if (first !== undefined) {
      reasons.push({
        reason: 'paths',
        detail:
          `${first}${matching.length > 1 ? ` and ${matching.length - 1} more path(s)` : ''} ` +
          'changed since the last deep pass',
      });
    }
    const entry = await changedEntry(project, head, change.paths);
    if (entry !== undefined) {
      reasons.push({
        reason: 'entry',
        detail: `${entry.path}, which ${entry.id} is about, changed since the last deep pass`,
      });
    }
    if (config.commits !== undefined && (last.ahead ?? 0) > config.commits) {
      reasons.push({
        reason: 'commits',
        detail: `HEAD is ${last.ahead ?? 0} commit(s) ahead of the last deep pass, more than ${config.commits}`,
      });
    }
    if (change.pin) {
      reasons.push({
        reason: 'pin',
        detail: 'the pinned Firefox changed since the last deep pass',
      });
    }
    if (change.tool !== undefined) {
      reasons.push({
        reason: 'fireforge',
        detail: `the FireForge the project pins changed since the last deep pass (${change.tool})`,
      });
    }
  }
  if (last.ageDays !== null && config.days !== undefined && last.ageDays > config.days) {
    reasons.push({
      reason: 'days',
      detail: `the last deep pass is ${days(last.ageDays)} old, more than ${config.days}`,
    });
  }
  return reasons;
}

/** The last deep pass as it stands for a commit. */
interface LastPass {
  commit: string | undefined;
  /** Whether HEAD descends from it. */
  descends: boolean;
  ahead: number | null;
  passedAt: string | null;
  ageDays: number | null;
}

async function lastPass(head: Head, state: DeepState, now: number): Promise<LastPass> {
  const { repository } = head;
  const commit = await resolveRevision(repository, DEEP_REF, 'commit');
  if (commit === undefined) {
    return { commit, descends: false, ahead: null, passedAt: null, ageDays: null };
  }
  const descends = await isAncestor(repository, commit, head.commit);
  const count = descends
    ? await git(['rev-list', '--count', `${commit}..${head.commit}`], { cwd: repository })
    : undefined;
  // Without a record of the pass, the commit's own date is the oldest it can be.
  const passedAt =
    state.passed?.commit === commit
      ? state.passed.at
      : (await git(['show', '-s', '--format=%cI', commit], { cwd: repository })).trim();
  const passedMs = Date.parse(passedAt);
  return {
    commit,
    descends,
    ahead: count === undefined ? null : Number(count.trim()),
    passedAt,
    ageDays: Number.isNaN(passedMs) ? null : Math.max(0, (now - passedMs) / DAY_MS),
  };
}

/**
 * Where the deep run stands for a commit: the last deep pass, how far HEAD
 * is from it, and whether one is owed.
 *
 * @param project - The project
 * @param head - The commit
 * @throws What git throws when the refs cannot be read
 */
export async function deepStatus(project: Project, head: Head): Promise<DeepStatus> {
  const last = await lastPass(head, await readState(head.repository), Date.now());
  const reasons = await owedReasons(project, head, last);
  return {
    scheduled: project.config.gate?.deep !== undefined,
    entries: deepEntryIds(project),
    commit: last.commit ?? null,
    ahead: last.ahead,
    passedAt: last.passedAt,
    ageDays: last.ageDays,
    owed: reasons.length > 0,
    reasons,
  };
}

/** How often a deep pass is written again after another writer changed the state record under it. */
const WRITE_ATTEMPTS = 5;

/**
 * Moves the deep ref to a commit whose gate ran the deep entries and ended
 * verified, by compare-and-swap against the value it had when the gate
 * started, and keeps when. The deep ref and the record of the time move in
 * one ref transaction, so a pass that lost the race leaves the record of the
 * pass that won. A ref another gate moved meanwhile is left where that gate
 * put it. The record is replaced whatever it holds: a new pass is how an
 * unreadable one is repaired.
 *
 * @param head - The commit
 * @param before - What the deep ref held when the gate started
 * @returns Whether the ref is at the commit now
 * @throws What git throws when the record or the refs cannot be written
 */
export async function recordDeepPass(head: Head, before: string | undefined): Promise<boolean> {
  const { repository, commit } = head;
  const state = {
    version: STATE_VERSION,
    passed: { commit, at: new Date().toISOString() },
  };
  const [blob] = await writeBlobs(repository, [Buffer.from(stringifyJson(state))]);
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt += 1) {
    const kept = await resolveRevision(repository, STATE_REF);
    const ref =
      blob === undefined || blob === kept
        ? []
        : [{ ref: STATE_REF, value: blob, expect: kept ?? null }];
    if (
      await updateRefs(repository, [
        { ref: DEEP_REF, value: commit, expect: before ?? null },
        ...ref,
      ])
    ) {
      return true;
    }
    if ((await resolveRevision(repository, DEEP_REF)) !== before) break;
  }
  warn(`${DEEP_REF} moved while the gate ran; it was left where the other gate put it.`);
  return false;
}
