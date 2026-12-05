// SPDX-License-Identifier: EUPL-1.2
import {
  acceptGate,
  checkJson,
  clearAfterGate,
  clearingJson,
  DEEP_REF,
  detachGate,
  gateFailure,
  type GateStatus,
  gateStatus,
  gateVerdict,
  owedJson,
  renderCheck,
  renderClearing,
  renderDeep,
  renderGate,
  renderLanes,
  renderOwed,
  runGate,
  runningEntryJson,
  VERIFIED_REF,
} from '../check/index.js';
import { arg, defineCommand, lockOptions, lockWaitMs, opt, usageError } from '../cli/command.js';
import { loadProject } from '../project/index.js';
import { workspaceOptions } from './workspace.js';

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
  },
  json: true,
  run: async (ctx, { id }, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const result = await acceptGate(project, id, { note: opts.note, by: opts.by });
    ctx.out.line(
      `Recorded "${id}" by ${result.acceptance.by} for commit ${result.commit.slice(0, 12)}.`
    );
    ctx.out.line(
      result.pending.length === 0
        ? 'Every acceptance is recorded; run "fireforge gate" to move the verified ref.'
        : `Still outstanding: ${result.pending.join(', ')}.`
    );
    ctx.out.json({ ...result });
  },
});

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

const status = defineCommand({
  name: 'status',
  summary: 'Show where the verified ref is and what the gate recorded for HEAD',
  description:
    'Reads where the verified ref is, which gates run in this checkout, what the gate recorded ' +
    'for HEAD, the acceptances (beside a pending one that a scene comparison decides: how many ' +
    'scenes differ, and the page that shows them; beside a recorded one the gate owes again: why), the controls owed, which lanes a gate of HEAD ' +
    'would run, and the deep run: the commit of the last deep pass, how far HEAD is ahead of it, ' +
    'its age, and whether a deep run is owed and why. It changes nothing but the time a deep run ' +
    'was first found owed. ' +
    '--wait first waits while a gate of the checked-out commit or a "gate --lane" feedback run ' +
    'runs in this checkout, then reports: it takes no lock a gate needs and never starts a ' +
    'gate, so it is the way to wait for a running gate and read its result. The last feedback ' +
    'run of the checkout is reported with how it ended; it is the result of no commit.',
  options: {
    wait: opt.flag(
      'Wait while a gate of the checked-out commit or a feedback run runs in this checkout, then report; starts nothing'
    ),
    ...lockOptions,
  },
  json: true,
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const report = await gateStatus(project, {
      wait: opts.wait,
      waitMs: lockWaitMs(opts.waitLock),
    });
    const short = (commit: string): string => commit.slice(0, 12);
    const where = {
      verified: `${VERIFIED_REF} is at HEAD (${short(report.head)}).`,
      ahead: `HEAD (${short(report.head)}) is ${report.ahead ?? 0} commit(s) ahead of ${VERIFIED_REF} (${short(report.verified ?? '')}).`,
      diverged: `HEAD (${short(report.head)}) does not descend from ${VERIFIED_REF} (${short(report.verified ?? '')}).`,
      unverified: `No commit is verified yet; HEAD is ${short(report.head)}.`,
    };
    ctx.out.line(where[report.relation]);
    for (const running of report.running) {
      const on = running.entries
        .map(
          (entry) =>
            `${entry.id} (entry ${entry.position} of ${entry.total}, since ${entry.since}` +
            (running.entries.length > 1 && entry.workspace !== undefined
              ? `, in ${entry.workspace})`
              : ')')
        )
        .join(' and ');
      const position = on === '' ? '' : `, on ${on}`;
      const what =
        running.kind === 'feedback'
          ? 'A feedback run of "gate --lane"'
          : running.onHead
            ? `A gate of HEAD (${short(report.head)})`
            : `A gate of ${running.commit === undefined ? 'another commit' : short(running.commit)}`;
      ctx.out.line(
        `${what} is running in this checkout: PID ${running.pid}, since ${running.since}${position}.`
      );
    }
    if (!report.clean) ctx.out.line('The working tree has uncommitted changes.');
    if (report.died !== undefined) {
      const { pid, startedAt, entries, ended, total } = report.died;
      ctx.out.line(
        `The gate of HEAD that PID ${pid} ran (started ${startedAt}) ended without a verdict, ` +
          `${entries.length === 0 ? 'between two entries' : `at ${entries.join(' and ')}`}: ` +
          `${ended} of ${total} entries had ended. "fireforge gate --resume" runs what did not pass.`
      );
    }
    if (report.result === undefined) {
      ctx.out.line('No gate result is recorded for HEAD in this checkout.');
    } else {
      ctx.out.line(
        `The gate ${report.result.pass ? 'passed' : 'failed'} on HEAD at ${report.result.finishedAt}` +
          reds(report.result.entries)
      );
    }
    for (const line of report.feedback.map(renderFeedback)) ctx.out.line(line);
    for (const line of renderAcceptances(report)) ctx.out.line(line);
    for (const line of renderOwed(report.controls)) ctx.out.line(line);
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
      controls: [
        ...owedJson(report.controls),
        ...unjudged.map((id) => ({
          id,
          reason: 'not-judged',
          detail:
            'the working tree has uncommitted changes, and a proof stands for a committed tree',
        })),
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
      })),
    });
  },
});

export const gate = defineCommand({
  name: 'gate',
  summary: 'Check, build and test the committed tree; on a pass, mark the commit verified',
  description:
    'On a clean committed tree: check, the build (gate.build), then every declared lane, stress ' +
    'run, negative control and smoke start. One run reports every entry. A lane that declares ' +
    'paths runs only when a path changed since the verified commit matches one, and is listed ' +
    'as not-owed otherwise; --all-lanes runs every lane. An entry declared deep is left out and ' +
    `listed as deep; --deep runs those too, and a deep run that ends verified also moves ${DEEP_REF}. ` +
    'With gate.deep.grace, a landing gate runs the deep entries itself once a deep run has been ' +
    'owed that long; such a gate is verified on its landing entries, and a deep entry that is ' +
    `red in it keeps only ${DEEP_REF} where it was (deep=failed on the verdict line). ` +
    'The controls run in the workspace of the gate and, up to gate.controlWorkers, ' +
    'in further built workspaces that are free; with gate.laneWorkers above 1 the lanes, stress ' +
    'runs and native test entries do too, and the controls start once the last of them has ended. ' +
    'A lane that declares scenes has the PNG files it wrote compared with those of the verified ' +
    'commit after it passes: the comparison is written to scenes.json and scenes.html in the ' +
    "lane's output directory, never makes the lane red, and decides the acceptance the lane " +
    'names in scenes.acceptance. ' +
    `When all pass and every gate.acceptance is recorded, ${VERIFIED_REF} moves to the commit, ` +
    'fast-forward only. Outstanding acceptances leave the result pending, and the next gate ' +
    'reuses the recorded pass. A commit changing only gate.documents paths needs check alone; ' +
    'one that also changes control diffs or gate.controls needs check, the build and the changed ' +
    'controls. --lane is feedback only: it runs the named entries plus the build on the working ' +
    'tree as it is, committed or not, runs no check, records nothing and never moves ' +
    `${VERIFIED_REF}. Several controls give one verdict each. --resume takes ` +
    'the passes of the last full run of this commit, tree, FireForge version and gate ' +
    'declaration instead of running those entries again. A run that was killed, or that ended ' +
    'with nothing red but blocked entries, is continued that way without --resume; --fresh ' +
    'continues no earlier run. The host is held awake while a run works, and an entry that is red ' +
    'while the host slept, lost its network or had no display awake runs once more before it ' +
    'is judged. A gate that waited for a running gate of the same commit reports what that gate ' +
    'recorded, red included, and runs nothing; "gate status --wait" waits without starting ' +
    'anything. With worktree.clear set to "after-gate", a full gate that ends verified then ' +
    'removes the landed, clean, idle worktrees and the merged branches as "fireforge worktree ' +
    'clear" does, and says what it removed; nothing that happens there changes the verdict. ' +
    '--detach starts the gate as a process of a session of its own that outlives the shell and ' +
    'the session that started it, with its output appended to .fireforge/gate/detached.log, and ' +
    'returns at once; "gate status --wait" follows it.',
  group: 'Daily',
  options: {
    lane: opt.list(
      'Feedback only: run this declared entry (an ID, or kind:id) and the build on the working ' +
        'tree as it is, with no check, no record and no move of the verified ref; repeat for ' +
        "several, or give a glob over kind:id with * and ? (control:*, 'lane:tiles-*')",
      { valueName: 'id' }
    ),
    allowRewrite: opt.flag('Move the verified ref to a commit that does not descend from it'),
    resume: opt.flag(
      'Take the passes of the last full run of this commit (same tree, FireForge version and ' +
        'gate declaration) instead of running those entries again; check and the build always ' +
        'run, and every entry that was red, blocked or never reached runs'
    ),
    fresh: opt.flag(
      'Continue no earlier run: a full run runs every entry, also when the last run of this ' +
        'commit was killed or blocked'
    ),
    allControls: opt.flag(
      "Run every control in the gate's scope (every declared control with --deep), whether or not a proof of it stands"
    ),
    allLanes: opt.flag(
      'Run every declared lane and stress run, whatever paths it declares; like --all-controls ' +
        'it takes the full run also for a commit that would need only part of the gate'
    ),
    deep: opt.flag(
      `Run the entries declared deep as well; a deep run that ends verified also moves ${DEEP_REF}`
    ),
    waitWorkers: opt.flag(
      'Wait, in arrival order and for --wait-lock at most, for the further built workspaces ' +
        'the lanes and the controls may run in, instead of taking only those free at that moment'
    ),
    detach: opt.flag(
      'Start this gate as a process that outlives the shell that started it, print its PID and ' +
        'the file its output is appended to, and return at once; not with --json'
    ),
    ...workspaceOptions,
  },
  constraints: {
    exclusive: [
      ['lane', 'allowRewrite'],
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
  subcommands: [accept, status],
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    if (opts.detach) {
      if (ctx.out.isJson) {
        throw usageError(
          '--detach cannot be combined with --json: the command that starts the gate has no result of it to print.',
          'Start it without --json; "fireforge gate status --wait --json" then waits for it and prints what it recorded.'
        );
      }
      // The same program and command line, without the flag: the gate itself, in a process of its own.
      const own = process.argv.slice(1).filter((token) => token !== '--detach');
      const started = await detachGate(
        project,
        [process.execPath, ...process.execArgv, ...own],
        ctx.cwd
      );
      ctx.out.line(
        started.state === 'ended'
          ? `The detached gate (PID ${started.pid}) has ended already; what it printed is in ${started.output}.`
          : `The gate runs detached as PID ${started.pid}; its output is appended to ${started.output}.\n` +
              'Follow it with: fireforge gate status --wait'
      );
      return;
    }
    const report = await runGate(project, {
      only: opts.lane,
      allowRewrite: opts.allowRewrite,
      resume: opts.resume,
      fresh: opts.fresh,
      allControls: opts.allControls,
      allLanes: opts.allLanes,
      deep: opts.deep,
      waitWorkers: opts.waitWorkers,
      workspace: opts.workspace,
      waitMs: lockWaitMs(opts.waitLock),
    });
    if (report.check !== undefined)
      for (const line of renderCheck(report.check)) ctx.out.line(line);
    for (const line of renderGate(report, project.config.gate?.budgetMinutes)) ctx.out.line(line);
    // The last step of a verified gate; whatever it does, the verdict below is the gate's.
    const cleared = await clearAfterGate(project, report.outcome, ctx.env);
    if (cleared !== undefined) {
      for (const line of renderClearing(cleared, { removedOnly: true })) ctx.out.line(line);
    }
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
        why: report.deep.why ?? null,
        commit: report.deep.commit ?? null,
        red: report.deep.red ?? [],
        accept: report.deep.accept ?? [],
      },
      resume:
        report.resume === undefined
          ? null
          : { reused: report.resume.reused, why: report.resume.why ?? null },
      cleared: cleared === undefined ? null : clearingJson(cleared),
    });
    const failure = gateFailure(report);
    ctx.out.verdict(report.pass, gateVerdict(report, failure, project.config.gate?.budgetMinutes));
    if (failure !== undefined) throw failure;
  },
});
