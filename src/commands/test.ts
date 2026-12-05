// SPDX-License-Identifier: EUPL-1.2
import { arg, defineCommand, lockWaitMs, opt, usageError } from '../cli/command.js';
import { withHostAwake } from '../engine/index.js';
import {
  checkoutEngine,
  checkoutLacks,
  deployComponents,
  mutationRoots,
  withWorkspace,
} from '../mode/index.js';
import { loadProject } from '../project/index.js';
import {
  cleanCheckout,
  controlReport,
  envAssignments,
  gtestReport,
  heldReport,
  planGtest,
  planTests,
  preflightControl,
  recordControlRun,
  refusalLines,
  refusalVerdict,
  refuseMissingPaths,
  requireThrottle,
  resolveProfileFiles,
  runControl,
  runGtest,
  runHeld,
  runReport,
  runTests,
  type TestReport,
  writeResults,
} from '../test/index.js';
import { workspaceOptions } from './workspace.js';

export const test = defineCommand({
  name: 'test',
  summary: 'Run tests in the workspace and judge the result',
  description:
    'Runs mochitest, xpcshell and reftest files, directories or manifests through mach and ends with ' +
    'one verdict line. With --gtest it runs the native googletest cases a filter selects ' +
    'instead, one verdict per test. A crash, a hang, a file that never started or finished, or an engine that ' +
    'changed under the harness never reads as a pass. With --control, runs a negative control: the ' +
    'tests must be green without the diff and red at exactly the --expect labels with it, each an ' +
    'assertion message or the name of the test function that fails; --allow names a red the ' +
    'mutation may also produce. With --control and --expect-green the tests must stay green with ' +
    'the diff applied instead. ' +
    'A build that does not match the engine is built first.',
  group: 'Daily',
  args: {
    paths: arg.list('Engine-relative test files, directories or manifests'),
  },
  options: {
    build: opt.flag(
      'Build first when the build does not match the engine; --no-build refuses instead',
      { negatable: true, default: true }
    ),
    headed: opt.flag('Show the browser, holding the host display lock (default headless)'),
    shard: opt.flag(
      'Give each mochitest file a browser of its own; --no-shard runs them all in one',
      {
        negatable: true,
        default: true,
      }
    ),
    standalone: opt.flag(
      'Run each mochitest file in an invocation of its own that tells the harness it runs standalone'
    ),
    repeat: opt.integer('Run everything this many times; every run must pass', {
      min: 1,
      default: 1,
    }),
    shuffle: opt.integer('Permute the mochitest files with this seed', {
      valueName: 'seed',
      min: 0,
    }),
    machArg: opt.list(
      'Pass to mach: --setpref=<name>=<value>, --timeout=<s> or --app-path=<path>',
      {
        valueName: 'arg',
      }
    ),
    env: opt.list('Set NAME=VALUE in the harness environment', { valueName: 'NAME=VALUE' }),
    throttle: opt.flag('Run the harness and its browser at background priority (macOS and Linux)'),
    profileFile: opt.list(
      'Copy this project file or directory into the test profile (mochitest); repeat for each',
      { valueName: 'path' }
    ),
    gtest: opt.list(
      'Run the native googletest cases this filter selects (Suite.Name, * and ?); repeat for more',
      { valueName: 'filter' }
    ),
    results: opt.path('Write the per-file results document here'),
    keepLog: opt.path("Also keep the run's complete output here"),
    coverage: opt.path("Write the harnesses' per-test JavaScript coverage under this directory"),
    control: opt.path('Run a negative control with the mutation in this diff'),
    expect: opt.list(
      'An assertion message or test function name the control must redden; repeat for each',
      { valueName: 'label' }
    ),
    allow: opt.list(
      'An assertion message or test function name the control may also redden and need not; repeat for each',
      { valueName: 'label' }
    ),
    expectGreen: opt.flag(
      'With --control: the tests must stay green with the diff applied, the fixed half of a race proof'
    ),
    ...workspaceOptions,
  },
  constraints: {
    exclusive: [
      ['shard', 'standalone'],
      ['expectGreen', 'expect'],
      ['expectGreen', 'allow'],
      ...(
        [
          'shard',
          'standalone',
          'headed',
          'shuffle',
          'coverage',
          'control',
          'throttle',
          'profileFile',
        ] as const
      ).map((option) => ['gtest', option] as const),
    ],
    oneOf: [['paths', 'gtest']],
    requires: { expect: ['control'], allow: ['control'], expectGreen: ['control'] },
  },
  json: true,
  verdict: true,
  run: async (ctx, { paths }, opts) => {
    const waitMs = lockWaitMs(opts.waitLock);
    const run = {
      build: opts.build,
      waitMs,
      ...(opts.keepLog === undefined ? {} : { keepLog: opts.keepLog }),
    };
    const extra = opts.results === undefined ? {} : { results: opts.results };
    let report: TestReport | undefined;
    if (opts.control !== undefined && !opts.expectGreen && opts.expect.length === 0) {
      throw usageError('--control requires --expect or --expect-green');
    }
    try {
      const project = await loadProject(ctx.cwd, ctx.env);
      const gtest =
        opts.gtest.length === 0
          ? undefined
          : {
              filters: opts.gtest,
              repeat: opts.repeat,
              machArgs: opts.machArg,
              env: envAssignments(opts.env),
            };
      // A filter googletest would not read as given is refused before the wait for a workspace.
      if (gtest !== undefined) planGtest(gtest);
      if (opts.throttle) requireThrottle();
      const profileFiles = await resolveProfileFiles(project.root, ctx.cwd, opts.profileFile);
      // A control that cannot run is refused before the wait for a workspace.
      if (opts.control !== undefined) {
        await preflightControl(project, {
          diff: opts.control,
          expect: opts.expect,
          green: opts.expectGreen,
          allow: opts.allow,
          tests: paths,
          roots: await mutationRoots(project),
          engine: await checkoutEngine(project),
        });
      }
      // A path the checkout's engine does not hold is refused before the wait for a workspace.
      if (gtest === undefined) {
        await refuseMissingPaths(paths, (named) => checkoutLacks(project, named));
      }
      // What the control runs against, read before the workspace is brought to the checkout.
      const against = opts.control === undefined ? undefined : await cleanCheckout(project);
      // Held from before the lease, so preparing the workspace is covered too.
      report = await withHostAwake(project.host, () =>
        withWorkspace(
          project,
          { command: 'test', workspace: opts.workspace, waitMs },
          async (workspace) => {
            // The project's components first, so a --build builds what the project holds now.
            await deployComponents(workspace, { waitMs });
            if (gtest !== undefined)
              return gtestReport(await runGtest(workspace, gtest, run), extra);
            const plan = await planTests(workspace.engineDir, {
              paths,
              dispatch: opts.standalone ? 'standalone' : opts.shard ? 'shards' : 'one-browser',
              headed: opts.headed,
              repeat: opts.repeat,
              ...(opts.shuffle === undefined ? {} : { shuffle: opts.shuffle }),
              machArgs: opts.machArg,
              env: envAssignments(opts.env),
              ...(opts.coverage === undefined ? {} : { coverageDir: opts.coverage }),
              ...(opts.throttle ? { throttle: true } : {}),
              ...(profileFiles.length === 0 ? {} : { profileFiles }),
            });
            if (opts.control === undefined)
              return runReport(await runTests(workspace, plan, run), extra);
            const roots = await mutationRoots(project);
            // The claim is about the mutated engine alone: no unmutated run, and nothing recorded as a control.
            if (opts.expectGreen)
              return heldReport(
                await runHeld(workspace, plan, { diff: opts.control, roots }, run),
                extra
              );
            const result = await runControl(
              workspace,
              plan,
              {
                diff: opts.control,
                expect: opts.expect,
                allow: opts.allow,
                roots,
              },
              run
            );
            await recordControlRun(project, {
              source: 'test',
              diff: opts.control,
              tests: paths,
              expect: opts.expect,
              allow: opts.allow,
              result,
              against,
            });
            return controlReport(result, extra);
          }
        )
      );
    } catch (error: unknown) {
      for (const line of refusalLines(error)) ctx.out.line(line);
      ctx.out.verdict(false, refusalVerdict(error));
      throw error;
    }
    if (opts.results !== undefined) await writeResults(opts.results, report.document);
    for (const line of report.lines) ctx.out.line(line);
    ctx.out.json(report.document);
    ctx.out.verdict(report.pass, report.fields);
    if (report.failure !== undefined) throw report.failure;
  },
});
