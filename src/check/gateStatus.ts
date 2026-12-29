// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate status`: where the verified ref is relative to HEAD, what the last
 * gate on HEAD recorded, which lanes a gate of HEAD would run, and where the
 * deep run stands. It changes nothing, and can wait for a running gate of
 * HEAD's commit and for the feedback runs of the checkout to end without
 * taking a lock a gate needs or starting any work.
 *
 * Also here: starting a gate detached, since the caller is told about it as
 * the status tells about any running gate.
 */
import { join } from 'node:path';

import { dirtyPaths } from '../git/dirty.js';
import { countAhead, isAncestor, resolveRevision } from '../git/repo.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { ensureDir, exists, move } from '../kernel/fs.js';
import { COMMAND_WAIT_MS, PROGRESS_EVERY_MS, withLock } from '../kernel/lock.js';
import { info, warn } from '../kernel/log.js';
import { startDetached } from '../kernel/process/detach.js';
import {
  type IdentityTermination,
  isProcessAlive,
  processHasExited,
  type ProcessIdentity,
  processIdentity,
  terminateByIdentity,
} from '../kernel/process/identity.js';
import { isShuttingDown } from '../kernel/signals.js';
import { formatDuration, sleep } from '../kernel/time.js';
import type { Project } from '../project/project.js';
import { owedControls } from './controls.js';
import { acceptanceState, type NotOwed } from './gateAccept.js';
import { type DeepStatus, deepStatus } from './gateDeep.js';
import { declaredEntries, deepEntryIds } from './gateEntries.js';
import { type Head, headCommit } from './gateHead.js';
import { type EntryState, entryStates, shortRun } from './gateLanes.js';
import { markStanding, redsSince, standingPasses } from './gatePasses.js';
import { headScenes } from './gateScenes.js';
import type { OwedControl } from './proofs.js';
import {
  type Acceptance,
  describeRunning,
  detachedLock,
  type EndedRun,
  type FeedbackEnd,
  forgetDetached,
  type GateEntry,
  isRecorded,
  type NamedDetached,
  queuedRuns,
  readAcceptances,
  readDetached,
  readEndedRun,
  readFeedbackEnds,
  readResult,
  readRunningGateIdentities,
  readRunningGates,
  type RunningGate,
  VERIFIED_REF,
  writeDetached,
} from './record.js';
import { gatesElsewhere, type WorktreeGate } from './worktrees.js';

/** Where the verified ref is and what is known about HEAD. */
export interface GateStatus {
  head: string;
  /** Whether the working tree equals HEAD. */
  clean: boolean;
  /** The verified commit, or undefined when no gate has passed yet. */
  verified?: string;
  /** How HEAD relates to the verified commit. */
  relation: 'verified' | 'ahead' | 'diverged' | 'unverified';
  /** Commits on HEAD since the verified one, when HEAD descends from it. */
  ahead?: number;
  /**
   * The recorded result of HEAD in this checkout, when it still stands;
   * `durationMs` is how long that run took by the clock, or null when the
   * result does not say.
   */
  result?: { pass: boolean; finishedAt: string; durationMs: number | null; entries: GateEntry[] };
  /** The run of HEAD in this checkout whose process ended without a verdict, when its record is left. */
  died?: EndedRun;
  /** Recorded and outstanding acceptances of HEAD's tree. */
  accepted: Record<string, Acceptance>;
  pending: string[];
  /** Recorded acceptances (in `accepted`) that the gate owes again, because the scenes or the baseline differ from what was accepted, each with why. */
  reopened: NotOwed[];
  /** Declared acceptances nobody recorded and that HEAD's change does not owe, each with why. */
  notOwed: NotOwed[];
  /** Declared controls with no standing proof in this checkout, each with why. */
  controls: OwedControl[];
  /**
   * The declared controls that are not in `controls` and whose proof was not
   * judged, each with why: the working tree has uncommitted changes, and a
   * proof stands for a committed tree, or the proofs could not be read.
   */
  unjudged: { id: string; detail: string }[];
  /** The scene comparisons the gate of HEAD made in this checkout, one per lane that has one. */
  scenes: SceneStatus[];
  /**
   * The declared lanes and stress runs, each with whether a gate of HEAD runs
   * it: `owed`, `not-owed` (its `paths` match no change since the verified
   * commit, the check alone decides the commit, or it is verified already
   * and no lane was red since), `stood` (owed, and a pass at an ancestor
   * stands for HEAD, so a gate of HEAD that is not `--fresh` does not run
   * it), or `deep`.
   */
  lanes: EntryState[];
  /** Where the deep run stands for HEAD. */
  deep: DeepStatus;
  /** Gates running in this checkout right now, with its top directory; `onHead` marks the one judging HEAD. */
  running: (RunningGate & { onHead: boolean; checkout: string })[];
  /** The gates started detached here that have yet to start. */
  starting: StartingGate[];
  /**
   * Gates running from the other worktrees of the repository, each with its
   * checkout: those waiting for a turn of the repository's refs included.
   */
  runningElsewhere: WorktreeGate[];
  /** The last feedback run of each feedback directory of this checkout, when it is over. */
  feedback: FeedbackEnd[];
  /** How long the status waited for a running gate of HEAD and the feedback runs, in milliseconds, when it was asked to wait. */
  waitedMs?: number;
}

/** What the gate of HEAD found about one lane's scenes. */
export interface SceneStatus {
  lane: string;
  /** The acceptance the comparison decides, or null. */
  acceptance: string | null;
  /** The commit the scenes were compared with, or null when there was none. */
  baseline: string | null;
  /** Changed, resized, added and removed scenes together. */
  differing: number;
  /** The page showing them side by side, or null when none was written. */
  page: string | null;
}

/** How often a waiting status looks whether the gate still runs. */
const WAIT_POLL_MS = 500;

/** The file under the checkout's gate state that a detached gate writes its output to. */
const DETACHED_OUTPUT = 'detached.log';
/** The previous detached gate log kept beside {@link DETACHED_OUTPUT} on rotation. */
const DETACHED_PREV_OUTPUT = 'detached.prev.log';
/** How long the start of a detached gate is watched for the gate taking its run slot. */
const DETACHED_SETTLE_MS = 15_000;

/** A gate that was started detached. */
export interface DetachedGate {
  pid: number;
  /** The file its stdout and stderr are appended to. */
  output: string;
  /**
   * `running`: it holds its run slot, so `gate status` lists it. `ended`: it
   * has ended already. `starting`: neither yet, as while it waits for
   * another gate.
   */
  state: 'running' | 'ended' | 'starting';
}

/**
 * Starts a gate as a process that outlives the caller: the leader of a
 * session of its own, reading nothing, with its output appended to
 * `gate/detached.log` in the checkout's state directory. It returns once the
 * gate holds its run slot or has ended, a few seconds at most, so that a
 * `gate status --wait` right after finds the gate it is to wait for.
 *
 * @param project - The project
 * @param command - The program that runs the gate and its argument vector
 * @param cwd - The directory the gate runs from
 * @param kind - Whether it is a full gate or a feedback run
 */
export async function detachGate(
  project: Project,
  command: readonly string[],
  cwd: string,
  kind: NamedDetached['kind']
): Promise<DetachedGate> {
  const [program = '', ...args] = command;
  const gateStateDir = join(project.paths.stateDir, 'gate');
  const output = join(gateStateDir, DETACHED_OUTPUT);
  await ensureDir(gateStateDir);
  const pid = await withLock(
    detachedLock(project),
    {
      label: 'detached gate log',
      waitMs: 5_000,
      info: { command: 'gate', checkout: project.root },
    },
    async () => {
      // Rotate an earlier run's detached.log only once no gate is running or starting in this checkout.
      const active = await readRunningGates(project);
      const alive = await aliveDetached(project);
      if (active.length === 0 && alive.length === 0 && (await exists(output))) {
        await move(output, join(gateStateDir, DETACHED_PREV_OUTPUT)).catch(() => undefined);
      }
      const started = await startDetached(program, args, { cwd, output });
      const start = (await processIdentity(started))?.start;
      const named = { pid: started, kind, ...(start === undefined ? {} : { start }) };
      await writeDetached(project, [...alive, named]).catch(() => undefined);
      return started;
    }
  );
  const until = Date.now() + DETACHED_SETTLE_MS;
  for (;;) {
    const running = await readRunningGates(project);
    if (running.some((gate) => gate.pid === pid)) {
      await forgetDetached(project, pid);
      return { pid, output, state: 'running' };
    }
    if (!isProcessAlive(pid)) {
      await forgetDetached(project, pid);
      return { pid, output, state: 'ended' };
    }
    if (Date.now() >= until) return { pid, output, state: 'starting' };
    await sleep(WAIT_POLL_MS / 5);
  }
}

/** A detached gate of this checkout that holds no run slot yet, as one that waits for the host does. */
export interface StartingGate {
  pid: number;
  /** The file its output is appended to, which says what it waits for. */
  output: string;
}

/** The gates started detached here that hold no run slot as far as the record says, while they are alive. */
async function aliveDetached(project: Project): Promise<NamedDetached[]> {
  const named = await readDetached(project);
  const ended = await Promise.all(named.map((gate) => processHasExited(gate)));
  return named.filter((_, index) => ended[index] === false);
}

/** {@link aliveDetached} as a status names them. Read it before the running gates: one that is among them has started. */
async function startingGates(project: Project): Promise<StartingGate[]> {
  const output = join(project.paths.stateDir, 'gate', DETACHED_OUTPUT);
  return (await aliveDetached(project)).map(({ pid }) => ({ pid, output }));
}

/**
 * Waits while a full gate of `commit` or a feedback run runs in this
 * checkout, a gate started detached here has yet to take the run slot, or a
 * gate waits in line for that slot, which then
 * runs or reports what the one before it recorded. Unless `untilEnd` is set it
 * ends early once the gate of `commit` has an entry that is red for its
 * verdict: that commit does not land, whatever the rest of the run says. It
 * reads the run's lock,
 * its line and its record; it holds nothing a gate waits for.
 *
 * @returns How long it waited, in milliseconds
 * @throws `lock-timeout` (exit code 15) when the run still runs after `waitMs`
 */
async function waitForGate(
  project: Project,
  commit: string,
  { waitMs, untilEnd }: { waitMs: number; untilEnd: boolean }
): Promise<number> {
  const startedAt = Date.now();
  let lastProgress: number | undefined;
  for (;;) {
    // The line is read first: a gate leaves it only once it holds the slot, so none falls between the two reads.
    const queued = await queuedRuns(project);
    const detached = await startingGates(project);
    const gates = await readRunningGates(project);
    const running = gates.find((gate) => gate.kind === 'feedback' || gate.commit === commit);
    const red = !untilEnd && gates.some((gate) => gate.commit === commit && gate.reds.length > 0);
    const starting = detached.find(({ pid }) => !gates.some((gate) => gate.pid === pid));
    const waited = Date.now() - startedAt;
    const idle = running === undefined && queued === 0 && starting === undefined;
    if (red || idle || isShuttingDown()) return waited;
    const what = running?.kind === 'feedback' ? 'feedback run' : `gate of ${commit.slice(0, 12)}`;
    const where =
      running === undefined
        ? queued === 0 && starting !== undefined
          ? `detached gate (PID ${starting.pid}) to start and end; ${starting.output} says what it waits for`
          : 'gate waiting in line for the run slot of this checkout'
        : `running ${what} (${describeRunning(running.pid, running.since, running.entries)})`;
    if (waited >= waitMs) {
      throw new FireForgeError(
        'lock-timeout',
        `${waitMs > 0 ? `Timed out after ${formatDuration(waitMs)} waiting for` : 'Not waiting for'} the ${where}.`,
        {
          exitCode: ExitCode.LOCK_TIMEOUT,
          hint: 'Wait for that run to end, or allow a longer wait with --wait-lock <seconds>.',
        }
      );
    }
    if (lastProgress === undefined || Date.now() - lastProgress >= PROGRESS_EVERY_MS) {
      lastProgress = Date.now();
      info(
        `Waiting for the ${where}: ` +
          `${formatDuration(waited)} of up to ${formatDuration(waitMs)}. Nothing is started.`
      );
    }
    await sleep(Math.max(1, Math.min(WAIT_POLL_MS, waitMs - waited)));
  }
}

/** A deep status with nothing known and nothing owed: where no `gate.deep` is declared, and the base of one that could not be read. */
const NO_DEEP: DeepStatus = {
  scheduled: false,
  entries: [],
  commit: null,
  ahead: null,
  passedAt: null,
  ageDays: null,
  owed: false,
  reasons: [],
};

/** The declared lanes and stress runs with whether a landing gate of HEAD runs each. */
async function laneStates(
  project: Project,
  head: Head,
  refs: { verified: string | undefined; descends: boolean; deep: DeepStatus }
): Promise<EntryState[]> {
  const { verified, descends, deep } = refs;
  const lanes = declaredEntries(project).filter(isRecorded);
  if (lanes.length === 0) return [];
  const deepRef = deep.commit ?? undefined;
  const reds = await redsSince(head, lanes, { deep: false });
  if (verified === head.commit && reds.size === 0) {
    const why = 'HEAD is the verified commit, so a gate of it runs nothing';
    return lanes.map((entry) => ({ id: entry.id, state: 'not-owed', why }));
  }
  // A commit the check alone decides runs no lane at all.
  const light =
    verified !== undefined && descends && reds.size === 0
      ? await shortRun(project, verified, head.commit).catch(() => undefined)
      : undefined;
  if (light !== undefined) {
    const why = light.documentsOnly
      ? 'only documents changed since the verified commit'
      : 'only documents, control diffs and gate.controls changed since the verified commit';
    return lanes.map((entry) => ({ id: entry.id, state: 'not-owed', why }));
  }
  const scope = { verified, deepRef, deep: false, allLanes: false, reds };
  const states = await entryStates(project, head, lanes, scope);
  // What a plain gate of HEAD would not run again: the owed entries an earlier pass stands for.
  const owed = new Set(states.filter((entry) => entry.state === 'owed').map((entry) => entry.id));
  const standing = await standingPasses(
    project,
    head,
    lanes.filter((entry) => owed.has(entry.id)),
    { ...scope, fresh: false }
  );
  return markStanding(states, standing);
}

/**
 * How long `gate stop` gives a gate to end by itself before it kills it:
 * the bounds of a gate's own shutdown together (`contributing/lifecycle.md`),
 * so that one that still unwinds its journals and locks is left to it.
 */
const STOP_GRACE_MS = 290_000;
/** How often a stop that still waits says so. */
const STOP_PROGRESS_MS = 15_000;

/** One running gate process in this checkout targeted by {@link stopGate}. */
export interface StoppedGate {
  pid: number;
  kind: 'full' | 'feedback' | 'starting';
  commit?: string;
  /** Set when it did not end by itself in time and was killed: what it left is undone by the next command. */
  killed?: true;
}

/** What {@link stopGate} did. */
export interface StopGateResult {
  /** Gates of this checkout that were signalled and have ended. */
  stopped: StoppedGate[];
}

/** Options for {@link stopGate}. */
export interface StopGateOptions {
  /** Stop only this specific PID (must belong to a running gate of this checkout). */
  pid?: number | undefined;
  /** Stop only feedback (`--lane`) runs of this checkout. */
  feedbackOnly?: boolean | undefined;
}

interface StopCandidate extends StoppedGate {
  start?: string;
  /** What a starting gate is going to be. */
  starts?: NamedDetached['kind'];
}

/**
 * Stops running gate process(es) belonging strictly to this checkout.
 * Never signals processes from other checkouts or arbitrary PIDs: candidates
 * are taken exclusively from this checkout's active gate run locks (plus the
 * starting ones `detached.pid` names with their birth identity) and terminated by
 * exact recorded process identity (`SIGTERM`, then `SIGKILL` after grace).
 *
 * @param project - The project
 * @param options - See {@link StopGateOptions}
 * @throws `gate-lock-unreadable` when no gate to stop was found and a lock does not say who holds it
 * @throws `gate-not-running` when `--pid` does not match any running gate of this checkout
 * @throws `gate-stop-failed` when a process could not be verified or survived termination
 */
export async function stopGate(
  project: Project,
  options: StopGateOptions = {}
): Promise<StopGateResult> {
  // Before the running ones: a gate leaves this record only once it holds its run slot.
  const detached = await readDetached(project);
  let unreadable: FireForgeError | undefined;
  const active = await readRunningGateIdentities(project, (error) => {
    unreadable = error;
    warn(error.message);
  });
  const candidates: StopCandidate[] = active
    .filter((entry) => entry.pid !== process.pid)
    .map((entry) => ({
      pid: entry.pid,
      kind: entry.kind,
      ...(entry.commit === undefined ? {} : { commit: entry.commit }),
      ...(entry.start === undefined ? {} : { start: entry.start }),
    }));
  for (const { pid, kind, start } of detached) {
    if (pid === process.pid || start === undefined) continue;
    if (candidates.some((entry) => entry.pid === pid)) continue;
    if (await processHasExited({ pid, start })) await forgetDetached(project, pid);
    else candidates.push({ pid, kind: 'starting', starts: kind, start });
  }
  const filtered = candidates.filter(
    (entry) =>
      (options.feedbackOnly !== true || (entry.starts ?? entry.kind) === 'feedback') &&
      (options.pid === undefined || entry.pid === options.pid)
  );
  if (filtered.length === 0 && unreadable !== undefined) throw unreadable;
  if (options.pid !== undefined && filtered.length === 0) {
    const wrongKind =
      options.feedbackOnly === true && candidates.some((entry) => entry.pid === options.pid);
    throw new FireForgeError(
      'gate-not-running',
      wrongKind
        ? `Gate PID ${options.pid} is not a feedback run in this checkout.`
        : `No gate with PID ${options.pid} is running in this checkout.`,
      {
        exitCode: ExitCode.GENERAL_ERROR,
        hint: wrongKind
          ? 'Omit --feedback to stop it.'
          : 'Run "fireforge gate status" to see running gates in this checkout.',
      }
    );
  }
  if (filtered.length === 0) return { stopped: [] };
  const unidentifiable = filtered.filter((entry) => entry.start === undefined);
  if (unidentifiable.length > 0) {
    const identifiable = filtered.filter((entry) => entry.start !== undefined);
    throw new FireForgeError(
      'gate-stop-failed',
      `Gate lock record(s) for PID ${unidentifiable.map((entry) => entry.pid).join(', ')} carry no process birth identity; refusing to signal.`,
      {
        exitCode: ExitCode.GENERAL_ERROR,
        ...(identifiable.length > 0 && options.pid === undefined
          ? {
              hint: `Use --pid <n> to stop identifiable gate(s) individually (PID ${identifiable.map((entry) => entry.pid).join(', ')}).`,
            }
          : {}),
      }
    );
  }
  const identities: ProcessIdentity[] = filtered.map((entry) => ({
    pid: entry.pid,
    start: entry.start ?? '',
  }));
  const byPid = new Map<number, StoppedGate>(
    filtered.map((entry) => [
      entry.pid,
      {
        pid: entry.pid,
        kind: entry.kind,
        ...(entry.commit === undefined ? {} : { commit: entry.commit }),
      },
    ])
  );
  const result = await terminateNamed(identities);
  const survivorPids = new Set(result.survivors.map((id) => id.pid));
  const killed = new Set(result.killed.map((id) => id.pid));
  const stopped = result.signalled.flatMap(({ pid }): StoppedGate[] => {
    const entry = byPid.get(pid);
    if (entry === undefined || survivorPids.has(pid)) return [];
    return [killed.has(pid) ? { ...entry, killed: true } : entry];
  });
  for (const { pid } of stopped) await forgetDetached(project, pid);
  const survivors = [...survivorPids];
  if (result.signalled.length === 0 && survivors.length > 0) {
    throw new FireForgeError(
      'gate-stop-failed',
      `Could not read the host process table to verify gate process(es) (PID ${survivors.join(', ')}); nothing was signalled.`,
      { hint: 'Retry; the gate may still be running, see "fireforge gate status".' }
    );
  }
  if (survivors.length > 0) {
    throw new FireForgeError(
      'gate-stop-failed',
      `Gate process(es) did not exit after termination: PID ${survivors.join(', ')}.`,
      { hint: 'End the PIDs by hand, then run "fireforge gate status".' }
    );
  }
  return { stopped };
}

/** Terminates gates by identity, saying from time to time what is waited for. */
async function terminateNamed(gates: readonly ProcessIdentity[]): Promise<IdentityTermination> {
  const startedAt = Date.now();
  const progress = setInterval(() => {
    info(
      `Waiting for PID ${gates.map(({ pid }) => pid).join(', ')} to end: ` +
        `${formatDuration(Date.now() - startedAt)} of up to ${formatDuration(STOP_GRACE_MS)}, then it is killed.`
    );
  }, STOP_PROGRESS_MS);
  try {
    return await terminateByIdentity(gates, STOP_GRACE_MS);
  } finally {
    clearInterval(progress);
  }
}

/**
 * Reads where the verified ref is relative to HEAD and what the last gate on
 * HEAD recorded. It changes nothing.
 *
 * @param project - The project
 * @param options - `wait` first waits while a gate of HEAD's commit or a
 *   feedback run runs in this checkout, or until that gate has a red entry,
 *   `waitMs` at most (default as long as a run takes); it does not wait for the gates of other worktrees, which
 *   are listed. `env`, the environment the project was loaded with
 * @throws `gate-no-commit` (exit code 4); `lock-timeout` (exit code 15) when
 *   a run that was waited for still runs after `waitMs`
 */
export async function gateStatus(
  project: Project,
  options: {
    wait?: boolean | undefined;
    /** With `wait`: a red entry does not end the wait. */
    untilEnd?: boolean | undefined;
    waitMs?: number | undefined;
    env?: Readonly<Record<string, string | undefined>> | undefined;
  } = {}
): Promise<GateStatus> {
  const waitedMs =
    options.wait === true
      ? await waitForGate(project, (await headCommit(project)).commit, {
          waitMs: options.waitMs ?? COMMAND_WAIT_MS,
          untilEnd: options.untilEnd === true,
        })
      : undefined;
  // Read right after the wait and before anything slower, so that the report shows the gates it waited for as they were then.
  const starting = await startingGates(project).catch(() => []);
  const running = await readRunningGates(project, (error) => {
    warn(`${error.message} ${error.hint ?? ''}`);
  });
  const checkedOut = await headCommit(project);
  const { repository, commit: head, tree } = checkedOut;
  const verified = await resolveRevision(repository, VERIFIED_REF, 'commit');
  const descends = verified !== undefined && (await isAncestor(repository, verified, head));
  const result = await readResult(project, head, tree);
  const clean = (await dirtyPaths(repository)).length === 0;
  let unjudged = clean
    ? undefined
    : 'the working tree has uncommitted changes, and a proof stands for a committed tree';
  const controls = await owedControls(project, clean ? { tree, commit: head } : undefined).catch(
    (error: unknown) => {
      const why = toError(error).message;
      unjudged = `its proof could not be judged: ${why}`;
      warn(`The proofs of the controls could not be judged: ${why}`);
      return [];
    }
  );
  const died = await readEndedRun(project, head).catch(() => undefined);
  const acceptances = await acceptanceState(project, checkedOut, verified ?? null, {
    deep: result?.deep === true,
  });
  const deep = await deepStatus(project, checkedOut).catch((error: unknown): DeepStatus =>
    // Without gate.deep nothing is ever owed; with it, a status that cannot tell says so.
    project.config.gate?.deep === undefined
      ? NO_DEEP
      : {
          ...NO_DEEP,
          scheduled: true,
          entries: deepEntryIds(project),
          owed: true,
          error: toError(error).message,
        }
  );
  return {
    head,
    clean,
    ...(verified === undefined ? {} : { verified }),
    relation:
      verified === undefined
        ? 'unverified'
        : verified === head
          ? 'verified'
          : descends
            ? 'ahead'
            : 'diverged',
    ...(descends && verified !== head
      ? {
          ahead: await countAhead(repository, verified, head),
        }
      : {}),
    ...(result === undefined
      ? {}
      : {
          result: {
            pass: result.pass,
            finishedAt: result.finishedAt,
            durationMs: result.durationMs ?? null,
            entries: result.entries,
          },
        }),
    ...(died === undefined ? {} : { died }),
    accepted: await readAcceptances(repository, tree),
    pending: acceptances.pending,
    reopened: acceptances.reopened,
    notOwed: acceptances.notOwed,
    controls,
    unjudged: (project.config.gate?.controls ?? []).flatMap(({ id }) =>
      unjudged === undefined || controls.some((owed) => owed.id === id)
        ? []
        : [{ id, detail: unjudged }]
    ),
    scenes: (await headScenes(project, { commit: head, tree })).map(
      ({ lane, acceptance, document }) => ({
        lane,
        acceptance: acceptance ?? null,
        baseline: document.baseline,
        differing: document.differing,
        page: document.page,
      })
    ),
    lanes: await laneStates(project, checkedOut, { verified, descends, deep }),
    deep,
    starting: starting.filter(({ pid }) => !running.some((gate) => gate.pid === pid)),
    running: running.map((gate) => ({
      ...gate,
      onHead: gate.commit === head,
      checkout: repository,
    })),
    runningElsewhere: await gatesElsewhere(project, options.env).catch(() => []),
    // Read after the running ones, so a run that ends in between is in one of the two.
    feedback: await readFeedbackEnds(project),
    ...(waitedMs === undefined ? {} : { waitedMs }),
  };
}
