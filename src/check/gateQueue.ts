// SPDX-License-Identifier: EUPL-1.2
/**
 * Runs the lanes, stress runs and native tests of a gate, in its own workspace and in the spare
 * ones that are ready. There are two waves: `quiet` entries start once every other entry has ended,
 * their validators and scene comparisons included, because they hold the host's browser slots
 * exclusively.
 *
 * Within a wave every browser of every workspace (`gate.browsers` each) takes the longest chunk
 * that waits, of any entry (`test/unitLine.ts`). An entry begins when a browser is free for its
 * first chunk. Where one entry runs at a time, the declared order stands. An entry that runs alone
 * begins in a workspace that is idle. A red entry stops nothing. An interrupt keeps every workspace
 * from starting anything more. The output of entries that run side by side is held and printed
 * whole, up to a limit.
 */
import type { Workspace } from '../engine/workspace.js';
import { info, logWhole } from '../kernel/log.js';
import { isShuttingDown } from '../kernel/signals.js';
import type { Project } from '../project/project.js';
import { type LineJob, ownLine, type UnitBrowsers, UnitLine } from '../test/unitLine.js';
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
  run: (entry: Declared, workspace: Workspace, browsers?: UnitBrowsers) => Promise<GateEntry>;
  /** The file, in the entry's output directory, that keeps the output cut from the held lines. */
  keptAt: (entry: Declared) => string;
  /** The browser slots of the host (`browserSlots` of `host.json`), when it sets them. */
  browserSlots?: number | undefined;
  /** How long each entry took when it last ran, in milliseconds, by entry ID, where a result says. */
  durations?: ReadonlyMap<string, number> | undefined;
  /**
   * Waited for before the first quiet entry starts, once the others have
   * ended. Set when the gate has another queue at work beside this one, in
   * another place: the output of every entry is then printed whole.
   */
  beforeQuiet?: (() => Promise<void>) | undefined;
}

/**
 * Whether further workspaces are no use to the lanes: the gate builds in
 * full, and a spare is not given the full build the gate's own workspace gets.
 */
export const buildsInFull = (project: Project): boolean =>
  project.config.gate?.build === 'full' && project.mode === 'source';

/**
 * How many workspaces the entries ask for, up to `gate.laneWorkers`. A lane
 * that requests more browsers than one workspace's `gate.browsers` asks for
 * several even when alone. `browserSlots` are those of the host, when it sets
 * them.
 */
export function laneWorkers(
  project: Project,
  entries: readonly Declared[],
  browserSlots = Number.POSITIVE_INFINITY
): number {
  const gate = project.config.gate;
  const perWorkspace = Math.max(1, gate?.browsers ?? 1);
  const demand = entries.reduce((sum, { browsers = 1 }) => {
    return sum + Math.max(1, Math.ceil(Math.min(browsers, browserSlots) / perWorkspace));
  }, 0);
  return Math.min(gate?.laneWorkers ?? 1, demand);
}

/**
 * Runs the lanes, stress runs and native test entries of a gate, each to its
 * own entry of the result, in as many workspaces as `gate.laneWorkers`
 * allows and are free. A red entry does not stop the others. It returns once
 * every entry has ended in every workspace.
 *
 * @throws The interrupt that ended an entry
 */
export async function runQueue(
  entries: readonly Declared[],
  options: QueueRun
): Promise<Map<string, GateEntry>> {
  const done = new Map<string, GateEntry>();
  if (entries.length === 0) return done;
  const { browserSlots, project } = options;
  const asked = laneWorkers(project, entries, browserSlots);
  const inTurn = asked > 1 && buildsInFull(project);
  if (inTurn) {
    info(
      'Gate: the lanes run in turn in the workspace of the gate: gate.build is "full", and a further workspace is not given a full build.'
    );
  }
  await withSpares(options, inTurn ? 0 : asked - 1, 'lanes', async (spares, late) => {
    const workspaces = [options.workspace, ...spares];
    const browsers = project.config.gate?.browsers ?? 1;
    let line: UnitLine | undefined;
    let finishLate!: () => void;
    const queueFinished = new Promise<void>((resolve) => {
      finishLate = resolve;
    });
    let allDone = false;
    late.onSpare(async (spare) => {
      if (allDone) return;
      info(`Gate: workspace "${spare.name}" joined the lanes.`);
      workspaces.push(spare);
      line?.addWorkspace(spare, browsers);
      await queueFinished;
    });
    const sideBySide = workspaces.length > 1 || (browsers > 1 && entries.length > 1);
    const together = options.beforeQuiet !== undefined || sideBySide || late.waiting;
    if (sideBySide) {
      const names = workspaces.map((workspace) => `"${workspace.name}"`).join(', ');
      const where =
        workspaces.length > 1
          ? `in ${workspaces.length} workspaces at once (${names})`
          : `in workspace ${names}`;
      const many = browsers > 1 ? `, up to ${browsers} browsers at work in each` : '';
      info(
        `Gate: ${entries.length} entries run ${where}${many}, each taking the next when it is free; the output of each is printed whole when it ends.`
      );
    }
    const one = (
      entry: Declared,
      workspace: Workspace,
      pool?: UnitBrowsers
    ): Promise<GateEntry> => {
      if (!together) return options.run(entry, workspace, pool);
      info(`Gate: ${entry.id} runs in workspace "${workspace.name}".`);
      return logWhole(() => options.run(entry, workspace, pool), {
        limit: HELD_OUTPUT,
        keep: options.keptAt(entry),
        dropped: (lines, kept) =>
          `Gate: ${entry.id} printed ${lines} line(s) of output, more than are held while entries run side by side; ` +
          (kept === undefined ? 'they could not be written to a file.' : `they are in ${kept}.`),
      });
    };
    const job = async (entry: Declared): Promise<LineJob> => ({
      // With one browser in one workspace an entry has to end, its validators included, before the next,
      // also while the gate has another place at work.
      most: workspaces.length > 1 || late.waiting || browsers > 1 ? entry.browsers : undefined,
      weight: together ? await expectedLength(entry, options) : -1,
      run: async (workspace, pool) => {
        // A lane may ask for more than its workspace holds, when further ones were to help and none came.
        done.set(entry.id, await one(entry, workspace, pool ?? ownLine(workspace, browsers)));
      },
    });
    try {
      for (const quiet of [false, true]) {
        const wave = entries.filter((entry) => (entry.quiet === true) === quiet);
        if (wave.length === 0) continue;
        const jobs: LineJob[] = [];
        for (const entry of wave) jobs.push(await job(entry));
        if (quiet) await options.beforeQuiet?.();
        if (isShuttingDown()) throw interrupted();
        line = new UnitLine(browserSlots);
        for (const workspace of workspaces) line.addWorkspace(workspace, browsers);
        await line.runAll(jobs);
      }
    } finally {
      allDone = true;
      finishLate();
    }
  });
  return done;
}

/**
 * How long a browser is at work at the entry's longest chunk, in milliseconds,
 * or the whole entry when it is not split; negative when nothing is recorded.
 */
async function expectedLength(
  entry: Declared,
  { workspace, durations }: QueueRun
): Promise<number> {
  // An entry whose tests cannot be planned says so when it runs.
  const chunk = await entry.longest?.(workspace).catch(() => undefined);
  return chunk ?? durations?.get(entry.id) ?? -1;
}
