// SPDX-License-Identifier: EUPL-1.2
/**
 * What the gate keeps between invocations.
 *
 * - The result of the last full run on a commit:
 *   `.fireforge/gate/<commit>/result.json`, beside the artifacts of that
 *   run. It belongs to one checkout and stands only for the tree and the
 *   FireForge build it was produced with.
 * - The decisions people recorded for a tree: one git ref per tree,
 *   `refs/fireforge/accepted/<tree>`, pointing at a JSON blob of the
 *   acceptances by ID. Refs are shared by every worktree of the repository.
 * - `refs/fireforge/verified`: the last commit that passed.
 */
import { basename, join } from 'node:path';

import { cliVersion } from '../cli/version.js';
import { readHostConfig } from '../engine/hostLocks.js';
import { readBlobs, writeBlobs } from '../git/objects.js';
import { updateRef } from '../git/refs.js';
import { resolveRevision } from '../git/repo.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { listDir, pathInfo, readTextIfExists, remove } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { parseJson, readJsonIfExists, stringifyJson, writeJson } from '../kernel/json.js';
import {
  acquireLock,
  COMMAND_WAIT_MS,
  type HeldLock,
  readLockStatus,
  tryAcquireLock,
  withLock,
} from '../kernel/lock.js';
import { info, verbose } from '../kernel/log.js';
import { isProcessAlive } from '../kernel/process/identity.js';
import { HOUR_MS, removable } from '../kernel/retention.js';
import { type Infer, s } from '../kernel/schema.js';
import type { Project } from '../project/project.js';
import { sceneCounts } from '../scenes/compare.js';

/** The ref a passed gate moves. */
export const VERIFIED_REF = 'refs/fireforge/verified';

/** The ref a passed gate that ran the deep entries moves as well. */
export const DEEP_REF = 'refs/fireforge/deep';

export const ACCEPTED_REF_PREFIX = 'refs/fireforge/accepted/';

/** A run's directory is named after its commit. */
const COMMIT_NAME = /^[0-9a-f]{40,64}$/;

/** The ways an entry can fail without judging the commit. */
const BLOCKED = ['lock-timeout', 'inconclusive', 'host', 'disk'] as const;

/**
 * Why an entry could not judge the commit, as opposed to judging it red: a
 * lock that did not come free, an engine that changed under it, (`host`) a
 * host that slept, lost its network or had no display awake during both of
 * its runs, or (`disk`) a volume with too little free space to start it.
 */
export type Blocked = (typeof BLOCKED)[number];

const disturbanceSchema = s.object({
  kind: s.enum(['suspended', 'network-lost', 'display-asleep', 'input']),
  /** Seconds into the run when it began. */
  after: s.int({ min: 0 }),
  /** How long it lasted, in seconds; absent for a network or display still away when the run ended. */
  seconds: s.int({ min: 0 }).optional(),
});

const loadSchema = s.object({
  /** Logical CPUs of the host; absent with the load average on a platform that has none. */
  cpus: s.int({ min: 1 }).optional(),
  /** One-minute load average when the entry started. */
  start: s.number({ min: 0 }).optional(),
  /** One-minute load average when it ended. */
  end: s.number({ min: 0 }).optional(),
  /** Highest one-minute load average sampled mid-entry, when it exceeded start and end. */
  peak: s.number({ min: 0 }).optional(),
  /** Seconds into the entry when `peak` was sampled. */
  peakAt: s.int({ min: 0 }).optional(),
  /** The busiest process outside the command's own tree, sampled when the load was above the CPU count. */
  busiest: s
    .object({ pid: s.int({ min: 1 }), name: s.string(), cpu: s.number({ min: 0 }) })
    .optional(),
  /** The other FireForge commands that held a pool workspace, the display or a build slot when the entry ended. */
  others: s
    .array(
      s.object({
        pid: s.int({ min: 1 }),
        /** What it runs, when its lease says: `gate`, `test`, `build`. */
        command: s.string().optional(),
        /** The checkout it was started from, when its lease says. */
        checkout: s.string().optional(),
        /** The pool workspace it holds. */
        workspace: s.string().optional(),
        /** It holds the display. */
        display: s.boolean().optional(),
        /** It holds a build slot: it is compiling. */
        build: s.boolean().optional(),
      })
    )
    .optional(),
  /** For an entry with a window: the least time in seconds since the host's last input at any reading while it ran. */
  idle: s.number({ min: 0 }).optional(),
  /** Milliseconds one `git status` took in an empty repository when the entry ended; absent when no reading was taken. */
  callMs: s.number({ min: 0 }).optional(),
  /** The limit (`slowCallMs` of `host.json`) the reading is held against. */
  limitMs: s.int({ min: 1 }).optional(),
});

/** What the host was doing while an entry ran, attached to an entry that did not pass. */
export type GateLoad = Infer<typeof loadSchema>;

const entrySchema = s.object({
  /** `check`, `build`, or `kind:id` of a declared lane, stress run, control or run. */
  id: s.string({ min: 1 }),
  status: s.enum(['pass', 'fail', 'skipped']),
  detail: s.string(),
  /** How long the entry ran, without the time it waited for a lock that was not free. */
  durationMs: s.number({ min: 0 }),
  /** How long the entry waited for locks that were not free; absent when it waited for none. */
  waitedMs: s.number({ min: 0 }).optional(),
  /** The entry's directory of logs and outputs, relative to the run's directory. */
  artifacts: s.string().optional(),
  /**
   * Set on a failed entry that could not run or could not be trusted for a
   * reason that says nothing about the commit: a lock that did not come free,
   * an engine that changed under the run, a host that slept, lost its
   * network or had no display awake during the run, or a volume with too
   * little free space to start the entry.
   */
  blocked: s.enum(BLOCKED).optional(),
  /** What to do next, when the error carried it. */
  hint: s.string().optional(),
  /** What the entry's validator found, when it rejected what the run produced. */
  findings: s.array(s.string()).optional(),
  /** How a negative control came out. */
  control: s.enum(['caught', 'missed', 'wrong-red', 'baseline-red', 'inconclusive']).optional(),
  /**
   * Where the green of a control's unmutated tests came from: `run` (the gate
   * ran them for the controls), `lane:<id>` or `stress:<id>` (that entry of
   * the same gate passed them on the same engine), or `recorded`.
   */
  baseline: s.string().optional(),
  /**
   * For a control of a gate that lays controls over clones
   * (`gate.controlOverlay`), how the mutation of its judged run reached the
   * browser: `overlay` (over a clone of the built application) or `engine`.
   */
  via: s.enum(['overlay', 'engine']).optional(),
  /** When the entry ended (ISO). On a reused entry, when it ended in the run it was taken from. */
  ranAt: s.string().optional(),
  /** Set on an entry taken from an earlier run of the same commit instead of run. */
  reused: s.boolean().optional(),
  /**
   * Set on a control that was not run because a proof of it stands: it was
   * caught on `tree`, and none of its inputs changed between that tree and
   * the gated one.
   */
  carried: s
    .object({
      tree: s.string({ min: 1 }),
      commit: s.string().optional(),
      /** When it was caught (ISO). */
      at: s.string(),
      /** `shared`: from the ref every worktree reads; `local`: from this checkout's record. */
      source: s.enum(['shared', 'local']),
    })
    .optional(),
  /**
   * Set on a lane or stress run that was not run because a pass of it at an
   * ancestor stands: it passed on `commit`, and nothing it is owed by changed
   * between that commit and the gated one (`why`).
   */
  stood: s
    .object({
      commit: s.string({ min: 1 }),
      tree: s.string({ min: 1 }),
      /** When it passed (ISO). */
      at: s.string(),
      why: s.string(),
    })
    .optional(),
  /** The host load around an entry that was red, blocked or interrupted; informs, judges nothing. */
  load: loadSchema.optional(),
  /**
   * Set on an entry that ran twice: its first run was red while the host
   * slept, lost its network or had no display awake, so the second run decided. `detail` is the
   * first run's, `artifacts` where its output was kept, relative to the run's
   * directory.
   */
  rerun: s
    .object({
      detail: s.string(),
      disturbed: s.array(disturbanceSchema),
      artifacts: s.string().optional(),
    })
    .optional(),
  /** What the host did during the run a `blocked: host` entry reports. */
  disturbed: s.array(disturbanceSchema).optional(),
  /** Untouched test files that failed under high host load (> 2x CPUs) and passed on a single isolated rerun. */
  flaky: s.array(s.string()).optional(),
  /**
   * Set on a red entry that was not run again though the host was disturbed:
   * which test files failed, when the last of them ended, and what the host
   * did only after.
   */
  notExcused: s.string().optional(),
  /**
   * Set on a lane that declares scenes and whose scenes were compared, or
   * found without a baseline to compare them with.
   */
  scenes: s
    .object({
      /** The commit whose stored scenes they were compared with; absent when there was none. */
      baseline: s.string().optional(),
      /** Changed, resized, added and removed scenes together. */
      differing: s.int({ min: 0 }),
      counts: sceneCounts,
      /** The page showing them side by side, relative to the run's directory. */
      page: s.string().optional(),
    })
    .optional(),
});

/** One thing a gate run did and how it ended. */
export type GateEntry = Infer<typeof entrySchema>;

const notRunSchema = s.object({
  /** `kind:id` of the declared entry. */
  id: s.string({ min: 1 }),
  /**
   * `not-owed`: a lane whose `paths` no change since the commit that proved
   * it matches. `deep`: an entry a landing gate leaves to a deep run.
   * `deferred`: a control owed a run that the change does not affect
   * directly, which a landing gate leaves to the deep run.
   */
  state: s.enum(['not-owed', 'deep', 'deferred']),
  why: s.string(),
});

/** A declared entry a gate left out, which does not count against the commit. */
export type NotRun = Infer<typeof notRunSchema>;

const resultSchema = s.object({
  commit: s.string({ min: 1 }),
  tree: s.string({ min: 1 }),
  /** The FireForge build that produced the result, as `fireforge version` prints it. */
  tool: s.string({ min: 1 }),
  finishedAt: s.string(),
  pass: s.boolean(),
  entries: s.array(entrySchema),
  /** Hash of the gate declaration the run was made under; a resume needs it to match. */
  declaration: s.string().optional(),
  /** The declared entries the run left out: lanes the change did not owe, and deep entries. */
  notRun: s.array(notRunSchema).optional(),
  /** Whether the run included the deep entries. */
  deep: s.boolean().optional(),
  /** How long the run took by the clock, in milliseconds, its waits included. */
  durationMs: s.number({ min: 0 }).optional(),
});

/** The recorded result of a full gate run. */
export type GateResult = Infer<typeof resultSchema>;

/**
 * The directory holding a commit's gate result and artifacts.
 *
 * @param project - The project
 * @param commit - The commit the gate ran on
 */
export function gateDir(project: Project, commit: string): string {
  return join(project.paths.stateDir, 'gate', commit);
}

/**
 * The recorded result of a commit, when it still stands: produced by this
 * FireForge build for the tree the commit has.
 *
 * @param project - The project
 * @param commit - The commit
 * @param tree - The commit's tree
 */
export async function readResult(
  project: Project,
  commit: string,
  tree: string
): Promise<GateResult | undefined> {
  const path = join(gateDir(project, commit), 'result.json');
  const result = await readJsonIfExists(path, resultSchema).catch(() => undefined);
  // A result filed under another commit's directory, or copied into this one, is not this commit's.
  return result?.commit === commit && result.tree === tree && result.tool === (await cliVersion())
    ? result
    : undefined;
}

/**
 * Records the result of a full run.
 *
 * @param project - The project
 * @param result - What ran, without the version, which is this one
 */
export async function writeResult(
  project: Project,
  result: Omit<GateResult, 'tool' | 'finishedAt'>
): Promise<GateResult> {
  const complete = {
    ...result,
    tool: await cliVersion(),
    finishedAt: new Date().toISOString(),
  };
  await writeJson(join(gateDir(project, result.commit), 'result.json'), complete);
  return complete;
}

/**
 * How long each entry took when it last ran, in milliseconds, from the
 * results this checkout keeps: of the results in which an entry ran to a
 * judgement, the newest gives its time.
 *
 * @param project - The project
 */
export async function recordedDurations(project: Project): Promise<Map<string, number>> {
  const root = join(project.paths.stateDir, 'gate');
  const results: GateResult[] = [];
  for (const entry of await listDir(root)) {
    if (entry.kind !== 'directory' || !COMMIT_NAME.test(entry.name)) continue;
    const path = join(root, entry.name, 'result.json');
    const result = await readJsonIfExists(path, resultSchema).catch(() => undefined);
    if (result !== undefined) results.push(result);
  }
  const times = new Map<string, number>();
  // Oldest first, so the newest result that holds a time for an entry is the one that stays.
  for (const result of results.sort((a, b) => a.finishedAt.localeCompare(b.finishedAt))) {
    for (const entry of result.entries) {
      if (entry.status === 'skipped' || entry.blocked !== undefined) continue;
      // A carried control and an entry that stood on an earlier pass ran nothing in that run.
      if (entry.carried === undefined && entry.stood === undefined) {
        times.set(entry.id, entry.durationMs);
      }
    }
  }
  return times;
}

const runSchema = s.object({
  /** The commit the run judges; for a feedback run, the name of its directory of outputs. */
  commit: s.string({ min: 1 }),
  tree: s.string({ min: 1 }),
  tool: s.string({ min: 1 }),
  declaration: s.string(),
  /** The process running the gate. */
  pid: s.int({ min: 1 }),
  startedAt: s.string(),
  /** Whether the run does all the gate's work; a run of changed controls only is not one to resume. */
  full: s.boolean(),
  /** Entries the run does, the check and the build included. */
  total: s.int({ min: 0 }),
  /** The entry the run is on, read from a record that has no `running`; a gate writes `running`. */
  current: s.object({ id: s.string(), position: s.int({ min: 1 }), since: s.string() }).optional(),
  /** Every entry at work, in the order they started, each with the workspace it runs in. */
  running: s
    .array(
      s.object({
        id: s.string(),
        position: s.int({ min: 1 }),
        since: s.string(),
        workspace: s.string().optional(),
      })
    )
    .optional(),
  /** The entry an interrupt ended, with the host load around it. */
  interrupted: s.object({ id: s.string(), at: s.string(), load: loadSchema.optional() }).optional(),
  /** What has ended so far, in the order it ended. */
  entries: s.array(entrySchema),
  /** A feedback run: when it ended. Its record stays, as what `gate status` says the run came to. */
  endedAt: s.string().optional(),
});

/** What a gate run keeps while it works, and leaves behind when it is killed. */
export type RunRecord = Infer<typeof runSchema>;

const RUN_RECORD = 'progress.json';
const runRecordPath = (project: Project, commit: string): string =>
  join(gateDir(project, commit), RUN_RECORD);

/**
 * A short hash of what the gate declares. A run is resumed only under the
 * declaration it was made under.
 *
 * @param gate - The `gate` section of the configuration
 */
export function declarationHash(gate: unknown): string {
  return hash(stringifyJson(gate ?? null, { sortKeys: true })).slice(0, 16);
}

/** What a run records as it goes. Every write is advisory: one that fails is dropped. */
export interface RunRecorder {
  /** The run is starting this entry, in the workspace of that name. */
  begin(id: string, workspace?: string): Promise<void>;
  /** This entry ended. */
  complete(entry: GateEntry): Promise<void>;
  /** Several verified entries ended as one batch, written in one progress save. */
  completeMany?(entries: readonly GateEntry[]): Promise<void>;
  /** An interrupt ended the entry it was on. */
  interrupted(id: string, load: GateLoad | undefined): Promise<void>;
  /** The run ended and its result is recorded: the record of the work in flight goes. */
  close(): Promise<void>;
  /** Asked before an entry starts: why it must not start, or undefined when it may. */
  halted?(): Promise<string | undefined>;
}

/** What a run tells {@link openRunRecord} about itself. */
export interface RunPlan {
  commit: string;
  tree: string;
  declaration: string;
  /** Whether the run does all the gate's work. */
  full: boolean;
  /** Every entry the run reports, in order. */
  order: readonly string[];
  /** Entries taken from an earlier run, already ended. */
  carried: readonly GateEntry[];
  /** A feedback run: its record stays when the run ends, in its directory of outputs. */
  feedback?: true;
}

/**
 * Starts the record of a run: `progress.json` beside its artifacts, rewritten
 * atomically each time an entry starts or ends. It is what `gate status` reads
 * to say which entry a running gate is on, and what the next gate of the commit
 * reads after the run is killed. It never blocks or fails the run.
 *
 * @param project - The project
 * @param plan - See {@link RunPlan}
 * @returns The recorder; `saved` says whether the record, with the entries it carries, is on disk
 */
export async function openRunRecord(
  project: Project,
  plan: RunPlan
): Promise<RunRecorder & { saved: boolean }> {
  const path = runRecordPath(project, plan.commit);
  const record: RunRecord = {
    commit: plan.commit,
    tree: plan.tree,
    tool: await cliVersion().catch(() => 'unknown'),
    declaration: plan.declaration,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    full: plan.full,
    total: plan.order.length,
    entries: [...plan.carried],
  };
  // One write at a time, in the order asked: entries that run side by side end in any order.
  let writing: Promise<unknown> = Promise.resolve();
  const save = (): Promise<boolean> => {
    const text = { ...record, entries: [...record.entries] };
    const written = writing.then(async () => {
      try {
        await writeJson(path, text);
        return true;
      } catch (error: unknown) {
        verbose(`The progress of the gate run was not recorded: ${String(error)}`);
        return false;
      }
    });
    writing = written;
    return written;
  };
  const saved = await save();
  // Several entries run at once: the run is on the one that started first, and names them all.
  const running = new Map<string, NonNullable<RunRecord['running']>[number]>();
  const show = (): void => {
    const all = [...running.values()];
    if (all.length === 0) delete record.running;
    else record.running = all;
  };
  return {
    saved,
    async begin(id, workspace) {
      running.set(id, {
        id,
        position: Math.max(1, plan.order.indexOf(id) + 1),
        since: new Date().toISOString(),
        ...(workspace === undefined ? {} : { workspace }),
      });
      show();
      await save();
    },
    async complete(entry) {
      running.delete(entry.id);
      show();
      const existing = record.entries.findIndex((other) => other.id === entry.id);
      if (existing === -1) record.entries.push(entry);
      else record.entries[existing] = entry;
      await save();
    },
    async completeMany(entries) {
      if (entries.length === 0) return;
      for (const entry of entries) {
        running.delete(entry.id);
        const existing = record.entries.findIndex((other) => other.id === entry.id);
        if (existing === -1) record.entries.push(entry);
        else record.entries[existing] = entry;
      }
      show();
      await save();
    },
    async interrupted(id, load) {
      // Only the entry the interrupt ended leaves the running ones: its siblings end by their own notes.
      running.delete(id);
      show();
      // Of several entries an interrupt ended at once, the record names the one whose note came first.
      record.interrupted ??= {
        id,
        at: new Date().toISOString(),
        ...(load === undefined ? {} : { load }),
      };
      await save();
    },
    async close() {
      if (plan.feedback === true) {
        record.endedAt = new Date().toISOString();
        await save();
        return;
      }
      await writing;
      await remove(path).catch(() => undefined);
    },
  };
}

/**
 * Starts the record of a feedback run, in its directory of outputs where a
 * commit's run has its own. `gate status` reads it to name the entries at
 * work and, once the run has ended, how it ended ({@link readFeedbackEnds}).
 * It is the record of no commit, and nothing a gate reads.
 *
 * @param project - The project
 * @param dir - The run's directory, from {@link withFeedbackDir}
 * @param order - Every entry the run reports, in order
 */
export function openFeedbackRecord(
  project: Project,
  dir: string,
  order: readonly string[]
): Promise<RunRecorder> {
  const name = basename(dir);
  const plan = { commit: name, tree: name, declaration: '', full: false, order, carried: [] };
  return openRunRecord(project, { ...plan, feedback: true });
}

/** Where a running gate is, from its record. */
export interface RunPosition {
  /** The entry it is on. */
  id: string;
  /** Its place among the entries of the run, from 1. */
  position: number;
  total: number;
  /** When the entry started. */
  since: string;
}

/** One entry a running gate is at work on, with the workspace it runs in when the record says. */
export type RunningEntry = RunPosition & { workspace?: string };

/**
 * A running entry as the JSON documents show it: the workspace is `null`
 * when the record does not say.
 *
 * @param entry - From {@link readRunPositions}
 */
export function runningEntryJson(entry: RunningEntry): {
  id: string;
  position: number;
  total: number;
  since: string;
  workspace: string | null;
} {
  return {
    id: entry.id,
    position: entry.position,
    total: entry.total,
    since: entry.since,
    workspace: entry.workspace ?? null,
  };
}

/**
 * The entries the gate run of `pid` on `commit` is at work on, in the order
 * they started, when its record says. A record another process wrote does
 * not count.
 *
 * @param project - The project
 * @param commit - The commit being gated, or the name of a feedback run's directory
 * @param pid - The process holding the run
 */
export async function readRunPositions(
  project: Project,
  commit: string,
  pid: number
): Promise<RunningEntry[]> {
  return (await readRunState(project, commit, pid)).entries;
}

/** The entries a running gate is at work on, and those that ended red so far. */
async function readRunState(
  project: Project,
  commit: string,
  pid: number
): Promise<{ entries: RunningEntry[]; reds: GateEntry[] }> {
  const record = await readJsonIfExists(runRecordPath(project, commit), runSchema).catch(
    () => undefined
  );
  if (record?.pid !== pid || record.commit !== commit) return { entries: [], reds: [] };
  // A record that names only the entry it is on names one entry.
  const running = record.running ?? (record.current === undefined ? [] : [record.current]);
  return {
    entries: running.map((entry) => ({ ...entry, total: record.total })),
    reds: record.entries.filter((entry) => entry.status === 'fail' && entry.blocked === undefined),
  };
}

/** A run that ended without a result: its process is gone and its record is left. */
export interface EndedRun {
  /** The process that ran it. */
  pid: number;
  /** When it started (ISO). */
  startedAt: string;
  /** The entries it was at work on when it ended, or the one an interrupt ended; none between two entries. */
  entries: string[];
  /** How many entries had ended, of `total`. */
  ended: number;
  total: number;
}

/**
 * The run of `commit` that ended without a verdict, when there is one: its
 * record names a process that no longer exists, and no result was written.
 *
 * @param project - The project
 * @param commit - The commit
 */
export async function readEndedRun(
  project: Project,
  commit: string
): Promise<EndedRun | undefined> {
  const record = await readJsonIfExists(runRecordPath(project, commit), runSchema).catch(
    () => undefined
  );
  if (record?.commit !== commit || isProcessAlive(record.pid)) return undefined;
  // Read last: a gate writes its result before it removes its record and ends.
  if ((await pathInfo(join(gateDir(project, commit), 'result.json'))) !== undefined) {
    return undefined;
  }
  const atWork = record.running ?? (record.current === undefined ? [] : [record.current]);
  const interrupted = record.interrupted === undefined ? [] : [record.interrupted.id];
  return {
    pid: record.pid,
    startedAt: record.startedAt,
    entries: atWork.length > 0 ? atWork.map((entry) => entry.id) : interrupted,
    ended: record.entries.length,
    total: record.total,
  };
}

/** The entries of an earlier full run of the commit that a later gate may take passes from. */
export interface Resumable {
  entries: GateEntry[];
  /** What the run was: `finished`, or `interrupted` when it was killed before its result. */
  how: 'finished' | 'interrupted';
  /** When it ended (finished) or started (interrupted). */
  at: string;
}

/**
 * The recorded full run of a commit that a later gate may continue, or why
 * there is none: it must be for this commit's tree, this FireForge build and
 * the same gate declaration.
 *
 * @param project - The project
 * @param commit - The commit
 * @param tree - Its tree
 * @param declaration - {@link declarationHash} of the gate as declared now
 */
export async function readResumable(
  project: Project,
  commit: string,
  tree: string,
  declaration: string
): Promise<Resumable | { why: string }> {
  const tool = await cliVersion();
  const finished = await readJsonIfExists(
    join(gateDir(project, commit), 'result.json'),
    resultSchema
  ).catch(() => undefined);
  const killed = await readJsonIfExists(runRecordPath(project, commit), runSchema).catch(
    () => undefined
  );
  const source =
    finished === undefined
      ? killed === undefined || !killed.full
        ? undefined
        : { ...killed, how: 'interrupted' as const, at: killed.startedAt }
      : { ...finished, how: 'finished' as const, at: finished.finishedAt };
  if (source === undefined)
    return { why: 'no full run of this commit is recorded in this checkout' };
  if (source.commit !== commit) return { why: 'the recorded run is of another commit' };
  if (source.tree !== tree) return { why: 'the recorded run is for another tree' };
  if (source.tool !== tool) {
    return { why: `the recorded run was made by FireForge ${source.tool}, this is ${tool}` };
  }
  if (source.declaration !== declaration) {
    return { why: 'the gate declaration changed since the recorded run' };
  }
  return { entries: source.entries, how: source.how, at: source.at };
}

/** Whether a commit's directory still holds the output an entry names. */
export async function hasArtifacts(
  project: Project,
  commit: string,
  entry: GateEntry
): Promise<boolean> {
  return (
    entry.artifacts === undefined ||
    (await pathInfo(join(gateDir(project, commit), entry.artifacts))) !== undefined
  );
}

/**
 * Removes the record of a result that a resumed run is about to replace, once
 * the new run's own record holds everything the old one did.
 *
 * @param project - The project
 * @param commit - The commit
 */
export async function dropResult(project: Project, commit: string): Promise<void> {
  await remove(join(gateDir(project, commit), 'result.json'));
}

const GATE_LOCK_PREFIX = '.lock-';
/** Directories a feedback run can write at once; the first is `feedback/`. */
const FEEDBACK_SLOTS = 4;
const feedbackName = (slot: number): string => (slot === 0 ? 'feedback' : `feedback-${slot}`);

const gateRoot = (project: Project): string => join(project.paths.stateDir, 'gate');

/** Where the last gate started detached in the checkout is named until it holds its run slot. */
export const detachedPidFile = (project: Project): string =>
  join(gateRoot(project), 'detached.pid');

/** The lock over the start of a detached gate: its log and {@link detachedPidFile}. */
export const detachedLock = (project: Project): string => join(gateRoot(project), 'detached.lock');

/** Parses a `detached.pid` file (`<pid> <start>` or legacy `<pid>`). */
export function parseDetachedPid(text: string): { pid: number; start?: string } | undefined {
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  const space = trimmed.indexOf(' ');
  const pidText = space < 0 ? trimmed : trimmed.slice(0, space);
  const start = space < 0 ? undefined : trimmed.slice(space + 1).trim() || undefined;
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  return start === undefined ? { pid } : { pid, start };
}

/** Takes the gate `pid` out of {@link detachedPidFile} once it has started or ended; one started after it stays named. */
export async function forgetDetached(project: Project, pid: number): Promise<void> {
  const path = detachedPidFile(project);
  const names = async (): Promise<boolean> => {
    const text = await readTextIfExists(path);
    return text !== undefined && parseDetachedPid(text)?.pid === pid;
  };
  try {
    if (!(await names())) return;
    await withLock(
      detachedLock(project),
      { label: 'detached gate log', waitMs: 5_000 },
      async () => {
        if (await names()) await remove(path);
      }
    );
  } catch (error: unknown) {
    verbose(`${path} still names a gate that has started: ${toError(error).message}`);
  }
}

/** The slot a commit's runs hold: a run of any commit with the same two leading characters shares it. */
const commitLock = (project: Project, commit: string): string =>
  join(gateRoot(project), `${GATE_LOCK_PREFIX}${commit.slice(0, 2)}`);

/**
 * Runs `body` as the one gate run on a commit in this checkout. A second gate
 * on the same commit waits for the first, and then finds its recorded result,
 * instead of erasing the logs the first is still writing.
 *
 * @param project - The project
 * @param commit - The commit about to be gated
 * @param waitMs - How long to wait for the other run (default as long as a run takes)
 * @param body - The work
 * @throws `lock-timeout` (exit code 15) when the other run did not finish in time
 */
export async function withGateRun<T>(
  project: Project,
  commit: string,
  waitMs: number | undefined,
  body: () => Promise<T>
): Promise<T> {
  const slot = commitLock(project, commit);
  const short = commit.slice(0, 12);
  const holder = (await readLockStatus(slot).catch(() => undefined))?.holders[0];
  let label = `gate run of ${short}`;
  if (holder !== undefined) {
    const other = holder.info['commit'];
    const same = other === commit;
    const where = describeRunning(
      holder.pid,
      holder.requestedAt,
      await readRunPositions(project, other ?? commit, holder.pid)
    );
    label = same
      ? `running gate of this same commit (${short})`
      : `running gate of ${other?.slice(0, 12) ?? 'another commit'}, which shares this commit's run slot`;
    info(
      same
        ? `A gate of this commit is already running (${where}); waiting for it and then reading its recorded result.`
        : `A gate of ${other?.slice(0, 12) ?? 'another commit'} is running (${where}) and shares this commit's run slot; waiting for it.`
    );
  }
  const lock = await acquireLock(slot, {
    label,
    waitMs: waitMs ?? COMMAND_WAIT_MS,
    info: { command: 'gate', commit },
  });
  try {
    await forgetDetached(project, process.pid);
    return await body();
  } finally {
    await lock.release();
  }
}

/**
 * How a running gate reads in a message: its process, since when, and the
 * entries it is at work on.
 *
 * @param pid - The process
 * @param since - When it asked for the run slot
 * @param entries - The entries it is on, when it recorded any
 */
export function describeRunning(
  pid: number,
  since: string,
  entries: readonly RunPosition[]
): string {
  const on = entries
    .map((entry) => `${entry.id} (entry ${entry.position} of ${entry.total}, since ${entry.since})`)
    .join(' and ');
  return `PID ${pid}, since ${since}${on === '' ? '' : `, on ${on}`}`;
}

/** A gate run found in the checkout. */
export interface RunningGate {
  pid: number;
  /** When the process asked for the run slot. */
  since: string;
  /** A full run of a commit, or a `--lane` feedback run. */
  kind: 'full' | 'feedback';
  /** The commit a full run judges, when its holder said. */
  commit?: string;
  /** The entry it is on, when it recorded one: of several at work, the one that started first. */
  entry?: RunPosition;
  /** Every entry it is at work on, in the order they started; empty when it recorded none. */
  entries: RunningEntry[];
  /** The entries that have ended red for its verdict so far, in the order they ended; a blocked one is not red. */
  reds: GateEntry[];
}

/**
 * How many gates wait in line for the run slot of `commit` in this checkout,
 * read without joining the line. The slot is shared by the commits with the
 * same two leading characters, and a ticket does not say its commit, so a
 * gate of such a commit counts too.
 *
 * @param project - The project
 * @param commit - The commit
 */
export async function queuedRuns(project: Project, commit: string): Promise<number> {
  return (await readLockStatus(commitLock(project, commit))).waiting;
}

/** A running gate with the kernel birth identity recorded on its lock, when present. */
export interface RunningGateIdentity extends RunningGate {
  start?: string;
}

/**
 * The gates running in this checkout right now, carrying the birth identity
 * stored in each lock record so callers can signal them safely without
 * re-probing a potentially reused PID.
 *
 * @param project - The project
 */
export async function readRunningGateIdentities(project: Project): Promise<RunningGateIdentity[]> {
  const found: RunningGateIdentity[] = [];
  for (const slot of await listDir(gateRoot(project))) {
    if (slot.kind !== 'directory' || !slot.name.startsWith(GATE_LOCK_PREFIX)) continue;
    const status = await readLockStatus(join(gateRoot(project), slot.name)).catch(() => undefined);
    for (const holder of status?.holders ?? []) {
      if (holder.info['command'] !== 'gate') continue;
      const commit = holder.info['commit'];
      const feedback = slot.name.startsWith(`${GATE_LOCK_PREFIX}feedback`);
      // A feedback run keeps its record in its directory of outputs, which is named as its lock is.
      const run = feedback ? slot.name.slice(GATE_LOCK_PREFIX.length) : commit;
      const { entries, reds } =
        run === undefined
          ? { entries: [], reds: [] }
          : await readRunState(project, run, holder.pid);
      const [first] = entries;
      const entry =
        first === undefined
          ? undefined
          : { id: first.id, position: first.position, total: first.total, since: first.since };
      found.push({
        pid: holder.pid,
        ...(holder.start === undefined ? {} : { start: holder.start }),
        since: holder.requestedAt,
        kind: feedback ? 'feedback' : 'full',
        ...(commit === undefined ? {} : { commit }),
        ...(entry === undefined ? {} : { entry }),
        entries,
        reds,
      });
    }
  }
  return found;
}

/**
 * The gates running in this checkout right now, read from the locks without
 * taking or changing any.
 *
 * @param project - The project
 */
export async function readRunningGates(project: Project): Promise<RunningGate[]> {
  return (await readRunningGateIdentities(project)).map((gate) => {
    const copy: RunningGateIdentity = { ...gate };
    delete copy.start;
    return copy;
  });
}

/**
 * Runs `body` with a directory for the outputs of a feedback run: `feedback/`,
 * or `feedback-<n>/` while another feedback run holds it. What it holds
 * stays: an entry replaces its own directory when it runs, so every other
 * entry's is what the last run of that entry wrote. No other run touches the
 * directory until `body` ends.
 *
 * @param project - The project
 * @param waitMs - How long to wait when every directory is in use (default as long as a run takes)
 * @param body - The work, given the directory
 * @throws `lock-timeout` (exit code 15) when every directory stayed in use
 */
export async function withFeedbackDir<T>(
  project: Project,
  waitMs: number | undefined,
  body: (dir: string) => Promise<T>
): Promise<T> {
  const lockOf = (slot: number): string =>
    join(gateRoot(project), `${GATE_LOCK_PREFIX}feedback${slot === 0 ? '' : `-${slot}`}`);
  let held: { lock: HeldLock; slot: number } | undefined;
  for (let slot = 0; slot < FEEDBACK_SLOTS && held === undefined; slot += 1) {
    const lock = await tryAcquireLock(lockOf(slot), {
      label: 'feedback outputs',
      info: { command: 'gate' },
    });
    if (lock !== undefined) held = { lock, slot };
  }
  held ??= {
    lock: await acquireLock(lockOf(0), {
      label: 'feedback outputs',
      waitMs: waitMs ?? COMMAND_WAIT_MS,
      info: { command: 'gate' },
    }),
    slot: 0,
  };
  try {
    await forgetDetached(project, process.pid);
    return await body(join(gateRoot(project), feedbackName(held.slot)));
  } finally {
    await held.lock.release();
  }
}

/** A feedback run that is over, as the record in its directory of outputs says. */
export interface FeedbackEnd {
  /** Its directory of outputs. */
  dir: string;
  pid: number;
  startedAt: string;
  /** When it ended, or null when its process is gone without having ended. */
  endedAt: string | null;
  /** Whether it ended with every entry passed. */
  pass: boolean;
  /** What ended in it, of `total` entries, the build included. */
  entries: GateEntry[];
  total: number;
}

/**
 * The last feedback run of each feedback directory, when it is over.
 *
 * @param project - The project
 */
export async function readFeedbackEnds(project: Project): Promise<FeedbackEnd[]> {
  const found: FeedbackEnd[] = [];
  for (let slot = 0; slot < FEEDBACK_SLOTS; slot += 1) {
    const dir = join(gateRoot(project), feedbackName(slot));
    const record = await readJsonIfExists(join(dir, RUN_RECORD), runSchema).catch(() => undefined);
    if (record === undefined) continue;
    const { pid, startedAt, endedAt = null, entries, total } = record;
    if (endedAt === null && isProcessAlive(pid)) continue;
    const pass =
      endedAt !== null && entries.length === total && entries.every((e) => e.status === 'pass');
    found.push({ dir, pid, startedAt, endedAt, pass, entries, total });
  }
  return found;
}

/**
 * Empties the directory a run on `commit` writes to and drops the oldest
 * other runs past the number a checkout keeps. Call it inside
 * {@link withGateRun}; a run another gate still holds is never dropped.
 *
 * @param project - The project
 * @param commit - The commit about to be gated
 * @param options - `keep` leaves the commit's own directory as it is, for a run that resumes one;
 *   `spare` names other commits whose directories the run reads, which are not dropped
 */
export async function prepareGateDir(
  project: Project,
  commit: string,
  options: { keep?: boolean; spare?: readonly string[] } = {}
): Promise<string> {
  const root = gateRoot(project);
  const { keepGateRuns, keepRunsHours } = await readHostConfig(project.host);
  const dated: { name: string; mtimeMs: number | undefined }[] = [];
  for (const entry of await listDir(root)) {
    if (entry.kind !== 'directory' || entry.name === commit || !COMMIT_NAME.test(entry.name)) {
      continue;
    }
    if (options.spare?.includes(entry.name) === true) continue;
    dated.push({
      name: entry.name,
      mtimeMs: (await pathInfo(join(root, entry.name)))?.mtimeMs,
    });
  }
  // The run about to start counts as one of the kept.
  for (const stale of removable(dated, keepGateRuns - 1, keepRunsHours * HOUR_MS, Date.now())) {
    const slot = commitLock(project, stale.name);
    // The slot this run holds covers every commit sharing it; another is free only when it can be taken.
    const lock = slot === commitLock(project, commit) ? undefined : await tryAcquireLock(slot);
    if (lock === undefined && slot !== commitLock(project, commit)) continue;
    try {
      await remove(join(root, stale.name));
    } finally {
      await lock?.release();
    }
  }
  if (options.keep !== true) await remove(gateDir(project, commit));
  return gateDir(project, commit);
}

const acceptanceSchema = s.object({
  /** Who decided: the repository's `user.name`, else the login name. */
  by: s.string(),
  at: s.string(),
  note: s.string(),
  /** The commit that was checked out when the decision was recorded. */
  commit: s.string(),
  /**
   * For an acceptance a scene comparison decides: per lane, the commit the
   * scenes were compared with (null when there was none), the names of the
   * scenes that differed and a digest of each capture, which is what the
   * person accepted: the acceptance stands only for that.
   */
  scenes: s
    .array(
      s.object({
        lane: s.string(),
        baseline: s.union(s.string(), s.literal(null)),
        changed: s.array(s.string()),
        resized: s.array(s.string()),
        added: s.array(s.string()),
        removed: s.array(s.string()),
        /**
         * A digest of the capture file of each changed, resized and added
         * scene, by name: the pictures the person looked at.
         */
        digests: s.record(s.string()).optional(),
      })
    )
    .optional(),
});

/** One recorded decision. */
export type Acceptance = Infer<typeof acceptanceSchema>;

/** The decisions recorded for a tree, as stored. */
export const acceptancesSchema = s.record(acceptanceSchema);

async function readAcceptanceBlob(
  repository: string,
  tree: string
): Promise<{ blob: string | undefined; accepted: Record<string, Acceptance> }> {
  const blob = await resolveRevision(repository, `${ACCEPTED_REF_PREFIX}${tree}`);
  if (blob === undefined) return { blob, accepted: {} };
  const content = (await readBlobs(repository, [blob])).get(blob);
  const source = `${ACCEPTED_REF_PREFIX}${tree}`;
  return {
    blob,
    accepted: acceptancesSchema.parse(parseJson(content?.toString('utf8') ?? '{}', { source }), {
      source,
    }),
  };
}

/**
 * The decisions recorded for a tree, by acceptance ID.
 *
 * @param repository - The repository's top directory
 * @param tree - The tree
 */
export async function readAcceptances(
  repository: string,
  tree: string
): Promise<Record<string, Acceptance>> {
  return (await readAcceptanceBlob(repository, tree)).accepted;
}

/**
 * Records a decision for a tree, replacing an earlier one with the same ID.
 *
 * @param repository - The repository's top directory
 * @param tree - The tree the decision is about
 * @param id - The acceptance ID
 * @param acceptance - Who, when, and their note
 * @throws `gate-accept-raced` (exit code 4) when another decision for the
 *   tree was recorded at the same moment
 */
export async function recordAcceptance(
  repository: string,
  tree: string,
  id: string,
  acceptance: Acceptance,
  options?: { ifAbsent?: boolean }
): Promise<boolean> {
  const { blob, accepted } = await readAcceptanceBlob(repository, tree);
  if (options?.ifAbsent === true && Object.hasOwn(accepted, id)) return false;
  const text = stringifyJson({ ...accepted, [id]: acceptance });
  const [next] = await writeBlobs(repository, [Buffer.from(text)]);
  const moved =
    next !== undefined &&
    (await updateRef(repository, `${ACCEPTED_REF_PREFIX}${tree}`, next, { expect: blob ?? null }));
  if (!moved) {
    throw new FireForgeError(
      'gate-accept-raced',
      'Another acceptance for this tree was recorded at the same moment.',
      { exitCode: ExitCode.GIT_ERROR, hint: 'Run the command again.' }
    );
  }
  return true;
}
