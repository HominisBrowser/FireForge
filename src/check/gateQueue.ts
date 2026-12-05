// SPDX-License-Identifier: EUPL-1.2
/**
 * Running the lanes, stress runs and native test entries of a gate, in the
 * workspace the gate holds and in further built workspaces of the pool that
 * are free.
 *
 * The entries stand in one queue. Each workspace takes the entry at the head
 * when it is free, so nothing is dealt in advance and a slow entry holds back
 * no other. In one workspace the queue is in the order declared; in several
 * the entries that took longest when they last ran come first, so the longest
 * does not start last and run alone at the end. A spare workspace takes
 * entries only once it is prepared from the gate's commit as the spare of
 * the controls is (`gateSpares.ts`); with none ready the entries run in turn
 * in the gate's own, as they do with `gate.laneWorkers` at 1 and in a
 * patch-mode project, which has one engine.
 *
 * A red entry does not stop the others. An interrupt does: no workspace
 * takes another entry, whether or not a sibling has recorded the interrupt
 * yet, and the gate ends once every entry at work has ended.
 * The host locks apply as they do in turn: a headed entry holds the display,
 * so headed entries follow each other whichever workspace runs them; the
 * quiet entries of the gate share the quiet lock, and a compile waits for
 * the last of them.
 *
 * While more than one workspace runs entries, the output of each entry is
 * held back and printed whole when the entry ends. What the harness and the
 * builds of the entry printed is held only up to a limit: an entry that
 * prints more shows the lines the gate itself wrote, and one line naming the
 * file in the entry's output directory that holds all of what was printed
 * since the entry began, the build and the set-up of the test backend
 * included, which the harness log does not have.
 */
import type { Workspace } from '../engine/index.js';
import { toError } from '../kernel/errors.js';
import { info, logWhole } from '../kernel/log.js';
import { isShuttingDown } from '../kernel/signals.js';
import type { Declared } from './gateEntries.js';
import { type SpareRun, withSpares } from './gateSpares.js';
import { interrupted } from './hostWatch.js';
import type { GateEntry } from './record.js';

/**
 * The most characters of harness and build output held for one entry while
 * entries run side by side: about what one test file and a build print.
 */
const HELD_OUTPUT = 512 * 1024;

/** What {@link runQueue} needs from the run it is part of. */
export interface QueueRun extends SpareRun {
  /** The workspace the gate holds. */
  workspace: Workspace;
  /** Runs one entry in a workspace and gives its entry of the result. It throws only an interrupt. */
  run: (entry: Declared, workspace: Workspace) => Promise<GateEntry>;
  /** The file, in the entry's output directory, that keeps the output cut from the held lines. */
  keptAt: (entry: Declared) => string;
  /** How long each entry took when it last ran, in milliseconds, by entry ID, where a result says. */
  durations?: ReadonlyMap<string, number> | undefined;
}

/** The entries with the longest recorded time first; one without a time keeps its declared place after them. */
function longestFirst(entries: readonly Declared[], times: QueueRun['durations']): Declared[] {
  const time = (entry: Declared): number => times?.get(entry.id) ?? -1;
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => time(b.entry) - time(a.entry) || a.index - b.index)
    .map(({ entry }) => entry);
}

/**
 * How many workspaces the entries may run in: `gate.laneWorkers`, and one
 * where the gate builds in full, since a spare is not given the full build
 * the gate's own workspace gets.
 */
function workersWanted(options: QueueRun, entries: number): number {
  const gate = options.project.config.gate;
  const wanted = Math.min(gate?.laneWorkers ?? 1, entries);
  if (wanted > 1 && gate?.build === 'full' && options.project.mode === 'source') {
    info(
      'Gate: the lanes run in turn in the workspace of the gate: gate.build is "full", and a further workspace is not given a full build.'
    );
    return 1;
  }
  return wanted;
}

/**
 * Runs the lanes, stress runs and native test entries of a gate, each to its
 * own entry of the result, in as many workspaces as `gate.laneWorkers`
 * allows and are free. A red entry does not stop the others. It returns once
 * every entry has ended in every workspace.
 *
 * @param entries - The declared entries to run, in the order declared
 * @param options - See {@link QueueRun}
 * @returns The entry of each, by ID
 * @throws The interrupt that ended an entry
 */
export async function runQueue(
  entries: readonly Declared[],
  options: QueueRun
): Promise<Map<string, GateEntry>> {
  const done = new Map<string, GateEntry>();
  if (entries.length === 0) return done;
  const wanted = workersWanted(options, entries.length);
  await withSpares(options, wanted - 1, 'lanes', async (spares) => {
    const workspaces = [options.workspace, ...spares];
    const together = workspaces.length > 1;
    if (together) {
      info(
        `Gate: ${entries.length} entries run in ${workspaces.length} workspaces at once ` +
          `(${workspaces.map((workspace) => `"${workspace.name}"`).join(', ')}), each taking the next when it is free; the output of each is printed whole when it ends.`
      );
    }
    const queue = together ? longestFirst(entries, options.durations) : [...entries];
    let stopped = false;
    const one = (entry: Declared, workspace: Workspace): Promise<GateEntry> => {
      if (!together) return options.run(entry, workspace);
      info(`Gate: ${entry.id} runs in workspace "${workspace.name}".`);
      return logWhole(() => options.run(entry, workspace), {
        limit: HELD_OUTPUT,
        keep: options.keptAt(entry),
        dropped: (lines, kept) =>
          `Gate: ${entry.id} printed ${lines} line(s) of output, more than are held while entries run side by side; ` +
          (kept === undefined ? 'they could not be written to a file.' : `they are in ${kept}.`),
      });
    };
    const work = async (workspace: Workspace): Promise<void> => {
      while (!stopped) {
        if (queue.length === 0) return;
        try {
          // An interrupt can arrive while the entry before was being saved, before any sibling has recorded it.
          if (isShuttingDown()) throw interrupted();
          const entry = queue.shift();
          if (entry === undefined) return;
          done.set(entry.id, await one(entry, workspace));
        } catch (error: unknown) {
          stopped = true;
          throw error;
        }
      }
    };
    const ended = await Promise.allSettled(workspaces.map(work));
    const failed = ended.find((result) => result.status === 'rejected');
    if (failed !== undefined) throw toError(failed.reason);
  });
  return done;
}
