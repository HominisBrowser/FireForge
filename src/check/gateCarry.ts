// SPDX-License-Identifier: EUPL-1.2
/**
 * The declared controls a full gate does not run again, because a proof of
 * each stands for the gated tree: the control was caught on a committed
 * tree, and none of its inputs changed between that tree and this one
 * (`proofs.ts` holds the rule). Such a control is in the report as a pass
 * that was carried, with the tree and time it was caught.
 *
 * A control whose output an acceptance names as evidence is never carried: a
 * person is to look at what this run of it produced.
 */
import { FireForgeError, toError } from '../kernel/errors.js';
import { info, verbose } from '../kernel/log.js';
import { mapLimit } from '../kernel/time.js';
import type { Project } from '../project/project.js';
import { CONTROLS_AT_ONCE } from './controls.js';
import type { Declared } from './gateEntries.js';
import { controlStandings } from './proofs.js';
import type { GateEntry } from './record.js';

/**
 * The controls of `declared` that stand as caught for `head`, as the entries
 * the report shows for them, by entry ID.
 *
 * @param project - The project
 * @param head - The gated tree
 * @param declared - The entries this gate would otherwise run: what a full run runs, less what it leaves out
 * @param all - Carry nothing: every declared control runs
 * @param options - `quiet` leaves out the line that says how many stand
 */
export async function carriedControls(
  project: Project,
  head: { tree: string; commit: string },
  declared: readonly Declared[],
  all: boolean,
  options: { quiet?: boolean } = {}
): Promise<Map<string, GateEntry>> {
  const carried = new Map<string, GateEntry>();
  const controls = new Set(
    declared.filter((entry) => entry.id.startsWith('control:')).map((entry) => entry.id)
  );
  if (all || controls.size === 0) return carried;
  const evidence = new Set(
    (project.config.gate?.acceptance ?? []).flatMap((entry) => entry.evidence ?? [])
  );
  let standings;
  try {
    standings = await controlStandings(project, head);
  } catch (error: unknown) {
    // Without the proofs nothing is known to stand, so everything runs.
    verbose(`The control proofs were not read: ${toError(error).message}`);
    return carried;
  }
  for (const { id, proof } of standings) {
    const entry = `control:${id}`;
    // Only a control this gate would run is carried: one left out, a deep control on a landing gate, is not its to report.
    if (proof?.tree === undefined || !controls.has(entry) || evidence.has(entry)) continue;
    carried.set(entry, {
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
  if (carried.size > 0 && options.quiet !== true) {
    info(
      `${carried.size} of ${controls.size} declared control(s) stand as caught, their inputs unchanged, and are not run again; "fireforge gate --all-controls" runs every one.`
    );
  }
  return carried;
}

/**
 * Why the controls of a recorded result do not answer a gate, or undefined
 * when they do. A deep control that a landing result lists as carried is
 * not something that gate could have carried; such a result is not taken as
 * it stands, and the gate runs. Asked for every control (`--all-controls`),
 * the result must hold every control of the gate's scope as one that ran in
 * it: the landing controls, and every declared control when the gate runs
 * the deep entries. A control that was carried, reused, skipped or is not
 * in the result did not.
 *
 * @param found - The recorded result: its entries, and whether it ran the deep entries
 * @param declared - The declared entries
 * @param asked - What this gate asked for
 */
export function staleControls(
  found: { entries: readonly GateEntry[]; deep?: boolean | undefined },
  declared: readonly Declared[],
  asked: { allControls: boolean; deep: boolean }
): string | undefined {
  const controls = declared.filter((entry) => entry.id.startsWith('control:'));
  const left = new Set(controls.filter((entry) => entry.deep).map((entry) => entry.id));
  if (found.deep !== true) {
    const beyond = found.entries
      .filter((entry) => entry.carried !== undefined && left.has(entry.id))
      .map((entry) => entry.id);
    if (beyond.length > 0) {
      return `it lists ${beyond.join(', ')} as carried, and a landing gate leaves ${beyond.length === 1 ? 'that deep control' : 'those deep controls'} to the deep run`;
    }
  }
  if (!asked.allControls) return undefined;
  const ran = new Set(
    found.entries
      .filter(
        (entry) =>
          entry.carried === undefined && entry.reused !== true && entry.status !== 'skipped'
      )
      .map((entry) => entry.id)
  );
  const scope = controls.filter((entry) => asked.deep || !entry.deep);
  return scope.some((entry) => !ran.has(entry.id))
    ? 'not every control ran in it, and --all-controls asks for every one in its scope'
    : undefined;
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
