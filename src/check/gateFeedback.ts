// SPDX-License-Identifier: EUPL-1.2
/**
 * Feedback `--lane` gate runs and lane-name resolution (`control:owed` and
 * `kind:id` globs). Runs a subset of declared entries on the working tree
 * without recording a gate result or moving `refs/fireforge/verified`, while
 * sharing passing control proofs and lane/stress passes when the checkout
 * stayed clean and unmoved.
 */
import { usageError } from '../cli/command.js';
import { toError } from '../kernel/errors.js';
import { matchesGlob } from '../kernel/glob.js';
import { info, verbose, warn } from '../kernel/log.js';
import { withWorkspace } from '../mode/workspace.js';
import type { Project } from '../project/project.js';
import { type ControlRun, shareControlRuns } from '../test/controlRecord.js';
import { type OwedControl, owedControls } from './controls.js';
import { preflightEntries } from './gateCarry.js';
import { type Declared, declaredEntries, judgedBeforeWait, selectEntries } from './gateEntries.js';
import { cleanHead, type Head, requireConsumed, requireUnmoved } from './gateHead.js';
import { recordFeedbackPasses } from './gatePasses.js';
import { buildAndRun, lowDisk } from './gateRun.js';
import { scenesLanes, validateAgainstBaseline } from './gateScenes.js';
import { waitForHostCapacity } from './hostBackpressure.js';
import { slowHost } from './hostSpeed.js';
import { type GateEntry, openFeedbackRecord, withFeedbackDir } from './record.js';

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
      .filter((entry) => entry.status === 'pass' && entry.id.startsWith('control:'))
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

/** What `--lane` values name: `control:owed` selects owed controls (landing-only unless `includeDeep`), a glob over `kind:id` stands for those it matches, anything else for itself. */
async function resolveLaneNames(
  project: Project,
  declared: readonly Declared[],
  names: readonly string[],
  includeDeep: boolean
): Promise<{ ids: string[]; hadOwed: boolean }> {
  const ids: string[] = [];
  let hadOwed = false;
  let owedIds: string[] | undefined;
  const deepControls = includeDeep
    ? undefined
    : new Set(
        declared.filter((entry) => entry.deep && entry.id.startsWith('control:')).map((e) => e.id)
      );
  for (const name of names) {
    if (name === 'control:owed' && !declared.some((entry) => entry.id === 'control:owed')) {
      hadOwed = true;
      if (owedIds === undefined) {
        const head = await cleanHead(project).catch(() => undefined);
        const allOwed = (await owedControls(project, head)).map((entry) => `control:${entry.id}`);
        if (deepControls !== undefined) {
          const skippedDeep = allOwed.filter((id) => deepControls.has(id));
          owedIds = allOwed.filter((id) => !deepControls.has(id));
          if (skippedDeep.length > 0) {
            info(
              `Skipping ${skippedDeep.length} deep owed control(s) (${skippedDeep.slice(0, 3).join(', ')}${skippedDeep.length > 3 ? `, +${skippedDeep.length - 3}` : ''}); pass --deep to include them.`
            );
          }
        } else {
          owedIds = allOwed;
        }
      }
      ids.push(...owedIds);
      continue;
    }
    const matched = declared.map((entry) => entry.id).filter((id) => matchesGlob(id, name));
    ids.push(...(matched.length === 0 ? [name] : matched));
  }
  return { ids, hadOwed };
}

/** Options for a feedback `--lane` run. */
export interface FeedbackOptions {
  only: readonly string[];
  workspace?: string | undefined;
  waitMs?: number | undefined;
  waitWorkers?: boolean | undefined;
  deep?: boolean | undefined;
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

/** Shares passing feedback control proofs and lane passes when unmoved, or warns when checkout moved. */
async function finalizeFeedbackSharing(
  project: Project,
  againstHead: Head | undefined,
  proofs: readonly ControlRun[],
  results: readonly GateEntry[],
  dir: string
): Promise<void> {
  const nowHead = await cleanHead(project).catch(() => undefined);
  const stillUnmoved = againstHead === undefined || nowHead?.commit === againstHead.commit;
  if (stillUnmoved) {
    await sharePassingControlRuns(project, proofs, results);
    if (againstHead !== undefined && nowHead !== undefined) {
      const shared = await recordFeedbackPasses(
        project,
        againstHead,
        declaredEntries(project),
        results,
        dir
      );
      if (shared > 0) {
        info(
          `Shared ${shared} passing feedback pass(es) at ${againstHead.commit.slice(0, 12)} for landing gate reuse.`
        );
      }
    }
    return;
  }
  const passingLanes = results.filter(
    (entry) =>
      entry.status === 'pass' && entry.blocked === undefined && /^(?:lane|stress):/.test(entry.id)
  ).length;
  if (proofs.length > 0 || passingLanes > 0) {
    const why =
      nowHead === undefined
        ? 'the working tree became dirty'
        : `HEAD moved from ${againstHead.commit.slice(0, 12)} to ${nowHead.commit.slice(0, 12)}`;
    warn(
      `Gate: ${why} while feedback ran; proofs and passes were not shared for the current tree.`
    );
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
  const { ids, hadOwed } = await resolveLaneNames(
    project,
    declared,
    options.only,
    options.deep === true
  );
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
  const before = await cleanHead(project).catch(() => undefined);
  const run = async (dir: string): Promise<{ dir: string; results: GateEntry[] }> => {
    const order = ['build', ...entries.map((entry) => entry.id)];
    const recorder = await openFeedbackRecord(project, dir, order);
    const proofs: ControlRun[] = [];
    let againstHead: Head | undefined;
    const results = await withWorkspace(
      project,
      { command: 'gate', waitMs: options.waitMs, workspace: options.workspace },
      async (workspace) => {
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
            recorder,
            proofs,
            against: options.against,
          },
          dir
        );
      }
    ).finally(() => recorder.close());
    await finalizeFeedbackSharing(project, againstHead, proofs, results, dir);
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
