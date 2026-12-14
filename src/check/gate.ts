// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate`: the check and the declared tests on a clean committed tree, and
 * the ref that says which commit last passed them.
 *
 * A full run holds one workspace and does, in order: `check`, component
 * deployment, the build, then every declared lane, stress run, negative
 * control and smoke start. A red entry does not stop the ones after it, so
 * one run reports everything; after a red build nothing else can mean
 * anything and the rest is skipped. The run's logs and outputs go under
 * `.fireforge/gate/<commit>/` with the result.
 *
 * `refs/fireforge/verified` moves to the commit, by compare-and-swap against
 * the value it had when the gate started and fast-forward only, when every
 * entry passed and every acceptance the commit owes is recorded for its
 * tree. A passed run whose acceptances are outstanding is `pending`; the
 * next gate reads the recorded pass instead of running again. A commit that
 * differs from the verified one only in `gate.documents` paths needs `check`
 * alone; one that also changes the diff file of a declared control, or
 * `gate.controls`, needs `check`, the build and the controls that changed.
 *
 * A full run leaves two kinds of declared entries out, and neither counts
 * against the commit: a lane whose `paths` no change since the verified
 * commit matches (`gateLanes.ts`), and the entries marked `deep`, which only
 * a deep run runs. A deep run is one that was asked for, or a landing gate
 * of a commit for which a deep run has been owed longer than the project
 * allows; when it ends verified, `refs/fireforge/deep` moves to the commit
 * as well (`gateDeep.ts`). In the second kind the deep entries are judged as
 * a deep run of the commit judges them: one that is not a pass, or an
 * acceptance that stands on one and is not recorded, keeps the deep ref where
 * it is and the deep run owed, and the landing entries alone decide the
 * verified ref.
 *
 * An entry that could not judge the commit (a lock that did not come free,
 * an engine that changed under it, a volume with too little free space) is
 * `blocked`, not red: the gate exits with the code of that failure instead
 * of reading the commit as bad.
 *
 * The host is held awake while a run works, and watched while each entry
 * runs. An entry that is red while the host slept, lost its network or had no
 * display awake runs once more, and the second run decides: a pass stands, a red on a quiet host
 * is the commit's, and a red on a host disturbed again is `blocked`. A gate of
 * a commit whose last run was killed, or ended with nothing red but blocked
 * entries, continues that run instead of repeating what passed in it.
 *
 * One gate runs on a commit at a time in a checkout. A gate that waited for
 * another gate of its commit reports what that gate recorded, red included,
 * and runs nothing itself. Of the gates that can move one ref, one runs in
 * the repository at a time, whichever worktree it runs from, and a running
 * gate watches the refs it may move at each entry boundary (`gateTurn.ts`).
 *
 * The parts live beside this file: the checked-out commit (`gateHead.ts`),
 * the declared entries (`gateEntries.ts`), running them (`gateRun.ts`),
 * acceptances (`gateAccept.ts`), the repository's turns of the refs (`gateTurn.ts`)
 * and `gate status` (`gateStatus.ts`).
 */
import { withHostAwake } from '../engine/hostLocks.js';
import { updateRef } from '../git/refs.js';
import { isAncestor, resolveRevision } from '../git/repo.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { matchesGlob } from '../kernel/glob.js';
import { withLockPriority } from '../kernel/lock.js';
import { info, verbose } from '../kernel/log.js';
import { withWorkspace } from '../mode/workspace.js';
import type { Project } from '../project/project.js';
import { type ControlRun, shareControlRuns } from '../test/controlRecord.js';
import { type CheckReport, runCheck } from './check.js';
import { type OwedControl, owedControls } from './controls.js';
import { acceptanceState, type NotOwed } from './gateAccept.js';
import { carriedControls, preflightEntries, staleControls } from './gateCarry.js';
import { type DeepStatus, deepStatus, recordDeepPass } from './gateDeep.js';
import {
  type Declared,
  declaredEntries,
  deepEntryIds,
  judgedBeforeWait,
  selectEntries,
} from './gateEntries.js';
import { cleanHead, type Head, requireConsumed, requireUnmoved } from './gateHead.js';
import { inputsHash } from './gateInputs.js';
import { entryStates, leftOut, type RunScope, shortRun } from './gateLanes.js';
import {
  bringStanding,
  openPassRecorder,
  type Standing,
  standingPasses,
  standingSources,
} from './gatePasses.js';
import {
  buildAndRun,
  checkAndRun,
  decidedCheck,
  lowDisk,
  showFirstCheck,
  withLoadNote,
} from './gateRun.js';
import {
  headScenes,
  type RefreshedScenes,
  refreshScenes,
  scenesLanes,
  storeVerifiedScenes,
} from './gateScenes.js';
import {
  type ReachedGate,
  reachedGates,
  type RefMove,
  type RefWatch,
  watchRefs,
  withGateTurn,
} from './gateTurn.js';
import { sampleLoad } from './hostLoad.js';
import { slowHost } from './hostSpeed.js';
import { decide } from './hostWatch.js';
import {
  DEEP_REF,
  dropResult,
  gateDir,
  type GateEntry,
  type GateResult,
  hasArtifacts,
  type NotRun,
  openFeedbackRecord,
  openRunRecord,
  prepareGateDir,
  readResult,
  readResumable,
  type Resumable,
  type RunRecorder,
  VERIFIED_REF,
  withFeedbackDir,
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
  /**
   * Run every control in the gate's scope, whether or not a proof of it
   * stands: the landing controls, and every declared control with `deep`.
   */
  allControls?: boolean | undefined;
  /** Run every declared lane and stress run, whatever paths it declares. */
  allLanes?: boolean | undefined;
  /** Run the deep entries as well, and move the deep ref when the gate ends verified. */
  deep?: boolean | undefined;
  /** Wait, `waitMs` at most, for the further workspaces the lanes and the controls may run in. */
  waitWorkers?: boolean | undefined;
  /** Go ahead at once beside a gate of another worktree instead of waiting for the repository's turn of a ref. */
  allowConcurrent?: boolean | undefined;
  /** The environment the project was loaded with, for reading the other worktrees. */
  env?: Readonly<Record<string, string | undefined>> | undefined;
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
   * commit, the check alone for a documents-only commit, the check, the build
   * and the controls that changed for a commit that changes only documents,
   * control diffs and `gate.controls`, or nothing because the ref was already
   * there.
   */
  basis: 'run' | 'recorded' | 'documents' | 'controls' | 'already-verified' | 'feedback';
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
   * report, why when nobody asked for them, and where `refs/fireforge/deep`
   * is now. In a gate that ran them only for the grace and passed on its
   * landing entries, what keeps the deep ref where it was: `red`, the deep
   * entries that did not pass, and `accept`, the acceptances that stand on a
   * deep entry and are not recorded.
   */
  deep: { ran: boolean; why?: string; commit?: string; red?: string[]; accept?: string[] };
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
};

/**
 * The entries that decide the verified ref. In a gate that runs the deep
 * entries only because `gate.deep.grace` has run out, those are judged as a
 * deep run of the commit judges them, and count for the deep ref alone.
 */
function counted(project: Project, entries: readonly GateEntry[], grace: boolean): GateEntry[] {
  const apart = new Set(grace ? deepEntryIds(project) : []);
  return entries.filter((entry) => !apart.has(entry.id));
}

/** The controls owed a run, read against the tree when the checkout is clean. */
async function owedFor(project: Project): Promise<OwedControl[]> {
  try {
    const head = await cleanHead(project).catch(() => undefined);
    return await owedControls(project, head);
  } catch (error: unknown) {
    verbose(`The control record was not read: ${toError(error).message}`);
    return [];
  }
}

/** Refuses to start work on a volume with too little free space, or on a host that runs short processes slowly. */
async function requireDisk(project: Project): Promise<void> {
  const low = await lowDisk(project);
  if (low !== undefined) throw low;
  const slow = await slowHost(project.host);
  if (slow !== undefined) throw slow;
}

/** A subset of the declared entries on the working tree as it is: built, run, and nothing recorded. */
async function feedback(
  project: Project,
  entries: readonly Declared[],
  options: GateOptions
): Promise<GateReport> {
  const startedAt = Date.now();
  await preflightEntries(judgedBeforeWait(project, entries));
  await requireDisk(project);
  // What the controls record they ran against: the commit, when the working tree equals it now.
  const before = await cleanHead(project).catch(() => undefined);
  const head = before === undefined ? undefined : { commit: before.commit, tree: before.tree };
  const run = async (dir: string): Promise<{ dir: string; results: GateEntry[] }> => {
    // What `gate status` names the entries at work from: no result, and gone when the run ends.
    const order = ['build', ...entries.map((entry) => entry.id)];
    const recorder = await openFeedbackRecord(project, dir, order);
    const proofs: ControlRun[] = [];
    let againstHead: { commit: string; tree: string } | undefined;
    const results = await withWorkspace(
      project,
      { command: 'gate', waitMs: options.waitMs, workspace: options.workspace },
      async (workspace) => {
        // The lease may have waited: the commit stands only for a workspace prepared from it.
        const kept =
          head !== undefined &&
          (await requireUnmoved(project, head.commit)
            .then(() => requireConsumed(workspace, head.commit))
            .then(
              () => true,
              () => false
            ));
        againstHead = kept ? head : undefined;
        return buildAndRun(
          project,
          entries,
          {
            workspace,
            waitMs: options.waitMs,
            waitWorkers: options.waitWorkers,
            source: 'feedback',
            head: againstHead,
            recorder,
            proofs,
          },
          dir
        );
      }
    ).finally(() => recorder.close());
    // Share feedback control proofs only after the overlay wave and checkout verification have finished.
    const stillUnmoved =
      againstHead === undefined ||
      (await cleanHead(project).catch(() => undefined))?.commit === againstHead.commit;
    if (stillUnmoved) await sharePassingControlRuns(project, proofs, results);
    return { dir, results };
  };
  const { dir, results } = await withFeedbackDir(project, options.waitMs, run);
  return {
    outcome: 'feedback',
    basis: 'feedback',
    pass: results.every((entry) => entry.status === 'pass'),
    entries: results,
    pending: [],
    notOwed: [],
    artifacts: dir,
    durationMs: Date.now() - startedAt,
    owed: await owedFor(project),
    notRun: [],
    deep: { ran: false },
  };
}

/** The declared controls a commit's change makes run again, or undefined when it needs more than that. */
async function lightRun(
  project: Project,
  head: Head,
  verified: string
): Promise<{ declared: Declared[]; documentsOnly: boolean } | undefined> {
  const light = await shortRun(project, verified, head.commit);
  if (light === undefined) return undefined;
  const wanted = new Set(light.rerun.map((id) => `control:${id}`));
  const declared = declaredEntries(project).filter((entry) => wanted.has(entry.id));
  return { declared, documentsOnly: light.documentsOnly };
}

/**
 * The entries of an earlier run of the commit that stand again: declared
 * entries that ran and passed in it and whose output is still in the
 * commit's directory, marked as reused with when they originally ran. A
 * control that run only carried, and a lane that only stood on an earlier
 * pass, did not run in it: whether the proof or the pass stands is asked
 * again each time, so neither is taken from a run. With `allControls` no
 * control is taken.
 */
async function reusedEntries(
  project: Project,
  commit: string,
  found: Resumable,
  declared: readonly Declared[],
  allControls: boolean
): Promise<Map<string, GateEntry>> {
  const wanted = new Set(declared.map((entry) => entry.id));
  const reused = new Map<string, GateEntry>();
  for (const entry of found.entries) {
    if (entry.status !== 'pass' || !wanted.has(entry.id)) continue;
    if (entry.carried !== undefined) continue;
    // Whether an earlier pass stands is asked again each time, as a carried control's proof is.
    if (entry.stood !== undefined) continue;
    if (allControls && entry.id.startsWith('control:')) continue;
    if (!(await hasArtifacts(project, commit, entry))) continue;
    reused.set(entry.id, { ...entry, reused: true, ranAt: entry.ranAt ?? found.at });
  }
  return reused;
}

/**
 * What a full run makes of the recorded run of its commit: the entries that
 * stand, and what to tell the report. Asked with `--resume`, the passes of
 * any matching run stand. Unasked, only a run that judged nothing red is
 * continued: one that was killed, or whose every failed entry was blocked.
 * So is a run that passed with a red deep entry, which a gate that ran the
 * deep entries for the grace records: its red was not held against the commit.
 */
async function planResume(
  project: Project,
  head: Head,
  options: GateOptions,
  plan: Pick<RunPlanned, 'entries' | 'declaration'>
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
  if (!asked && judgedRed && !found.passed) return none;
  const reuse = await reusedEntries(
    project,
    head.commit,
    found,
    entries,
    options.allControls === true
  );
  if (!asked && reuse.size === 0) return none;
  const ended = found.entries.every((entry) => entry.status === 'pass') ? 'finished' : 'blocked';
  const kept = `${reuse.size} entr${reuse.size === 1 ? 'y' : 'ies'} that passed in it ${reuse.size === 1 ? 'is' : 'are'} not run again; check, the build and the rest run`;
  if (reuse.size === 0) {
    info(`Nothing passed in the ${found.how} run of ${found.at}; every entry runs.`);
  } else if (asked) {
    info(`Resuming the ${found.how} run of ${found.at}: ${kept}.`);
  } else {
    const what = judgedRed
      ? `run of ${found.at}, which passed on its landing entries`
      : `${found.how === 'finished' ? ended : 'interrupted'} run of ${found.at}, which judged nothing red`;
    info(`Continuing the ${what}: ${kept}. "fireforge gate --fresh" runs everything.`);
  }
  return { reuse, resume: { reused: [...reuse.keys()] } };
}

/** What {@link executeRun} runs. */
interface RunPlanned {
  entries: readonly Declared[];
  declaration: string;
  /** Entries of an earlier run that stand and are not run again. */
  reuse: ReadonlyMap<string, GateEntry>;
  /** Whether only part of the gate runs, so no result is recorded for the commit. */
  partial: boolean;
  /** Controls that are not run because a proof of each stands, as the report shows them. */
  carried?: ReadonlyMap<string, GateEntry>;
  /**
   * Entries of `entries` that stand on an earlier pass, unless their output
   * cannot be brought into the run's directory: then they run.
   */
  standing?: ReadonlyMap<string, Standing>;
  /** Every declared entry ID in the order the gate runs them, for the order of the result. */
  order?: readonly string[];
  /** The declared entries the run leaves out. */
  notRun?: readonly NotRun[];
  /** Whether the deep entries are part of the run. */
  deep?: boolean;
  /** Whether they are only because the grace has run out: see {@link counted}. */
  grace?: boolean;
  /** The refs the gate may move: no entry starts once one has left the commit behind. */
  watch?: RefWatch;
}

/** Shares proofs only for controls whose final gate entry passed. */
async function sharePassingControlRuns(
  project: Project,
  proofs: readonly ControlRun[],
  entries: readonly GateEntry[]
): Promise<void> {
  const passed = new Set(
    entries
      .filter((entry) => entry.status === 'pass' && entry.id.startsWith('control:'))
      .map((entry) => entry.id.slice('control:'.length))
  );
  await shareControlRuns(
    project,
    proofs.filter((proof) => proof.id === undefined || passed.has(proof.id))
  );
}

/** Leases a workspace and runs the check, beside it the build and `entries`, recording each entry as it ends. */
async function executeRun(
  project: Project,
  head: Head,
  options: GateOptions,
  planned: RunPlanned
): Promise<Ran> {
  const { commit, tree } = head;
  const { declaration, reuse, partial } = planned;
  const startedAt = Date.now();
  const standing = planned.standing ?? new Map<string, Standing>();
  // Before anything of an earlier run is removed, and before a workspace is leased.
  await preflightEntries(judgedBeforeWait(project));
  await requireDisk(project);
  const dir = await prepareGateDir(project, commit, {
    keep: reuse.size > 0,
    spare: standingSources(project, standing),
  });
  // An entry whose output cannot be brought here runs after all.
  const { stood } = await bringStanding(project, head, standing, dir);
  const entries = planned.entries.filter((entry) => !stood.has(entry.id));
  const carried = [...(planned.carried?.values() ?? []), ...stood.values()];
  const opened = await openRunRecord(project, {
    commit,
    tree,
    declaration,
    full: !partial,
    order: ['check', 'build', ...entries.map((entry) => entry.id)],
    carried: [...reuse.values(), ...carried],
  });
  const passes = openPassRecorder(project, head, declaredEntries(project), dir);
  // A killed run never reaches the check that the checkout did not move, so
  // a pass is recorded for a later `--resume`, and for the gates of later
  // commits, only on a checkout still at the commit.
  const recorder: RunRecorder = {
    begin: (id, workspace) => opened.begin(id, workspace),
    complete: async (entry) => {
      const stands =
        entry.status !== 'pass' ||
        (await cleanHead(project).catch(() => undefined))?.commit === commit;
      await opened.complete(stands ? entry : { ...entry, status: 'skipped' });
      if (stands && !partial) await passes.record(entry);
      await planned.watch?.check();
    },
    interrupted: (id, load) => opened.interrupted(id, load),
    close: () => opened.close(),
    // Each entry boundary looks at the refs the gate may move.
    halted: async () => planned.watch?.check(),
  };
  // Once the new record holds everything the old result did, the old one can go.
  if (reuse.size > 0 && opened.saved) await dropResult(project, commit);
  const proofs: ControlRun[] = [];
  const closing = async (check: () => Promise<void>): Promise<void> => {
    try {
      await check();
    } catch (error: unknown) {
      await recorder.close();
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
    async (workspace) => {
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
        proofs,
      };
      return checkAndRun(project, entries, context, dir);
    }
  );
  try {
    await requireUnmoved(project, commit);
  } catch (error: unknown) {
    // Entries that passed while the checkout moved prove nothing a later run may reuse.
    await recorder.close();
    throw error;
  }
  // Only now is it known that the controls ran cleanly on the commit: share proofs only for passing control entries.
  await sharePassingControlRuns(project, proofs, ran.entries);
  // In the order the gate declares them, with the controls that were carried among those that ran.
  const position = (id: string): number => (planned.order ?? []).indexOf(id);
  const all = [
    ran.checked,
    ...[...ran.entries, ...carried]
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => position(a.entry.id) - position(b.entry.id) || a.index - b.index)
      .map(({ entry }) => entry),
  ];
  // What stands for a commit is a full run; a partial one proves the changed controls and no more.
  const notRun = [...(planned.notRun ?? [])];
  const durationMs = Date.now() - startedAt;
  if (!partial) {
    await writeResult(project, {
      commit,
      tree,
      pass: counted(project, all, planned.grace === true).every((e) => e.status === 'pass'),
      entries: all,
      declaration,
      durationMs,
      ...(notRun.length === 0 ? {} : { notRun }),
      ...(planned.deep === true ? { deep: true } : {}),
    });
  }
  await recorder.close();
  return {
    basis: partial ? 'controls' : 'run',
    entries: all,
    ...(ran.check === undefined ? {} : { check: ran.check }),
    artifacts: dir,
    notRun,
    deepRan: planned.deep === true,
    durationMs,
  };
}

/** The check alone, for a commit that changed nothing the build or the tests read. */
async function checkAlone(
  project: Project,
  commit: string,
  options: GateOptions,
  light: { documentsOnly: boolean; notRun: NotRun[] }
): Promise<Ran> {
  const { documentsOnly, notRun } = light;
  info(
    documentsOnly
      ? 'Only documents changed since the verified commit; the check alone decides.'
      : `Only documents, control diffs and gate.controls changed since the verified commit, and ${notRun.length === 0 ? 'no control changed' : 'the controls that changed are deep entries'}; the check alone decides.`
  );
  await requireDisk(project);
  const startedAt = Date.now();
  const startLoad = sampleLoad();
  const decided = await decide(
    'check',
    () => runCheck(project, { waitMs: options.waitMs, workspace: options.workspace }),
    (ran) => !ran.pass,
    showFirstCheck
  );
  await requireUnmoved(project, commit);
  return {
    basis: documentsOnly ? 'documents' : 'controls',
    entries: [await withLoadNote(decidedCheck(decided, startedAt), startLoad, project.host)],
    check: decided.result,
    notRun,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * The recorded result of the commit that answers this gate without a run.
 * A pass stands whenever it was recorded. A result that did not pass answers
 * only a gate that waited for the run that wrote it: that run judged the
 * commit while this gate stood by, and repeating it would say the same after
 * the same hours. `--resume` and `--fresh` ask for a run and get one.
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
  return waited && options.resume !== true && options.fresh !== true
    ? { ...found, waited }
    : undefined;
}

/** What a gate asks of the entries it reports. */
interface Asked extends RunScope {
  /** Run every control in the gate's scope. */
  allControls: boolean;
  /** Whether the deep entries run only because `gate.deep.grace` has run out. */
  grace: boolean;
}

/**
 * Why a recorded result does not answer this gate although it is of the
 * gate as declared, or undefined when it does. A control a recorded pass
 * only carried stands on its proof, not on that run: the pass answers while
 * each such proof still stands. A lane it left out as not owed must still be
 * not owed. Asked for every control or every lane, a result in which one did
 * not run answers nothing, and neither does one without the deep entries
 * when this gate runs them. A pass in which a deep entry did not pass is one
 * of a gate that ran the deep entries for the grace, and answers only such a
 * gate.
 */
async function staleResult(
  project: Project,
  head: Head,
  declared: readonly Declared[],
  found: GateResult,
  asked: Asked
): Promise<string | undefined> {
  const controls = found.entries.filter((entry) => entry.id.startsWith('control:'));
  const unfit = staleControls(found, declared, asked);
  if (unfit !== undefined) return unfit;
  const left = (found.notRun ?? []).filter((entry) => entry.state === 'not-owed');
  if (asked.allLanes && left.length > 0) {
    return 'not every lane ran in it, and --all-lanes asks for every one';
  }
  if (asked.deep && found.deep !== true) {
    return 'the deep entries did not run in it, and this gate runs them';
  }
  if (found.pass && !asked.grace && found.entries.some((entry) => entry.status !== 'pass')) {
    return 'a deep entry did not pass in it, which only a gate that runs the deep entries for gate.deep.grace leaves to the deep run';
  }
  if (!found.pass) return undefined;
  if (left.length > 0) {
    const now = await entryStates(project, head, declared, { ...asked, deep: found.deep === true });
    const owed = left
      .filter((entry) => now.find((state) => state.id === entry.id)?.state === 'owed')
      .map((entry) => entry.id);
    if (owed.length > 0) {
      return `${owed.join(', ')} ${owed.length === 1 ? 'was' : 'were'} not run in it as not owed, and ${owed.length === 1 ? 'is' : 'are'} owed now`;
    }
  }
  const carried = controls.filter((entry) => entry.carried !== undefined);
  if (carried.length === 0) return undefined;
  const standing = await carriedControls(project, head, declared, false, { quiet: true });
  const lost = carried.filter((entry) => !standing.has(entry.id)).map((entry) => entry.id);
  return lost.length === 0
    ? undefined
    : `${lost.join(', ')} ${lost.length === 1 ? 'was' : 'were'} not run in it, and ${lost.length === 1 ? 'its proof no longer stands' : 'their proofs no longer stand'}`;
}

/**
 * Refuses to move the deep ref to a commit that does not descend from the
 * commit of the last deep pass, unless a rewrite was allowed.
 *
 * @throws `gate-deep-not-fast-forward` (exit code 4)
 */
async function requireDeepFastForward(
  head: Head,
  deepRef: string | undefined,
  options: GateOptions,
  forced: boolean
): Promise<void> {
  if (
    deepRef === undefined ||
    options.allowRewrite === true ||
    (await isAncestor(head.repository, deepRef, head.commit))
  ) {
    return;
  }
  throw new FireForgeError(
    'gate-deep-not-fast-forward',
    `${DEEP_REF} is at ${deepRef}, which is not an ancestor of ${head.commit}` +
      (forced ? ', and a deep run has been owed for longer than gate.deep.grace allows.' : '.'),
    {
      exitCode: ExitCode.GIT_ERROR,
      hint: `Gate a descendant of the commit of the last deep pass; --allow-rewrite moves ${DEEP_REF} here anyway.`,
    }
  );
}

/**
 * Whether this gate runs the deep entries: asked for, or a landing gate of a
 * commit for which a deep run has been owed for the project's grace or
 * longer; `status` is where the deep run stands for the commit, when that
 * could be read.
 *
 * @throws `gate-deep-not-fast-forward` (exit code 4) when the deep entries
 *   would run and the last deep pass is not an ancestor of the commit
 */
async function deepScope(
  head: Head,
  deepRef: string | undefined,
  options: GateOptions,
  status: DeepStatus | undefined
): Promise<{ deep: boolean; why?: string }> {
  const forced = options.deep !== true && status?.forced === true;
  if (options.deep !== true && !forced) return { deep: false };
  await requireDeepFastForward(head, deepRef, options, forced);
  if (!forced) return { deep: true };
  const why =
    `a deep run has been owed since ${status.owedSince ?? ''} ` +
    `(${status.reasons.map((entry) => entry.detail).join('; ')}), ` +
    `which is the ${status.grace ?? 0} day(s) of gate.deep.grace or longer`;
  info(`This gate runs the deep entries too: ${why}.`);
  return { deep: true, why };
}

/** Refuses a commit the verified commit is not an ancestor of, unless a rewrite was allowed. */
async function requireFastForward(
  head: Head,
  verified: string | undefined,
  options: GateOptions
): Promise<void> {
  if (
    verified === undefined ||
    options.allowRewrite === true ||
    (await isAncestor(head.repository, verified, head.commit))
  ) {
    return;
  }
  throw new FireForgeError(
    'gate-not-fast-forward',
    `${VERIFIED_REF} is at ${verified}, which is not an ancestor of ${head.commit}.`,
    {
      exitCode: ExitCode.GIT_ERROR,
      hint:
        'Gate a descendant of the verified commit: merge the verified commit, or the branch that holds it, ' +
        'into this one instead of rebasing a verified commit. --allow-rewrite moves the ref here anyway.',
    }
  );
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
    deepRan: found.deep === true,
  };
}

/** What a gate that runs something is made of. */
interface Running {
  declared: readonly Declared[];
  options: GateOptions;
  asked: Asked;
  declaration: string;
  watch: RefWatch;
}

/**
 * The shorter run of a commit that changed only documents, control diffs and
 * `gate.controls`: the check, and the build and the controls that changed
 * when there are any. A control that changed and is a deep entry is left to
 * the deep run like any other.
 */
async function partialRun(
  project: Project,
  head: Head,
  running: Running,
  light: { declared: Declared[]; documentsOnly: boolean }
): Promise<Ran> {
  const { options, declaration } = running;
  const runDeepChanged = project.config.gate?.deepControlsOnChange === true;
  const notRun: NotRun[] = runDeepChanged
    ? []
    : light.declared
        .filter((entry) => entry.deep)
        .map((entry) => ({
          id: entry.id,
          state: 'deep',
          why: 'a landing gate leaves it to "fireforge gate --deep"',
        }));
  const entries = runDeepChanged ? light.declared : light.declared.filter((entry) => !entry.deep);
  if (entries.length === 0) {
    return checkAlone(project, head.commit, options, {
      documentsOnly: light.documentsOnly,
      notRun,
    });
  }
  info(
    `Only documents, control diffs and gate.controls changed since the verified commit; the check, the build and ${entries.length} control(s) decide.`
  );
  const report = await executeRun(project, head, options, {
    entries,
    declaration,
    reuse: new Map<string, GateEntry>(),
    partial: true,
    notRun,
    watch: running.watch,
  });
  const why = 'this commit needs only part of the gate, which always runs';
  return options.resume === true ? { ...report, resume: { reused: [], why } } : report;
}

/** The full run: everything declared but what the commit does not owe and what a proof stands for. */
async function fullRun(project: Project, head: Head, running: Running): Promise<Ran> {
  const { declared, options, asked, declaration } = running;
  const notRun = leftOut(await entryStates(project, head, declared, asked));
  announceLeftOut(notRun);
  const out = new Set(notRun.map((entry) => entry.id));
  const owed = declared.filter((entry) => !out.has(entry.id));
  const carried = await carriedControls(project, head, owed, asked.allControls);
  const entries = owed.filter((entry) => !carried.has(entry.id));
  const scope = { ...asked, fresh: options.fresh === true };
  const standing = await standingPasses(project, head, entries, scope);
  const planned = await planResume(project, head, options, {
    entries: entries.filter((entry) => !standing.has(entry.id)),
    declaration,
  });
  const report = await executeRun(project, head, options, {
    entries,
    declaration,
    reuse: planned.reuse,
    partial: false,
    carried,
    standing,
    order: declared.map((entry) => entry.id),
    notRun,
    deep: asked.deep,
    grace: asked.grace,
    watch: running.watch,
  });
  return planned.resume === undefined ? report : { ...report, resume: planned.resume };
}

/** The report of a gate of the commit the verified ref is at, which runs nothing. */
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
  /** A deep run of the commit the verified ref was at: it moves the deep ref alone. */
  deepOnly: boolean;
  /** It holds the turn of the deep ref, so it may run the deep entries. */
  deepTurn: boolean;
}

/**
 * The verified commit a deep run that moves the deep ref alone is judged
 * against: its own commit, which the verified ref was at when the gate began
 * and which a landing gate may since have advanced it past.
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
    `${VERIFIED_REF} moved to ${verified ?? '(deleted)'} before this deep run began, which does not descend from ${head.commit}; a deep run that moves only ${DEEP_REF} is one of a verified commit.`,
    { exitCode: ExitCode.GIT_ERROR, hint: 'Run "fireforge gate --deep" again.' }
  );
}

/** Everything a gate decides for a clean commit, holding the commit's run slot and the turns of `turns`. */
async function judge(
  project: Project,
  head: Head,
  declared: readonly Declared[],
  options: GateOptions,
  gate: { askedAt: string; turns: Turns }
): Promise<GateReport> {
  const { repository, commit } = head;
  const { askedAt, turns } = gate;
  const read = await resolveRevision(repository, VERIFIED_REF, 'commit');
  const verified = turns.deepOnly ? await stillVerified(head, read) : read;
  const deepRef = await resolveRevision(repository, DEEP_REF, 'commit');
  // Every gate that judges a commit keeps the time a deep run is first found owed for it. With
  // gate.deep declared, a gate that cannot tell where the deep run stands stops: the grace is not
  // something to switch off by an unreadable record.
  const due = await deepStatus(project, head, { record: true }).catch((error: unknown) => {
    if (project.config.gate?.deep !== undefined) throw error;
    verbose(`Whether a deep run is owed was not read: ${toError(error).message}`);
    return undefined;
  });
  // A deep run of a verified commit still has the deep entries to run, until the deep ref is there too.
  if (verified === commit && (options.deep !== true || deepRef === commit)) {
    return alreadyVerified(project, head, deepRef);
  }
  await requireFastForward(head, verified, options);
  // A grace that ran out after this gate chose its turns waits for the next gate, which holds the deep turn.
  const graced = turns.deepTurn || due === undefined ? due : { ...due, forced: false };
  const scoped = await deepScope(head, deepRef, options, graced);
  const asked: Asked = {
    verified,
    deepRef,
    deep: scoped.deep,
    allLanes: options.allLanes === true,
    allControls: options.allControls === true,
    grace: scoped.why !== undefined,
  };
  const declaration = await inputsHash(project);
  const watch = watchRefs(head, { verified, deep: deepRef }, scoped.deep, turns.deepOnly);
  const running = { declared, options, asked, declaration, watch };
  let report = await recordedRun(project, head, declared, { declaration, askedAt, options, asked });
  // A recorded result that ran the deep entries moves the deep ref like a run would: the same guard.
  if (report?.deepRan === true && report.entries.every((entry) => entry.status === 'pass')) {
    await requireDeepFastForward(head, deepRef, options, false);
  }
  if (report === undefined) {
    // Every control or lane, or the deep entries, were asked for: no shorter run that leaves some out.
    const whole = asked.allControls || asked.allLanes || asked.deep;
    const light =
      verified === undefined || whole ? undefined : await lightRun(project, head, verified);
    report =
      light === undefined
        ? await fullRun(project, head, running)
        : await partialRun(project, head, running, light);
  }
  return conclude(
    project,
    head,
    { verified, deepRef, why: scoped.why, watch, deepOnly: turns.deepOnly },
    report
  );
}

/** Says, before a run, which declared entries it leaves out. */
function announceLeftOut(notRun: readonly NotRun[]): void {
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
 * the deep entries passed as well. In a gate that ran them for the grace and
 * leaves the deep run owed, the scenes of the deep lanes are not stored: they
 * become a baseline only with the deep pass that accepts them.
 *
 * @returns The commit the deep ref is at
 */
async function settle(
  project: Project,
  head: Head,
  deepRef: string | undefined,
  ran: { entries: readonly GateEntry[]; full: boolean; grace: boolean; deepPass: boolean }
): Promise<string | undefined> {
  if (ran.full) {
    const stored = counted(project, ran.entries, ran.grace && !ran.deepPass);
    await storeVerifiedScenes(project, head.commit, stored);
  }
  // Only after the verified ref: the deep ref never names a commit that is not verified.
  return ran.deepPass && (await recordDeepPass(head, deepRef)) ? head.commit : deepRef;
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
 * entries then moves the deep ref as well. In a gate that ran them only for
 * the grace (`refs.why`), the landing entries and acceptances decide all of
 * that, and the deep ref moves when the deep ones passed and are recorded too.
 */
async function conclude(
  project: Project,
  head: Head,
  refs: {
    verified: string | undefined;
    deepRef: string | undefined;
    why: string | undefined;
    watch: RefWatch;
    /** A deep run of a verified commit: it moves the deep ref alone. */
    deepOnly: boolean;
  },
  report: Ran
): Promise<GateReport> {
  const { verified, deepRef, watch } = refs;
  const moved = await leftBehind(watch, report.entries);
  const identity = { commit: head.commit, tree: head.tree };
  const owed = await owedFor(project);
  const grace = refs.why !== undefined;
  const pass = counted(project, report.entries, grace).every((entry) => entry.status === 'pass');
  // In a gate that passed, only a deep entry it judged apart can be anything else.
  const red = pass ? report.entries.filter((e) => e.status !== 'pass').map((e) => e.id) : [];
  // A lane's comparison made earlier names the baseline that applied then; the one that applies now decides.
  const full = report.basis === 'run' || report.basis === 'recorded';
  const refreshed = pass && full ? await refreshScenes(project, head, report.entries) : undefined;
  const entries = refreshed?.entries ?? report.entries;
  const lostScenes = refreshed === undefined ? [] : await unsavedScenes(project, head, refreshed);
  const { notRun = [], deepRan = false, ...ran } = { ...report, entries };
  const deepAt = (commit: string | undefined, accept: string[] = []): GateReport['deep'] => ({
    ran: deepRan,
    ...(deepRan && refs.why !== undefined ? { why: refs.why } : {}),
    ...(commit === undefined ? {} : { commit }),
    ...(red.length === 0 ? {} : { red }),
    ...(accept.length === 0 ? {} : { accept }),
  });
  const base = { pass, ...identity, owed, notRun, ...ran };
  if (!pass) {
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
  const { notOwed, reopened, unsaved, ...state } =
    report.basis === 'documents' || report.basis === 'controls'
      ? { pending: [], notOwed: [], reopened: [], unsaved: [], onDeep: [] }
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
  // For the grace, an acceptance that stands on a deep entry is owed for the deep ref, as in a deep run.
  const accept = grace ? state.onDeep : [];
  const pending = state.pending.filter((id) => !accept.includes(id));
  if (pending.length > 0) {
    return { outcome: 'pending', pending, notOwed, deep: deepAt(deepRef, accept), ...base };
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
  const deepPass = deepRan && red.length === 0 && accept.length === 0;
  const deepNow = await settle(project, head, watch.expected(DEEP_REF), {
    entries,
    full,
    grace,
    deepPass,
  });
  return { outcome: 'verified', pending, notOwed, deep: deepAt(deepNow, accept), ...base };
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
 * Whether a gate that holds the verified turn may run the deep entries, and
 * so takes the deep turn as well: asked for, or the grace has run out. A
 * state that cannot be read takes the turn.
 */
async function runsDeep(project: Project, head: Head, options: GateOptions): Promise<boolean> {
  if (options.deep === true) return true;
  return deepStatus(project, head).then(
    (status) => status.forced,
    () => true
  );
}

/** What `--lane` values name: `control:owed` selects owed controls, a glob over `kind:id` stands for those it matches, anything else for itself. */
async function resolveLaneNames(
  project: Project,
  declared: readonly Declared[],
  names: readonly string[]
): Promise<{ ids: string[]; hadOwed: boolean }> {
  const ids: string[] = [];
  let hadOwed = false;
  let owedIds: string[] | undefined;
  for (const name of names) {
    if (name === 'control:owed' && !declared.some((entry) => entry.id === 'control:owed')) {
      hadOwed = true;
      owedIds ??= (await owedFor(project)).map((entry) => `control:${entry.id}`);
      ids.push(...owedIds);
      continue;
    }
    const matched = declared.map((entry) => entry.id).filter((id) => matchesGlob(id, name));
    ids.push(...(matched.length === 0 ? [name] : matched));
  }
  return { ids, hadOwed };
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
      const { ids, hadOwed } = await resolveLaneNames(project, declared, options.only);
      if (ids.length === 0 && hadOwed) {
        info('No declared controls are owed a run.');
        return {
          outcome: 'feedback',
          basis: 'feedback',
          pass: true,
          entries: [],
          pending: [],
          notOwed: [],
          durationMs: 0,
          owed: [],
          notRun: [],
          deep: { ran: false },
        };
      }
      return feedback(project, selectEntries(declared, ids), options);
    }
    const head = await cleanHead(project);
    const turn = { waitMs: options.waitMs, concurrent: options.allowConcurrent, env: options.env };
    return withLockPriority('high', () =>
      withGateRun(project, head.commit, options.waitMs, async () => {
        const verified = await resolveRevision(head.repository, VERIFIED_REF, 'commit');
        // A gate of the verified commit that runs no deep entry moves nothing and waits for no turn.
        if (verified === head.commit && options.deep !== true) {
          return alreadyVerified(
            project,
            head,
            await resolveRevision(head.repository, DEEP_REF, 'commit')
          );
        }
        const judged = async (turns: Turns): Promise<GateReport> => {
          const report = await judge(project, head, declared, options, { askedAt, turns });
          if (report.outcome !== 'verified' || report.basis === 'already-verified') return report;
          if (turns.deepOnly) return report;
          const reached = await reachedGates(project, head, options.env);
          return reached.length === 0 ? report : { ...report, runningElsewhere: reached };
        };
        // The refs are read once the turns are held, so a move by a gate waited for is judged.
        if (options.deep === true && verified === head.commit) {
          return withGateTurn(project, head, [DEEP_REF], turn, () =>
            judged({ deepOnly: true, deepTurn: true })
          );
        }
        return withGateTurn(project, head, [VERIFIED_REF], turn, async () => {
          if (!(await runsDeep(project, head, options))) {
            return judged({ deepOnly: false, deepTurn: false });
          }
          return withGateTurn(project, head, [DEEP_REF], turn, () =>
            judged({ deepOnly: false, deepTurn: true })
          );
        });
      })
    );
  });
}
