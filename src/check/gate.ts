// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate`: the check, the build and the declared entries on a clean committed tree. When all pass
 * and every owed acceptance is recorded, `refs/fireforge/verified` moves to the commit,
 * fast-forward only and by compare-and-swap. A deep run that ends verified moves
 * `refs/fireforge/deep` as well.
 *
 * A red entry stops no lane, but no control starts after one. After a red build nothing else runs.
 * An entry that could not judge the commit is `blocked`, never red, and decides the exit code when
 * nothing is red.
 *
 * What is owed: `gateLanes.ts`, `gateCarry.ts`, `gatePasses.ts`, `gateDeep.ts`. Running it:
 * `gateRun.ts`. Turns between worktrees: `gateTurn.ts`. The rules for users: docs/gate.md.
 */
import { withHostAwake } from '../engine/hostLocks.js';
import { updateRef } from '../git/refs.js';
import { isAncestor, resolveRevision } from '../git/repo.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { withLockPriority } from '../kernel/lock.js';
import { info } from '../kernel/log.js';
import { withWorkspace } from '../mode/workspace.js';
import type { Project } from '../project/project.js';
import type { GreenRun } from '../test/control.js';
import type { ControlRun } from '../test/controlRecord.js';
import { clearDeadCopies } from '../test/testCopy.js';
import type { CheckReport } from './check.js';
import type { LightChange } from './controls.js';
import { acceptanceState, type NotOwed } from './gateAccept.js';
import { earlierGreens } from './gateBaselines.js';
import { carriedControls, gatedEntries, owedToRun, preflightEntries } from './gateCarry.js';
import { deepRedsSince, recordDeepFailure, recordDeepPass, redDeepRun } from './gateDeep.js';
import { type Declared, declaredEntries, judgedBeforeWait } from './gateEntries.js';
import { owedFor, requireDisk, runFeedbackGate, sharePassingControlRuns } from './gateFeedback.js';
import { cleanHead, type Head, requireConsumed, requireUnmoved } from './gateHead.js';
import { inputsHash } from './gateInputs.js';
import { entryStates, leftOut, type RunScope, shortRun } from './gateLanes.js';
import {
  bringStanding,
  openPassRecorder,
  redsSince,
  type Standing,
  standingPasses,
  standingSources,
} from './gatePasses.js';
import { checkAndRun, createGateRecorder, type PassedCheck, runCheckEntry } from './gateRun.js';
import {
  headScenes,
  type RefreshedScenes,
  refreshScenes,
  scenesLanes,
  storeVerifiedScenes,
} from './gateScenes.js';
import {
  type GateRef,
  type ReachedGate,
  reachedGates,
  type RefMove,
  type RefWatch,
  watchRefs,
  withGateTurn,
} from './gateTurn.js';
import { landingAtWork, waitForHostCapacity, waitForRunningTests } from './hostBackpressure.js';
import type { OwedControl } from './proofs.js';
import {
  DEEP_REF,
  dropResult,
  gateDir,
  type GateEntry,
  type GateResult,
  hasArtifacts,
  isControl,
  type NotRun,
  openRunRecord,
  prepareGateDir,
  readResult,
  readResumable,
  type Resumable,
  VERIFIED_REF,
  withGateRun,
  writeResult,
} from './record.js';

/** How {@link runGate} runs. */
export interface GateOptions {
  /** Run only these declared entries, for feedback: nothing is recorded and the ref stays. */
  only?: readonly string[];
  /** Let the verified ref move to a commit that does not descend from the one it holds. */
  allowRewrite?: boolean | undefined;
  /** Source mode: lease this pool workspace. */
  workspace?: string | undefined;
  /** How long to wait for the workspace and the host locks, in milliseconds. */
  waitMs?: number | undefined;
  /**
   * Take the passes of the last full run of this commit, tree, FireForge
   * version and gate declaration instead of running those entries again.
   * Without it, only a run that judged nothing red is continued: one that was
   * killed, or whose every failed entry was blocked.
   */
  resume?: boolean | undefined;
  /** Run every entry, and continue no earlier run of the commit. */
  fresh?: boolean | undefined;
  /** Run every declared control, whether or not a proof of it stands, also at a verified commit. */
  allControls?: boolean | undefined;
  /** Run every declared lane and stress run, whatever paths it declares, also at a verified commit. */
  allLanes?: boolean | undefined;
  /** Run the deep entries and the owed controls as well, and move the deep ref when the gate ends verified. */
  deep?: boolean | undefined;
  /** Wait, `waitMs` at most, for the further workspaces the lanes and the controls may run in. */
  waitWorkers?: boolean | undefined;
  /** Go ahead at once beside a gate of another worktree instead of waiting for the repository's turn of a ref. */
  allowConcurrent?: boolean | undefined;
  /** The environment the project was loaded with, for reading the other worktrees. */
  env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Optional scene baseline commit or directory for feedback `--lane` runs. */
  against?: string | undefined;
  /** Optional expected commit SHA; refuses to run if HEAD moved before verification began (used by `gate accept --verify`). */
  expectedCommit?: string | undefined;
}

/** What a gate invocation came to. */
export interface GateReport {
  /**
   * `verified`: the ref is at the commit. `pending`: everything passed and
   * acceptances are outstanding. `failed`: an entry is red. `feedback`: a
   * subset ran (see `pass`).
   */
  outcome: 'verified' | 'pending' | 'failed' | 'feedback';
  /**
   * Where the entries come from: a run now, the result recorded for this
   * commit, the check alone for a commit that changes only documents,
   * control diffs and `gate.controls`, or nothing because the ref was already
   * there.
   */
  basis: 'run' | 'recorded' | 'documents' | 'already-verified' | 'feedback';
  pass: boolean;
  /** The gated commit and its tree; absent for feedback, which runs on the working tree. */
  commit?: string;
  tree?: string;
  entries: GateEntry[];
  /** The check of this invocation, when it ran. */
  check?: CheckReport;
  /** Declared acceptances the tree still needs, by ID. */
  pending: string[];
  /** Declared acceptances nobody recorded and that the commit's change does not owe, each with why. */
  notOwed: NotOwed[];
  /** Where logs and outputs are, when anything ran. */
  artifacts?: string;
  /** Declared controls with no standing proof in this checkout, each with why. */
  owed: OwedControl[];
  /**
   * Present when the run was asked to resume, or continued an earlier run by
   * itself: the entries taken from that run, and why none were when a resume
   * that was asked for could not happen.
   */
  resume?: { reused: string[]; why?: string };
  /** For a recorded result: when the run that produced it ended. */
  recordedAt?: string;
  /**
   * How long the run the entries come from took by the clock, in
   * milliseconds, its waits included; absent when nothing ran and for a
   * recorded result that does not say.
   */
  durationMs?: number;
  /** Set when the recorded result is one another gate of the commit wrote while this one waited for it. */
  waited?: boolean;
  /**
   * The declared entries that were left out and do not count against the
   * commit: lanes whose `paths` the change does not match, and deep entries
   * in a landing gate.
   */
  notRun: NotRun[];
  /**
   * The deep run: whether the deep entries were part of what the entries
   * report, and where `refs/fireforge/deep` is now.
   */
  deep: {
    ran: boolean;
    commit?: string;
    /** Set for a gate of a commit that was verified before: the verified ref is not its to move. */
    alone?: boolean;
  };
  /** When this gate moved the verified ref: the gates of the other worktrees still running or waiting then. */
  runningElsewhere?: ReachedGate[];
  /**
   * Set on a `failed` gate that also ended early because a ref it would move
   * left the commit behind: the entries it did not start are `skipped` with
   * `not started:`. A gate with nothing red that ends so is the error
   * `gate-ref-moved` instead.
   */
  refMoved?: RefMove;
}

/** What a run, a recorded result or a check contributes to the report. */
type Ran = Pick<
  GateReport,
  'basis' | 'entries' | 'check' | 'artifacts' | 'resume' | 'recordedAt' | 'waited' | 'durationMs'
> & {
  notRun?: NotRun[];
  /** Whether the deep entries were part of the run. */
  deepRan?: boolean;
  /** The lanes and stress runs whose red could not be recorded. */
  unrecorded?: readonly string[];
};

/**
 * The entries of an earlier run of the commit that stand again: declared
 * entries that ran and passed in it and whose output is still in the
 * commit's directory, marked as reused with when they originally ran. A
 * control that run only carried, and a lane that only stood on an earlier
 * pass, did not run in it: whether the proof or the pass stands is asked
 * again each time, so neither is taken from a run. Neither is one that was
 * red after it passed there. With `allControls` no control is taken.
 */
async function reusedEntries(
  project: Project,
  commit: string,
  found: Resumable,
  declared: readonly Declared[],
  against: { allControls: boolean; failed: ReadonlySet<string>; reds: RunScope['reds'] }
): Promise<Map<string, GateEntry>> {
  const wanted = new Set(declared.map((entry) => entry.id));
  const reused = new Map<string, GateEntry>();
  for (const entry of found.entries) {
    if (entry.status !== 'pass' || !wanted.has(entry.id)) continue;
    if (entry.carried !== undefined) continue;
    // Whether an earlier pass stands is asked again each time, as a carried control's proof is.
    if (entry.stood !== undefined) continue;
    if (isControl(entry.id) && (against.allControls || against.failed.has(entry.id))) continue;
    if (redAfter(against.reds, entry, found.at)) continue;
    if (!(await hasArtifacts(project, commit, entry))) continue;
    reused.set(entry.id, { ...entry, reused: true, ranAt: entry.ranAt ?? found.at });
  }
  return reused;
}

/** Whether the pass of an entry that ended in an earlier run is from before the time {@link RunScope.reds} gives for it. */
function redAfter(reds: RunScope['reds'], entry: GateEntry, ranBy: string): boolean {
  const red = reds.get(entry.id)?.here;
  return red !== undefined && red >= (entry.ranAt ?? ranBy);
}

/**
 * What a full run makes of the recorded run of its commit: the entries that
 * stand, and what to tell the report. Asked with `--resume`, the passes of
 * any matching run stand. Unasked, only a run that judged nothing red is
 * continued: one that was killed, or whose every failed entry was blocked.
 */
async function planResume(
  project: Project,
  head: Head,
  options: GateOptions,
  plan: Pick<RunPlanned, 'entries' | 'declaration'> & {
    /** The controls whose last run did not catch the mutation. */
    failed: ReadonlySet<string>;
    reds: RunScope['reds'];
    passedCheck: PassedCheck | undefined;
  }
): Promise<{ reuse: Map<string, GateEntry>; resume: GateReport['resume'] }> {
  const { entries, declaration } = plan;
  const none = { reuse: new Map<string, GateEntry>(), resume: undefined };
  const asked = options.resume === true;
  if (options.fresh === true) return none;
  const found = await readResumable(project, head.commit, head.tree, declaration);
  if ('why' in found) {
    if (!asked) return none;
    info(`Not resuming: ${found.why}. Every entry runs.`);
    return { ...none, resume: { reused: [], why: found.why } };
  }
  const judgedRed = found.entries.some(
    (entry) => entry.status === 'fail' && entry.blocked === undefined
  );
  if (!asked && judgedRed) return none;
  const reuse = await reusedEntries(project, head.commit, found, entries, {
    allControls: options.allControls === true,
    failed: plan.failed,
    reds: plan.reds,
  });
  if (!asked && reuse.size === 0) return none;
  const stopped = found.entries.some((entry) => entry.status === 'fail') ? 'blocked' : 'unfinished';
  const ended = found.entries.every((entry) => entry.status === 'pass') ? 'finished' : stopped;
  const kept = `${reuse.size} entr${reuse.size === 1 ? 'y' : 'ies'} that passed in it ${reuse.size === 1 ? 'is' : 'are'} not run again; ${plan.passedCheck === undefined ? 'check, the build' : 'the build'} and the rest run`;
  if (reuse.size === 0) {
    info(`Nothing passed in the ${found.how} run of ${found.at}; every entry runs.`);
  } else if (asked) {
    info(`Resuming the ${found.how} run of ${found.at}: ${kept}.`);
  } else {
    info(
      `Continuing the ${found.how === 'finished' ? ended : 'interrupted'} run of ${found.at}, which judged nothing red: ${kept}. "fireforge gate --fresh" runs everything.`
    );
  }
  return { reuse, resume: { reused: [...reuse.keys()] } };
}

/** What {@link executeRun} runs. */
interface RunPlanned {
  entries: readonly Declared[];
  declaration: string;
  /** Entries of an earlier run that stand and are not run again. */
  reuse: ReadonlyMap<string, GateEntry>;
  /** Controls that are not run because a proof of each stands, as the report shows them. */
  carried: ReadonlyMap<string, GateEntry>;
  /**
   * Entries of `entries` that stand on an earlier pass, unless their output
   * cannot be brought into the run's directory: then they run.
   */
  standing: ReadonlyMap<string, Standing>;
  /** Every declared entry ID in the order the gate runs them, for the order of the result. */
  order: readonly string[];
  /** The declared entries the run leaves out. */
  notRun: readonly NotRun[];
  /** Whether the deep entries are part of the run. */
  deep: boolean;
  /** Whether tests may start beside the run ({@link besideLandings}), so it does not wait for those at work. */
  beside: boolean;
  passedCheck: PassedCheck | undefined;
  /** What the lanes the run leaves out passed in an earlier gate of the commit: baselines for its controls. */
  earlier: readonly GreenRun[];
  /** The refs the gate may move: no entry starts once one has left the commit behind. */
  watch: RefWatch;
  /** When the gate began to plan the run (epoch milliseconds). */
  startedAt: number;
}

/** Leases a workspace and runs the check, beside it the build and `entries`, recording each entry as it ends. */
async function executeRun(
  project: Project,
  head: Head,
  options: GateOptions,
  planned: RunPlanned
): Promise<Ran> {
  const { commit, tree } = head;
  const { declaration, reuse, standing } = planned;
  // Before anything of an earlier run is removed, and before a workspace is leased.
  await preflightEntries(judgedBeforeWait(project));
  await requireDisk(project);
  if (!planned.beside) await waitForRunningTests(project, { waitMs: options.waitMs });
  await clearDeadCopies(project.host);
  const dir = await prepareGateDir(project, commit, {
    keep: reuse.size > 0,
    spare: standingSources(project, standing),
  });
  // An entry whose output cannot be brought here runs after all.
  const stood = await bringStanding(project, head, standing, dir);
  const entries = planned.entries.filter((entry) => !stood.has(entry.id));
  const carried = [...planned.carried.values(), ...stood.values()];
  const opened = await openRunRecord(project, {
    commit,
    tree,
    declaration,
    full: true,
    order: ['check', 'build', ...entries.map((entry) => entry.id)],
    carried: [...reuse.values(), ...carried],
  });
  const passes = openPassRecorder(project, head, declaredEntries(project), dir);
  const recorder = createGateRecorder({
    project,
    commit,
    opened,
    passes,
    watch: planned.watch,
  });
  // Once the new record holds everything the old result did, the old one can go.
  if (reuse.size > 0 && opened.saved) await dropResult(project, commit);
  const proofs: ControlRun[] = [];
  const closing = async (check: () => Promise<void>): Promise<void> => {
    try {
      await check();
    } catch (error: unknown) {
      // Nothing has run yet. A record that holds the passes of an earlier run stays, for the next one to go on from.
      if (reuse.size === 0) await recorder.close();
      throw error;
    }
  };
  const ran = await withWorkspace(
    project,
    {
      command: 'gate',
      waitMs: options.waitMs,
      workspace: options.workspace,
      // The lease may have waited: the checkout is looked at right before the workspace is prepared from it ...
      before: () => closing(() => requireUnmoved(project, commit)),
    },
    async (workspace, release) => {
      // ... and again once it is, with what was written into the engine compared with the commit's own files.
      await closing(async () => {
        await requireUnmoved(project, commit);
        await requireConsumed(workspace, commit);
      });
      const context = {
        workspace,
        waitMs: options.waitMs,
        waitWorkers: options.waitWorkers,
        source: 'gate' as const,
        head: { commit, tree },
        recorder,
        reuse,
        earlier: planned.earlier,
        fresh: options.fresh,
        proofs,
        passedCheck: planned.passedCheck,
        release,
      };
      return checkAndRun(project, entries, context, dir);
    }
  );
  try {
    recorder.requireStayed();
    await requireUnmoved(project, commit);
  } catch (error: unknown) {
    // Entries that passed while the checkout moved prove nothing a later run may reuse. A git
    // call that failed says nothing against them: the record stays for the next gate to go on from.
    if (error instanceof FireForgeError && error.code === 'gate-tree-moved') await recorder.close();
    throw error;
  }
  // Only now is it known that the controls ran cleanly on the commit: share proofs only for passing control entries.
  await sharePassingControlRuns(project, proofs, ran.entries);
  // In the order the gate declares them, with the controls that were carried among those that ran.
  const position = (id: string): number => planned.order.indexOf(id);
  const all = [
    ran.checked,
    ...[...ran.entries, ...carried].sort((a, b) => position(a.id) - position(b.id)),
  ];
  const notRun = [...planned.notRun];
  const durationMs = Date.now() - planned.startedAt;
  await writeResult(project, {
    commit,
    tree,
    pass: all.every((entry) => entry.status === 'pass'),
    entries: all,
    declaration,
    durationMs,
    ...(notRun.length === 0 ? {} : { notRun }),
    ...(planned.deep ? { deep: true } : {}),
  });
  await recorder.close();
  return {
    basis: 'run',
    entries: all,
    ...(ran.check === undefined ? {} : { check: ran.check }),
    artifacts: dir,
    notRun,
    deepRan: planned.deep,
    unrecorded: [...passes.unrecorded],
    durationMs,
  };
}

/** The check alone, for a commit that changed nothing the build or the lanes read. */
async function checkAlone(
  project: Project,
  commit: string,
  options: GateOptions,
  light: LightChange
): Promise<Ran> {
  const { documentsOnly, codeUntouched } = light;
  info(
    `Only documents${documentsOnly ? '' : ', control diffs and gate.controls'} changed since the verified commit; the check alone decides.`
  );
  await requireDisk(project);
  const startedAt = Date.now();
  // On pure document commits touching no code/component/config roots, skip code-only built-in steps
  // while still running status, verify, and all extraSteps (and lint if lintReport or an extraStep depends on it).
  const needsLint =
    project.config.check.lintReport !== undefined ||
    (project.config.check.extraSteps ?? []).some((step) => step.after?.includes('lint') === true);
  const docSkip = codeUntouched
    ? [...(needsLint ? [] : ['lint']), 'typecheck', 'furnace-validate', 'token-lint', 'controls']
    : undefined;
  const { check, checked } = await runCheckEntry(project, {
    waitMs: options.waitMs,
    workspace: options.workspace,
    fresh: options.fresh,
    ...(docSkip === undefined ? {} : { skip: docSkip }),
  });
  await requireUnmoved(project, commit);
  return {
    basis: 'documents',
    entries: [checked],
    ...(check === undefined ? {} : { check }),
    durationMs: Date.now() - startedAt,
  };
}

/**
 * The recorded result of the commit that answers this gate without a run.
 * A pass stands whenever it was recorded. A result that did not pass answers
 * only a gate that waited for the run that wrote it: that run judged the
 * commit while this gate stood by, and repeating it would say the same after
 * the same hours. One without a failed entry is of a run that ended early
 * and judged nothing red: it is gone on from. `--resume` and `--fresh` ask
 * for a run and get one.
 *
 * @param found - The result recorded for the commit's tree by this FireForge version
 * @param declaration - The gate as declared, with the files it reads as they are
 * @param askedAt - When this gate was started (ISO)
 */
function standingResult(
  found: GateResult | undefined,
  declaration: string,
  askedAt: string,
  options: GateOptions
): (GateResult & { waited: boolean }) | undefined {
  // A result stands only for the gate as declared, with the files it reads as they were.
  if (
    found === undefined ||
    (found.declaration !== undefined && found.declaration !== declaration)
  ) {
    return undefined;
  }
  const waited = found.finishedAt > askedAt;
  if (found.pass) return { ...found, waited };
  const failed = found.entries.some((entry) => entry.status === 'fail');
  return waited && failed && options.resume !== true && options.fresh !== true
    ? { ...found, waited }
    : undefined;
}

/** What a gate asks of the entries it reports. */
interface Asked extends RunScope {
  /** Run every declared control. */
  allControls: boolean;
}

/** `<ids> was` or `<ids> were`. */
const were = (ids: readonly string[]): string =>
  `${ids.join(', ')} ${ids.length === 1 ? 'was' : 'were'}`;

/**
 * Why a recorded result does not answer this gate although it is of the
 * gate as declared, or undefined when it does. Asked for every control or
 * every lane, a result in which one did not run answers nothing, and neither
 * does one without the deep entries when this gate runs them. A recorded
 * pass answers while no entry was red on the commit since, none that stood in
 * it on an earlier pass was red anywhere in the history since, a lane it left
 * out as not owed is still not owed, and, for a gate that runs the controls,
 * each of them stands as caught. For a deep run no other deep run was red
 * since either, also when a lane it was red on has passed again: only a deep
 * pass made after it answers a red deep run.
 */
async function staleResult(
  project: Project,
  head: Head,
  declared: readonly Declared[],
  found: GateResult,
  asked: Asked
): Promise<string | undefined> {
  if (asked.allControls) {
    const ran = new Set(
      found.entries
        .filter((entry) => !entry.carried && !entry.reused && entry.status !== 'skipped')
        .map((entry) => entry.id)
    );
    if (declared.some((entry) => isControl(entry.id) && !ran.has(entry.id))) {
      return 'not every control ran in it, and --all-controls asks for every one';
    }
  }
  const left = (found.notRun ?? []).filter((entry) => entry.state === 'not-owed');
  if (
    asked.allLanes &&
    (left.length > 0 || found.entries.some((entry) => entry.stood !== undefined))
  ) {
    return 'not every lane ran in it, and --all-lanes asks for every one';
  }
  if (asked.deep && found.deep !== true) {
    return 'the deep entries did not run in it, and this gate runs them';
  }
  if (!found.pass) return undefined;
  if (asked.deep) {
    const redRun = await redDeepRun(head, found.finishedAt).catch(
      () => 'whether a deep run was red since cannot be read'
    );
    if (redRun !== undefined) return redRun;
  }
  const red = found.entries.filter((entry) => redAfter(asked.reds, entry, found.finishedAt));
  if (red.length > 0) return `${were(red.map((entry) => entry.id))} red since`;
  if (left.length > 0) {
    const now = await entryStates(project, head, declared, { ...asked, deep: found.deep === true });
    const owed = left
      .filter((entry) => now.find((state) => state.id === entry.id)?.state === 'owed')
      .map((entry) => entry.id);
    if (owed.length > 0) {
      return `${were(owed)} not run in it as not owed, and ${owed.length === 1 ? 'is' : 'are'} owed now`;
    }
  }
  const owed = await owedToRun(project, head, declared);
  return owed.length === 0
    ? undefined
    : `${owed.join(', ')} ${owed.length === 1 ? 'does' : 'do'} not stand as caught now`;
}

/** How a gate refuses a commit that a ref it would move is no ancestor of. */
const NOT_FAST_FORWARD: Record<GateRef, { code: string; hint: string }> = {
  [VERIFIED_REF]: {
    code: 'gate-not-fast-forward',
    hint:
      'Gate a descendant of the verified commit: merge the verified commit, or the branch that holds it, ' +
      'into this one instead of rebasing a verified commit. --allow-rewrite moves the ref here anyway.',
  },
  [DEEP_REF]: {
    code: 'gate-deep-not-fast-forward',
    hint: `Gate a descendant of the commit of the last deep pass; --allow-rewrite moves ${DEEP_REF} here anyway.`,
  },
};

/** Refuses a commit that does not descend from the one `ref` is `at`, unless a rewrite was allowed. */
async function requireFastForward(
  head: Head,
  ref: GateRef,
  at: string | undefined,
  options: GateOptions
): Promise<void> {
  if (
    at === undefined ||
    options.allowRewrite === true ||
    (await isAncestor(head.repository, at, head.commit))
  ) {
    return;
  }
  const { code, hint } = NOT_FAST_FORWARD[ref];
  throw new FireForgeError(
    code,
    `${ref} is at ${at}, which is not an ancestor of ${head.commit}.`,
    {
      exitCode: ExitCode.GIT_ERROR,
      hint,
    }
  );
}

/**
 * Whether the recorded pass of a deep run that a landing gate takes may move the deep ref as well:
 * it does when it would answer a deep run now. Otherwise the gate says why and lands without it.
 */
async function deepPassStands(
  project: Project,
  head: Head,
  found: GateResult,
  asked: Asked
): Promise<boolean> {
  const declared = declaredEntries(project);
  const reds = await redsSince(head, declared, { deep: true });
  const stale = await staleResult(project, head, declared, found, { ...asked, deep: true, reds });
  if (stale !== undefined) info(`${DEEP_REF} stays where it is: ${stale}.`);
  return stale === undefined;
}

/** What the result recorded for the commit contributes, when it answers this gate. */
async function recordedRun(
  project: Project,
  head: Head,
  declared: readonly Declared[],
  gate: { declaration: string; askedAt: string; options: GateOptions; asked: Asked }
): Promise<Ran | undefined> {
  const found = standingResult(
    await readResult(project, head.commit, head.tree),
    gate.declaration,
    gate.askedAt,
    gate.options
  );
  if (found === undefined) return undefined;
  const stale = await staleResult(project, head, declared, found, gate.asked);
  if (stale !== undefined) {
    info(
      `The result recorded for this commit at ${found.finishedAt} does not answer this gate: ${stale}.`
    );
    return undefined;
  }
  info(
    found.pass
      ? `This commit passed the gate at ${found.finishedAt}; that result stands.`
      : `The gate of this commit that was running ended at ${found.finishedAt} without passing. That is its result; nothing runs again.`
  );
  return {
    basis: 'recorded',
    entries: found.entries,
    artifacts: gateDir(project, head.commit),
    recordedAt: found.finishedAt,
    ...(found.durationMs === undefined ? {} : { durationMs: found.durationMs }),
    ...(found.waited ? { waited: true } : {}),
    notRun: found.notRun ?? [],
    deepRan:
      found.deep === true &&
      (gate.asked.deep || (await deepPassStands(project, head, found, gate.asked))),
  };
}

/** What a gate that runs something is made of. */
interface Running {
  declared: readonly Declared[];
  options: GateOptions;
  asked: Asked;
  declaration: string;
  watch: RefWatch;
  beside: boolean;
  passedCheck: PassedCheck | undefined;
}

/** The full run: everything declared but what the commit does not owe and what a proof stands for. */
async function fullRun(project: Project, head: Head, running: Running): Promise<Ran> {
  const { declared, options, asked, declaration } = running;
  const startedAt = Date.now();
  const notRun = leftOut(await entryStates(project, head, declared, asked));
  announceLeftOut(project, declared, notRun);
  const out = new Set(notRun.map((entry) => entry.id));
  const owed = declared.filter((entry) => !out.has(entry.id));
  const controls = await carriedControls(project, head, asked.allControls ? [] : owed, {
    reds: asked.reds,
  });
  const { carried } = controls;
  const entries = owed.filter((entry) => !carried.has(entry.id));
  const scope = { ...asked, fresh: options.fresh === true };
  const standing = await standingPasses(project, head, entries, scope);
  const planned = await planResume(project, head, options, {
    entries: entries.filter((entry) => !standing.has(entry.id)),
    declaration,
    failed: controls.failed,
    reds: asked.reds,
    passedCheck: running.passedCheck,
  });
  // A lane that was red since it passed is no baseline, and a fresh gate takes nothing of an earlier one.
  const greenLanes = declared.filter(({ id }) => !asked.reds.has(id)).map(({ id }) => id);
  const earlier =
    options.fresh === true || !entries.some(({ id }) => isControl(id))
      ? []
      : await earlierGreens(project, head.commit, greenLanes);
  const report = await executeRun(project, head, options, {
    entries,
    earlier,
    declaration,
    reuse: planned.reuse,
    carried,
    standing,
    order: declared.map((entry) => entry.id),
    notRun,
    deep: asked.deep,
    beside: running.beside,
    passedCheck: running.passedCheck,
    watch: running.watch,
    startedAt,
  });
  return planned.resume === undefined ? report : { ...report, resume: planned.resume };
}

/**
 * Whether the refs say everything a gate of the commit could: the verified
 * ref is at it and no lane was red since, and for a deep run the deep ref is
 * at it as well, with every control standing as caught and no red deep run
 * since. Asked for every control or every lane, a gate has them to run.
 */
async function nothingToRun(
  project: Project,
  head: Head,
  declared: readonly Declared[],
  options: GateOptions,
  refs: { verified: string | undefined; deepRef: string | undefined }
): Promise<boolean> {
  if (refs.verified !== head.commit) return false;
  if (options.allControls === true || options.allLanes === true) return false;
  const deep = options.deep === true;
  if ((await redsSince(head, declared, { deep })).size > 0) return false;
  if (!deep) return true;
  if (refs.deepRef !== head.commit) return false;
  return (
    (await owedToRun(project, head, declared)).length === 0 &&
    (await redDeepRun(head).catch(() => true)) === undefined
  );
}

/** The report of a gate that has nothing to run ({@link nothingToRun}). */
async function alreadyVerified(
  project: Project,
  head: Head,
  deepRef: string | undefined
): Promise<GateReport> {
  return {
    outcome: 'verified',
    basis: 'already-verified',
    pass: true,
    commit: head.commit,
    tree: head.tree,
    entries: [],
    pending: [],
    notOwed: [],
    owed: await owedFor(project),
    notRun: [],
    deep: { ran: false, ...(deepRef === undefined ? {} : { commit: deepRef }) },
  };
}

/** The turns a gate holds while it judges (`gateTurn.ts`). */
interface Turns {
  /** A gate of the commit the verified ref was at: it moves the deep ref alone, and only when it is a deep run. */
  deepOnly: boolean;
  /** Asked at each entry boundary: a reason to start no further entry for now. */
  giveWay?: (() => Promise<string | undefined>) | undefined;
  /** The check that passed in an earlier stretch of this gate ({@link besideLandings}). */
  passedCheck?: PassedCheck | undefined;
}

/**
 * The verified commit a gate that does not move the verified ref is judged
 * against: its own commit, which the ref was at when the gate began and
 * which a landing gate may since have advanced it past.
 *
 * @throws `gate-ref-moved` (exit code 4) when the ref no longer holds the commit in its history
 */
async function stillVerified(head: Head, verified: string | undefined): Promise<string> {
  if (verified === head.commit) return verified;
  if (verified !== undefined && (await isAncestor(head.repository, head.commit, verified))) {
    return head.commit;
  }
  throw new FireForgeError(
    'gate-ref-moved',
    `${VERIFIED_REF} moved to ${verified ?? '(deleted)'} before this gate of a verified commit began, which does not descend from ${head.commit}.`,
    { exitCode: ExitCode.GIT_ERROR, hint: 'Run the gate again.' }
  );
}

/** Everything a gate decides for a clean commit, holding the checkout's run slot and the turns of `turns`. */
async function judge(
  project: Project,
  head: Head,
  declared: readonly Declared[],
  options: GateOptions,
  gate: {
    askedAt: string;
    /** Since when a recorded result of a run answers this gate ({@link besideLandings}). */
    since: string;
    turns: Turns;
  }
): Promise<GateReport> {
  const { repository, commit } = head;
  const { askedAt, since, turns } = gate;
  const read = await resolveRevision(repository, VERIFIED_REF, 'commit');
  const verified = turns.deepOnly ? await stillVerified(head, read) : read;
  const deepRef = await resolveRevision(repository, DEEP_REF, 'commit');
  if (await nothingToRun(project, head, declared, options, { verified, deepRef })) {
    return alreadyVerified(project, head, deepRef);
  }
  await requireFastForward(head, VERIFIED_REF, verified, options);
  const deep = options.deep === true;
  if (deep) await requireFastForward(head, DEEP_REF, deepRef, options);
  const reds = await redsSince(head, declared, { deep, askedAt });
  if (reds.size > 0) {
    const owed = [...reds].map(([id, { why }]) => `${id} (${why})`);
    info(`Owed a run whatever changed: ${owed.join(', ')}.`);
  }
  for (const [id, red] of deep ? await deepRedsSince(head, declared, askedAt) : []) {
    // Where both records know a red of the entry, the later one says since when a pass counts.
    if ((reds.get(id)?.here ?? '') < red.here) reds.set(id, red);
  }
  const asked: Asked = {
    verified,
    deepRef,
    deep,
    allLanes: options.allLanes === true,
    allControls: options.allControls === true,
    reds,
  };
  const declaration = await inputsHash(project);
  const refs = watchRefs(head, { verified, deep: deepRef }, deep, turns.deepOnly);
  const { giveWay } = turns;
  const watch: RefWatch =
    giveWay === undefined
      ? refs
      : { ...refs, check: async () => (await refs.check()) ?? (await giveWay()) };
  const { deepOnly: beside, passedCheck } = turns;
  const running = { declared, options, asked, declaration, watch, beside, passedCheck };
  let report = await recordedRun(project, head, declared, {
    declaration,
    askedAt: since,
    options,
    asked,
  });
  // A recorded result that ran the deep entries moves the deep ref like a run would: the same guard.
  if (report?.deepRan === true && report.entries.every((entry) => entry.status === 'pass')) {
    await requireFastForward(head, DEEP_REF, deepRef, options);
  }
  if (report === undefined) {
    // Every control or lane, or the deep entries, were asked for, or a lane is red: the check alone does not decide.
    const whole = asked.allControls || asked.allLanes || asked.deep || asked.reds.size > 0;
    const light =
      verified === undefined || whole ? undefined : await shortRun(project, verified, commit);
    report =
      light === undefined
        ? await fullRun(project, head, running)
        : await checkAlone(project, commit, options, light);
  }
  return conclude(project, head, { verified, deepRef, watch, deepOnly: turns.deepOnly }, report);
}

/** Says, before a run, which of all declared entries it leaves out. */
function announceLeftOut(
  project: Project,
  gated: readonly Declared[],
  notRun: readonly NotRun[]
): void {
  const lanes = notRun.filter((entry) => entry.state === 'not-owed').map((entry) => entry.id);
  const deep = notRun.filter((entry) => entry.state === 'deep').length;
  if (lanes.length > 0) {
    info(
      `${lanes.length} lane(s) declare paths that no change since the verified commit matches, and are not run: ${lanes.join(', ')}. "fireforge gate --all-lanes" runs every one.`
    );
  }
  if (deep > 0) {
    info(`${deep} deep entr${deep === 1 ? 'y is' : 'ies are'} left to "fireforge gate --deep".`);
  }
  const controls =
    (project.config.gate?.controls ?? []).length -
    gated.filter((entry) => isControl(entry.id)).length;
  if (controls > 0) {
    info(
      `${controls} negative control(s) are left to "fireforge gate --deep", which runs those that are owed a run.`
    );
  }
}

/** The scene lanes whose comparison cannot be looked at: unsaved, or passing with none kept for the commit. */
async function unsavedScenes(
  project: Project,
  head: Head,
  refreshed: RefreshedScenes
): Promise<RefreshedScenes['unsaved']> {
  const kept = [
    ...(await headScenes(project, head)).map((found) => found.lane),
    ...refreshed.unsaved.map((item) => item.lane),
  ];
  const passed = (id: string): boolean =>
    refreshed.entries.some((e) => e.id === `lane:${id}` && e.status === 'pass');
  const lost = scenesLanes(project).filter((lane) => !kept.includes(lane.id) && passed(lane.id));
  return [
    ...refreshed.unsaved,
    ...lost.map((lane) => ({ lane: lane.id, why: 'none is kept for this commit' })),
  ];
}

/**
 * What follows the move of the verified ref. What the lanes of the commit
 * showed is what later commits are compared with, and the deep ref moves when
 * the deep entries passed as well.
 *
 * @returns The commit the deep ref is at
 */
async function settle(
  project: Project,
  head: Head,
  deepRef: string | undefined,
  ran: {
    entries: readonly GateEntry[];
    full: boolean;
    deepRan: boolean;
    /** When the run ended that the entries are of; now when it ran in this gate. */
    at: string | undefined;
  }
): Promise<string | undefined> {
  if (ran.full) await storeVerifiedScenes(project, head.commit, ran.entries);
  // Only after the verified ref: the deep ref never names a commit that is not verified.
  return ran.deepRan && (await recordDeepPass(head, deepRef, ran.at)) ? head.commit : deepRef;
}

/**
 * A ref that left the commit behind while the gate ran ends it. What the
 * gate judged red is then its result, with the move named beside it; a gate
 * with nothing red ends `gate-ref-moved`.
 *
 * @returns The move, for the report of a red gate
 * @throws `gate-ref-moved` (exit code 4) when a ref moved and nothing is red
 */
async function leftBehind(
  watch: RefWatch,
  entries: readonly GateEntry[]
): Promise<Pick<GateReport, 'refMoved'>> {
  await watch.check();
  const refMoved = watch.moved();
  if (refMoved === undefined) return {};
  if (!entries.some((entry) => entry.status === 'fail' && entry.blocked === undefined)) {
    await watch.require();
  }
  return { refMoved };
}

/**
 * What the entries come to: `failed` when one is not a pass, `pending` while
 * an acceptance the commit owes is not recorded, and otherwise `verified`
 * once the ref has moved to the commit. A verified gate that ran the deep
 * entries then moves the deep ref as well.
 */
async function conclude(
  project: Project,
  head: Head,
  refs: {
    verified: string | undefined;
    deepRef: string | undefined;
    watch: RefWatch;
    /** See {@link Turns.deepOnly}. */
    deepOnly: boolean;
  },
  report: Ran
): Promise<GateReport> {
  const { verified, deepRef, watch } = refs;
  const moved = await leftBehind(watch, report.entries);
  const identity = { commit: head.commit, tree: head.tree };
  const owed = await owedFor(project);
  const pass = report.entries.every((entry) => entry.status === 'pass');
  // A lane's comparison made earlier names the baseline that applied then; the one that applies now decides.
  const full = report.basis === 'run' || report.basis === 'recorded';
  const refreshed = pass && full ? await refreshScenes(project, head, report.entries) : undefined;
  const entries = refreshed?.entries ?? report.entries;
  const lostScenes = refreshed === undefined ? [] : await unsavedScenes(project, head, refreshed);
  const { notRun = [], deepRan = false, unrecorded, ...ran } = { ...report, entries };
  const deepAt = (commit: string | undefined): GateReport['deep'] => ({
    ran: deepRan,
    ...(commit === undefined ? {} : { commit }),
    ...(refs.deepOnly ? { alone: true } : {}),
  });
  const base = { pass, ...identity, owed, notRun, ...ran };
  if (!pass) {
    const reds = entries.filter((entry) => entry.status === 'fail' && entry.blocked === undefined);
    if (deepRan && report.basis === 'run' && reds.length > 0) {
      await recordDeepFailure(
        head,
        reds.map((entry) => entry.id),
        unrecorded
      );
    }
    return {
      outcome: 'failed',
      pending: [],
      notOwed: [],
      deep: deepAt(deepRef),
      ...base,
      ...moved,
    };
  }
  // A commit whose product code is the verified commit's shows a person nothing the verified commit did not.
  const { pending, notOwed, reopened, unsaved } =
    report.basis === 'documents'
      ? { pending: [], notOwed: [], reopened: [], unsaved: [] }
      : await acceptanceState(project, head, verified ?? null, {
          deep: deepRan,
          deepRef: deepRef ?? null,
          fresh: refreshed?.fresh,
          unsaved: lostScenes,
        });
  for (const entry of reopened) {
    info(`Acceptance "${entry.id}" was recorded for this tree and is owed again: ${entry.why}.`);
  }
  for (const entry of unsaved) info(`Acceptance "${entry.id}" is owed: ${entry.why}.`);
  if (pending.length > 0) {
    return { outcome: 'pending', pending, notOwed, deep: deepAt(deepRef), ...base };
  }
  // The one place the verified ref moves: compare-and-swap against what it held when the gate
  // started, or the ancestor of the commit it advanced to since.
  await requireUnmoved(project, head.commit);
  if (!refs.deepOnly && !(await swapVerified(head, watch))) {
    throw new FireForgeError(
      'gate-ref-moved',
      `${VERIFIED_REF} moved while the gate ran; it was left where the other gate put it.`,
      { exitCode: ExitCode.GIT_ERROR, hint: 'Run "fireforge gate" again.' }
    );
  }
  const deepNow = await settle(project, head, watch.expected(DEEP_REF), {
    entries,
    full,
    deepRan,
    at: report.recordedAt,
  });
  return { outcome: 'verified', pending, notOwed, deep: deepAt(deepNow), ...base };
}

/** How often the verified ref is swapped when it advanced on the way to the commit in between. */
const SWAP_ATTEMPTS = 3;

/**
 * Moves the verified ref to the commit by compare-and-swap against what the
 * watch expects it to hold, looking again when it advanced meanwhile.
 *
 * @returns Whether it moved
 * @throws `gate-ref-moved` (exit code 4) when it moved to a commit the gated one does not descend from
 */
async function swapVerified(head: Head, watch: RefWatch): Promise<boolean> {
  for (let attempt = 1; attempt <= SWAP_ATTEMPTS; attempt += 1) {
    const expect = watch.expected(VERIFIED_REF) ?? null;
    if (await updateRef(head.repository, VERIFIED_REF, head.commit, { expect })) return true;
    await watch.require();
    if ((watch.expected(VERIFIED_REF) ?? null) === expect) return false;
  }
  return false;
}

/**
 * A gate of the commit the verified ref is at, most often a deep run, which
 * holds up nobody: where `yieldToGate` of `host.json` is on, it starts no
 * further entry once a landing gate is at work on the host, gives its
 * workspaces and its turn back, and goes on with what is left when that gate
 * has ended. What it passed until then stands, as after any run that judged
 * nothing red, and so does its check: the commit and the tree are the same.
 * Asked to run everything anew (`--fresh`, `--all-controls`) it
 * does not give way: going on would take the earlier passes it was asked not
 * to take.
 *
 * @param project - The project
 * @param commit - The gated commit
 * @param options - Of the gate
 * @param askedAt - When the gate was started (ISO)
 * @param run - One stretch of the run, under the turn of the deep ref, and
 *   since when a recorded result answers it
 * @throws `gate-tree-moved` (exit code 14) when the checkout moved while it waited
 */
async function besideLandings(
  project: Project,
  commit: string,
  options: GateOptions,
  askedAt: string,
  run: (since: string, turns?: Omit<Turns, 'deepOnly'>) => Promise<GateReport>
): Promise<GateReport> {
  if (options.fresh === true || options.allControls === true) return run(askedAt);
  const label = options.deep === true ? 'deep run' : 'gate of a verified commit';
  let since = askedAt;
  let passedCheck: PassedCheck | undefined;
  for (;;) {
    await waitForHostCapacity(project, { waitMs: options.waitMs, label });
    // Before anything the last stretch recorded is touched.
    await requireUnmoved(project, commit);
    const landing = { seen: false };
    const giveWay = async (): Promise<string | undefined> => {
      landing.seen ||= await landingAtWork(project);
      return landing.seen ? 'a landing gate is at work' : undefined;
    };
    const report = await run(since, { giveWay, passedCheck });
    // What this stretch records is gone on from, not reported as another gate's result.
    since = new Date().toISOString();
    const has = (status: GateEntry['status']): boolean =>
      report.entries.some((entry) => entry.status === status);
    if (!landing.seen || !has('skipped') || has('fail')) return report;
    const checked = report.entries.find(({ id, status }) => id === 'check' && status === 'pass');
    if (checked !== undefined && report.check !== undefined) {
      passedCheck = { check: report.check, checked: { ...checked, reused: true } };
    }
    info(`The ${label} gives way to a landing gate, and goes on once that gate has ended.`);
  }
}

/**
 * Runs the gate on the checked-out commit and moves the verified ref when it
 * passed with every acceptance the commit owes recorded.
 *
 * @param project - The project
 * @param options - See {@link GateOptions}
 * @returns The report; a red gate is a result, not an exception
 * @throws `gate-no-commit` (exit code 4) and `gate-dirty-tree` (exit code 1)
 *   before anything runs; `disk-low` (exit code 14) when a volume the run
 *   writes to has too little free space to start; `gate-not-fast-forward`
 *   (exit code 4) when the verified commit is not an ancestor and
 *   `allowRewrite` is off, and `gate-deep-not-fast-forward` (exit code 4)
 *   the same for the deep ref of a gate that runs the deep entries; `gate-tree-moved` (exit code 14) when the working
 *   tree or HEAD changed while the gate ran; `gate-ref-moved` (exit code 4)
 *   when another gate moved a ref it would move to a commit it does not
 *   descend from; `lock-timeout` (exit code 15), also when another gate on
 *   the same commit, or the gate of another worktree holding the
 *   repository's turn of a ref this gate can move, did not finish in time
 */
export async function runGate(project: Project, options: GateOptions = {}): Promise<GateReport> {
  const askedAt = new Date().toISOString();
  const declared = declaredEntries(project);
  // Held from the start, so every wait (another gate of the commit, the outputs, a workspace) is covered.
  return withHostAwake(project.host, async () => {
    if (options.only !== undefined && options.only.length > 0) {
      return runFeedbackGate(project, declared, {
        only: options.only,
        workspace: options.workspace,
        waitMs: options.waitMs,
        waitWorkers: options.waitWorkers,
        against: options.against,
      });
    }
    const head = await cleanHead(project);
    if (options.expectedCommit !== undefined && head.commit !== options.expectedCommit) {
      throw new FireForgeError(
        'gate-tree-moved',
        `HEAD moved from ${options.expectedCommit.slice(0, 12)} to ${head.commit.slice(0, 12)} before verification started.`,
        {
          exitCode: ExitCode.INCONCLUSIVE,
          hint: 'Check out the accepted commit and run "fireforge gate" again.',
        }
      );
    }
    const gated = gatedEntries(project, declared, {
      deep: options.deep === true,
      allControls: options.allControls === true,
    });
    const turn = { waitMs: options.waitMs, concurrent: options.allowConcurrent, env: options.env };
    return withLockPriority('high', () =>
      withGateRun(project, head.commit, options.waitMs, async () => {
        const verified = await resolveRevision(head.repository, VERIFIED_REF, 'commit');
        const deepRef = await resolveRevision(head.repository, DEEP_REF, 'commit');
        // A gate with no ref to move waits for no turn.
        if (await nothingToRun(project, head, gated, options, { verified, deepRef })) {
          return alreadyVerified(project, head, deepRef);
        }
        const judged = async (turns: Turns, since = askedAt): Promise<GateReport> => {
          const report = await judge(project, head, gated, options, { askedAt, since, turns });
          if (report.outcome !== 'verified' || report.basis === 'already-verified') return report;
          if (turns.deepOnly) return report;
          const reached = await reachedGates(project, head, options.env);
          return reached.length === 0 ? report : { ...report, runningElsewhere: reached };
        };
        // The refs are read once the turns are held, so a move by a gate waited for is judged.
        const deepTurn: readonly GateRef[] = options.deep === true ? [DEEP_REF] : [];
        if (verified === head.commit) {
          // It holds up nobody, so it queues for the host's locks like a test run.
          return withLockPriority('normal', () =>
            besideLandings(project, head.commit, options, askedAt, (since, turns) =>
              withGateTurn(project, head, deepTurn, turn, () =>
                judged({ deepOnly: true, ...turns }, since)
              )
            )
          );
        }
        const refs: readonly GateRef[] = [VERIFIED_REF, ...deepTurn];
        return withGateTurn(project, head, refs, turn, () => judged({ deepOnly: false }));
      })
    );
  });
}
