// SPDX-License-Identifier: EUPL-1.2
/** Status, lint, typecheck, verify, check, and scenes commands. */
import { dirname, resolve } from 'node:path';

import { checkJson, renderCheckSummary, runCheck } from '../check/check.js';
import { diffScenes, renderScenes } from '../check/gateScenes.js';
import { waitForQuietLanes } from '../check/hostBackpressure.js';
import { VERIFIED_REF } from '../check/record.js';
import { arg, defineCommand, lockOptions, lockWaitMs, opt, usageError } from '../cli/command.js';
import { resolveRevision } from '../git/repo.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { info, isVerbose } from '../kernel/log.js';
import { lintReportJson, lintVerdict, renderLintReport } from '../lint/report.js';
import { runLint, under } from '../lint/run.js';
import { lintSubject, typeCacheDir } from '../mode/changes.js';
import { status as readStatus, verify as verifyStorage, verifyOutcome } from '../mode/report.js';
import {
  deployComponents,
  requireCurrentTyping,
  withOwnedRead,
  withWorkspace,
} from '../mode/workspace.js';
import { engineRelative, loadProject, loadProjectIfAny } from '../project/project.js';
import { exportStoredScenes } from '../scenes/store.js';
import {
  renderTypecheckReport,
  runTypecheck,
  typecheckReportJson,
  typecheckVerdict,
} from '../typecheck/typecheck.js';
import { workspaceOptions } from './workspace.js';

export const status = defineCommand({
  name: 'status',
  summary: 'Show the owned changes and anything unaccounted for',
  description:
    'Patch mode: edits no patch holds, queue files not applied, a paused import or rebase. ' +
    'Source mode: undeclared edits of upstream files, stale or orphaned override records. ' +
    '--groups lists the groups of the owned paths by ID: the name patchLint.waivers, ' +
    'patchPolicy.scopeRules and patchPolicy.reservedRanges select a group by.',
  group: 'Daily',
  options: {
    check: opt.flag('Exit nonzero when anything is unaccounted for'),
    groups: opt.flag('List every group with its ID, kind and number of paths'),
    ...lockOptions,
  },
  json: true,
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const report = await withOwnedRead(
      project,
      { command: 'status', waitMs: lockWaitMs(opts.waitLock) },
      () => readStatus(project)
    );
    const furnace = report.groups.filter((group) => group.kind === 'furnace').length;
    ctx.out.line(
      `${report.owned.length} owned path(s) in ${report.groups.length - furnace} group(s)` +
        (furnace === 0 ? '' : `, and ${furnace} Furnace component(s)`)
    );
    if (opts.groups) {
      for (const group of report.groups) {
        ctx.out.line(`  ${group.id}  ${group.kind}  ${group.paths} path(s)`);
      }
    }
    for (const problem of report.pending) {
      const subject = problem.subject === undefined ? '' : `${problem.subject}: `;
      ctx.out.line(`${problem.code}  ${subject}${problem.message}`);
      if (problem.hint !== undefined) ctx.out.line(`  ${problem.hint}`);
    }
    if (report.pending.length === 0) ctx.out.line('Nothing is unaccounted for.');
    ctx.out.json({ ...report, clean: report.pending.length === 0 });
    if (opts.check && report.pending.length > 0) {
      throw new FireForgeError(
        'status-not-clean',
        `${report.pending.length} thing(s) are unaccounted for.`,
        {
          exitCode: ExitCode.GENERAL_ERROR,
          hint: 'Each line above names the command that accounts for it.',
        }
      );
    }
  },
});

export const lint = defineCommand({
  name: 'lint',
  summary: 'Check the owned changes against the quality rules',
  description:
    'Runs every rule over the owned changes (patchLint, patchPolicy, checkJs) and applies the ' +
    "groups' waivers. Errors fail the run; warnings fail it past --max-warnings. These are " +
    "FireForge's own rules: ESLint, Firefox's mach lint and any other tool a project runs " +
    'as a check.extraSteps entry are not run by lint, only by "fireforge check" and the gate.',
  group: 'Daily',
  args: {
    paths: arg.list(
      'Files or directories to report on: engine-relative, or with the source root before them'
    ),
  },
  options: {
    maxWarnings: opt.integer('Fail when more warnings than this remain', { min: 0 }),
    perPatch: opt.flag(
      'Patch mode: judge the stored queue patch by patch instead of what the engine holds'
    ),
    ...lockOptions,
  },
  json: true,
  run: async (ctx, args, { maxWarnings, perPatch, waitLock }) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const named = engineRelative(project, args.paths);
    // The source root itself holds every owned file.
    const root = project.mode === 'source' ? project.config.source.root : '';
    const inside = named.filter((path) => path !== '' && path !== root);
    const paths = inside.length < named.length ? [] : named;
    await withOwnedRead(project, { command: 'lint', waitMs: lockWaitMs(waitLock) }, async () => {
      const subject = await lintSubject(project, { scope: perPatch ? 'queue' : 'engine' });
      const owned = subject.changes.net().map((change) => change.path);
      const unowned = inside.filter((path) => !owned.some(under([path])));
      if (unowned.length > 0) {
        throw usageError(
          `No owned change is at ${unowned.join(', ')}, so lint has nothing to judge there`,
          'Name owned files or the directories holding them; "fireforge status --json" lists the owned paths.'
        );
      }
      const report = await runLint(subject.changes, subject.engine, project.config, {
        projectRoot: project.root,
        sequential: subject.sequential,
        components: subject.components,
        paths,
        cacheDir: typeCacheDir(project),
        ...(subject.tokens === undefined ? {} : { tokens: subject.tokens }),
      });
      const verdict = lintVerdict(report, maxWarnings);
      for (const line of renderLintReport(report, verdict, isVerbose())) ctx.out.line(line);
      const extraSteps = project.config.check.extraSteps ?? [];
      if (verdict.pass && extraSteps.length > 0) {
        const names = extraSteps.map((entry) => entry.name).join(', ');
        info(`Note: check.extraSteps (${names}) run only in "fireforge check" and the gate.`);
      }
      ctx.out.json(lintReportJson(report, verdict));
      if (!verdict.pass) {
        throw new FireForgeError('lint-failed', `Lint failed: ${verdict.reason ?? ''}.`, {
          hint:
            'Fix the findings listed above, or, for a reviewed exception, add the rule to the ' +
            "group's lintIgnore.",
        });
      }
    });
  },
});

export const typecheck = defineCommand({
  name: 'typecheck',
  summary: 'Type-check the configured projects and the owned files',
  description:
    'Checks each typecheck.projects jsconfig whole, with the Firefox-globals shim, and the ' +
    "owned files with lint's strict checkJs pass. Any error fails the run. The typing files " +
    'Furnace generates must be current ("fireforge furnace types"). With yieldToGate in ' +
    'host.json it waits while a landing gate runs its quiet lanes.',
  group: 'Daily',
  options: {
    project: opt.list('Check this project instead of typecheck.projects; repeat for several', {
      valueName: 'path',
    }),
    ...workspaceOptions,
  },
  json: true,
  run: async (ctx, _args, { project: projects, workspace, waitLock }) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    await requireCurrentTyping(project);
    const waitMs = lockWaitMs(waitLock);
    await waitForQuietLanes(project, { waitMs, label: 'the type check' });
    const lease = { command: 'typecheck', workspace, waitMs, needs: 'source' as const };
    await withWorkspace(project, lease, async (leased) => {
      if (project.mode === 'patches') await deployComponents(leased, { waitMs });
      const subject = await lintSubject(project, { workspace: leased });
      const report = await runTypecheck({
        config: project.config,
        projectRoot: project.root,
        engineDir: leased.engineDir,
        changes: subject.changes,
        engine: subject.engine,
        cacheDir: typeCacheDir(project),
        ...(projects.length === 0 ? {} : { projects }),
      });
      for (const line of renderTypecheckReport(report)) ctx.out.line(line);
      ctx.out.json(typecheckReportJson(report));
      const verdict = typecheckVerdict(report);
      if (!verdict.pass) {
        throw new FireForgeError(
          'typecheck-failed',
          `Typecheck found ${verdict.errors} error(s).`,
          {
            hint: 'Fix the errors listed above.',
          }
        );
      }
    });
  },
});

export const verify = defineCommand({
  name: 'verify',
  summary: 'Check the integrity of where the owned changes are stored',
  description:
    'Patch mode: the manifest, every patch body, and that the queue replays onto the engine. ' +
    'Source mode: every override record and owned file against the pristine repository.',
  group: 'Daily',
  options: { ...lockOptions },
  json: true,
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const report = await withOwnedRead(
      project,
      { command: 'verify', waitMs: lockWaitMs(opts.waitLock) },
      () => verifyStorage(project)
    );
    for (const problem of report.problems) {
      const subject = problem.subject === undefined ? '' : `${problem.subject}: `;
      ctx.out.line(`${problem.code}  ${subject}${problem.message}`);
      if (problem.hint !== undefined) ctx.out.line(`  ${problem.hint}`);
    }
    const outcome = verifyOutcome(report);
    if ('sound' in outcome) ctx.out.line(outcome.sound);
    ctx.out.json({ ...report, pass: report.problems.length === 0 });
    if ('failure' in outcome) throw outcome.failure;
  },
});

export const check = defineCommand({
  name: 'check',
  summary: 'Run the static checks as one judgement',
  description:
    'Runs status, verify, lint, typecheck, furnace-validate, token-coverage, token-lint, controls and the ' +
    "project's check.extraSteps, side by side where they do not depend on each other, and ends " +
    'with one verdict line. A step with nothing to run is skipped. The steps that work in an ' +
    'engine share one workspace. With yieldToGate in host.json the check waits while a landing ' +
    'gate runs its quiet lanes.',
  group: 'Daily',
  options: {
    only: opt.list('Run only this step; repeat for several', { valueName: 'step' }),
    skip: opt.list('Leave this step out; repeat for several', { valueName: 'step' }),
    ...workspaceOptions,
  },
  constraints: { exclusive: [['only', 'skip']] },
  json: true,
  verdict: true,
  run: async (ctx, _args, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const waitMs = lockWaitMs(opts.waitLock);
    await waitForQuietLanes(project, { waitMs, label: 'the check' });
    const report = await runCheck(project, {
      only: opts.only,
      skip: opts.skip,
      workspace: opts.workspace,
      waitMs,
      verbose: isVerbose(),
      // Each row is written as its step ends: a log read while the check runs shows how far it is.
      onStep: (lines) => {
        for (const line of lines) ctx.out.line(line);
      },
    });
    ctx.out.line(renderCheckSummary(report));
    ctx.out.json(checkJson(report));
    const count = (status: string): number =>
      report.steps.filter((step) => step.status === status).length;
    // Only a check with no red step is inconclusive: a real red stays the verdict.
    const unjudged = report.failed.length === 0 ? report.inconclusive : [];
    // The logs of the steps the verdict names, in the order it names them.
    const named = unjudged.length > 0 ? unjudged : report.failed;
    const logs = report.steps.flatMap((step) =>
      named.includes(step.name) && step.log !== undefined ? [step.log] : []
    );
    ctx.out.verdict(report.pass, {
      ...(report.pass
        ? {}
        : unjudged.length > 0
          ? { reason: 'check-inconclusive', inconclusive: unjudged.join(',') }
          : { reason: 'check-failed', failed: report.failed.join(',') }),
      steps: report.steps.length,
      passed: count('pass'),
      skipped: count('skipped'),
      // The first named step's log, as `test` names its one log; with several, their directory too.
      log: logs[0],
      logs: logs.length > 1 ? dirname(logs[0] ?? '') : undefined,
    });
    if (unjudged.length > 0) {
      throw new FireForgeError(
        'check-inconclusive',
        `The check could not judge ${unjudged.join(', ')}: each ended on its timeout while the host was overloaded.`,
        {
          exitCode: ExitCode.INCONCLUSIVE,
          hint: `Run them again when the load is lower: "fireforge check ${unjudged.map((name) => `--only ${name}`).join(' ')}".`,
        }
      );
    }
    if (!report.pass) {
      throw new FireForgeError('check-failed', `Check failed: ${report.failed.join(', ')}.`, {
        hint: 'Fix what each failed step reports above; "fireforge check --only <step>" runs one step.',
      });
    }
  },
});

const diff = defineCommand({
  name: 'diff',
  summary: 'Compare the PNG scenes of two directories',
  description:
    'Compares every PNG file directly in <after> with the file of the same name in <before>, ' +
    'as the gate compares the scenes of a lane with those of the verified commit: a scene is ' +
    'the same, changed (with the share of its pixels that differ and the rectangle holding ' +
    'them; also when they are dense in one region), small (some pixels differ, too few or too scattered ' +
    'to count), resized, added or removed, or renamed when a removed and an added file hold the ' +
    'same bytes. Inside a project, the tolerance, the masks and the ' +
    'volatile scenes of the first gate lane that declares scenes apply; elsewhere the default ' +
    'tolerance does. It exits 0 whether or not scenes differ. --out writes the page with the ' +
    'pictures side by side, one row per scene where the lane declares variants or --variant ' +
    'names them; --json prints the comparison as scenes.json holds it.',
  args: {
    before: arg.path('Directory of the scenes to compare with'),
    after: arg.path('Directory of the scenes to judge'),
  },
  options: {
    out: opt.path('Write the page showing each differing scene before and after to this file', {
      valueName: 'page.html',
    }),
    variant: opt.list('On the page, show <scene>-<suffix> in the row of <scene>; repeat', {
      valueName: 'suffix',
    }),
  },
  json: true,
  run: async (ctx, { before, after }, opts) => {
    // The command is as useful outside a project, where the default tolerance applies.
    const project = await loadProjectIfAny(ctx.cwd, ctx.env);
    const document = await diffScenes(project, {
      before,
      after,
      out: opts.out,
      variants: opts.variant,
    });
    for (const line of renderScenes(document)) ctx.out.line(line);
    ctx.out.json({ ...document });
  },
});

const exportScenes = defineCommand({
  name: 'export',
  summary: 'Copy stored scene PNGs for a commit out of the host scene store',
  description:
    'Copies named scenes (or every scene when none are named) from the host scene store ' +
    '(~/.fireforge/scenes) for a verified commit into --to. <commit> may be a commit hash, ' +
    'prefix, git revision, "verified" (refs/fireforge/verified), or "latest".',
  args: {
    commit: arg.string('Commit hash, git revision, "verified", or "latest"'),
    scenes: arg.list('Scene names (with or without .png); omit to export all'),
  },
  options: {
    to: opt.path('Destination directory for exported PNGs', { required: true, valueName: 'dir' }),
    lane: opt.string('Scenes lane ID (default: first declared lane with scenes)', {
      valueName: 'id',
    }),
  },
  json: true,
  run: async (ctx, { commit, scenes: names }, opts) => {
    const project = await loadProject(ctx.cwd, ctx.env);
    const { worktree, commonDir } = project.checkout;
    if (worktree === undefined || commonDir === undefined) {
      throw new FireForgeError(
        'scenes-export-missing',
        'No git repository was found for this project.'
      );
    }
    const lanes = (project.config.gate?.lanes ?? []).filter((lane) => lane.scenes !== undefined);
    const lane = opts.lane ?? lanes[0]?.id;
    if (lane === undefined) {
      throw usageError('No gate lane declares scenes; pass --lane <id> explicitly.');
    }
    let resolvedCommit = commit;
    if (commit === 'verified') {
      const sha = await resolveRevision(worktree, VERIFIED_REF, 'commit');
      if (sha === undefined) {
        throw new FireForgeError('scenes-export-missing', 'No commit is verified yet.');
      }
      resolvedCommit = sha;
    } else if (commit !== 'latest') {
      const sha = await resolveRevision(worktree, commit, 'commit').catch(() => undefined);
      if (sha !== undefined) resolvedCommit = sha;
    }
    const result = await exportStoredScenes(project.host, {
      repository: commonDir,
      commit: resolvedCommit,
      lane,
      scenes: names,
      to: resolve(ctx.cwd, opts.to),
    });
    ctx.out.line(
      `Exported ${result.exported.length} scene(s) from ${result.lane}@${result.commit.slice(0, 12)} to ${result.to}`
    );
    ctx.out.json({ ...result });
  },
});

export const scenes = defineCommand({
  name: 'scenes',
  summary: 'Compare and export the screenshots a gate lane writes',
  description:
    'A scene is one PNG file a test lane writes for a named state of the interface. The gate ' +
    'compares the scenes of a lane that declares "scenes" with those of the verified commit; ' +
    '"scenes diff" makes the same comparison between any two directories, and "scenes export" ' +
    'copies stored scenes out of ~/.fireforge/scenes.',
  group: 'Daily',
  subcommands: [diff, exportScenes],
});
