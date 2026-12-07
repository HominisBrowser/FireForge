// SPDX-License-Identifier: EUPL-1.2
import { dirname } from 'node:path';

import { checkJson, renderCheckSummary, runCheck } from '../check/index.js';
import { defineCommand, lockWaitMs, opt } from '../cli/command.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { loadProject } from '../project/index.js';
import { workspaceOptions } from './workspace.js';

export const check = defineCommand({
  name: 'check',
  summary: 'Run the static checks as one judgement',
  description:
    'Runs status, verify, lint, typecheck, furnace-validate, token-coverage, token-lint, controls and the ' +
    "project's check.extraSteps, side by side where they do not depend on each other, and ends " +
    'with one verdict line. A step with nothing to run is skipped. The steps that work in an ' +
    'engine share one workspace.',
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
    const report = await runCheck(project, {
      only: opts.only,
      skip: opts.skip,
      workspace: opts.workspace,
      waitMs: lockWaitMs(opts.waitLock),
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
