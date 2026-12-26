// SPDX-License-Identifier: EUPL-1.2
/**
 * Which declared controls a gate runs.
 *
 * A control says something about a test, not about the commit, so a landing
 * gate runs none. A deep run (`fireforge gate --deep`) runs every control
 * that is owed: one without a proof that stands for the gated tree. A proof
 * stands when the control was caught on a committed tree and none of its
 * inputs changed between that tree and this one (`proofs.ts` holds the
 * rule); such a control is in the report as a pass that was carried, with
 * the tree and time it was caught.
 *
 * A control whose output an acceptance names as evidence runs in every full
 * gate and is never carried: a person is to look at what this run of it
 * produced.
 */
import { FireForgeError, toError } from '../kernel/errors.js';
import { info, verbose } from '../kernel/log.js';
import { mapLimit } from '../kernel/time.js';
import type { Project } from '../project/project.js';
import { CONTROLS_AT_ONCE } from './controls.js';
import type { Declared } from './gateEntries.js';
import { controlStandings, notCaught } from './proofs.js';
import type { GateEntry } from './record.js';

/** Whether an entry ID is a control's. */
export const isControl = (id: string): boolean => id.startsWith('control:');

/** The entries an acceptance names as evidence: a person is to look at what each run of them produced. */
export const evidenceOf = (project: Project): Set<string> =>
  new Set((project.config.gate?.acceptance ?? []).flatMap((entry) => entry.evidence ?? []));

/**
 * The declared entries a gate looks at: all of them for a deep run and for a
 * gate asked for every control, and otherwise all but the controls no
 * acceptance names as evidence.
 *
 * @param project - The project
 * @param declared - Every declared entry
 * @param asked - What the gate was asked for
 */
export function gatedEntries(
  project: Project,
  declared: readonly Declared[],
  asked: { deep: boolean; allControls: boolean }
): readonly Declared[] {
  if (asked.deep || asked.allControls) return declared;
  const evidence = evidenceOf(project);
  return declared.filter((entry) => !isControl(entry.id) || evidence.has(entry.id));
}

/** How the controls of a gate stand before it runs. */
export interface ControlsStanding {
  /** The controls that stand as caught and are not run, by entry ID, as the report shows them. */
  carried: Map<string, GateEntry>;
  /** The entry IDs of the controls whose last run did not catch the mutation. */
  failed: Set<string>;
}

/**
 * How the controls of `declared` stand for `head`.
 *
 * @param project - The project
 * @param head - The gated tree
 * @param declared - The entries this gate would otherwise run
 * @param options - `quiet` leaves out the line that says how many stand; `reds` says when a deep
 *   run was last red on a control, and no proof from before that stands
 */
export async function carriedControls(
  project: Project,
  head: { tree: string; commit: string },
  declared: readonly Declared[],
  options: { quiet?: boolean; reds?: ReadonlyMap<string, { here?: string }> } = {}
): Promise<ControlsStanding> {
  const found: ControlsStanding = { carried: new Map(), failed: new Set() };
  const controls = new Set(declared.map((entry) => entry.id).filter(isControl));
  if (controls.size === 0) return found;
  const evidence = evidenceOf(project);
  let standings;
  try {
    standings = await controlStandings(project, head);
  } catch (error: unknown) {
    // Without the proofs nothing is known to stand, so everything runs.
    verbose(`The control proofs were not read: ${toError(error).message}`);
    return found;
  }
  for (const { id, proof, owed } of standings) {
    const entry = `control:${id}`;
    if (!controls.has(entry)) continue;
    if (owed !== undefined && notCaught(owed)) found.failed.add(entry);
    if (proof?.tree === undefined || evidence.has(entry)) continue;
    const red = options.reds?.get(entry)?.here;
    if (red !== undefined && red >= proof.at) continue;
    found.carried.set(entry, {
      id: entry,
      status: 'pass',
      detail:
        proof.tree === head.tree
          ? 'caught on this tree'
          : `caught on tree ${proof.tree.slice(0, 12)}; its inputs are unchanged since`,
      durationMs: 0,
      control: 'caught',
      ranAt: proof.at,
      carried: {
        tree: proof.tree,
        ...(proof.commit === undefined ? {} : { commit: proof.commit }),
        at: proof.at,
        source: proof.source,
      },
    });
  }
  if (found.carried.size > 0 && options.quiet !== true) {
    info(
      `${found.carried.size} of ${controls.size} declared control(s) stand as caught, their inputs unchanged, and are not run again; "fireforge gate --deep --all-controls" runs every one.`
    );
  }
  return found;
}

/**
 * The controls among `declared` that a gate of `head` still has to run, by
 * entry ID: those that do not stand as caught. One whose output an
 * acceptance names stands on no proof, so it counts only when its last run
 * did not catch the mutation.
 *
 * @param project - The project
 * @param head - The gated tree
 * @param declared - The entries the gate looks at
 */
export async function owedToRun(
  project: Project,
  head: { tree: string; commit: string },
  declared: readonly Declared[]
): Promise<string[]> {
  const evidence = evidenceOf(project);
  const { carried, failed } = await carriedControls(project, head, declared, { quiet: true });
  return declared
    .map((entry) => entry.id)
    .filter((id) => isControl(id) && (evidence.has(id) ? failed.has(id) : !carried.has(id)));
}

/**
 * Judges, before a workspace is leased, what can be judged of the controls
 * about to run without one, so a control that cannot run stops the gate
 * before its wait and its build instead of hours into it.
 *
 * @param entries - The entries about to run
 * @throws One error naming every control that cannot run, each with what it reports
 */
export async function preflightEntries(entries: readonly Declared[]): Promise<void> {
  // A preflight mostly waits for git to read a file, so several are at work at once; the refusals keep the entries' order.
  const judged = await mapLimit(entries, CONTROLS_AT_ONCE, async (entry) => {
    try {
      await entry.preflight?.();
      return undefined;
    } catch (error: unknown) {
      if (!(error instanceof FireForgeError)) throw error;
      return { id: entry.id, error };
    }
  });
  const refused = judged.filter((refusal) => refusal !== undefined);
  const [first] = refused;
  if (first === undefined) return;
  // Every control that cannot run is named in one stop, so one fix round settles them all.
  throw new FireForgeError(
    first.error.code,
    refused.length === 1
      ? `${first.id} cannot run: ${first.error.message}`
      : `${refused.length} declared controls cannot run:\n${refused.map(({ id, error }) => `  ${id}: ${error.message}`).join('\n')}`,
    {
      exitCode: first.error.exitCode,
      ...(first.error.hint === undefined ? {} : { hint: first.error.hint }),
    }
  );
}
