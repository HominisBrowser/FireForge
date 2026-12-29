// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` through the CLI over the stand-in mach, for how the negative
 * controls of a gate run: the baseline a control takes from a lane of the
 * same gate, and the controls of one gate spread over the built workspaces
 * of the pool that are free.
 */
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { listWorkspaces } from '../engine/pool.js';
import { readPoolWaiters } from '../engine/poolQueue.js';
import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { acquireLock } from '../kernel/lock.js';
import { cliJson as json, type CliResult } from '../testing/cli.js';
import { makeEngineProject, seedPristine } from '../testing/engine.js';
import { type MachScript, readMachLog, SYNTHETIC_FIREFOX_PATHS } from '../testing/firefox.js';
import {
  entries,
  type Entry,
  entry,
  type GateProject,
  guard,
  harness,
  JUDGE,
  tests,
  useGateHost,
  verdict,
} from '../testing/gate.js';
import { commitAll, git, initRepo } from '../testing/git.js';
import {
  harnessScript,
  nativeScript,
  scratchMutation,
  TEST_ENGINE_FILES,
  TEST_PATHS,
  writeScriptMutation,
} from '../testing/harness.js';
import { leaveMutation } from '../testing/source.js';
import { writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';

const { dir, host, cli, ...made } = useGateHost();

const { browserDir: FORK, browserA: A, browserB: B } = TEST_PATHS;
const LANE_A = { id: 'a', files: [A] };
const LANE_B = { id: 'b', files: [B] };
const SCRIPT = '.mach-state/script-mochitest.json';
const BASELINE = 'export const browserTitle = "baseline";\n';

const ONE = guard('one', A, 'one holds');
const TWO = guard('two', B, 'two holds');

/**
 * The diffs of the declared controls `one` to `four`, by project path, each
 * adding one red to what the engine's harness reddens by itself.
 */
async function diffs(reds: Readonly<Record<string, string>> = {}): Promise<Record<string, string>> {
  const mutation = (file: string, label: string, title: string): Promise<string> =>
    scratchMutation(
      join(dir(), 'scratch'),
      harness(reds),
      harness({ ...reds, [file]: label }),
      title
    );
  return {
    'tools/one.diff': await mutation(A, 'one holds', 'one'),
    'tools/two.diff': await mutation(B, 'two holds', 'two'),
    'tools/three.diff': await mutation(A, 'three holds', 'three'),
    'tools/four.diff': await mutation(B, 'four holds', 'four'),
  };
}

describe('fireforge gate and the baseline of a control', () => {
  /** A committed patch-mode project with the diffs of its controls. */
  const patchProject = async (
    gate: Record<string, unknown>,
    reds: Readonly<Record<string, string>> = {}
  ): Promise<GateProject> =>
    made.patchProject(gate, { script: harness(reds), files: await diffs(reds) });

  const record = async (project: { root: string }): Promise<Record<string, unknown>[]> =>
    (
      JSON.parse(
        await readFile(join(project.root, '.fireforge', 'gate', 'controls.json'), 'utf8')
      ) as { runs: Record<string, unknown>[] }
    ).runs;

  it('takes a lane that ran the test among others as the baseline only under controlBaseline "file", and none under "run"', async () => {
    // One script for a run of A alone, another for a run of A and B together in one browser.
    const together = (reds: Readonly<Record<string, string>> = {}): MachScript => ({
      ...harnessScript([A], reds),
      byArg: { [B]: harnessScript([A, B], reds) },
    });
    const mutation = await scratchMutation(
      join(dir(), 'scratch'),
      together(),
      together({ [A]: 'one holds' }),
      'one'
    );
    await seedPristine(host(), { ...TEST_ENGINE_FILES, [SCRIPT]: JSON.stringify(together()) });
    const lane = { id: 'ab', files: [A, B], dispatch: 'one-browser' };
    /** A gate in a project of its own under the rule, and the runs of A alone it made beside the lane. */
    const gateUnder = async (rule: string | undefined): Promise<[Entry | undefined, string[]]> => {
      const project = await makeEngineProject(
        dir(),
        {
          config: {
            test: { mochitestPorts: 'auto' },
            gate: {
              lanes: [lane],
              controls: [ONE],
              ...(rule === undefined ? {} : { controlBaseline: rule }),
            },
          },
          files: { '.gitignore': 'engine/\n.fireforge/\n', 'tools/one.diff': mutation },
        },
        `project-${rule ?? 'default'}`
      );
      expect((await cli(project, 'download')).exitCode).toBe(ExitCode.SUCCESS);
      await initRepo(project.root);
      const result = await cli(project, 'gate', '--deep', '--json');
      // The gate's own lines say which entry was red when this is not a pass.
      expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(ExitCode.SUCCESS);
      // The lane ran A and B in one browser; what follows are the control's own runs of A alone.
      const ran = await tests(join(project.root, 'engine'));
      expect(ran.slice(0, 2)).toEqual([A, B]);
      return [entry(result, 'control:one'), ran.slice(2)];
    };

    // The default: an invocation of exactly the control's file, which this lane is not.
    expect(await gateUnder(undefined)).toEqual([
      expect.objectContaining({ control: 'caught', baseline: 'run' }),
      [A, A],
    ]);
    expect(await gateUnder('file')).toEqual([
      expect.objectContaining({ control: 'caught', baseline: 'lane:ab' }),
      [A],
    ]);
    expect(await gateUnder('run')).toEqual([
      expect.objectContaining({ control: 'caught', baseline: 'run' }),
      [A, A],
    ]);
  }, 400_000);

  it('takes the green of a lane of the same gate as the baseline, and runs the baseline no lane ran', async () => {
    const project = await patchProject({ lanes: [LANE_A], controls: [ONE, TWO] });
    const full = await cli(project, 'gate', '--deep', '--json');
    expect(full.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(full)).toMatchObject({ outcome: 'verified' });
    expect(entry(full, 'control:one')).toMatchObject({ control: 'caught', baseline: 'lane:a' });
    expect(entry(full, 'control:two')).toMatchObject({ control: 'caught', baseline: 'run' });
    expect(full.stderr).toContain('1 control(s) take the result of a lane as their baseline');
    // The lane, the unmutated run of the file no lane ran, and the two mutated runs.
    expect(await tests(project.engine)).toEqual([A, B, A, B]);

    const run = join(project.root, '.fireforge', 'gate', String(json(full)['commit']));
    expect(JSON.parse(await readFile(join(run, 'lane-a', 'green.json'), 'utf8'))).toMatchObject([
      {
        from: 'lane:a',
        engineDir: project.engine,
        dispatches: [{ suite: 'mochitest', paths: [A], restart: false }],
      },
    ]);
    const one = JSON.parse(
      await readFile(join(run, 'control-one', 'results.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(one).toMatchObject({ control: 'caught', baselineFrom: 'lane:a' });
    expect(one).not.toHaveProperty('baseline');
    const two = JSON.parse(
      await readFile(join(run, 'control-two', 'results.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(two).toMatchObject({ baselineFrom: 'run', baseline: { verdict: 'pass' } });
    expect(await record(project)).toMatchObject([
      { id: 'one', outcome: 'caught', baseline: 'lane:a' },
      { id: 'two', outcome: 'caught', baseline: 'run' },
    ]);

    // For a person, on the entry's line.
    await writeTree(project.root, { 'tools/other.mjs': 'export {};\n' });
    await commitAll(project.root, 'something else');
    const human = await cli(project, 'gate', '--deep', '--all-controls');
    expect(human.stdout).toMatch(/^control:one +pass .*caught \[baseline=lane:a\]$/m);
    expect(human.stdout).toMatch(/^control:two +pass .*caught \[baseline=run\]$/m);

    // The controls of that gate replaced the build its lane tested, so feedback runs its own baseline; an ad hoc control always does.
    const before = (await tests(project.engine)).length;
    const feedback = await cli(project, 'gate', '--lane', 'control:one', '--json');
    expect(entry(feedback, 'control:one')).toMatchObject({ control: 'caught', baseline: 'run' });
    expect((await tests(project.engine)).slice(before)).toEqual([A, A]);
    const adHoc = await cli(
      project,
      'test',
      A,
      '--control',
      'tools/one.diff',
      '--expect',
      'one holds'
    );
    expect(verdict(adHoc)).toMatch(/ baseline=run control=caught( |$)/);
  }, 300_000);

  it('takes no recorded green of the workspace under controlBaseline "run", and none in a fresh gate', async () => {
    // The lane runs the file as the control does, so the workspace has its green on record.
    const strict = await patchProject({
      lanes: [LANE_A],
      controls: [ONE],
      controlBaseline: 'run',
    });
    const full = await cli(strict, 'gate', '--deep', '--json');
    expect(entry(full, 'control:one')).toMatchObject({ control: 'caught', baseline: 'run' });
    expect(await tests(strict.engine)).toEqual([A, A, A]);
  }, 300_000);

  it.each([
    ['recorded', []],
    ['run', ['--fresh']],
  ])(
    'has the baseline %s for a test that ran before the gate with %j',
    async (baseline, args) => {
      const project = await patchProject({ lanes: [LANE_B], controls: [ONE] });
      expect((await cli(project, 'test', A)).exitCode).toBe(ExitCode.SUCCESS);
      const full = await cli(project, 'gate', '--deep', '--json', ...args);
      expect(entry(full, 'control:one')).toMatchObject({ control: 'caught', baseline });
    },
    300_000
  );

  it('builds the engine an earlier control left restored before a native control runs its test', async () => {
    const scratch = join(dir(), 'native');
    const script = '.mach-state/script-gtest.json';
    await writeTree(scratch, { [script]: JSON.stringify(nativeScript(false)) });
    await writeScriptMutation(scratch, 'gtest', nativeScript(true), join(scratch, 'native.diff'));
    const clip = { id: 'clip', diff: 'tools/clip.diff', gtest: 'Layers.Clip' };
    const project = await made.patchProject(
      { lanes: [LANE_A], controls: [ONE, { ...clip, assertions: ['Layers.Clip'] }, TWO] },
      {
        engine: { [script]: JSON.stringify(nativeScript(false)) },
        files: {
          ...(await diffs()),
          'tools/clip.diff': await readFile(join(scratch, 'native.diff'), 'utf8'),
        },
      }
    );
    const result = await cli(project, 'gate', '--deep', '--json');
    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(ExitCode.SUCCESS);
    for (const id of ['one', 'clip', 'two']) {
      expect(entry(result, `control:${id}`)).toMatchObject({ status: 'pass', control: 'caught' });
    }
  });

  it('never takes a red in the lane as a green baseline', async () => {
    const project = await patchProject(
      { lanes: [LANE_A, LANE_B], controls: [ONE, TWO] },
      { [A]: 'boom' }
    );
    const red = await cli(project, 'gate', '--deep', '--json');
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(entry(red, 'lane:a')).toMatchObject({ status: 'fail' });
    expect(entry(red, 'control:one')).toMatchObject({ status: 'skipped' });
    const run = join(project.root, '.fireforge', 'gate', String(json(red)['commit']));
    expect(await exists(join(run, 'lane-a', 'green.json'))).toBe(false);
    expect(await exists(join(run, 'lane-b', 'green.json'))).toBe(true);

    // Asked for on its own, the control runs the file itself, finds it red without the mutation, and applies nothing.
    const alone = await cli(project, 'gate', '--lane', 'control:one', '--json');
    expect(alone.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(entry(alone, 'control:one')).toMatchObject({
      status: 'fail',
      control: 'baseline-red',
      baseline: 'run',
    });
    expect(
      await readFile(join(project.engine, SYNTHETIC_FIREFOX_PATHS.browserScript), 'utf8')
    ).toBe(BASELINE);
  }, 300_000);

  it('takes no baseline from a lane that runs the file another way than a control does', async () => {
    // A harness environment of its own, and a window to upload into: neither is how a control runs.
    const project = await patchProject({
      lanes: [
        { ...LANE_A, env: { SUITE_SETTING: 'on' } },
        { ...LANE_B, uploadDir: true },
      ],
      controls: [ONE, TWO],
    });
    const full = await cli(project, 'gate', '--deep', '--json');
    expect(full.exitCode).toBe(ExitCode.SUCCESS);
    expect(entry(full, 'control:one')).toMatchObject({ control: 'caught', baseline: 'run' });
    expect(entry(full, 'control:two')).toMatchObject({ control: 'caught', baseline: 'run' });
    const run = join(project.root, '.fireforge', 'gate', String(json(full)['commit']));
    expect(await exists(join(run, 'lane-a', 'green.json'))).toBe(false);
    expect(await exists(join(run, 'lane-b', 'green.json'))).toBe(false);
    // The lanes, the unmutated run of each control, and the mutated runs.
    expect(await tests(project.engine)).toEqual([A, B, A, B, A, B]);
  }, 300_000);

  it('takes a baseline from a lane whose environment and upload directory it declares neutral, and none when it sets anything else', async () => {
    const report = { REPORT_JSON: '{artifacts}/report.json' };
    // Lane a declares all it sets neutral; lane b sets a variable it does not declare.
    const declared = (neutral: boolean): Record<string, unknown> => ({
      lanes: [
        {
          ...LANE_A,
          env: report,
          uploadDir: true,
          ...(neutral ? { neutral: { env: ['REPORT_JSON'], uploadDir: true } } : {}),
        },
        {
          ...LANE_B,
          env: { ...report, SUITE_SETTING: 'on' },
          uploadDir: true,
          neutral: { env: ['REPORT_JSON'], uploadDir: true },
        },
      ],
      controls: [ONE, TWO],
    });
    const project = await patchProject(declared(true));
    const full = await cli(project, 'gate', '--deep', '--json');
    expect(full.exitCode).toBe(ExitCode.SUCCESS);
    expect(entry(full, 'control:one')).toMatchObject({ control: 'caught', baseline: 'lane:a' });
    expect(entry(full, 'control:two')).toMatchObject({ control: 'caught', baseline: 'run' });
    const run = join(project.root, '.fireforge', 'gate', String(json(full)['commit']));
    expect(await exists(join(run, 'lane-a', 'green.json'))).toBe(true);
    expect(await exists(join(run, 'lane-b', 'green.json'))).toBe(false);
    // The lanes, the unmutated run of the file lane b ran, and the mutated runs.
    expect(await tests(project.engine)).toEqual([A, B, B, A, B]);

    // The same lane without the declaration gives no baseline.
    const config = JSON.parse(await readFile(join(project.root, 'fireforge.json'), 'utf8')) as {
      gate: Record<string, unknown>;
    };
    config.gate = { ...config.gate, ...declared(false) };
    await writeFile(join(project.root, 'fireforge.json'), `${JSON.stringify(config, null, 2)}\n`);
    await commitAll(project.root, 'no neutral declaration');
    const plain = await cli(project, 'gate', '--deep', '--all-controls', '--json');
    expect(plain.exitCode).toBe(ExitCode.SUCCESS);
    expect(entry(plain, 'control:one')).toMatchObject({ control: 'caught', baseline: 'run' });
    expect(entry(plain, 'control:two')).toMatchObject({ control: 'caught', baseline: 'run' });
    const second = join(project.root, '.fireforge', 'gate', String(json(plain)['commit']));
    expect(await exists(join(second, 'lane-a', 'green.json'))).toBe(false);
  }, 300_000);

  it('runs a control that names a lane the way the lane runs its test, and owes it a run when that way changes', async () => {
    const lane = { ...LANE_A, dispatch: 'standalone', env: { SUITE_SETTING: 'on' } };
    const project = await patchProject({ lanes: [lane], controls: [{ ...ONE, lane: 'a' }, TWO] });
    const full = await cli(project, 'gate', '--deep', '--json');
    expect(full.exitCode).toBe(ExitCode.SUCCESS);
    // The lane ran the file as the control runs it, so its recorded green is the control's baseline.
    expect(entry(full, 'control:one')).toMatchObject({ control: 'caught', baseline: 'recorded' });
    const runs = (await readMachLog(project.engine)).filter((call) => call.args.includes(A));
    expect(runs.map((call) => call.env['SUITE_SETTING'])).toEqual(['on', 'on']);
    expect(await record(project)).toMatchObject([{ id: 'one', plain: true }, { id: 'two' }]);
    const status = async (): Promise<unknown> =>
      json(await cli(project, 'gate', 'status', '--json'))['controls'];
    expect(await status()).toEqual([]);

    // Another environment of the lane is another way of running the test: control one is owed, two stands.
    const config = JSON.parse(await readFile(join(project.root, 'fireforge.json'), 'utf8')) as {
      gate: { lanes: Record<string, unknown>[] };
    };
    config.gate.lanes = [{ ...lane, env: { SUITE_SETTING: 'off' } }];
    await writeFile(join(project.root, 'fireforge.json'), JSON.stringify(config));
    await commitAll(project.root, 'another setting for lane a');
    expect(await status()).toMatchObject([
      {
        id: 'one',
        reason: 'changed',
        detail: expect.stringContaining('window or lane') as string,
      },
    ]);
  }, 300_000);

  it('takes no baseline from a lane of the run it continues, whose build was replaced since, and one from a lane it runs again', async () => {
    const project = await patchProject({
      lanes: [
        LANE_A,
        {
          ...LANE_B,
          validate: { command: ['node', 'tools/judge.mjs', '.fireforge/flaky-b'] },
        },
      ],
      controls: [ONE, TWO],
    });
    await writeTree(project.root, JUDGE);
    const commit = await commitAll(project.root, 'a judge');
    await writeTree(project.root, { '.fireforge/flaky-b': '' });
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.BUILD_ERROR);
    await rm(join(project.root, '.fireforge', 'flaky-b'));
    expect((await cli(project, 'build')).exitCode).toBe(ExitCode.SUCCESS);

    const before = (await tests(project.engine)).length;
    const resumed = await cli(project, 'gate', '--resume', '--deep', '--all-controls', '--json');
    expect(resumed.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(resumed)).toMatchObject({ outcome: 'verified', resume: { reused: ['lane:a'] } });
    expect(json(resumed)['commit']).toBe(commit);
    expect(entry(resumed, 'lane:a')).toMatchObject({ reused: true });
    // Every build is a build of its own: the kept lane tested the earlier one, so its green says nothing
    // about this one.
    expect(entry(resumed, 'control:one')).toMatchObject({ control: 'caught', baseline: 'run' });
    // Lane b ran in the build the controls mutate.
    expect(entry(resumed, 'control:two')).toMatchObject({ control: 'caught', baseline: 'lane:b' });
    // Lane b, the unmutated run of file a, and the mutated runs of both controls.
    expect((await tests(project.engine)).slice(before)).toEqual([B, A, A, B]);
  }, 300_000);

  it('takes the green of a lane of the landing gate as the baseline in the deep run that leaves the lane out', async () => {
    const project = await patchProject({ lanes: [LANE_A], controls: [ONE, TWO] });
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    const landed = await tests(project.engine);
    expect(landed).toEqual([A]);
    const deep = await cli(project, 'gate', '--deep', '--json');
    expect(deep.exitCode, `${deep.stdout}\n${deep.stderr}`).toBe(ExitCode.SUCCESS);
    expect(entry(deep, 'control:one')).toMatchObject({ control: 'caught', baseline: 'lane:a' });
    expect(entry(deep, 'control:two')).toMatchObject({ control: 'caught', baseline: 'run' });
    // The unmutated run of the file no lane ran, and the two mutated runs.
    expect((await tests(project.engine)).slice(landed.length).sort()).toEqual([A, B, B]);
  }, 300_000);

  it('takes no green of an earlier gate from a lane that was red since, on another build or in another login session', async () => {
    const judge = ['node', 'tools/judge.mjs', '.fireforge/flaky'];
    const project = await patchProject({
      lanes: [{ ...LANE_A, validate: { command: judge } }],
      controls: [ONE],
    });
    await writeTree(project.root, JUDGE);
    const commit = await commitAll(project.root, 'a judge');
    const baselineNow = async (): Promise<unknown> =>
      entry(await cli(project, 'gate', '--lane', 'control:one', '--json'), 'control:one')?.[
        'baseline'
      ];
    const file = join(project.root, '.fireforge', 'gate', commit, 'lane-a', 'green.json');
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    const kept = JSON.parse(await readFile(file, 'utf8')) as object[];
    /** Writes the lane's record anew for the build the workspace has now, which each control here replaces. */
    const stand = async (changes: Record<string, string> = {}): Promise<void> => {
      const state = JSON.parse(
        await readFile(join(project.root, '.fireforge', 'state.json'), 'utf8')
      ) as { build: { builtAt: string } };
      const build = state.build.builtAt;
      await writeFile(file, JSON.stringify(kept.map((each) => ({ ...each, build, ...changes }))));
    };
    expect(await baselineNow()).toBe('lane:a');
    // The control was built and the engine built back: the record names the build before that.
    expect(await baselineNow()).not.toBe('lane:a');

    await stand();
    expect(await baselineNow()).toBe('lane:a');
    await stand({ session: 'elsewhere' });
    expect(await baselineNow()).not.toBe('lane:a');

    await writeTree(project.root, { '.fireforge/flaky': '' });
    expect((await cli(project, 'gate', '--lane', 'lane:a')).exitCode).toBe(ExitCode.BUILD_ERROR);
    await rm(join(project.root, '.fireforge', 'flaky'));
    await stand();
    expect(await baselineNow()).not.toBe('lane:a');
    // A pass answers the red.
    expect((await cli(project, 'gate', '--lane', 'lane:a')).exitCode).toBe(ExitCode.SUCCESS);
    await stand();
    expect(await baselineNow()).toBe('lane:a');
  }, 400_000);

  it('takes no baseline from a lane that ran with a window for a control that runs without one', async () => {
    const project = await patchProject({
      lanes: [{ ...LANE_A, headed: true }, LANE_B],
      controls: [ONE, TWO],
    });
    const full = await cli(project, 'gate', '--deep', '--json');
    expect(full.exitCode).toBe(ExitCode.SUCCESS);
    const run = join(project.root, '.fireforge', 'gate', String(json(full)['commit']));
    expect(JSON.parse(await readFile(join(run, 'lane-a', 'green.json'), 'utf8'))).toMatchObject([
      { headed: true },
    ]);
    // The window decides what a test can do: only the lane that ran as the control runs is a baseline.
    expect(entry(full, 'control:one')).toMatchObject({ control: 'caught', baseline: 'run' });
    expect(entry(full, 'control:two')).toMatchObject({ control: 'caught', baseline: 'lane:b' });
  }, 300_000);

  it('judges every declared control before the wait, in a landing gate too, and names all that cannot run', async () => {
    const project = await patchProject({
      lanes: [LANE_A],
      controls: [ONE, guard('three', A, 'three holds'), guard('four', B, 'four holds')],
    });
    // The diffs of two controls are of a script the engine does not hold.
    const moved = await diffs({ [A]: 'moved', [B]: 'moved' });
    await writeTree(project.root, {
      'tools/three.diff': moved['tools/three.diff'] ?? '',
      'tools/four.diff': moved['tools/four.diff'] ?? '',
    });
    await commitAll(project.root, 'the lines two controls patch moved');

    // A landing gate runs no control, and refuses for both before it does any work.
    const landing = await cli(project, 'gate');
    expect(landing.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(landing.stderr).toContain('2 declared controls cannot run:');
    expect(landing.stderr).toMatch(/^ +control:three: .*does not apply/m);
    expect(landing.stderr).toMatch(/^ +control:four: .*does not apply/m);
    // So does a feedback run that names a control, whichever it names.
    const named = await cli(project, 'gate', '--lane', 'control:one');
    expect(named.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(named.stderr).toContain('2 declared controls cannot run:');
    expect(await tests(project.engine)).toEqual([]);
    // One that names no control judges none.
    const lane = await cli(project, 'gate', '--lane', 'a', '--json');
    expect(lane.exitCode).toBe(ExitCode.SUCCESS);
    expect(await tests(project.engine)).toEqual([A]);
  }, 300_000);
});

describe('fireforge gate and controls in several workspaces', () => {
  const THREE = { ...guard('three', A, 'elsewhere') };
  const FOUR = guard('four', B, 'four holds');
  const engineOf = (name: string): string => join(host().workspaces, name, 'engine');

  /** A committed source-mode project with the diffs of its controls, built in `w1` and `w2`. */
  const sourceProject = async (
    gate: Record<string, unknown>,
    script: MachScript = harness(),
    files?: Record<string, string>
  ): Promise<{ root: string }> =>
    made.sourceProject(gate, 2, { script, files: files ?? (await diffs()) });

  /** What a run says of each entry, without what differs from one run to the next. */
  const said = (result: CliResult): unknown[] =>
    entries(result).map(({ id, status, detail, control, baseline, blocked }) => ({
      id,
      status,
      detail,
      control,
      baseline,
      blocked,
    }));

  const recorded = async (project: { root: string }): Promise<unknown[]> =>
    (
      JSON.parse(
        await readFile(join(project.root, '.fireforge', 'gate', 'controls.json'), 'utf8')
      ) as { runs: Record<string, unknown>[] }
    ).runs.map(({ id, source, outcome, red, unexpected, expect: expected, baseline }) => ({
      id,
      source,
      outcome,
      red,
      unexpected,
      expected,
      baseline,
    }));

  /** Each workspace's engine holds its original bytes and no change waiting to be undone. */
  async function expectRestored(names: readonly string[]): Promise<void> {
    for (const name of names) {
      const engine = engineOf(name);
      expect(await readFile(join(engine, SYNTHETIC_FIREFOX_PATHS.browserScript), 'utf8')).toBe(
        BASELINE
      );
      expect(await readFile(join(engine, SCRIPT), 'utf8')).toBe(JSON.stringify(harness()));
      expect(await readdir(join(host().workspaces, name, 'journals')).catch(() => [])).toEqual([]);
    }
    for (const workspace of await listWorkspaces(host())) expect(workspace.holders).toEqual([]);
  }

  it('takes the chunk of a lane that ran in another workspace as the baseline of the control for its file', async () => {
    const go = join(dir(), 'go');
    // The first chunk holds its workspace until the second one is at work in the other.
    const script = (reds: Readonly<Record<string, string>> = {}): MachScript => ({
      byArg: { [A]: { ...harnessScript([A]), waitFor: go }, [B]: harnessScript([B], reds) },
    });
    const mutation = await scratchMutation(
      join(dir(), 'scratch'),
      script(),
      script({ [B]: 'two holds' }),
      'two'
    );
    const project = await sourceProject(
      {
        browsers: 1,
        laneWorkers: 2,
        lanes: [{ id: 'both', files: [FORK], browsers: 2 }],
        controls: [TWO],
      },
      script(),
      { 'tools/two.diff': mutation }
    );
    const gate = cli(project, 'gate', '--deep', '--json');
    try {
      await waitUntil(
        async () => (await tests(engineOf('w2'))).includes(B),
        'the chunk in the other workspace'
      );
    } finally {
      await writeFile(go, '');
    }
    const ran = await gate;
    expect(ran.exitCode, `${ran.stdout}\n${ran.stderr}`).toBe(ExitCode.SUCCESS);
    const greens = JSON.parse(
      await readFile(
        join(
          project.root,
          '.fireforge',
          'gate',
          String(json(ran)['commit']),
          'lane-both',
          'green.json'
        ),
        'utf8'
      )
    ) as { engineDir: string; build: string; dispatches: { paths: string[] }[] }[];
    expect(greens).toMatchObject([
      { engineDir: engineOf('w1'), dispatches: [{ paths: [A] }] },
      { engineDir: engineOf('w2'), dispatches: [{ paths: [B] }] },
    ]);
    // Each names the build of its own workspace.
    expect(greens[0]?.build).not.toBe(greens[1]?.build);
    expect(entry(ran, 'control:two')).toMatchObject({ control: 'caught', baseline: 'lane:both' });
    expect((await tests(engineOf('w1'))).filter((file) => file === B)).toEqual([B]);
  }, 300_000);

  it('gives the records and the verdict of a run in turn, restores every engine and prints each control whole', async () => {
    const project = await sourceProject({ controls: [ONE, TWO, THREE, FOUR] });
    const calls = async (): Promise<number[]> =>
      Promise.all(['w1', 'w2'].map(async (name) => (await tests(engineOf(name))).length));
    const before = await calls();

    const together = await cli(project, 'gate', '--lane', 'control:*', '--json');
    expect(together.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(together.stderr).toMatch(
      /Gate: (?:4 controls run in 2 workspaces at once \("w1", "w2"\)|workspace "w2" joined the controls\.)/
    );
    expect(json(together)).toMatchObject({ outcome: 'feedback', pass: false });
    // The summary is in the order declared, whichever control ended first.
    expect(entries(together).map((each) => each.id)).toEqual([
      'build',
      'control:one',
      'control:two',
      'control:three',
      'control:four',
    ]);
    expect(entry(together, 'control:three')).toMatchObject({
      status: 'fail',
      control: 'wrong-red',
      detail: 'wrong-red: expected "elsewhere"; the run was red at "three holds"',
    });
    // Both workspaces ran tests, and a red control left its engine as a caught one does.
    const after = await calls();
    expect(after[0]).toBeGreaterThan(before[0] ?? 0);
    expect(after[1]).toBeGreaterThan(before[1] ?? 0);
    await expectRestored(['w1', 'w2']);
    // Neither workspace keeps a mutated build: its tests run without a build first.
    for (const name of ['w1', 'w2']) {
      const fresh = await cli(project, 'test', A, '--no-build', '--workspace', name);
      expect(fresh.stderr).not.toContain('error[');
      expect(fresh.exitCode).toBe(ExitCode.SUCCESS);
    }

    // What a control logged stands together: one mutation applied and one restored per block.
    const blocks = together.stderr.split(/^> Gate: (?=control:)/m).slice(1);
    expect(blocks.map((block) => block.split('\n')[0]).sort()).toEqual([
      'control:four',
      'control:one',
      'control:three',
      'control:two',
    ]);
    for (const block of blocks) {
      expect(block.match(/^Applied the control to /gm)).toHaveLength(1);
      expect(block.match(/^Restored the engine\.$/gm)).toHaveLength(1);
      // Up to the restore, the block holds the harness output of its own test file and of no other.
      const own = block.slice(0, block.indexOf('Restored the engine.'));
      const [mine, other] = /^control:(one|three)$/m.test(own) ? [A, B] : [B, A];
      expect(own).toContain(`TEST_START: ${mine}`);
      expect(own).not.toContain(`TEST_START: ${other}`);
    }
    const parallelRecord = await recorded(project);

    // The same controls in one workspace, in turn, on builds that have no green run recorded.
    for (const name of ['w1', 'w2']) {
      expect((await cli(project, 'build', '--workspace', name)).exitCode).toBe(ExitCode.SUCCESS);
    }
    const config = JSON.parse(await readFile(join(project.root, 'fireforge.json'), 'utf8')) as {
      gate: Record<string, unknown>;
    };
    config.gate['controlWorkers'] = 1;
    await writeFile(join(project.root, 'fireforge.json'), JSON.stringify(config));
    const inTurn = await cli(project, 'gate', '--lane', 'control:*', '--json');
    expect(inTurn.stderr).not.toContain('at once');
    expect(inTurn.exitCode).toBe(together.exitCode);
    expect(said(inTurn)).toEqual(said(together));
    expect(json(inTurn)['pass']).toBe(json(together)['pass']);
    const serialRecord = (await recorded(project)).slice(parallelRecord.length);
    const byId = (runs: unknown[]): unknown[] =>
      [...runs].sort((a, b) => (a as { id: string }).id.localeCompare((b as { id: string }).id));
    expect(byId(serialRecord)).toEqual(byId(parallelRecord));
    await expectRestored(['w1', 'w2']);
  }, 400_000);

  it('verifies a commit with its controls spread over two workspaces, proofs and baselines as in one', async () => {
    const project = await sourceProject({ lanes: [LANE_A, LANE_B], controls: [ONE, TWO] });
    const full = await cli(project, 'gate', '--deep', '--json');
    expect(full.exitCode).toBe(ExitCode.SUCCESS);
    expect(full.stderr).toMatch(
      /Gate: (?:2 controls run in 2 workspaces at once|workspace "w2" joined the controls\.)/
    );
    expect(json(full)).toMatchObject({ outcome: 'verified', basis: 'run' });
    expect(entries(full).map((each) => each.id)).toEqual([
      'check',
      'build',
      'lane:a',
      'lane:b',
      'control:one',
      'control:two',
    ]);
    // Both workspaces share the gate's verified engine tree, so lane:a and lane:b stand as baselines across both.
    expect(entry(full, 'control:one')).toMatchObject({ control: 'caught', baseline: 'lane:a' });
    expect(entry(full, 'control:two')).toMatchObject({ control: 'caught', baseline: 'lane:b' });
    await expectRestored(['w1', 'w2']);

    const status = json(await cli(project, 'gate', 'status', '--json'));
    expect(status).toMatchObject({ relation: 'verified', controls: [], result: { pass: true } });
    const commit = String(json(full)['commit']);
    const result = JSON.parse(
      await readFile(join(project.root, '.fireforge', 'gate', commit, 'result.json'), 'utf8')
    ) as { entries: { id: string }[] };
    expect(result.entries.map((each) => each.id)).toEqual(entries(full).map((each) => each.id));
    expect(await exists(join(project.root, '.fireforge', 'gate', commit, 'progress.json'))).toBe(
      false
    );

    // Both proofs stand for the next commit, whichever workspace made them.
    await writeTree(project.root, { 'tools/other.mjs': 'export {};\n' });
    await commitAll(project.root, 'something else');
    const next = await cli(project, 'gate', '--deep');
    expect(next.exitCode).toBe(ExitCode.SUCCESS);
    expect(verdict(next)).toMatch(/ carried=2( |$)/);
  }, 400_000);

  it('runs the controls in turn, without waiting, when no second built workspace is free', async () => {
    const project = await sourceProject({ controls: [ONE, TWO] });
    // One workspace of the pool is not built, the other is leased by another command.
    expect((await cli(project, 'workspace', 'add', 'w3')).exitCode).toBe(ExitCode.SUCCESS);
    const [own, other] = (await listWorkspaces(host()))
      .filter((workspace) => workspace.built)
      .sort((a, b) => ((a.lessee?.at ?? '') < (b.lessee?.at ?? '') ? -1 : 1))
      .map((workspace) => workspace.name);
    const lease = await acquireLock(join(host().locks, `workspace-${other ?? ''}`), {
      info: { command: 'build' },
    });
    const idle = (await tests(engineOf(other ?? ''))).length;
    let ran: CliResult;
    try {
      ran = await cli(project, 'gate', '--lane', 'control:*', '--json');
    } finally {
      await lease.release();
    }
    expect(ran.exitCode).toBe(ExitCode.SUCCESS);
    expect(ran.stderr).not.toContain('at once');
    expect(ran.stderr).not.toContain('Waiting for');
    expect(entry(ran, 'control:one')).toMatchObject({ control: 'caught' });
    expect(entry(ran, 'control:two')).toMatchObject({ control: 'caught' });
    expect((await tests(engineOf(other ?? ''))).length).toBe(idle);
    expect(await tests(engineOf('w3'))).toEqual([]);
    await expectRestored([own ?? '']);
  }, 400_000);

  it('builds a workspace a UI build brings up to the tree, and leaves out one that would take a full build', async () => {
    const project = await sourceProject({ controls: [ONE, TWO] });
    const builds = async (name: string): Promise<string[][]> =>
      (await readMachLog(engineOf(name)))
        .filter((call) => call.args[0] === 'build')
        .map((call) => call.args);

    // A front-end file the second workspace's build has not seen.
    await writeTree(project.root, { 'src/browser/base/content/extra.js': 'export {};\n' });
    await commitAll(project.root, 'a front-end file');
    const before = (await builds('w2')).length;
    const ui = await cli(project, 'gate', '--lane', 'control:*', '--json');
    expect(ui.exitCode).toBe(ExitCode.SUCCESS);
    expect(ui.stderr).toContain('Gate: workspace "w2" gets a UI build before it runs controls.');
    expect(ui.stderr).toMatch(
      /Gate: (?:2 controls run in 2 workspaces at once|workspace "w2" joined the controls\.)/
    );
    expect((await builds('w2'))[before]).toEqual(['build', 'faster']);

    // A compiled source: the gate's own workspace gets its full build, a second one is not worth it.
    await writeTree(project.root, {
      'src/toolkit/components/example/native.cpp': 'int native() { return 1; }\n',
    });
    await commitAll(project.root, 'a compiled source');
    const cold = (await tests(engineOf('w2'))).length;
    const full = await cli(project, 'gate', '--lane', 'control:*', '--json');
    expect(full.exitCode).toBe(ExitCode.SUCCESS);
    expect(full.stderr).toMatch(
      /^Gate: workspace "w2" runs no controls of this gate: its build would compile sources first \(.*\)\.$/m
    );
    expect(full.stderr).not.toContain('at once');
    expect(entry(full, 'control:two')).toMatchObject({ control: 'caught' });
    expect((await tests(engineOf('w2'))).length).toBe(cold);
    expect((await builds('w2')).filter((args) => args.length === 1)).toHaveLength(1);
    for (const workspace of await listWorkspaces(host())) expect(workspace.holders).toEqual([]);
  }, 400_000);

  /** A commit on top of the checked-out one, with the checkout left on the first. */
  async function otherCommit(project: { root: string }): Promise<string> {
    const first = await git(project.root, ['rev-parse', 'HEAD']);
    await writeTree(project.root, { 'tools/other.mjs': 'export {};\n' });
    const other = await commitAll(project.root, 'something else');
    await git(project.root, ['checkout', '-q', '--detach', first.trim()]);
    return other;
  }

  it('runs nothing in a workspace that was prepared while the checkout was on another commit', async () => {
    const project = await sourceProject({ lanes: [LANE_A], controls: [ONE, TWO] });
    const other = await otherCommit(project);
    const idle = await Promise.all(['w1', 'w2'].map(async (name) => tests(engineOf(name))));
    // Every workspace is leased, so the gate waits for one; the checkout is switched meanwhile.
    const leases = await Promise.all(
      ['w1', 'w2'].map((name) =>
        acquireLock(join(host().locks, `workspace-${name}`), { info: { command: 'build' } })
      )
    );
    const started = cli(project, 'gate', '--json');
    let ran: CliResult;
    try {
      await waitUntil(
        async () => (await readPoolWaiters(host())).some((waiter) => waiter.command === 'gate'),
        'the gate to wait for a workspace'
      );
      await git(project.root, ['checkout', '-q', '--detach', other]);
    } finally {
      for (const lease of leases) await lease.release();
      ran = await started;
    }
    expect(ran.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(ran.stderr).toContain('gate-tree-moved');
    // Not even the lane ran: the workspace was brought to a commit the gate does not judge.
    expect(await Promise.all(['w1', 'w2'].map(async (name) => tests(engineOf(name))))).toEqual(
      idle
    );
  }, 400_000);

  it('records a feedback control against no commit when its workspace was prepared from another', async () => {
    const project = await sourceProject({ controls: [ONE] });
    const first = (await git(project.root, ['rev-parse', 'HEAD'])).trim();
    const other = await otherCommit(project);
    const ran = async (): Promise<number> =>
      (
        await Promise.all(['w1', 'w2'].map(async (name) => (await tests(engineOf(name))).length))
      ).reduce((a, b) => a + b, 0);
    const idle = await ran();
    const leases = await Promise.all(
      ['w1', 'w2'].map((name) =>
        acquireLock(join(host().locks, `workspace-${name}`), { info: { command: 'build' } })
      )
    );
    const started = cli(project, 'gate', '--lane', 'control:one', '--json');
    let done: CliResult;
    try {
      await waitUntil(
        async () => (await readPoolWaiters(host())).some((waiter) => waiter.command === 'gate'),
        'the feedback run to wait for a workspace'
      );
      // Prepared from the other commit, and back on the first once the tests run.
      await git(project.root, ['checkout', '-q', '--detach', other]);
      for (const lease of leases) await lease.release();
      await waitUntil(async () => (await ran()) > idle, 'the control to start its tests');
      await git(project.root, ['checkout', '-q', '--detach', first]);
    } finally {
      for (const lease of leases) await lease.release();
      done = await started;
    }
    expect(done.exitCode).toBe(ExitCode.SUCCESS);
    const runs = JSON.parse(
      await readFile(join(project.root, '.fireforge', 'gate', 'controls.json'), 'utf8')
    ) as { runs: { against: { commit?: string } }[] };
    expect(runs.runs.at(-1)?.against.commit).toBeUndefined();
  }, 400_000);

  it('starts no control of the gate in any workspace once a lane moved the checkout', async () => {
    const lane = {
      ...LANE_A,
      validate: { command: ['node', 'tools/move.mjs', '.git/move-to'] },
    };
    const project = await sourceProject({ lanes: [lane], controls: [ONE, TWO] });
    await writeTree(project.root, {
      'tools/move.mjs':
        'import { readFileSync } from "node:fs";\nimport { execFileSync } from "node:child_process";\n' +
        'execFileSync("git", ["checkout", "-q", "--detach", readFileSync(process.argv[2], "utf8").trim()]);\n',
    });
    await commitAll(project.root, 'a lane that moves the checkout');
    const other = await otherCommit(project);
    await writeFile(join(project.root, '.git', 'move-to'), other);
    const spare = (await tests(engineOf('w2'))).length;

    const ran = await cli(project, 'gate', '--deep', '--json');
    // The checkout is found moved as the lane ends, and the gate's result is void from there on.
    expect(ran.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(ran.stderr).toContain(
      'Gate: the controls are not started: the checkout left the commit'
    );
    expect(ran.stderr).not.toContain('Gate: control:');
    expect((await tests(engineOf('w2'))).length).toBe(spare);
  }, 400_000);

  it('puts back what a killed gate left applied in a workspace before that workspace runs controls again', async () => {
    const project = await sourceProject({ controls: [ONE, TWO] });
    // The state a kill leaves in a worker's workspace: the mutation applied, its journal on disk.
    await leaveMutation(
      { stateDir: join(host().workspaces, 'w2'), engineDir: engineOf('w2') },
      SYNTHETIC_FIREFOX_PATHS.browserScript,
      'export const browserTitle = "left by a killed gate";\n'
    );

    const ran = await cli(project, 'gate', '--lane', 'control:*', '--json');
    expect(ran.exitCode).toBe(ExitCode.SUCCESS);
    expect(ran.stderr).toMatch(
      /Gate: (?:2 controls run in 2 workspaces at once|workspace "w2" joined the controls\.)/
    );
    expect(entry(ran, 'control:one')).toMatchObject({ control: 'caught' });
    expect(entry(ran, 'control:two')).toMatchObject({ control: 'caught' });
    await expectRestored(['w1', 'w2']);
  }, 400_000);
});
