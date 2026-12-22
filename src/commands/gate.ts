// SPDX-License-Identifier: EUPL-1.2
import { resolve } from 'node:path';

import { checkJson, renderCheck } from '../check/check.js';
import { runGate } from '../check/gate.js';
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
import { DEEP_REF, type GateEntry, runningEntryJson, VERIFIED_REF } from '../check/record.js';
import { clearAfterGate, clearingJson, renderClearing } from '../check/worktreeClear.js';
import type { WorktreeGate } from '../check/worktrees.js';
import { arg, defineCommand, lockOptions, lockWaitMs, opt, usageError } from '../cli/command.js';
import type { Out } from '../cli/output.js';
import { pathInfo } from '../kernel/fs.js';
import type { JsonObject } from '../kernel/json.js';
import { loadProject, type Project } from '../project/project.js';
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
    verify: opt.flag(
      'Immediately run "fireforge gate" after recording if no acceptances remain pending and the ' +
        'recorded run of the commit has no red entry'
    ),
    ...lockOptions,
  },
  json: true,
  run: async (ctx, { id }, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const result = await acceptGate(project, id, { note: opts.note, by: opts.by });
    ctx.out.line(
      `Recorded "${id}" by ${result.acceptance.by} for commit ${result.commit.slice(0, 12)}.`
    );
    if (opts.verify && result.pending.length === 0 && result.failed.length === 0) {
      const report = await runGate(project, {
        env: ctx.env,
        waitMs: lockWaitMs(opts.waitLock),
        expectedCommit: result.commit,
      });
      for (const line of renderGate(report, project.config.gate?.budgetMinutes)) ctx.out.line(line);
      ctx.out.json({
        ...result,
        gateOutcome: report.outcome,
        verified: report.outcome === 'verified',
      });
      const failure = gateFailure(report);
      if (failure !== undefined) throw failure;
      return;
    }
    if (result.pending.length > 0) {
      ctx.out.line(`Still outstanding: ${result.pending.join(', ')}.`);
    }
    if (result.failed.length > 0) {
      ctx.out.line(
        `The gate of this commit is red, so it is not verified: ${result.failed.join(', ')}. ` +
          'Find out why first; "fireforge gate --resume" then runs what did not pass.'
      );
    } else if (result.pending.length === 0) {
      ctx.out.line('Every acceptance is recorded; run "fireforge gate" to move the verified ref.');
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

/** Where a running gate is at, as the end of a line of `gate status`. */
function runningAt(running: GateStatus['running'][number] | WorktreeGate): string {
  const on = running.entries
    .map(
      (entry) =>
        `${entry.id} (entry ${entry.position} of ${entry.total}, since ${entry.since}` +
        (running.entries.length > 1 && entry.workspace !== undefined
          ? `, in ${entry.workspace})`
          : ')')
    )
    .join(' and ');
  return `PID ${running.pid}, since ${running.since}${on === '' ? '' : `, on ${on}`}`;
}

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
      `${what(running, running.onHead)} is running in this checkout: ${runningAt(running)}.`,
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
    ...(report.starting === undefined
      ? []
      : [
          `A detached gate (PID ${report.starting.pid}) has yet to start in this checkout; ${report.starting.output} says what it waits for.`,
        ]),
    ...report.runningElsewhere.map(
      (running) =>
        `${what(running, false)} is running from ${running.checkout}: ${runningAt(running)}.`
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
    'Reads where the verified ref is, which gates run in this checkout and from the other ' +
    'worktrees of the repository, what the gate recorded ' +
    'for HEAD, the acceptances (beside a pending one that a scene comparison decides: how many ' +
    'scenes differ, and the page that shows them; beside a recorded one the gate owes again: why), the controls owed, which lanes a gate of HEAD ' +
    'would run, and the deep run: the commit of the last deep pass, how far HEAD is ahead of it, ' +
    'its age, and whether a deep run is owed and why. It changes nothing. ' +
    '--wait first waits while a gate of the checked-out commit or a "gate --lane" feedback run ' +
    'runs in this checkout, or the last detached gate there has yet to start, then reports; it ends as soon as that gate has a red entry, which the ' +
    'report names while the gate still runs. It takes no lock a gate needs and never starts a ' +
    'gate, so it is the way to wait for a running gate and read its result; it does not wait ' +
    'for the gates of other worktrees, which it lists. The last feedback ' +
    'run of the checkout is reported with how it ended; it is the result of no commit.',
  options: {
    wait: opt.flag(
      'Wait while a gate of the checked-out commit or a feedback run runs in this checkout, or a gate waits in line for that commit, then report; ends at the first red entry of that gate; starts nothing'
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
      starting: report.starting === undefined ? null : { ...report.starting },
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
        reds: entry.reds.map((red) => ({ ...red })),
        checkout: entry.checkout,
      })),
      runningElsewhere: report.runningElsewhere.map(elsewhereJson),
    });
  },
});

const stop = defineCommand({
  name: 'stop',
  summary: 'Stop running gate process(es) of this checkout cleanly',
  description:
    'Sends SIGTERM (escalating to SIGKILL after 15 seconds) to running gate process(es) recorded ' +
    'in this checkout so workspace leases and control journals unwind cleanly. Only gates belonging ' +
    'to this checkout can be stopped; gates in other worktrees and unrelated processes are never touched.',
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
        ctx.out.line(`Stopped ${what} (PID ${entry.pid}).`);
      }
    }
    ctx.out.json({
      stopped: result.stopped.map((entry) => ({
        pid: entry.pid,
        kind: entry.kind,
        commit: entry.commit ?? null,
      })),
    });
  },
});

const exportProofs = defineCommand({
  name: 'export-proofs',
  summary: 'Export standing gate proofs and acceptances to a portable JSON archive',
  description:
    'Exports refs/fireforge/passes, refs/fireforge/controls, refs/fireforge/accepted/*, and the ' +
    'verified/deep commit IDs into one JSON file for cross-machine transfer without pushing raw git blobs.',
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
    'Merges lane passes, control proofs, and acceptances from an archive created by ' +
    '"fireforge gate export-proofs" into this repository without overwriting local proofs. ' +
    'Proofs whose commits or trees are not present locally are skipped. With --refs, also ' +
    'fast-forwards refs/fireforge/verified and refs/fireforge/deep when absent or behind.',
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

/** Starts a detached copy of the current `gate` invocation and prints its status line. */
async function startDetachedGate(project: Project, cwd: string, out: Out): Promise<void> {
  if (out.isJson) {
    throw usageError(
      '--detach cannot be combined with --json: the command that starts the gate has no result of it to print.',
      'Start it without --json; "fireforge gate status --wait --json" then waits for it and prints what it recorded.'
    );
  }
  const own = process.argv.slice(1).filter((token) => token !== '--detach');
  const started = await detachGate(project, [process.execPath, ...process.execArgv, ...own], cwd);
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
    'On a clean committed tree: check, the build (gate.build), then every declared lane, stress ' +
    'run, negative control and smoke start. One run names every red lane; after a red one no ' +
    'control is started. A lane that declares ' +
    'paths runs only when a path changed since the verified commit matches one, and is listed ' +
    'as not-owed otherwise; --all-lanes runs every lane. An entry declared deep is left out and ' +
    `listed as deep; --deep runs those too, and a deep run that ends verified also moves ${DEEP_REF}. ` +
    'A deep run of the verified commit holds up no landing gate and no test: with yieldToGate in ' +
    'host.json it starts no further entry while a landing gate is at work, and goes on after it. ' +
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
    'tree as it is, committed or not, runs no check, records no gate verdict and never moves ' +
    `${VERIFIED_REF} (passing control proofs on a clean committed tree are still shared). ` +
    'Use --lane control:owed to run only the owed controls a landing gate would run, and with ' +
    '--deep every owed one: a landing gate leaves an owed control whose diff, test and patched ' +
    'files the change does not touch to the deep run. Several controls give one verdict each. --resume takes ' +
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
    "A gate takes the repository's turn of each ref it can move before it reads the refs (a " +
    "deep run of the verified commit takes only the deep ref's, so landing gates and it do not " +
    'wait for each other): one that finds a gate of ' +
    'another worktree holding one names that gate and waits for it, in arrival order, then is ' +
    'judged against where it left the refs; --allow-concurrent goes ahead at once. A running gate ' +
    'reads the refs it may move at each entry boundary, and once one moved to a commit its own ' +
    'does not descend from it starts no further entry and ends gate-ref-moved; a gate that moves ' +
    'the verified ref names the gates of other worktrees still running or waiting. ' +
    '--detach starts the gate as a process of a session of its own that outlives the shell and ' +
    'the session that started it, writing its output to .fireforge/gate/detached.log (rotating an ' +
    'idle previous log to detached.prev.log), and returns at once; "gate status --wait" follows it.',
  group: 'Daily',
  options: {
    lane: opt.list(
      'Feedback only: run this declared entry (an ID, kind:id, or control:owed; landing-only unless --deep) and the build on the working ' +
        'tree as it is, with no check, no gate verdict and no move of the verified ref (passing control proofs on a clean commit are still shared); repeat for ' +
        "several, or give a glob over kind:id with * and ? (control:*, 'lane:tiles-*')",
      { valueName: 'id' }
    ),
    against: opt.string(
      'With --lane: compare scene captures against this commit (with a stored set) or directory of PNGs instead of the default baseline',
      { valueName: 'commit|dir' }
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
      `Run the entries declared deep and every owed control as well; a deep run that ends verified also moves ${DEEP_REF}`
    ),
    waitWorkers: opt.flag(
      'Wait, in arrival order and for --wait-lock at most, for the further built workspaces ' +
        'the lanes and the controls may run in, instead of taking only those free at that moment'
    ),
    allowConcurrent: opt.flag(
      'Start at once beside a gate that runs from another worktree of the repository, instead ' +
        'of waiting for it to end; for gates known not to conflict'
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
      ['lane', 'allowConcurrent'],
      ['lane', 'resume'],
      ['lane', 'fresh'],
      ['lane', 'allControls'],
      ['lane', 'allLanes'],
      ['resume', 'fresh'],
    ],
  },
  json: true,
  verdict: true,
  subcommands: [accept, status, stop, exportProofs, importProofs],
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    if (opts.detach) {
      await startDetachedGate(project, ctx.cwd, ctx.out);
      return;
    }
    if (opts.against !== undefined && opts.lane.length === 0) {
      throw usageError(
        '--against is only valid with --lane (feedback runs).',
        'Run e.g. "fireforge gate --lane captures --against <commit|dir>".'
      );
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
