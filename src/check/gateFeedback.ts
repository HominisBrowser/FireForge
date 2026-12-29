// SPDX-License-Identifier: EUPL-1.2
/**
 * Feedback `--lane` gate runs and lane-name resolution (`control:owed` and
 * `kind:id` globs). Runs a subset of declared entries on the working tree
 * without recording a gate result or moving `refs/fireforge/verified`, while
 * sharing passing control proofs and lane/stress passes when the checkout
 * stayed clean and unmoved, and was so as each of these entries ended. A
 * lane that was red there is recorded as it ends, so a run that is stopped
 * after its first red leaves it for the next gate.
 */
import { usageError } from '../cli/command.js';
import { toError } from '../kernel/errors.js';
import { matchesGlob } from '../kernel/glob.js';
import { info, verbose, warn } from '../kernel/log.js';
import { withWorkspace } from '../mode/workspace.js';
import type { Project } from '../project/project.js';
import type { GreenRun } from '../test/control.js';
import { type ControlRun, shareControlRuns } from '../test/controlRecord.js';
import { clearDeadCopies } from '../test/testCopy.js';
import { owedControls } from './controls.js';
import { earlierGreens } from './gateBaselines.js';
import { preflightEntries } from './gateCarry.js';
import { type Declared, declaredEntries, judgedBeforeWait } from './gateEntries.js';
import { cleanHead, type Head, requireConsumed, requireUnmoved } from './gateHead.js';
import { openPassRecorder, recordFeedbackPasses, redsSince } from './gatePasses.js';
import { buildAndRun, lowDisk } from './gateRun.js';
import { scenesLanes, validateAgainstBaseline } from './gateScenes.js';
import { waitForHostCapacity } from './hostBackpressure.js';
import { slowHost } from './hostSpeed.js';
import type { OwedControl } from './proofs.js';
import {
  type GateEntry,
  isControl,
  isRecorded,
  openFeedbackRecord,
  type RunRecorder,
  withFeedbackDir,
} from './record.js';

/** The controls owed a run, read against the tree when the checkout is clean. */
export async function owedFor(project: Project): Promise<OwedControl[]> {
  try {
    const head = await cleanHead(project).catch(() => undefined);
    return await owedControls(project, head);
  } catch (error: unknown) {
    verbose(`The control record was not read: ${toError(error).message}`);
    return [];
  }
}

/** Shares proofs only for controls whose final gate entry passed. */
export async function sharePassingControlRuns(
  project: Project,
  proofs: readonly ControlRun[],
  entries: readonly GateEntry[]
): Promise<void> {
  const passed = new Set(
    entries
      .filter((entry) => entry.status === 'pass' && isControl(entry.id))
      .map((entry) => entry.id.slice('control:'.length))
  );
  await shareControlRuns(
    project,
    proofs.filter((proof) => proof.id === undefined || passed.has(proof.id))
  );
}

/** Refuses to start work on a volume with too little free space, or on a host that runs short processes slowly. */
export async function requireDisk(project: Project): Promise<void> {
  const low = await lowDisk(project);
  if (low !== undefined) throw low;
  const slow = await slowHost(project.host);
  if (slow !== undefined) throw slow;
}

/** What `--lane` values name: `control:owed` stands for every owed control, a glob over `kind:id` for those it matches, anything else for itself. */
async function resolveLaneNames(
  project: Project,
  declared: readonly Declared[],
  names: readonly string[]
): Promise<{ ids: string[]; hadOwed: boolean }> {
  const ids: string[] = [];
  let hadOwed = false;
  let owedIds: string[] | undefined;
  for (const name of names) {
    if (name === 'control:owed' && !declared.some((entry) => entry.id === 'control:owed')) {
      hadOwed = true;
      owedIds ??= (
        await owedControls(project, await cleanHead(project).catch(() => undefined))
      ).map(({ id }) => `control:${id}`);
      ids.push(...owedIds);
      continue;
    }
    const matched = declared.map((entry) => entry.id).filter((id) => matchesGlob(id, name));
    ids.push(...(matched.length === 0 ? [name] : matched));
  }
  return { ids, hadOwed };
}

/**
 * The declared entries whose `kind:id` or bare ID is among `names`, in the order the gate runs them.
 *
 * @throws `invalid-argument` for a name the gate does not declare
 */
function selectEntries(all: readonly Declared[], names: readonly string[]): Declared[] {
  const selects = ({ id }: Declared, name: string): boolean =>
    id === name || id.endsWith(`:${name}`);
  for (const name of names) {
    if (!all.some((entry) => selects(entry, name))) {
      throw usageError(
        `The gate declares no "${name}"`,
        all.length === 0
          ? 'fireforge.json declares no lanes, stress runs, controls or runs under "gate".'
          : `Declared: ${all.map((entry) => entry.id).join(', ')}.`
      );
    }
  }
  return all.filter((entry) => names.some((name) => selects(entry, name)));
}

/** Options for a feedback `--lane` run. */
export interface FeedbackOptions {
  only: readonly string[];
  workspace?: string | undefined;
  waitMs?: number | undefined;
  waitWorkers?: boolean | undefined;
  against?: string | undefined;
}

/** Result of a feedback `--lane` run (matches `GateReport` shape). */
export interface FeedbackReport {
  outcome: 'feedback';
  basis: 'feedback';
  pass: boolean;
  entries: GateEntry[];
  pending: string[];
  notOwed: [];
  artifacts?: string;
  durationMs: number;
  owed: OwedControl[];
  notRun: [];
  deep: { ran: false };
}

/**
 * What the lanes of the last full gate of the clean commit `head` passed in
 * this checkout, for the controls among `entries`; none from a lane that was
 * red since.
 */
async function lanesBefore(
  project: Project,
  head: Head,
  declared: readonly Declared[],
  entries: readonly Declared[]
): Promise<GreenRun[]> {
  if (!entries.some(({ id }) => isControl(id))) return [];
  const reds = await redsSince(head, declared, { deep: true });
  const lanes = declared.filter(({ id }) => !reds.has(id)).map(({ id }) => id);
  return earlierGreens(project, head.commit, lanes);
}

/**
 * Wraps the record of a feedback run of the clean commit `head` so that a
 * lane or stress run that is red on it is recorded as it ends, and `astray`
 * gets those that ended while the checkout was not at it, or could not be
 * asked: what they came to says nothing about the commit. The run goes on,
 * since a feedback run may judge a changed tree. A control's record asks the
 * same of the checkout itself.
 */
function atCommit(
  project: Project,
  head: Head,
  opened: RunRecorder,
  run: { dir: string; astray: Set<string> }
): RunRecorder {
  const reds = openPassRecorder(project, head, declaredEntries(project), run.dir);
  return {
    ...opened,
    complete: async (entry) => {
      if (isRecorded(entry)) {
        const now = await cleanHead(project).catch(() => undefined);
        if (now?.commit !== head.commit) run.astray.add(entry.id);
        else if (entry.status === 'fail') await reds.record(entry);
      }
      await opened.complete(entry);
    },
  };
}

/**
 * Shares the control proofs and the lane passes of a feedback run of the
 * clean commit `head`, when the checkout is still at it, but for the passes
 * of the entries `astray` names. Says what it withholds.
 */
async function shareFeedback(
  project: Project,
  head: Head,
  proofs: readonly ControlRun[],
  results: readonly GateEntry[],
  run: { dir: string; astray: ReadonlySet<string> }
): Promise<void> {
  const passed = results.filter((entry) => entry.status === 'pass' && isRecorded(entry));
  try {
    await requireUnmoved(project, head.commit);
  } catch (error: unknown) {
    if (proofs.length > 0 || passed.length > 0) {
      warn(`${toError(error).message} No proof or pass of this feedback run was shared.`);
    }
    return;
  }
  const short = head.commit.slice(0, 12);
  const withheld = passed.filter((entry) => run.astray.has(entry.id));
  if (withheld.length > 0) {
    warn(
      `The checkout was not found at ${short} when ${withheld.map(({ id }) => id).join(', ')} ended, so ${withheld.length === 1 ? 'its pass was' : 'their passes were'} not shared.`
    );
  }
  await sharePassingControlRuns(project, proofs, results);
  const { stored, lost } = await recordFeedbackPasses(
    project,
    head,
    declaredEntries(project),
    results.filter((entry) => !run.astray.has(entry.id)),
    run.dir
  );
  if (stored > 0) {
    info(`Shared ${stored} passing feedback pass(es) at ${short} for landing gate reuse.`);
  }
  if (lost > 0) {
    info(`${lost} passing feedback pass(es) could not be stored; a landing gate runs them again.`);
  }
}

/** Runs a `--lane` feedback subset, sharing passing control proofs and lane passes when clean and unmoved. */
export async function runFeedbackGate(
  project: Project,
  declared: readonly Declared[],
  options: FeedbackOptions
): Promise<FeedbackReport> {
  // Wait for host capacity BEFORE resolving `control:owed` or reading HEAD so a branch switch during wait never runs stale selections.
  await waitForHostCapacity(project, { waitMs: options.waitMs, label: 'feedback gate' });
  const { ids, hadOwed } = await resolveLaneNames(project, declared, options.only);
  if (ids.length === 0 && hadOwed) {
    info('No declared controls are owed a run.');
    return {
      outcome: 'feedback',
      basis: 'feedback',
      pass: true,
      entries: [],
      pending: [],
      notOwed: [],
      durationMs: 0,
      owed: [],
      notRun: [],
      deep: { ran: false },
    };
  }
  const entries = selectEntries(declared, ids);
  if (options.against !== undefined) {
    const sceneLaneIds = scenesLanes(project)
      .filter((lane) => entries.some((entry) => entry.id === `lane:${lane.id}`))
      .map((lane) => lane.id);
    if (sceneLaneIds.length === 0) {
      throw usageError(
        '--against requires at least one selected lane that declares scenes.',
        'Pass a scene-capturing lane with --lane <id> --against <commit|dir>.'
      );
    }
    await validateAgainstBaseline(project, sceneLaneIds, options.against);
  }
  const startedAt = Date.now();
  await preflightEntries(judgedBeforeWait(project, entries));
  await requireDisk(project);
  await clearDeadCopies(project.host);
  const before = await cleanHead(project).catch(() => undefined);
  const run = async (dir: string): Promise<{ dir: string; results: GateEntry[] }> => {
    const order = ['build', ...entries.map((entry) => entry.id)];
    const recorder = await openFeedbackRecord(project, dir, order);
    const proofs: ControlRun[] = [];
    const astray = new Set<string>();
    let againstHead: Head | undefined;
    const results = await withWorkspace(
      project,
      { command: 'gate', waitMs: options.waitMs, workspace: options.workspace },
      async (workspace, release) => {
        const kept =
          before !== undefined &&
          (await requireUnmoved(project, before.commit)
            .then(() => requireConsumed(workspace, before.commit))
            .then(
              () => true,
              () => false
            ));
        againstHead = kept ? before : undefined;
        return buildAndRun(
          project,
          entries,
          {
            workspace,
            waitMs: options.waitMs,
            waitWorkers: options.waitWorkers,
            source: 'feedback',
            head:
              againstHead === undefined
                ? undefined
                : { commit: againstHead.commit, tree: againstHead.tree },
            recorder:
              againstHead === undefined
                ? recorder
                : atCommit(project, againstHead, recorder, { dir, astray }),
            proofs,
            against: options.against,
            earlier:
              againstHead === undefined
                ? []
                : await lanesBefore(project, againstHead, declared, entries),
            release,
          },
          dir
        );
      }
    ).finally(() => recorder.close());
    if (againstHead !== undefined) {
      await shareFeedback(project, againstHead, proofs, results, { dir, astray });
    }
    return { dir, results };
  };
  const { dir, results } = await withFeedbackDir(project, options.waitMs, run);
  return {
    outcome: 'feedback',
    basis: 'feedback',
    pass: results.every((entry) => entry.status === 'pass'),
    entries: results,
    pending: [],
    notOwed: [],
    artifacts: dir,
    durationMs: Date.now() - startedAt,
    owed: await owedFor(project),
    notRun: [],
    deep: { ran: false },
  };
}
