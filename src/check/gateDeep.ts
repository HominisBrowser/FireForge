// SPDX-License-Identifier: EUPL-1.2
/**
 * The deep run: the entries a project marks `deep` and the negative controls
 * are left out of a landing gate and run by `fireforge gate --deep`. A gate
 * that ran them and ended verified moves `refs/fireforge/deep` to the
 * commit, beside the verified ref and under the same rules.
 *
 * `gate.deep` says when a deep run is owed: a path it names changed since
 * the last deep pass, or a path a deep lane or stress run is about (one its
 * `paths` match, or a test file its `files` select), HEAD is more commits ahead of it than allowed, the
 * pass is older than allowed, or the pinned Firefox or the FireForge the
 * project pins changed since. With `gate.deep` declared a deep run is also
 * owed while none has passed, while the last pass is not an ancestor of
 * HEAD, and while a red deep run of HEAD's history is the last one or a deep
 * lane was red there and has not passed since. Without `gate.deep` none is
 * ever owed.
 *
 * Being owed runs nothing by itself: `gate status` reports it, and a release
 * asks for it. When the last deep pass was made, and what a deep run since
 * was red on, is kept for the repository, as a JSON blob the ref
 * `refs/fireforge/deep-state` points at, which every worktree reads and only
 * a deep run writes ({@link recordDeepPass}, {@link recordDeepFailure}), and
 * the import of what another machine recorded ({@link mergeDeepReds}).
 */
import { posix as posixPath } from 'node:path';

import { readBlobs, writeBlobs } from '../git/objects.js';
import { updateRef, updateRefs } from '../git/refs.js';
import { countAhead, isAncestor, resolveRevision } from '../git/repo.js';
import { git } from '../git/run.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { matchesAnyGlob, matchesGlob } from '../kernel/glob.js';
import { parseJson, stringifyJson } from '../kernel/json.js';
import { warn } from '../kernel/log.js';
import { type Infer, s } from '../kernel/schema.js';
import { mapLimit } from '../kernel/time.js';
import type { Project } from '../project/project.js';
import { isGlob, normalizeRequest } from '../test/plan.js';
import { type Declared, declaredEntries, deepEntryIds } from './gateEntries.js';
import type { Head } from './gateHead.js';
import { engineFiles, type RedSince } from './gateLanes.js';
import { isRecorded, KEPT_REDS, redsSince } from './gatePasses.js';
import { rangeChange } from './gateRange.js';
import { DEEP_REF } from './record.js';

const STATE_REF = 'refs/fireforge/deep-state';
const STATE_VERSION = 1;
/** Reds judged at once. */
const AT_ONCE = 16;
const DAY_MS = 24 * 60 * 60 * 1000;

/** What the record holds. */
export const deepStateSchema = s.object(
  {
    version: s.int(),
    /** The last deep pass: the commit the deep ref was moved to, and when. */
    passed: s.object({ commit: s.string({ min: 1 }), at: s.string() }).optional(),
    /** The deep runs that were red, oldest first, each until a deep pass of a commit that holds its commit. */
    failed: s
      .array(
        s.object({
          commit: s.string({ min: 1 }),
          at: s.string(),
          entries: s.array(s.string()),
          /** The lanes and stress runs among them whose red `refs/fireforge/reds` did not take. */
          unrecorded: s.array(s.string()).optional(),
        })
      )
      .optional(),
  },
  { unknownKeys: 'keep' }
);
type DeepState = Infer<typeof deepStateSchema>;
type DeepRed = NonNullable<DeepState['failed']>[number];

/** Why a deep run is owed. */
export type DeepReason =
  | 'failed'
  | 'never-run'
  | 'diverged'
  | 'paths'
  | 'entry'
  | 'commits'
  | 'days'
  | 'pin'
  | 'fireforge';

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
  /** Why where the deep run stands could not be read: one is owed then, and every other field is unknown. */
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
 *
 * @param repository - The repository's directory
 * @throws `gate-deep-state-unreadable`
 */
export async function readDeepState(repository: string): Promise<DeepState> {
  const blob = await resolveRevision(repository, STATE_REF);
  if (blob === undefined) return { version: STATE_VERSION };
  let state: DeepState;
  try {
    const content = (await readBlobs(repository, [blob])).get(blob);
    if (content === undefined) throw new Error(`the blob ${blob.slice(0, 12)} is missing`);
    state = deepStateSchema.parse(parseJson(content.toString('utf8'), { source: STATE_REF }), {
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
  last: Pick<LastPass, 'commit' | 'descends' | 'ahead' | 'ageDays'>,
  state: DeepState
): Promise<DeepStatus['reasons']> {
  const config = project.config.gate?.deep;
  if (config === undefined) return [];
  const reasons: DeepStatus['reasons'] = [];
  const red = await redSincePass(head, state);
  if (red !== undefined) reasons.push({ reason: 'failed', detail: red });
  else {
    const deep = declaredEntries(project).filter((entry) => entry.deep);
    for (const [id, { why }] of await redsSince(head, deep, { deep: true })) {
      reasons.push({ reason: 'failed', detail: `${id}: ${why}` });
    }
  }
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
    if (last.ageDays !== null && config.days !== undefined && last.ageDays > config.days) {
      reasons.push({
        reason: 'days',
        detail: `the last deep pass is ${days(last.ageDays)} old, more than ${config.days}`,
      });
    }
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
  // Without a record of the pass, the commit's own date is the oldest it can be.
  const passedAt =
    state.passed?.commit === commit
      ? state.passed.at
      : (await git(['show', '-s', '--format=%cI', commit], { cwd: repository })).trim();
  const passedMs = Date.parse(passedAt);
  return {
    commit,
    descends,
    ahead: descends ? await countAhead(repository, commit, head.commit) : null,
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
  const state = await readDeepState(head.repository);
  const last = await lastPass(head, state, Date.now());
  const reasons = await owedReasons(project, head, last, state);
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

/** Entries of a red deep run its line names before it counts the rest. */
const NAMED_REDS = 5;

/**
 * The red deep runs no deep pass followed, newest first, of those of the
 * commit or of one in its history. A commit that is not in this repository
 * is in nobody's history.
 */
async function countedReds(
  { repository, commit }: Head,
  { failed = [] }: DeepState
): Promise<DeepRed[]> {
  const counts = await mapLimit(
    failed,
    AT_ONCE,
    async (red) =>
      (await resolveRevision(repository, red.commit, 'commit')) !== undefined &&
      (await isAncestor(repository, red.commit, commit))
  );
  return failed.filter((_, index) => counts[index]).reverse();
}

/** The last of {@link countedReds}, as a sentence part, unless it was made before `since`. */
async function redSincePass(head: Head, state: DeepState, since = ''): Promise<string | undefined> {
  const [red] = await countedReds(head, state);
  if (red === undefined || red.at < since) return undefined;
  const rest = red.entries.length - NAMED_REDS;
  return (
    `the last deep run, of ${red.commit.slice(0, 12)}, was red: ` +
    red.entries.slice(0, NAMED_REDS).join(', ') +
    (rest > 0 ? ` and ${rest} more` : '')
  );
}

/**
 * The entries a red deep run named that no deep pass followed, by ID, each
 * with when it was last red: a deep run takes no pass from before that. The
 * lanes and stress runs among them are left to {@link redsSince}, which
 * knows every pass of theirs, but for those whose red is recorded nowhere
 * else. While the record cannot be read, every entry counts as red when the
 * gate was asked.
 *
 * @param head - The commit the deep run judges
 * @param declared - The declared entries
 * @param askedAt - When the gate was asked (ISO)
 */
export async function deepRedsSince(
  head: Head,
  declared: readonly Pick<Declared, 'id'>[],
  askedAt: string
): Promise<Map<string, RedSince>> {
  try {
    const found = new Map<string, RedSince>();
    for (const red of await countedReds(head, await readDeepState(head.repository))) {
      const why = `a deep run was red on it at ${red.commit.slice(0, 12)}`;
      const { entries, unrecorded = [] } = red;
      for (const id of [...entries.filter((entry) => !isRecorded({ id: entry })), ...unrecorded]) {
        if (!found.has(id)) found.set(id, { why, here: red.at });
      }
    }
    return found;
  } catch (error: unknown) {
    warn(
      `The red deep runs were not read, so this gate takes nothing from an earlier run: ${toError(error).message}`
    );
    const unread = { why: 'whether a deep run was red on it cannot be read', here: askedAt };
    return new Map(declared.map(({ id }) => [id, unread]));
  }
}

/**
 * What the last deep run in the commit's history was red on, or undefined
 * when a deep pass followed it or none was red.
 *
 * @param head - The commit
 * @param since - Leaves out a deep run that was red before this time (ISO)
 * @throws `gate-deep-state-unreadable` when the record of the deep run cannot be read
 */
export async function redDeepRun(head: Head, since?: string): Promise<string | undefined> {
  return redSincePass(head, await readDeepState(head.repository), since);
}

/** How often the state record is written again after another writer changed it. */
const WRITE_ATTEMPTS = 5;

/** The state record as it can be read; one that cannot is replaced by the next write. */
const stateOrNone = (repository: string): Promise<DeepState> =>
  readDeepState(repository).catch(() => ({ version: STATE_VERSION }));

/** Writes the reds of the record anew, from the record as `read` gives it; false when other writers were faster each time. */
async function changeReds(
  repository: string,
  read: (repository: string) => Promise<DeepState>,
  change: (state: DeepState) => Promise<DeepRed[]>
): Promise<boolean> {
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt += 1) {
    const expect = (await resolveRevision(repository, STATE_REF)) ?? null;
    const state = await read(repository);
    const failed = (await change(state)).slice(-KEPT_REDS);
    if (expect === null && failed.length === 0) return true;
    const [blob] = await writeBlobs(repository, [Buffer.from(stringifyJson({ ...state, failed }))]);
    if (blob !== undefined && (await updateRef(repository, STATE_REF, blob, { expect }))) {
      return true;
    }
  }
  return false;
}

/**
 * The reds without those a later one of the same commit repeats. A run that
 * was red on something else says nothing about an entry it did not name: it
 * may not have come to run it.
 */
const withoutRepeats = (reds: readonly DeepRed[]): DeepRed[] =>
  reds.filter(
    (red, index) =>
      !reds
        .slice(index + 1)
        .some(
          (later) =>
            later.commit === red.commit && red.entries.every((id) => later.entries.includes(id))
        )
  );

/** The reds a deep pass does not answer: made after it, or of a commit it does not hold as far as this repository can tell. */
async function unanswered(
  repository: string,
  reds: readonly DeepRed[],
  pass: NonNullable<DeepState['passed']>
): Promise<DeepRed[]> {
  const answered = await mapLimit(
    reds,
    AT_ONCE,
    async (red) =>
      red.at < pass.at && (await isAncestor(repository, red.commit, pass.commit).catch(() => false))
  );
  return reds.filter((_, index) => answered[index] !== true);
}

/**
 * Adds the red deep runs another machine recorded to those of this
 * repository, but for the ones its own last deep pass answers.
 *
 * @param repository - The repository's directory
 * @param incoming - The record of the other machine
 * @returns Whether they are recorded now
 * @throws `gate-deep-state-unreadable`, which replaces no record that is here
 */
export async function mergeDeepReds(
  repository: string,
  { failed: incoming = [] }: DeepState
): Promise<boolean> {
  return changeReds(repository, readDeepState, async ({ passed, failed = [] }) => {
    const all = withoutRepeats(
      [...failed, ...incoming].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    );
    return passed === undefined ? all : unanswered(repository, all, passed);
  });
}

/**
 * Records that a deep run was red, until a deep pass follows it. Never
 * fails the gate: what could not be recorded is a warning.
 *
 * @param head - The commit the run judged
 * @param entries - The IDs of the entries that were red
 * @param unrecorded - Those of them whose red could not be recorded as that of a lane or stress run
 */
export async function recordDeepFailure(
  head: Head,
  entries: readonly string[],
  unrecorded: readonly string[] = []
): Promise<void> {
  const { repository, commit } = head;
  const red = {
    commit,
    at: new Date().toISOString(),
    entries: [...entries],
    ...(unrecorded.length === 0 ? {} : { unrecorded: [...unrecorded] }),
  };
  try {
    const recorded = await changeReds(repository, stateOrNone, ({ failed = [] }) =>
      Promise.resolve(withoutRepeats([...failed, red]))
    );
    if (recorded) return;
    warn(`That this deep run was red was not recorded: ${STATE_REF} did not move.`);
  } catch (error: unknown) {
    warn(`That this deep run was red was not recorded: ${toError(error).message}`);
  }
}

/**
 * Moves the deep ref to a commit whose gate ran the deep entries and ended
 * verified, by compare-and-swap against the value it had when the gate
 * started, and keeps when. The deep ref and the record of the time move in
 * one ref transaction, so a pass that lost the race leaves the record of the
 * pass that won. A ref another gate moved meanwhile is left where that gate
 * put it. The record is replaced whatever it holds: a new pass is how an
 * unreadable one is repaired.
 *
 * @param head - The repository and the commit
 * @param before - What the deep ref held when the gate started
 * @param at - When the run that passed ended (ISO); now by default
 * @returns Whether the ref is at the commit now
 * @throws What git throws when the record or the refs cannot be written
 */
export async function recordDeepPass(
  { repository, commit }: Pick<Head, 'repository' | 'commit'>,
  before: string | undefined,
  at = new Date().toISOString()
): Promise<boolean> {
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt += 1) {
    const kept = await resolveRevision(repository, STATE_REF);
    const { failed = [] } = await stateOrNone(repository);
    const passed = { commit, at };
    const state = {
      version: STATE_VERSION,
      passed,
      failed: await unanswered(repository, failed, passed),
    };
    const [blob] = await writeBlobs(repository, [Buffer.from(stringifyJson(state))]);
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
