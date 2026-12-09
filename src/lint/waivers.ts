// SPDX-License-Identifier: EUPL-1.2
/**
 * Suppression: a group's `lintIgnore` entries waive findings on its work.
 *
 * A bare rule ID waives the rule's findings at any size. A ceiling
 * `{ rule, max, reason, share? }` waives a measured finding only while its
 * measurement stays at or below `max`, so growth past the reviewed size
 * surfaces again; a finding without a measurement surfaces (fail closed),
 * and a notice past the ceiling surfaces as the plain notice it is. An entry
 * with `files` covers only the findings in the files its globs match, at any
 * size or, with `max`, under that ceiling; a finding that names no file is
 * never covered by it. A finding is judged against the group it is
 * attributed to and every group with a step on its path.
 */
import { matchesAnyGlob } from '../kernel/glob.js';
import type { ChangeSet, LintIgnoreEntry } from '../project/changes.js';
import type { Finding, SizeShare } from './rule.js';

type Narrowed = Exclude<LintIgnoreEntry, string>;

/** Where a waiver stands against the current findings. */
export type WaiverState = 'within' | 'exceeded' | 'removable';

/** One waiver of one group and its standing. */
export interface WaiverStatus {
  readonly group: string;
  readonly rule: string;
  /** The ceiling, or null for a waiver at any size. */
  readonly max: number | null;
  readonly reason: string | null;
  readonly share?: SizeShare;
  /** The globs of the files it covers; absent for a waiver of the whole group. */
  readonly files?: readonly string[];
  /** The largest measurement among the rule's findings, or null when none was taken. */
  readonly measurement: number | null;
  /**
   * `exceeded`: a warning or error measured past the ceiling surfaced.
   * `removable`: the rule finds nothing at warning or error on the group
   * (in the waiver's files, when it names some), so the waiver changes no
   * outcome. `within`: it is doing its job.
   */
  readonly state: WaiverState;
}

/** The outcome of {@link applyWaivers}. */
export interface WaiverOutcome {
  readonly kept: Finding[];
  readonly suppressed: Finding[];
  readonly waivers: WaiverStatus[];
}

/** Whether a path is one a waiver's `files` name. */
const namesFile = (files: readonly string[], path: string): boolean =>
  matchesAnyGlob(path, files, { basename: true });

/** Whether an entry reaches a finding: any finding without `files`, else one in a matching file. */
const covers = (entry: Narrowed, finding: Finding): boolean =>
  entry.files === undefined || (finding.path !== undefined && namesFile(entry.files, finding.path));

/**
 * The narrowed entry that judges a finding: one naming its file before one
 * for the whole group, and within either the one naming its share first.
 */
function entryFor(entries: readonly LintIgnoreEntry[], finding: Finding): Narrowed | undefined {
  const candidates = entries.filter(
    (entry): entry is Narrowed =>
      typeof entry !== 'string' && entry.rule === finding.rule && covers(entry, finding)
  );
  const byShare = (list: readonly Narrowed[]): Narrowed | undefined =>
    list.find((entry) => entry.share !== undefined && entry.share === finding.share) ??
    list.find((entry) => entry.share === undefined);
  return (
    byShare(candidates.filter((entry) => entry.files !== undefined)) ??
    byShare(candidates.filter((entry) => entry.files === undefined))
  );
}

function exceededText(ceiling: Narrowed): string {
  const share = ceiling.share === undefined ? '' : ` (${ceiling.share} share)`;
  return `This exceeds the lintIgnore ceiling for ${ceiling.rule}${share} (max ${ceiling.max ?? 0}: ${ceiling.reason}).`;
}

/** The groups whose waivers apply to a finding. */
function governingGroups(changes: ChangeSet, finding: Finding): string[] {
  const groups = new Set<string>();
  if (finding.group !== undefined) groups.add(finding.group);
  if (finding.path !== undefined) {
    for (const step of changes.at(finding.path))
      if (step.group !== undefined) groups.add(step.group);
  }
  return [...groups];
}

function judge(changes: ChangeSet, finding: Finding): { suppressed: boolean; finding: Finding } {
  let exceeded: Narrowed | undefined;
  for (const id of governingGroups(changes, finding)) {
    const entries = changes.group(id)?.lintIgnore ?? [];
    if (entries.includes(finding.rule)) return { suppressed: true, finding };
    const entry = entryFor(entries, finding);
    if (entry === undefined) continue;
    if (
      entry.max === undefined ||
      (finding.measurement !== undefined && finding.measurement <= entry.max)
    ) {
      return { suppressed: true, finding };
    }
    exceeded ??= entry;
  }
  if (exceeded === undefined || finding.severity === 'notice')
    return { suppressed: false, finding };
  return {
    suppressed: false,
    finding: { ...finding, message: `${finding.message} ${exceededText(exceeded)}` },
  };
}

function status(group: string, entry: LintIgnoreEntry, findings: readonly Finding[]): WaiverStatus {
  const narrowed = typeof entry === 'string' ? undefined : entry;
  const rule = narrowed?.rule ?? (entry as string);
  const share = narrowed?.share;
  const max = narrowed?.max ?? null;
  const relevant = findings.filter(
    (finding) =>
      finding.rule === rule &&
      (share === undefined || finding.share === share) &&
      (narrowed === undefined || covers(narrowed, finding))
  );
  const measured = relevant.flatMap((finding) =>
    finding.measurement === undefined ? [] : [finding.measurement]
  );
  const gating = relevant.filter((finding) => finding.severity !== 'notice');
  const exceeded =
    max !== null &&
    gating.some((finding) => finding.measurement !== undefined && finding.measurement > max);
  return {
    group,
    rule,
    max,
    reason: narrowed?.reason ?? null,
    ...(share === undefined ? {} : { share }),
    ...(narrowed?.files === undefined ? {} : { files: narrowed.files }),
    measurement: measured.length > 0 ? Math.max(...measured) : null,
    state: exceeded ? 'exceeded' : gating.length > 0 ? 'within' : 'removable',
  };
}

const quoted = (globs: readonly string[]): string =>
  globs.map((glob) => JSON.stringify(glob)).join(', ');

/**
 * The notice a waiver that changes no outcome earns, or undefined: a waiver
 * whose `files` match no file of its group, and a ceiling the rule no longer
 * reaches. A waiver at any size that matches files stays silent, as one of a
 * whole group does.
 */
function removableText(waiver: WaiverStatus, paths: readonly string[]): string | undefined {
  const { files } = waiver;
  if (files !== undefined && !paths.some((path) => namesFile(files, path))) {
    return (
      `The lintIgnore waiver for ${waiver.rule} names files (${quoted(files)}) that match no file of ${waiver.group}. ` +
      'Correct the globs or remove it.'
    );
  }
  if (waiver.max === null || waiver.state !== 'removable') return undefined;
  const scope = [
    `max ${waiver.max}`,
    ...(waiver.share === undefined ? [] : [`${waiver.share} share`]),
    ...(files === undefined ? [] : [`files ${quoted(files)}`]),
  ].join(', ');
  const where = files === undefined ? waiver.group : `those files of ${waiver.group}`;
  return (
    `The lintIgnore ceiling for ${waiver.rule} (${scope}) ` +
    `is no longer needed: the rule reports nothing at warning or error on ${where}. Remove it.`
  );
}

/**
 * Splits findings into those that surface and those a waiver drops, and
 * judges every waiver of every group against them. A ceiling that no
 * longer changes an outcome, and a waiver whose `files` match no file of its
 * group, add a `lint-ignore-removable` notice.
 *
 * @param changes - The owned changes, whose groups carry the waivers
 * @param findings - Every finding of the run
 */
export function applyWaivers(changes: ChangeSet, findings: readonly Finding[]): WaiverOutcome {
  const kept: Finding[] = [];
  const suppressed: Finding[] = [];
  for (const finding of findings) {
    const outcome = judge(changes, finding);
    (outcome.suppressed ? suppressed : kept).push(outcome.finding);
  }
  const waivers = changes.groups.flatMap((group) => {
    const own = findings.filter((finding) => governingGroups(changes, finding).includes(group.id));
    return (group.lintIgnore ?? []).map((entry) => status(group.id, entry, own));
  });
  for (const waiver of waivers) {
    const paths = changes.inGroup(waiver.group).map((change) => change.path);
    const message = removableText(waiver, paths);
    if (message === undefined) continue;
    kept.push({ rule: 'lint-ignore-removable', severity: 'notice', group: waiver.group, message });
  }
  return { kept, suppressed, waivers };
}
