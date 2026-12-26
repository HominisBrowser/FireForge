// SPDX-License-Identifier: EUPL-1.2
import { resolve } from 'node:path';

import { checkJson, renderCheck } from '../check/check.js';
import { type GateReport, runGate } from '../check/gate.js';
import { acceptGate } from '../check/gateAccept.js';
import { exportGateProofs, importGateProofs } from '../check/gateProofsSync.js';
import {
  gateFailure,
  gateVerdict,
  owedJson,
  redFailure,
  renderDeep,
  renderGate,
  renderLanes,
  renderOwed,
} from '../check/gateReport.js';
import { detachGate, type GateStatus, gateStatus, stopGate } from '../check/gateStatus.js';
import type { RefMove } from '../check/gateTurn.js';
import {
  DEEP_REF,
  describeRunning,
  type GateEntry,
  runningEntryJson,
  VERIFIED_REF,
} from '../check/record.js';
import {
  clearAfterGate,
  type Clearing,
  clearingJson,
  renderClearing,
} from '../check/worktreeClear.js';
import type { WorktreeGate } from '../check/worktrees.js';
import { arg, defineCommand, lockOptions, lockWaitMs, opt, usageError } from '../cli/command.js';
import type { CommandContext } from '../cli/context.js';
import type { Out } from '../cli/output.js';
import { packageVersion, pinnedVersion } from '../cli/version.js';
import { FireForgeError } from '../kernel/errors.js';
import { pathInfo } from '../kernel/fs.js';
import type { JsonObject } from '../kernel/json.js';
import { warn } from '../kernel/log.js';
import { loadProject, type Project } from '../project/project.js';
import { workspaceOptions } from './workspace.js';

/**
 * Prints what a gate found and, once it verified the commit, clears the
 * landed worktrees and says which. Whatever that last step does, the verdict
 * stays the gate's.
 */
async function showGate(
  project: Project,
  report: GateReport,
  { env, out }: Pick<CommandContext, 'env' | 'out'>
): Promise<Clearing | undefined> {
  if (report.check !== undefined) for (const line of renderCheck(report.check)) out.line(line);
  for (const line of renderGate(report, project.config.gate?.budgetMinutes)) out.line(line);
  const cleared = await clearAfterGate(project, report.outcome, env);
  if (cleared !== undefined) {
    for (const line of renderClearing(cleared, { removedOnly: true })) out.line(line);
  }
  return cleared;
}

const accept = defineCommand({
  name: 'accept',
  summary: "Record a person's decision for the checked-out commit",
  description:
    'Records who decided, when, and the note for a gate.acceptance entry, against the tree of ' +
    'the checked-out commit. The lanes the entry names as evidence must have passed for this ' +
    'commit in this checkout. For an entry a lane names in scenes.acceptance, the gate must ' +
    "have compared that lane's scenes for this commit in this checkout, and the names of the " +
    'scenes that differed are recorded with the decision. The record is a git ref, shared by ' +
    'every worktree.',
  args: { id: arg.string('The acceptance ID from gate.acceptance') },
  options: {
    note: opt.string('What was looked at and decided', { required: true, valueName: 'text' }),
    by: opt.string("Who decides (default: the repository's user.name, else the login name)", {
      valueName: 'name',
    }),
    verify: opt.flag(
      'Immediately run the gate again, as a deep run after one, if no acceptances remain pending ' +
        'and the recorded run of the commit has no red entry'
    ),
    ...lockOptions,
  },
  json: true,
  run: async (ctx, { id }, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    // The gate that follows would refuse only once the decision is recorded.
    if (opts.verify) await requirePinned(project, false);
    const result = await acceptGate(project, id, { note: opts.note, by: opts.by });
    ctx.out.line(
      `Recorded "${id}" by ${result.acceptance.by} for commit ${result.commit.slice(0, 12)}.`
    );
    if (opts.verify && result.pending.length === 0 && result.failed.length === 0) {
      const report = await runGate(project, {
        env: ctx.env,
        waitMs: lockWaitMs(opts.waitLock),
        expectedCommit: result.commit,
        deep: result.deep,
      });
      await showGate(project, report, ctx);
      ctx.out.json({
        ...result,
        gateOutcome: report.outcome,
        verified: report.outcome === 'verified',
      });
      const failure = gateFailure(report);
      if (failure !== undefined) throw failure;
      return;
    }
    const again = `fireforge gate${result.deep ? ' --deep' : ''}`;
    if (result.pending.length > 0) {
      ctx.out.line(`Still outstanding: ${result.pending.join(', ')}.`);
    }
    if (result.failed.length > 0) {
      ctx.out.line(
        `The gate of this commit is red, so it is not verified: ${result.failed.join(', ')}. ` +
          `Find out why first; "${again} --resume" then runs what did not pass.`
      );
    } else if (result.pending.length === 0) {
      ctx.out.line(
        `Every acceptance is recorded; run "${again}" to move the verified${result.deep ? ' and the deep' : ''} ref.`
      );
    }
    ctx.out.json({ ...result });
    if (opts.verify && result.failed.length > 0) {
      throw redFailure(result.failed);
    }
  },
});

/** The move of a ref that ended a red gate early, as its JSON document shows it. */
const refMovedJson = (moved: RefMove | undefined): JsonObject | null =>
  moved === undefined ? null : { ref: moved.ref, commit: moved.now ?? null, why: moved.why };

/** A gate of another worktree as the JSON documents show it. */
function elsewhereJson(gate: WorktreeGate): JsonObject {
  return {
    checkout: gate.checkout,
    pid: gate.pid,
    since: gate.since,
    kind: gate.kind,
    commit: gate.commit ?? null,
    entry: gate.entry === undefined ? null : { ...gate.entry },
    entries: gate.entries.map(runningEntryJson),
  };
}

/** The gates of other worktrees a gate's move of the verified ref reached, as its JSON document shows them. */
const reachedJson = (
  gates: readonly (WorktreeGate & { descends: boolean | null })[] = []
): JsonObject[] => gates.map((gate) => ({ ...elsewhereJson(gate), descends: gate.descends }));

/** What the validator of a red entry found, one indented line each. */
const findingLines = (entry: Pick<GateEntry, 'findings'>, indent: string): string[] =>
  (entry.findings ?? []).map((finding) => `${indent}${finding}`);

/** The gates `gate status` found running, in this checkout and then from the other worktrees, as lines. */
function renderRunning(report: GateStatus): string[] {
  const short = (commit: string | undefined): string =>
    commit === undefined ? 'another commit' : commit.slice(0, 12);
  const what = (running: GateStatus['running'][number] | WorktreeGate, head: boolean): string =>
    running.kind === 'feedback'
      ? 'A feedback run of "gate --lane"'
      : head
        ? `A gate of HEAD (${short(report.head)})`
        : `A gate of ${short(running.commit)}`;
  return [
    ...report.running.flatMap((running) => [
      `${what(running, running.onHead)} is running in this checkout: ${describeRunning(running.pid, running.since, running.entries)}.`,
      ...running.reds.flatMap((entry) => [
        `  red already: ${entry.id}  ${entry.detail}`,
        ...findingLines(entry, '    '),
      ]),
      ...(running.kind === 'full' && running.reds.length > 0
        ? [
            '  It will not verify the commit, and goes on only to name further reds; ' +
              '"fireforge gate stop" ends it now.',
          ]
        : []),
    ]),
    ...report.starting.map(
      ({ pid, output }) =>
        `A detached gate (PID ${pid}) has yet to start in this checkout; ${output} says what it waits for.`
    ),
    ...report.runningElsewhere.map(
      (running) =>
        `${what(running, false)} is running from ${running.checkout}: ${describeRunning(running.pid, running.since, running.entries)}.`
    ),
  ];
}

/** The acceptances of `gate status` as lines: recorded, owed again, pending with their scenes, and not owed. */
function renderAcceptances(report: GateStatus): string[] {
  const lines = Object.entries(report.accepted).map(
    ([id, acceptance]) =>
      `accepted  ${id}  by ${acceptance.by} at ${acceptance.at}: ${acceptance.note}`
  );
  for (const entry of report.reopened) lines.push(`owed again  ${entry.id}: ${entry.why}`);
  for (const id of report.pending) {
    const scenes = report.scenes
      .filter((entry) => entry.acceptance === id && entry.baseline !== null)
      .map(
        (entry) =>
          `${entry.differing} scene(s) of lane:${entry.lane} differ from ${entry.baseline?.slice(0, 12) ?? ''}` +
          (entry.page === null ? '' : `, page ${entry.page}`)
      );
    lines.push(`pending   ${id}${scenes.length === 0 ? '' : `  ${scenes.join('; ')}`}`);
  }
  for (const entry of report.notOwed) lines.push(`not owed  ${entry.id}: ${entry.why}`);
  return lines;
}

/** The entries that did not pass, as the end of a sentence. */
function reds(entries: GateStatus['feedback'][number]['entries']): string {
  const red = entries.filter((entry) => entry.status !== 'pass');
  return red.length === 0
    ? '.'
    : `: ${red.map((entry) => `${entry.id} ${entry.blocked === undefined ? entry.status : 'blocked'}`).join(', ')}.`;
}

/** How the last feedback run of a feedback directory ended, as a line of `gate status`. */
function renderFeedback(run: GateStatus['feedback'][number]): string {
  const how =
    run.endedAt === null
      ? 'ended without a verdict'
      : `${run.pass ? 'passed' : 'did not pass'} at ${run.endedAt}`;
  return (
    `The last feedback run in ${run.dir} (PID ${run.pid}, started ${run.startedAt}) ${how}, ` +
    `${run.entries.length} of ${run.total} entries ended${reds(run.entries)}`
  );
}

/** What the gate recorded for HEAD, as lines: how it ended, its reds, and what their validators found. */
function renderResult(result: GateStatus['result']): string[] {
  if (result === undefined) return ['No gate result is recorded for HEAD in this checkout.'];
  const { pass, entries, finishedAt } = result;
  // One without a failed entry ended early, as a deep run does that gives way.
  const failed = entries.some((entry) => entry.status === 'fail');
  return [
    pass || failed
      ? `The gate ${pass ? 'passed' : 'failed'} on HEAD at ${finishedAt}` + reds(entries)
      : `The gate of HEAD stopped early at ${finishedAt} with nothing red: ` +
        `${entries.filter((entry) => entry.status === 'skipped').length} entries were not started. ` +
        'The same command goes on where it was.',
    ...entries.flatMap((entry) =>
      entry.findings === undefined ? [] : [`  ${entry.id}`, ...findingLines(entry, '    ')]
    ),
  ];
}

const status = defineCommand({
  name: 'status',
  summary: 'Show where the verified ref is and what the gate recorded for HEAD',
  description:
    'Shows where the verified ref is, which gates run in this checkout and in the other ' +
    'worktrees, and what the gate recorded for HEAD: reds, acceptances and the controls owed. ' +
    'It also names the lanes a gate of HEAD would run and says whether a deep run is owed. It ' +
    'changes nothing and never starts a gate. --wait first waits for the gate of HEAD or the ' +
    'feedback run of this checkout, and ends as soon as that gate has a red entry. The gates ' +
    'of other worktrees are listed and not waited for. See docs/gate.md.',
  options: {
    wait: opt.flag(
      'First wait until the gate of HEAD or the feedback run of this checkout has ended, or that gate has a red entry'
    ),
    ...lockOptions,
  },
  json: true,
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const report = await gateStatus(project, {
      wait: opts.wait,
      waitMs: lockWaitMs(opts.waitLock),
      env: ctx.env,
    });
    const short = (commit: string): string => commit.slice(0, 12);
    const where = {
      verified: `${VERIFIED_REF} is at HEAD (${short(report.head)}).`,
      ahead: `HEAD (${short(report.head)}) is ${report.ahead ?? 0} commit(s) ahead of ${VERIFIED_REF} (${short(report.verified ?? '')}).`,
      diverged: `HEAD (${short(report.head)}) does not descend from ${VERIFIED_REF} (${short(report.verified ?? '')}).`,
      unverified: `No commit is verified yet; HEAD is ${short(report.head)}.`,
    };
    ctx.out.line(where[report.relation]);
    for (const line of renderRunning(report)) ctx.out.line(line);
    if (!report.clean) ctx.out.line('The working tree has uncommitted changes.');
    if (report.died !== undefined) {
      const { pid, startedAt, entries, ended, total } = report.died;
      ctx.out.line(
        `The gate of HEAD that PID ${pid} ran (started ${startedAt}) ended without a verdict, ` +
          `${entries.length === 0 ? 'between two entries' : `at ${entries.join(' and ')}`}: ` +
          `${ended} of ${total} entries had ended. "fireforge gate --resume" runs what did not pass.`
      );
    }
    for (const line of renderResult(report.result)) ctx.out.line(line);
    for (const line of report.feedback.map(renderFeedback)) ctx.out.line(line);
    for (const line of renderAcceptances(report)) ctx.out.line(line);
    for (const line of renderOwed(report.controls)) ctx.out.line(line);
    const [first] = report.unjudged;
    if (first !== undefined) {
      ctx.out.line(
        `Whether ${report.unjudged.length} negative control(s) are owed a run was not judged: ${first.detail}.`
      );
    }
    for (const line of renderLanes(report.lanes, report.relation)) ctx.out.line(line);
    for (const line of renderDeep(report.deep)) ctx.out.line(line);
    // The controls whose proof was not judged are listed in `controls`, after the ones owed.
    const { unjudged, ...document } = report;
    ctx.out.json({
      ...document,
      lanes: report.lanes.map((entry) => ({ ...entry })),
      deep: {
        ...report.deep,
        error: report.deep.error ?? null,
        reasons: report.deep.reasons.map((entry) => ({ ...entry })),
      },
      notOwed: report.notOwed.map((entry) => ({ ...entry })),
      reopened: report.reopened.map((entry) => ({ ...entry })),
      waitedMs: report.waitedMs ?? null,
      starting: report.starting.map((entry) => ({ ...entry })),
      controls: [
        ...owedJson(report.controls),
        ...unjudged.map(({ id, detail }) => ({ id, reason: 'not-judged', detail })),
      ],
      died: report.died === undefined ? null : { ...report.died },
      feedback: report.feedback.map((run) => ({ ...run })),
      scenes: report.scenes.map((entry) => ({ ...entry })),
      verified: report.verified ?? null,
      ahead: report.ahead ?? null,
      result: report.result ?? null,
      running: report.running.map((entry) => ({
        pid: entry.pid,
        since: entry.since,
        kind: entry.kind,
        commit: entry.commit ?? null,
        onHead: entry.onHead,
        entry: entry.entry === undefined ? null : { ...entry.entry },
        entries: entry.entries.map(runningEntryJson),
        reds: entry.reds.map((red) => ({ ...red })),
        checkout: entry.checkout,
      })),
      runningElsewhere: report.runningElsewhere.map(elsewhereJson),
    });
  },
});

const stop = defineCommand({
  name: 'stop',
  summary: 'Stop the gates that run in this checkout, cleanly',
  description:
    'Ends the gates and feedback runs of this checkout and waits until they have given back ' +
    'their workspaces and undone their mutations. One that has not ended after about five ' +
    'minutes is killed and named as killed. Gates of other worktrees and other processes are ' +
    'never touched.',
  options: {
    pid: opt.integer('Stop only this PID (must belong to a running gate of this checkout)', {
      min: 1,
    }),
    feedback: opt.flag('Stop only feedback (--lane) runs of this checkout'),
  },
  json: true,
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const result = await stopGate(project, {
      ...(opts.pid === undefined ? {} : { pid: opts.pid }),
      feedbackOnly: opts.feedback,
    });
    if (result.stopped.length === 0) {
      ctx.out.line('No gate is running in this checkout.');
    } else {
      for (const entry of result.stopped) {
        const what =
          entry.kind === 'feedback'
            ? 'feedback run'
            : entry.kind === 'starting'
              ? 'starting detached gate'
              : `gate of ${(entry.commit ?? '').slice(0, 12)}`;
        ctx.out.line(
          entry.killed === true
            ? `Killed ${what} (PID ${entry.pid}), which did not end by itself; the next command that takes its workspace undoes what it left.`
            : `Stopped ${what} (PID ${entry.pid}).`
        );
      }
    }
    ctx.out.json({
      stopped: result.stopped.map((entry) => ({
        pid: entry.pid,
        kind: entry.kind,
        commit: entry.commit ?? null,
        killed: entry.killed === true,
      })),
    });
  },
});

const exportProofs = defineCommand({
  name: 'export-proofs',
  summary: 'Export standing gate proofs and acceptances to a portable JSON archive',
  description:
    'Writes the recorded passes and reds, control proofs, acceptances and red deep runs, and ' +
    'the commits of the verified and the deep ref, into one JSON file, to take them to ' +
    'another machine.',
  args: { file: arg.path('Destination JSON archive path') },
  json: true,
  run: async (ctx, { file }) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const result = await exportGateProofs(project, resolve(ctx.cwd, file));
    ctx.out.line(
      `Exported ${result.passCount} lane pass(es), ${result.controlProofCount} control proof(s), and ${result.acceptedTrees} accepted tree(s) to ${result.file}.`
    );
    ctx.out.json({ ...result });
  },
});

const importProofs = defineCommand({
  name: 'import-proofs',
  summary: 'Merge exported gate proofs from a JSON archive into this repository',
  description:
    'Adds the passes and reds, control proofs, acceptances and red deep runs of a file that ' +
    '"fireforge gate export-proofs" wrote to the ones this repository has. Nothing that is ' +
    'here is overwritten. What belongs to a commit or tree this repository does not hold is ' +
    'skipped, but for the reds.',
  args: { file: arg.path('Source JSON archive path') },
  options: {
    refs: opt.flag(
      'Also fast-forward refs/fireforge/verified and refs/fireforge/deep when local refs are absent or behind'
    ),
  },
  json: true,
  run: async (ctx, { file }, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const result = await importGateProofs(project, resolve(ctx.cwd, file), { refs: opts.refs });
    ctx.out.line(
      `Imported ${result.passesImported} lane pass(es), ${result.controlsImported} control proof(s), and ${result.acceptancesImported} acceptance(s) from ${result.file}` +
        (result.skippedMissingCommits > 0
          ? ` (${result.skippedMissingCommits} skipped for missing local commits/trees).`
          : '.')
    );
    if (result.verifiedMoved !== null) {
      ctx.out.line(`Moved ${VERIFIED_REF} to ${result.verifiedMoved.slice(0, 12)}.`);
    }
    if (result.deepMoved !== null) {
      ctx.out.line(`Moved ${DEEP_REF} to ${result.deepMoved.slice(0, 12)}.`);
    }
    ctx.out.json({ ...result });
  },
});

/** Resolves an existing directory passed to `--against` relative to `cwd`; leaves commits untouched. */
async function resolveAgainstArg(
  cwd: string,
  against: string | undefined
): Promise<string | undefined> {
  if (against === undefined) return undefined;
  const fromCwd = resolve(cwd, against);
  return (await pathInfo(fromCwd))?.kind === 'directory' ? fromCwd : against;
}

/**
 * Refuses a gate run by another FireForge than the checkout installs, as after a pull without
 * `npm ci`: it would judge the commit by other rules than the next gate of it. A feedback run
 * only warns.
 */
async function requirePinned(project: Project, feedback: boolean): Promise<void> {
  const [own, pinned] = [
    await packageVersion(),
    await pinnedVersion(project.root).catch(() => undefined),
  ];
  if (pinned === undefined || pinned === own) return;
  const message = `This is FireForge ${own}, and ${project.root} asks for ${pinned}`;
  const hint = 'Run "npm ci" there, then this command again.';
  if (!feedback) throw new FireForgeError('gate-version', `${message}.`, { hint });
  warn(`${message}. ${hint}`);
}

/** Starts a detached copy of the current `gate` invocation and prints its status line. */
async function startDetachedGate(
  project: Project,
  cwd: string,
  kind: 'full' | 'feedback',
  out: Out
): Promise<void> {
  if (out.isJson) {
    throw usageError(
      '--detach cannot be combined with --json: the command that starts the gate has no result of it to print.',
      'Start it without --json; "fireforge gate status --wait --json" then waits for it and prints what it recorded.'
    );
  }
  const own = process.argv.slice(1).filter((token) => token !== '--detach');
  const command = [process.execPath, ...process.execArgv, ...own];
  const started = await detachGate(project, command, cwd, kind);
  out.line(
    started.state === 'ended'
      ? `The detached gate (PID ${started.pid}) has ended already; what it printed is in ${started.output}.`
      : `The gate runs detached as PID ${started.pid}; its output is appended to ${started.output}.\n` +
          'Follow it with: fireforge gate status --wait'
  );
}

export const gate = defineCommand({
  name: 'gate',
  summary: 'Check, build and test the committed tree; on a pass, mark the commit verified',
  description:
    'Runs the check, the build and the declared lanes, stress runs, native tests and smoke ' +
    'starts on a clean committed tree, and names every red one. When all pass and every ' +
    `acceptance the commit owes is recorded, ${VERIFIED_REF} moves to the commit, fast-forward ` +
    'only. A lane that declares paths is left out while nothing it depends on has changed. ' +
    '--deep is the separate full run: it adds the deep entries and the negative controls owed ' +
    'a run. --lane is feedback only: it runs the named entries on the working tree as it is ' +
    'and never moves the ref. "fireforge gate status --wait" follows a running gate. See ' +
    'docs/gate.md.',
  group: 'Daily',
  options: {
    lane: opt.list(
      'Feedback only: build and run this declared entry on the working tree as it is, with no check, ' +
        'no gate verdict and no move of the verified ref; an ID, kind:id, control:owed for every ' +
        "owed control, or a glob over kind:id ('lane:tiles-*'); repeat for several",
      { valueName: 'id' }
    ),
    against: opt.string(
      'With --lane: compare the scenes with those stored for this commit, or with a directory of PNG files, instead of the default baseline',
      { valueName: 'commit|dir' }
    ),
    allowRewrite: opt.flag('Move the verified ref to a commit that does not descend from it'),
    resume: opt.flag(
      'Take the passes of the last full run of this commit instead of running those entries ' +
        'again, when the tree, FireForge and the gate declaration are the same; the check and ' +
        'the build always run'
    ),
    fresh: opt.flag(
      'Run every entry this commit owes, taking no earlier run or pass of one; a commit whose own gate passed is not run again'
    ),
    allControls: opt.flag(
      'Run every declared control, whether or not a proof of it stands, also on a commit that ' +
        'is already verified'
    ),
    allLanes: opt.flag(
      'Run every declared lane and stress run that is not deep, whatever its paths, also on a ' +
        'commit that is already verified'
    ),
    deep: opt.flag(
      `Also run the entries declared deep and every owed control; when it ends verified, ${DEEP_REF} moves too`
    ),
    waitWorkers: opt.flag(
      'Wait for the further built workspaces the lanes and the controls may run in, instead of ' +
        'taking only those that are free'
    ),
    allowConcurrent: opt.flag(
      'Do not wait for a gate that runs from another worktree of the repository; for gates ' +
        'known not to conflict'
    ),
    detach: opt.flag(
      'Start the gate as a process that outlives this shell, print its PID and the file its ' +
        'output goes to, and return at once; not with --json'
    ),
    ...workspaceOptions,
  },
  constraints: {
    exclusive: [
      ['lane', 'allowRewrite'],
      ['lane', 'allowConcurrent'],
      ['lane', 'resume'],
      ['lane', 'fresh'],
      ['lane', 'allControls'],
      ['lane', 'allLanes'],
      ['lane', 'deep'],
      ['resume', 'fresh'],
    ],
  },
  json: true,
  verdict: true,
  subcommands: [accept, status, stop, exportProofs, importProofs],
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const feedback = opts.lane.length > 0;
    await requirePinned(project, feedback);
    if (opts.against !== undefined && !feedback) {
      throw usageError(
        '--against is only valid with --lane (feedback runs).',
        'Run e.g. "fireforge gate --lane captures --against <commit|dir>".'
      );
    }
    if (opts.detach) {
      await startDetachedGate(project, ctx.cwd, feedback ? 'feedback' : 'full', ctx.out);
      return;
    }
    const against = await resolveAgainstArg(ctx.cwd, opts.against);
    const report = await runGate(project, {
      only: opts.lane,
      against,
      allowRewrite: opts.allowRewrite,
      resume: opts.resume,
      fresh: opts.fresh,
      allControls: opts.allControls,
      allLanes: opts.allLanes,
      deep: opts.deep,
      waitWorkers: opts.waitWorkers,
      allowConcurrent: opts.allowConcurrent,
      env: ctx.env,
      workspace: opts.workspace,
      waitMs: lockWaitMs(opts.waitLock),
    });
    const cleared = await showGate(project, report, ctx);
    ctx.out.json({
      outcome: report.outcome,
      basis: report.basis,
      pass: report.pass,
      commit: report.commit ?? null,
      tree: report.tree ?? null,
      entries: report.entries,
      check: report.check === undefined ? null : checkJson(report.check),
      pending: report.pending,
      notOwed: report.notOwed.map((entry) => ({ ...entry })),
      recordedAt: report.recordedAt ?? null,
      durationMs: report.durationMs ?? null,
      waited: report.waited === true,
      artifacts: report.artifacts ?? null,
      owed: owedJson(report.owed),
      notRun: report.notRun.map((entry) => ({ ...entry })),
      deep: {
        ran: report.deep.ran,
        commit: report.deep.commit ?? null,
      },
      resume:
        report.resume === undefined
          ? null
          : { reused: report.resume.reused, why: report.resume.why ?? null },
      cleared: cleared === undefined ? null : clearingJson(cleared),
      runningElsewhere: reachedJson(report.runningElsewhere),
      refMoved: refMovedJson(report.refMoved),
    });
    const failure = gateFailure(report);
    ctx.out.verdict(report.pass, gateVerdict(report, failure, project.config.gate?.budgetMinutes));
    if (failure !== undefined) throw failure;
  },
});
