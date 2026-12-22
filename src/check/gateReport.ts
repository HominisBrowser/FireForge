// SPDX-License-Identifier: EUPL-1.2
/**
 * What a gate report means for the caller: the error a command ends with
 * when the report did not pass, and the lines a person reads.
 */
import { join } from 'node:path';

import { ExitCode, FireForgeError } from '../kernel/errors.js';
import type { JsonObject } from '../kernel/json.js';
import { formatDuration } from '../kernel/time.js';
import type { OwedControl } from './controls.js';
import type { GateReport } from './gate.js';
import type { DeepStatus } from './gateDeep.js';
import type { EntryState } from './gateLanes.js';
import { renderReached } from './gateTurn.js';
import { renderDisturbed } from './hostWatch.js';
import { renderLoad } from './load.js';
import { DEEP_REF, type GateEntry, VERIFIED_REF } from './record.js';

/**
 * The error a command ends with for a report that did not pass: exit code 5
 * when the build or a declared entry is red, as a failed build or test run
 * has, and exit code 1 when only the check is, as `check` has. A report whose
 * every red entry is blocked, because a lock did not come free or the engine
 * changed under it, says nothing about the commit: it ends with the code of
 * that failure (exit code 15 or 14), as the commands that ran the work alone
 * do; so does one whose red entries the host kept from judging, or that a
 * volume with too little free space kept from starting (exit code 14).
 *
 * @param report - The report
 * @returns Undefined for a report that passed
 */
export function gateFailure(report: GateReport): FireForgeError | undefined {
  if (report.pass) return undefined;
  const failed = report.entries.filter((entry) => entry.status === 'fail');
  const red = failed.filter((entry) => entry.blocked === undefined).map((entry) => entry.id);
  const blocked = failed.filter((entry) => entry.blocked !== undefined);
  const first = blocked[0];
  if (red.length === 0 && first !== undefined) {
    const code = {
      'lock-timeout': 'lock-timeout',
      inconclusive: 'gate-inconclusive',
      host: 'gate-host-disturbed',
      disk: 'disk-low',
    }[first.blocked ?? 'inconclusive'];
    const hints = {
      'lock-timeout': 'Run the gate again, or pass --wait-lock <seconds> to wait longer.',
      inconclusive:
        'Run the gate again; what passed is not run again. An entry is inconclusive when the engine changed under it or its browser could not start.',
      host: 'Run the gate again on a host that stays awake and online; what passed is not run again.',
      disk: 'Free disk space, then run the gate again; what passed is not run again.',
    };
    return new FireForgeError(
      code,
      `The gate could not judge the commit: ${blocked.map((entry) => `${entry.id} (${entry.detail})`).join('; ')}.`,
      {
        exitCode: first.blocked === 'lock-timeout' ? ExitCode.LOCK_TIMEOUT : ExitCode.INCONCLUSIVE,
        hint:
          first.blocked === 'host' || first.blocked === 'disk'
            ? hints[first.blocked]
            : (first.hint ?? hints[first.blocked ?? 'inconclusive']),
      }
    );
  }
  return redFailure(red);
}

/**
 * The failure of a gate whose entries `red` say the commit is bad.
 *
 * @param red - Their IDs
 */
export function redFailure(red: readonly string[]): FireForgeError {
  const onlyCheck = red.every((id) => id === 'check');
  return new FireForgeError(
    onlyCheck ? 'gate-check-failed' : 'gate-failed',
    `The gate did not pass: ${red.join(', ')}.`,
    {
      exitCode: onlyCheck ? ExitCode.GENERAL_ERROR : ExitCode.BUILD_ERROR,
      hint: 'Fix what each red entry reports above, commit, and run the gate again; "fireforge gate --lane <id>" runs one entry.',
    }
  );
}

/** Why a control is owed a run when its last run did not catch the mutation. */
const FAILED: ReadonlySet<OwedControl['reason']> = new Set(['missed', 'wrong-red', 'not-caught']);

/**
 * The lines that say which declared controls are owed a run and why.
 *
 * @param owed - From the report or the status
 */
export function renderOwed(owed: readonly OwedControl[]): string[] {
  // Those the deep run runs are many and share their reasons: one line counts them, and --json lists them.
  const named = owed.filter((entry) => entry.deferred !== true);
  const deferred = owed.length - named.length;
  // One that failed is a defect to look at, not only a run to catch up on.
  const failed = owed.filter((entry) => entry.deferred === true && FAILED.has(entry.reason));
  const allDeep = named.every((entry) => entry.deep === true);
  const runHint = allDeep
    ? 'Run them with: fireforge gate --deep (or fireforge gate --lane control:owed --deep for feedback)'
    : 'Run them with: fireforge gate --lane control:owed';
  return [
    ...(named.length === 0
      ? []
      : [
          `Controls owed a run (${named.length}):`,
          ...named.map((entry) => `  control:${entry.id}  ${entry.reason}: ${entry.detail}`),
          runHint,
        ]),
    ...(deferred === 0
      ? []
      : [
          `${deferred} more control(s) are owed a run for a change that does not affect them directly; a landing gate leaves them to the deep run: fireforge gate --deep`,
          ...(failed.length === 0
            ? []
            : [
                `Of these, the last run of ${failed.length} did not catch the mutation:`,
                ...failed.map((entry) => `  control:${entry.id}  ${entry.reason}: ${entry.detail}`),
              ]),
        ]),
  ];
}

/**
 * The owed controls as a JSON document lists them.
 *
 * @param owed - From the report or the status
 */
export function owedJson(owed: readonly OwedControl[]): JsonObject[] {
  return owed.map(({ id, reason, detail, inputCount, inputs, deferred }) => ({
    id,
    reason,
    detail,
    deferred: deferred === true,
    ...(inputCount === undefined ? {} : { inputCount }),
    ...(inputs === undefined ? {} : { inputs: inputs.map((input) => ({ ...input })) }),
  }));
}

/**
 * The verdict line's `scenes-changed`: the scenes that differ, over every
 * lane whose scenes were compared, `scenes-renamed` when some only took
 * another name and `scenes-small` when some differ by too little to count as
 * changed. Absent when no lane compared any.
 *
 * @param report - The report
 */
function scenesChanged(report: GateReport): {
  'scenes-changed'?: number;
  'scenes-renamed'?: number;
  'scenes-small'?: number;
} {
  const compared = report.entries.flatMap((entry) =>
    entry.scenes?.baseline === undefined ? [] : [entry.scenes]
  );
  if (compared.length === 0) return {};
  const renamed = compared.reduce((sum, scenes) => sum + scenes.counts.renamed, 0);
  const small = compared.reduce((sum, scenes) => sum + scenes.counts.small, 0);
  return {
    'scenes-changed': compared.reduce((sum, scenes) => sum + scenes.differing, 0),
    ...(renamed === 0 ? {} : { 'scenes-renamed': renamed }),
    ...(small === 0 ? {} : { 'scenes-small': small }),
  };
}

/** One line per lane whose scenes were compared: how many differ, and the page that shows them. */
function renderSceneCounts(report: GateReport): string[] {
  return report.entries.flatMap((entry) => {
    if (entry.scenes?.baseline === undefined) return [];
    const page =
      entry.scenes.page === undefined || report.artifacts === undefined
        ? ''
        : `: ${join(report.artifacts, entry.scenes.page)}`;
    return [
      `Scenes of ${entry.id}: ${entry.scenes.differing} of ${entry.scenes.counts.after} differ from ${entry.scenes.baseline.slice(0, 12)}${page}`,
    ];
  });
}

/** The controls a gate did not start: they are many and share a reason, so they get one line together. */
const skippedControls = (entries: readonly GateEntry[]): GateEntry[] =>
  entries.filter((entry) => entry.status === 'skipped' && entry.id.startsWith('control:'));

/** The declared entries a gate left out: they ran nothing and count for nothing, so they follow what ran. */
function renderLeftOut(report: GateReport, width: number): string[] {
  const shown = report.notRun.filter((entry) => entry.state !== 'deferred');
  const deferred = report.notRun.length - shown.length;
  const wide = Math.max(width, ...shown.map((entry) => entry.id.length));
  return [
    ...shown.map((entry) => `${entry.id.padEnd(wide)}  ${entry.state.padEnd(8)}  ${entry.why}`),
    ...(deferred === 0
      ? []
      : [`${deferred} control(s) deferred: the change does not affect them directly`]),
  ];
}

/** What a gate that ran the deep entries says about them, and about the deep ref once it is verified. */
function renderDeepRun(report: GateReport): string[] {
  if (!report.deep.ran) return [];
  return [
    'This was a deep run: the deep entries are among the entries above.',
    ...(report.outcome !== 'verified'
      ? []
      : [
          report.deep.commit === report.commit
            ? `${DEEP_REF} is now at ${report.commit?.slice(0, 12) ?? ''}.`
            : `${DEEP_REF} was not moved.`,
        ]),
  ];
}

/**
 * The note of a full run that took longer than `gate.budgetMinutes`: the
 * total, the budget and the three entries that ran longest in it.
 */
function renderBudget(report: GateReport, budgetMinutes: number | undefined): string[] {
  const total = report.durationMs;
  if (report.basis !== 'run' || budgetMinutes === undefined || total === undefined) return [];
  if (total <= budgetMinutes * 60_000) return [];
  const longest = report.entries
    .filter((entry) => entry.reused !== true && entry.stood === undefined)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 3)
    .map((entry) => `${entry.id} (${formatDuration(entry.durationMs)})`);
  return [
    `The gate took ${formatDuration(total)}, more than the ${budgetMinutes} minute(s) of gate.budgetMinutes; the longest entries: ${longest.join(', ')}.`,
  ];
}

/** The shortest wait for a lock an entry's line names. */
const SHOWN_WAIT_MS = 5_000;

/** The lines that say which entries this gate took from elsewhere instead of running them. */
function renderNotRunAgain(report: GateReport, carried: number): string[] {
  const lines: string[] = [];
  const reused = report.entries.filter((entry) => entry.reused === true);
  if (reused.length > 0) {
    lines.push(
      `${reused.length} entr${reused.length === 1 ? 'y' : 'ies'} reused from an earlier run of this commit, not run again: ${reused.map((entry) => entry.id).join(', ')}.`
    );
  } else if (report.resume?.why !== undefined) {
    lines.push(`Not resumed: ${report.resume.why}; every entry ran.`);
  }
  const stood = report.entries.filter((entry) => entry.stood !== undefined);
  if (stood.length > 0) {
    const which = stood.map(
      (entry) => `${entry.id} (at ${entry.stood?.commit.slice(0, 12) ?? ''})`
    );
    lines.push(
      `${stood.length} entr${stood.length === 1 ? 'y' : 'ies'} stood on an earlier pass, not run again: ${which.join(', ')}. Nothing ${stood.length === 1 ? 'it is' : 'they are'} owed by changed since. "fireforge gate --fresh" runs every one.`
    );
  }
  if (carried > 0) {
    lines.push(
      `${carried} control(s) not run: each was caught before and none of its inputs changed since. "fireforge gate --all-controls" runs every one.`
    );
  }
  return lines;
}

/**
 * The report's entries for a person, with what happens next.
 *
 * @param report - The report
 * @param budgetMinutes - `gate.budgetMinutes`, when the project declares it
 */
export function renderGate(report: GateReport, budgetMinutes?: number): string[] {
  // A carried control ran nothing here; the controls are many, so they get one line together.
  const ran = report.entries.filter((entry) => entry.carried === undefined);
  const carried = report.entries.length - ran.length;
  const skipped = skippedControls(ran);
  const shown = ran.filter((entry) => !skipped.includes(entry));
  const width = Math.max(...shown.map((entry) => entry.id.length), 5);
  const lines = shown.flatMap((entry) => {
    const waited = entry.waitedMs ?? 0;
    const time =
      entry.status === 'skipped' || entry.stood !== undefined
        ? ''
        : formatDuration(entry.durationMs) +
          (waited > SHOWN_WAIT_MS ? ` (waited ${formatDuration(waited)})` : '');
    const status = entry.blocked === undefined ? entry.status : 'blocked';
    const notes = [
      ...(entry.reused === true ? [`reused: it ran ${entry.ranAt ?? 'in an earlier run'}`] : []),
      ...(entry.stood === undefined
        ? []
        : [
            `stood on its pass at ${entry.stood.commit.slice(0, 12)} (${entry.stood.at}): ${entry.stood.why}`,
          ]),
      ...(entry.baseline === undefined ? [] : [`baseline=${entry.baseline}`]),
      ...(entry.via === undefined ? [] : [`via=${entry.via}`]),
      ...(entry.rerun === undefined
        ? []
        : [
            `ran twice: the first run was red (${entry.rerun.detail}) while ${renderDisturbed(entry.rerun.disturbed)}` +
              (entry.rerun.artifacts === undefined
                ? ''
                : `; its output is in ${entry.rerun.artifacts}`),
          ]),
      ...(entry.disturbed === undefined ? [] : [renderDisturbed(entry.disturbed)]),
      ...(entry.notExcused === undefined ? [] : [`not run again: ${entry.notExcused}`]),
      ...(entry.load === undefined || renderLoad(entry.load) === ''
        ? []
        : [renderLoad(entry.load)]),
    ];
    const detail = notes.length === 0 ? entry.detail : `${entry.detail} [${notes.join('; ')}]`;
    const line = `${entry.id.padEnd(width)}  ${status.padEnd(7)}  ${time.padStart(6)}  ${detail}`;
    return [line.trimEnd(), ...(entry.findings ?? []).map((finding) => `  ${finding}`)];
  });
  for (const detail of new Set(skipped.map((entry) => entry.detail))) {
    const count = skipped.filter((entry) => entry.detail === detail).length;
    lines.push(`${count} control(s) skipped: ${detail}`);
  }
  lines.push(...renderLeftOut(report, width));
  for (const entry of report.entries) {
    if (entry.blocked !== undefined && entry.hint !== undefined) {
      lines.push(`${entry.id}: ${entry.hint}`);
    }
  }
  lines.push(...renderNotRunAgain(report, carried));
  if (report.waited === true) {
    lines.push(
      `This is what the gate of this commit recorded at ${report.recordedAt ?? 'its end'} while this one waited for it; this invocation ran nothing.` +
        (report.pass
          ? ''
          : ' "fireforge gate --resume" runs what did not pass, "fireforge gate --fresh" everything.')
    );
  }
  if (report.artifacts !== undefined) lines.push(`Logs and outputs: ${report.artifacts}`);
  lines.push(...renderSceneCounts(report));
  lines.push(...renderBudget(report, budgetMinutes));
  for (const entry of report.notOwed) {
    lines.push(`Acceptance "${entry.id}" is not owed: ${entry.why}.`);
  }
  const short = report.commit?.slice(0, 12) ?? '';
  if (report.outcome === 'verified') {
    lines.push(
      report.basis === 'already-verified'
        ? `${VERIFIED_REF} is already at ${short}.`
        : report.deep.alone === true
          ? `Gate passed for ${short}, which was verified before.`
          : `Gate passed: ${VERIFIED_REF} is now at ${short}.`
    );
    lines.push(...renderReached(report.runningElsewhere ?? [], report.commit ?? ''));
  } else if (report.outcome === 'pending') {
    lines.push(`Gate passed for ${short}. It is verified once a person has recorded:`);
    for (const id of report.pending)
      lines.push(`  fireforge gate accept ${id} --note "<what you saw>"`);
    lines.push('Then run "fireforge gate" again; the recorded pass stands and nothing is re-run.');
  } else if (report.outcome === 'feedback') {
    lines.push(
      `${report.pass ? 'Passed' : 'Failed'}. A subset ran on the working tree; nothing was recorded.`
    );
  } else if (
    report.entries.every((entry) => entry.status !== 'fail' || entry.blocked !== undefined)
  ) {
    lines.push(`Gate could not judge ${short}; ${VERIFIED_REF} stays where it was.`);
  } else {
    lines.push(`Gate failed for ${short}; ${VERIFIED_REF} stays where it was.`);
  }
  if (report.refMoved !== undefined) {
    lines.push(
      `It ended early: ${report.refMoved.why}. The entries it did not start are recorded as skipped.`
    );
  }
  lines.push(...renderDeepRun(report));
  lines.push(...renderOwed(report.owed));
  return lines;
}

/** IDs a verdict line names of a list that grows with the declaration, before it counts the rest. */
const NAMED_IDS = 3;

/** The first IDs of a list, comma-separated, then `+<n>` for the rest; absent for an empty list. */
function named(ids: readonly string[]): string | undefined {
  if (ids.length === 0) return undefined;
  const rest = ids.length - NAMED_IDS;
  return [...ids.slice(0, NAMED_IDS), ...(rest > 0 ? [`+${rest}`] : [])].join(',');
}

/** The IDs of the entries a predicate picks. */
const picked = (report: GateReport, pick: (entry: GateEntry) => boolean): string[] =>
  report.entries.filter(pick).map((entry) => entry.id);

/**
 * The keys of a gate's verdict line.
 *
 * @param report - The report
 * @param failure - From {@link gateFailure}
 * @param budgetMinutes - `gate.budgetMinutes`, when the project declares it: the line then ends with the run's time
 */
export function gateVerdict(
  report: GateReport,
  failure: FireForgeError | undefined,
  budgetMinutes?: number
): Record<string, string | number | undefined> {
  const red = report.entries.filter((entry) => entry.status === 'fail');
  const blocked = red.filter((entry) => entry.blocked !== undefined);
  // A report that only could not run says why it stopped; a red entry is the gate failing.
  const reason =
    failure !== undefined && blocked.length === red.length ? failure.code : 'gate-failed';
  const carried = report.entries.filter((entry) => entry.carried !== undefined).length;
  return {
    result: report.outcome,
    ...(report.pass
      ? {}
      : {
          reason,
          failed: red.map((entry) => entry.id).join(','),
          blocked: blocked.length === 0 ? undefined : blocked.map((entry) => entry.id).join(','),
        }),
    commit: report.commit,
    reused: named(picked(report, (entry) => entry.reused === true)),
    stood: named(
      report.entries.flatMap((entry) =>
        entry.stood === undefined ? [] : [`${entry.id}@${entry.stood.commit.slice(0, 12)}`]
      )
    ),
    carried: carried === 0 ? undefined : carried,
    rerun: named(picked(report, (entry) => entry.rerun !== undefined)),
    accept: report.pending.length === 0 ? undefined : report.pending.join(','),
    'ref-moved': report.refMoved?.ref,
    'controls-skipped': skippedControls(report.entries).length || undefined,
    ...leftOutFields(report),
    ...scenesChanged(report),
    'controls-owed': named(
      report.owed.filter((entry) => entry.deferred !== true).map((entry) => entry.id)
    ),
    'controls-deferred': report.owed.filter((entry) => entry.deferred === true).length || undefined,
    'duration-ms': budgetMinutes === undefined ? undefined : report.durationMs,
  };
}

/**
 * The verdict line's keys for what a gate left out and for a deep run:
 * `not-owed` (the lanes the change did not owe), and `deep=ran` or
 * `deep-left` (how many deep entries a landing gate left out).
 */
function leftOutFields(report: GateReport): Record<string, string | number | undefined> {
  const lanes = report.notRun.filter((entry) => entry.state === 'not-owed');
  const deep = report.notRun.filter((entry) => entry.state === 'deep').length;
  return {
    'not-owed': named(lanes.map((entry) => entry.id)),
    ...(report.deep.ran ? { deep: 'ran' } : deep === 0 ? {} : { 'deep-left': deep }),
  };
}

/**
 * The lines that say which lanes a gate of HEAD would run.
 *
 * @param lanes - From the status
 * @param relation - How HEAD relates to the verified commit: a verified HEAD has no gate to run
 */
export function renderLanes(lanes: readonly EntryState[], relation: string): string[] {
  if (lanes.length === 0 || relation === 'verified') return [];
  const owed = lanes.filter((entry) => entry.state === 'owed');
  const stood = lanes.filter((entry) => entry.state === 'stood').length;
  return [
    `A gate of HEAD runs ${owed.length} of ${lanes.length} lane(s)${owed.length === 0 ? '' : `: ${owed.map((entry) => entry.id).join(', ')}`}` +
      (stood === 0
        ? '.'
        : `; ${stood} stand${stood === 1 ? 's' : ''} on an earlier pass ("fireforge gate --fresh" runs ${stood === 1 ? 'it' : 'them'}).`),
    ...lanes
      .filter((entry) => entry.state !== 'owed')
      .map((entry) => `${entry.state.padEnd(8)}  ${entry.id}: ${entry.why}`),
  ];
}

/**
 * The lines that say where the deep run stands. None for a project that
 * declares nothing deep and never ran one.
 *
 * @param deep - From the status
 */
export function renderDeep(deep: DeepStatus): string[] {
  if (deep.error !== undefined) {
    return [`Where the deep run stands could not be read: ${deep.error}`];
  }
  if (!deep.scheduled && deep.commit === null && deep.entries.length === 0) return [];
  const short = (deep.commit ?? '').slice(0, 12);
  const age = deep.ageDays === null ? '' : `, ${Number(deep.ageDays.toFixed(1))} day(s) ago`;
  const where =
    deep.commit === null
      ? 'No deep run has passed yet.'
      : deep.ahead === null
        ? `The last deep pass (${short}${age}) is not an ancestor of HEAD.`
        : deep.ahead === 0
          ? `${DEEP_REF} is at HEAD (${short}${age}).`
          : `HEAD is ${deep.ahead} commit(s) ahead of ${DEEP_REF} (${short}${age}).`;
  const lines = [where];
  if (deep.owed) {
    lines.push('A deep run is owed:');
    for (const entry of deep.reasons) lines.push(`  ${entry.reason}: ${entry.detail}`);
    lines.push('Run it with: fireforge gate --deep');
  } else if (!deep.scheduled) {
    lines.push(
      'No gate.deep is declared: a deep run is never owed; "fireforge gate --deep" runs one.'
    );
  }
  return lines;
}
