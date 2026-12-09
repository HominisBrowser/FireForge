// SPDX-License-Identifier: EUPL-1.2
/**
 * Replays a repository's history through the two rules that bound what a
 * control's proof depends on, to see what the narrower one carries. For each
 * commit of a range (first parents only, so each step is one landing) it
 * assumes every declared control was caught on the parent and asks which
 * the commit would leave owed: under `directory`, every file beside the
 * test and every component; under `loads`, what the test loads and what the
 * patched component reaches (`proofs.ts`).
 *
 * It reads git objects and nothing else: no workspace, no record, no ref is
 * written. A control whose declaration, diff or the pinned Firefox changed
 * between parent and commit is owed under both rules.
 *
 * For each control owed under `loads` it says why: each changed input with
 * which of the control's inputs it is (`InputCause`), or `declaration`,
 * `diff` or `pin` for a control owed before any input is weighed. Each step
 * and the range count the owed controls by cause: how many have a cause at
 * all, and how many have it as their only one, which is what narrowing that
 * cause alone would carry.
 */
import { isDeepStrictEqual } from 'node:util';

import { readBlobs } from '../git/objects.js';
import { resolveRevision } from '../git/repo.js';
import { git } from '../git/run.js';
import { toPosixPath } from '../kernel/fs.js';
import { isRecord, parseJson } from '../kernel/json.js';
import type { Project } from '../project/project.js';
import { type CausedChange, type ReplayedControl, replayInputs } from './proofs.js';

/** Why a control is owed before its inputs are weighed: a new or changed declaration, a changed diff, another pin. */
type DeclarationCause = 'declaration' | 'diff' | 'pin';

/** Why one control is owed under `loads`. */
export interface OwedWhy {
  id: string;
  /** The changed inputs with which input each is; empty when `before` says why. */
  inputs: CausedChange[];
  /** Set when it is owed before its inputs are weighed; undefined `inputs` judgement is `unknown`. */
  before?: DeclarationCause | 'unknown';
}

/** Owed controls by cause: those with the cause, and those with it as their only one. */
export interface CauseCount {
  any: Record<string, number>;
  only: Record<string, number>;
}

/** What one commit leaves owed under each rule. */
export interface ReplayStep {
  commit: string;
  subject: string;
  /** Controls the commit declares. */
  declared: number;
  /** Owed under `directory`. */
  directory: string[];
  /** Owed under `loads`. */
  loads: string[];
  /** Owed under `directory` and carried under `loads`, each with the inputs `directory` named. */
  carried: { id: string; inputs: string[] }[];
  /** Owed under `loads` only (a script loaded from outside the test's directory), each with the inputs it named. */
  added: { id: string; inputs: string[] }[];
  /** Each control owed under `loads`, with why. */
  why: OwedWhy[];
  /** The controls owed under `loads`, by cause. */
  causes: CauseCount;
}

/** The causes of one owed control, each once. */
const causesOf = (why: OwedWhy): string[] =>
  why.before === undefined ? [...new Set(why.inputs.map((input) => input.cause))] : [why.before];

/**
 * Owed controls counted by cause.
 *
 * @param whys - The owed controls with why each is owed
 */
function countCauses(whys: readonly OwedWhy[]): CauseCount {
  const any: Record<string, number> = {};
  const only: Record<string, number> = {};
  for (const why of whys) {
    const causes = causesOf(why);
    for (const cause of causes) any[cause] = (any[cause] ?? 0) + 1;
    const [sole] = causes;
    if (causes.length === 1 && sole !== undefined) only[sole] = (only[sole] ?? 0) + 1;
  }
  return { any, only };
}

type Control = ReplayedControl['control'];

/** The declared controls of a `fireforge.json` text, read loosely, and the pin section. */
function declarationsOf(text: string | undefined): {
  controls: Map<string, { raw: unknown; control: Control }>;
  pin: unknown;
} {
  const controls = new Map<string, { raw: unknown; control: Control }>();
  if (text === undefined) return { controls, pin: undefined };
  let document: unknown;
  try {
    document = parseJson(text, { source: 'fireforge.json' });
  } catch {
    return { controls, pin: undefined };
  }
  if (!isRecord(document)) return { controls, pin: undefined };
  const gate = document['gate'];
  const entries = isRecord(gate) && Array.isArray(gate['controls']) ? gate['controls'] : [];
  for (const raw of entries) {
    if (!isRecord(raw)) continue;
    const { id, diff, test, assertions } = raw;
    if (typeof id !== 'string' || typeof diff !== 'string' || typeof test !== 'string') continue;
    const labels = Array.isArray(assertions)
      ? assertions.filter((label) => typeof label === 'string')
      : [];
    controls.set(id, { raw, control: { ...(raw as Control), id, diff, test, assertions: labels } });
  }
  const source = document['source'];
  return {
    controls,
    pin: [document['firefox'], isRecord(source) ? source['pristineCommit'] : undefined],
  };
}

/**
 * The owed sets of each commit of a range under both rules.
 *
 * @param project - The project, in the repository whose history is replayed
 * @param range - A revision range git reads (`<from>..<to>`)
 */
export async function replayProofs(project: Project, range: string): Promise<ReplayStep[]> {
  const repository = project.checkout.worktree ?? project.root;
  const prefix = toPosixPath(project.root.slice(repository.length)).replace(/^\/+/, '');
  const at = (path: string): string => (prefix === '' ? path : `${prefix}/${path}`);
  const commits = (
    await git(['rev-list', '--first-parent', '--reverse', '--end-of-options', range], {
      cwd: repository,
    })
  )
    .split('\n')
    .filter((line) => line !== '');
  const steps: ReplayStep[] = [];
  for (const commit of commits) {
    const parent = await resolveRevision(repository, `${commit}^1`, 'commit');
    const proof =
      parent === undefined ? undefined : await resolveRevision(repository, parent, 'tree');
    const head = await resolveRevision(repository, commit, 'tree');
    // A root commit has nothing a proof could have been caught on.
    if (parent === undefined || proof === undefined || head === undefined) continue;
    const trees = { proof, head };
    const config = at('fireforge.json');
    const texts = await readBlobs(repository, [`${parent}:${config}`, `${commit}:${config}`]);
    const before = declarationsOf(texts.get(`${parent}:${config}`)?.toString('utf8'));
    const after = declarationsOf(texts.get(`${commit}:${config}`)?.toString('utf8'));
    const diffs = await readBlobs(
      repository,
      [...after.controls.values()].flatMap(({ control }) => [
        `${parent}:${at(control.diff)}`,
        `${commit}:${at(control.diff)}`,
      ])
    );
    const changed: string[] = [];
    const early = new Map<string, DeclarationCause>();
    const judged: ReplayedControl[] = [];
    for (const [id, { raw, control }] of after.controls) {
      const was = before.controls.get(id);
      const diff = diffs.get(`${commit}:${at(control.diff)}`);
      const old = diffs.get(`${parent}:${at(control.diff)}`);
      const cause: DeclarationCause | undefined =
        was === undefined || !isDeepStrictEqual(was.raw, raw)
          ? 'declaration'
          : diff === undefined || old === undefined || !diff.equals(old)
            ? 'diff'
            : !isDeepStrictEqual(before.pin, after.pin)
              ? 'pin'
              : undefined;
      if (cause !== undefined || diff === undefined) {
        changed.push(id);
        early.set(id, cause ?? 'diff');
      } else {
        judged.push({ control, diff });
      }
    }
    const wide = await replayInputs(project, 'directory', trees, judged);
    const narrow = await replayInputs(project, 'loads', trees, judged);
    const owed = (inputs: Map<string, { path: string }[] | undefined>): string[] => [
      ...changed,
      ...judged
        .map(({ control }) => control.id)
        .filter((id) => {
          const found = inputs.get(id);
          return found === undefined || found.length > 0;
        }),
    ];
    const directory = owed(wide);
    const loads = new Set(owed(narrow));
    const wider = new Set(directory);
    const subject = (await git(['log', '-1', '--format=%s', commit], { cwd: repository })).trim();
    const why = [...loads].map((id): OwedWhy => {
      const cause = early.get(id);
      if (cause !== undefined) return { id, inputs: [], before: cause };
      const inputs = narrow.get(id);
      return inputs === undefined ? { id, inputs: [], before: 'unknown' } : { id, inputs };
    });
    steps.push({
      commit,
      subject,
      declared: after.controls.size,
      directory,
      loads: [...loads],
      carried: directory
        .filter((id) => !loads.has(id))
        .map((id) => ({ id, inputs: (wide.get(id) ?? []).map((input) => input.path) })),
      added: [...loads]
        .filter((id) => !wider.has(id))
        .map((id) => ({ id, inputs: (narrow.get(id) ?? []).map((input) => input.path) })),
      why,
      causes: countCauses(why),
    });
  }
  return steps;
}

/**
 * A replay for a person: one line per commit with the counts under each
 * rule, then each control the narrower rule carries with the inputs the
 * wider one named, then the totals.
 *
 * @param steps - What {@link replayProofs} returned
 */
export function renderReplay(steps: readonly ReplayStep[]): string[] {
  const lines: string[] = [];
  const table = (count: CauseCount): string =>
    Object.entries(count.any)
      .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
      .map(([cause, n]) => `${cause}=${n}${count.only[cause] ? `(${count.only[cause]} only)` : ''}`)
      .join(' ');
  for (const step of steps) {
    lines.push(
      `${step.commit.slice(0, 12)}  declared=${step.declared} directory=${step.directory.length} loads=${step.loads.length}  ${step.subject}`
    );
    if (step.loads.length > 0) lines.push(`    causes ${table(step.causes)}`);
    for (const [what, list] of [
      ['carried', step.carried],
      ['added', step.added],
    ] as const) {
      for (const { id, inputs } of list) {
        const shown = inputs.slice(0, 3).join(', ');
        const more = inputs.length > 3 ? ` and ${inputs.length - 3} more` : '';
        lines.push(`    ${what} ${id}: ${shown}${more}`);
      }
    }
  }
  const sum = (pick: (step: ReplayStep) => number): number =>
    steps.reduce((total, step) => total + pick(step), 0);
  lines.push(`causes over the range: ${table(countCauses(steps.flatMap((step) => step.why)))}`);
  lines.push(
    `${steps.length} commits: owed ${sum((step) => step.directory.length)} under directory, ${sum((step) => step.loads.length)} under loads; ${sum((step) => step.carried.length)} carried, ${sum((step) => step.added.length)} added`
  );
  return lines;
}
