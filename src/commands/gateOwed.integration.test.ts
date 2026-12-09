// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` through the CLI over the stand-in mach, for what a gate leaves out:
 * a lane whose paths the change does not match, and the entries declared
 * deep, with the deep ref, the times kept for it and the grace after which a
 * landing gate runs them itself.
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { packageName } from '../cli/version.js';
import { ExitCode } from '../kernel/errors.js';
import { type HostPaths, hostPaths } from '../project/project.js';
import { cliJson as json, type CliResult, runCli } from '../testing/cli.js';
import {
  makeEngineProject,
  makeSourceProject,
  seedPristine,
  useMachSandbox,
} from '../testing/engine.js';
import { type MachScript, readMachLog } from '../testing/firefox.js';
import { commitAll, git, gitBytes, initRepo } from '../testing/git.js';
import {
  harnessScript,
  TEST_ENGINE_FILES,
  TEST_PATHS,
  writeScriptMutation,
} from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';

const dir = useTempDir();
useMachSandbox();

const { browserA: A, browserB: B } = TEST_PATHS;
const VERIFIED = 'refs/fireforge/verified';
const DEEP = 'refs/fireforge/deep';
const STATE = 'refs/fireforge/deep-state';
const DAY_MS = 24 * 60 * 60 * 1000;

type Project = { root: string; engine: string };

const host = (): HostPaths => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });

const cli = (project: { root: string }, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: host().root } });

const verdict = (result: CliResult): string => result.stdout.trimEnd().split('\n').at(-1) ?? '';

const refAt = async (project: { root: string }, ref: string): Promise<string> =>
  (await git(project.root, ['rev-parse', '--verify', '--quiet', ref]).catch(() => '')).trim();

const harness = (reds: Readonly<Record<string, string>> = {}): MachScript => ({
  byArg: { [A]: harnessScript([A], reds), [B]: harnessScript([B], reds) },
});

/** A committed patch-mode project on the downloaded pin. */
async function patchProject(gate: Record<string, unknown>): Promise<Project> {
  await seedPristine(host(), {
    ...TEST_ENGINE_FILES,
    '.mach-state/script-mochitest.json': JSON.stringify(harness()),
  });
  const project = await makeEngineProject(dir(), {
    config: { test: { mochitestPorts: 'auto' }, gate },
    files: { '.gitignore': 'engine/\n.fireforge/\n' },
  });
  expect((await cli(project, 'download')).exitCode).toBe(ExitCode.SUCCESS);
  await initRepo(project.root);
  return { root: project.root, engine: join(project.root, 'engine') };
}

/** Commits a change to `files` and gives the commit. */
async function commit(project: Project, files: Readonly<Record<string, string>>): Promise<string> {
  await writeTree(project.root, files);
  return commitAll(project.root, Object.keys(files).join(', '));
}

/** Rewrites `fireforge.json` through `edit` and commits it with `files`. */
async function reconfigure(
  project: Project,
  edit: (config: { gate: Record<string, unknown> } & Record<string, unknown>) => void,
  files: Readonly<Record<string, string>> = {}
): Promise<string> {
  const path = join(project.root, 'fireforge.json');
  const config = JSON.parse(await readFile(path, 'utf8')) as {
    gate: Record<string, unknown>;
  } & Record<string, unknown>;
  edit(config);
  return commit(project, { 'fireforge.json': JSON.stringify(config), ...files });
}

const tests = async (engine: string): Promise<string[]> =>
  (await readMachLog(engine)).flatMap((call) =>
    (call.args[0] === 'mochitest' ? [A, B] : []).filter((file) => call.args.includes(file))
  );

/** The tests a command ran, by the calls the stand-in logged while it did. */
async function ranBy(
  project: Project,
  run: () => Promise<CliResult>
): Promise<[CliResult, string[]]> {
  const before = (await tests(project.engine)).length;
  const result = await run();
  return [result, (await tests(project.engine)).slice(before)];
}

type Left = { id: string; state: string; why: string };
const notRun = (result: CliResult): Left[] => json(result)['notRun'] as Left[];
const ids = (result: CliResult): string[] =>
  (json(result)['entries'] as { id: string }[]).map((entry) => entry.id);

describe('fireforge gate and the paths of a lane', () => {
  const LANES = [
    { id: 'a', files: [A], paths: ['tools/a/**', '*.css'] },
    { id: 'b', files: [B] },
  ];

  it('runs a lane with paths only when a changed path matches, and lists it as not-owed otherwise', async () => {
    const project = await patchProject({ lanes: LANES });
    // Nothing is verified yet: there is nothing to compare with, so everything is owed.
    const fresh = json(await cli(project, 'gate', 'status', '--json'));
    expect(fresh['lanes']).toMatchObject([
      { id: 'lane:a', state: 'owed', why: 'no commit is verified yet' },
      { id: 'lane:b', state: 'owed', why: 'it declares no paths' },
    ]);
    const [first, firstRan] = await ranBy(project, () => cli(project, 'gate', '--json'));
    expect(json(first)).toMatchObject({ outcome: 'verified', notRun: [] });
    expect(firstRan).toEqual([A, B]);
    expect(json(await cli(project, 'gate', 'status', '--json'))['lanes']).toMatchObject([
      {
        id: 'lane:a',
        state: 'not-owed',
        why: expect.stringContaining('verified commit') as string,
      },
      { id: 'lane:b', state: 'not-owed' },
    ]);

    const elsewhere = await commit(project, { 'tools/other.mjs': 'export {};\n' });
    const status = await cli(project, 'gate', 'status', '--json');
    expect(json(status)['lanes']).toMatchObject([
      { id: 'lane:a', state: 'not-owed' },
      { id: 'lane:b', state: 'owed' },
    ]);
    const human = await cli(project, 'gate', 'status');
    expect(human.stdout).toContain('A gate of HEAD runs 1 of 2 lane(s): lane:b.');
    expect(human.stdout).toMatch(/^not-owed {2}lane:a: no path changed since the verified commit/m);

    const [left, leftRan] = await ranBy(project, () => cli(project, 'gate', '--json'));
    expect(left.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(left)).toMatchObject({ outcome: 'verified', basis: 'run' });
    expect(ids(left)).toEqual(['check', 'build', 'lane:b']);
    expect(notRun(left)).toMatchObject([{ id: 'lane:a', state: 'not-owed' }]);
    expect(notRun(left)[0]?.why).toContain('matches its paths (tools/a/**, *.css)');
    expect(leftRan).toEqual([B]);
    expect(left.stderr).toContain('"fireforge gate --all-lanes" runs every one');
    expect(await refAt(project, VERIFIED)).toBe(elsewhere);
    const recorded = JSON.parse(
      await readFile(join(project.root, '.fireforge', 'gate', elsewhere, 'result.json'), 'utf8')
    ) as { pass: boolean; notRun: Left[] };
    expect(recorded).toMatchObject({ pass: true, notRun: [{ id: 'lane:a', state: 'not-owed' }] });

    // A path the lane names, by directory glob and by file name at any depth.
    for (const path of ['tools/a/deep/file.mjs', 'styles/theme/main.css']) {
      await commit(project, { [path]: 'changed\n' });
      const [owed, owedRan] = await ranBy(project, () => cli(project, 'gate'));
      expect(owed.stdout).toMatch(/^lane:a +pass/m);
      expect(owed.stdout).not.toContain('not-owed');
      expect(verdict(owed)).not.toContain('not-owed=');
      expect(owedRan).toEqual([A, B]);
    }

    await commit(project, { 'tools/third.mjs': 'export {};\n' });
    const text = await cli(project, 'gate');
    expect(text.stdout).toMatch(/^lane:a +not-owed +no path changed since the verified commit/m);
    expect(verdict(text)).toMatch(
      /^FIREFORGE-VERDICT: PASS result=verified commit=\w+ not-owed=lane:a$/
    );
  }, 240_000);

  it('runs every lane when asked, when fireforge.json or the pinned FireForge changed, and after a rewrite', async () => {
    const project = await patchProject({ lanes: LANES, documents: ['docs/**'] });
    const start = await commit(project, {
      'package.json': JSON.stringify({ devDependencies: { [await packageName()]: '1.0.0' } }),
    });
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);

    await commit(project, { 'tools/one.mjs': 'export {};\n' });
    const [asked, askedRan] = await ranBy(project, () =>
      cli(project, 'gate', '--all-lanes', '--json')
    );
    expect(notRun(asked)).toEqual([]);
    expect(askedRan).toEqual([A, B]);

    // --all-lanes takes the full run also for a commit that would need the check alone.
    await commit(project, { 'docs/notes.txt': 'words\n' });
    const [documents, documentsRan] = await ranBy(project, () =>
      cli(project, 'gate', '--all-lanes', '--json')
    );
    expect(json(documents)).toMatchObject({ basis: 'run', outcome: 'verified' });
    expect(documentsRan).toEqual([A, B]);

    // A change to the gate's own declaration reaches every lane.
    await reconfigure(
      project,
      (config) => {
        config.gate['documents'] = ['docs/**', '*.md'];
      },
      { 'tools/two.mjs': 'export {};\n' }
    );
    const status = json(await cli(project, 'gate', 'status', '--json'));
    expect(status['lanes']).toMatchObject([
      {
        id: 'lane:a',
        state: 'owed',
        why: 'fireforge.json changed outside gate.controls since the verified commit',
      },
      { id: 'lane:b', state: 'owed' },
    ]);
    const [declared, declaredRan] = await ranBy(project, () => cli(project, 'gate', '--json'));
    expect(notRun(declared)).toEqual([]);
    expect(declaredRan).toEqual([A, B]);

    // The FireForge the project pins.
    await commit(project, {
      'package.json': JSON.stringify({ devDependencies: { [await packageName()]: '1.1.0' } }),
    });
    const pinned = json(await cli(project, 'gate', 'status', '--json'));
    expect(pinned['lanes']).toMatchObject([
      {
        id: 'lane:a',
        state: 'owed',
        why: 'the FireForge the project pins changed (package.json) since the verified commit',
      },
      { id: 'lane:b' },
    ]);
    const [tool, toolRan] = await ranBy(project, () => cli(project, 'gate', '--json'));
    expect(notRun(tool)).toEqual([]);
    expect(toolRan).toEqual([A, B]);

    // A verified commit that is no ancestor says nothing about this one.
    await git(project.root, ['checkout', '--quiet', '-b', 'side', start]);
    await commit(project, { 'tools/side.mjs': 'export {};\n' });
    const diverged = json(await cli(project, 'gate', 'status', '--json'));
    expect(diverged['lanes']).toMatchObject([
      { id: 'lane:a', state: 'owed', why: 'the verified commit is not an ancestor of HEAD' },
      { id: 'lane:b' },
    ]);
    const [rewritten, rewrittenRan] = await ranBy(project, () =>
      cli(project, 'gate', '--allow-rewrite', '--json')
    );
    // A product change on a line that does not descend from the verified commit takes the full run,
    // whatever the paths of a lane say.
    expect(json(rewritten)).toMatchObject({ outcome: 'verified', basis: 'run', notRun: [] });
    expect(rewrittenRan).toEqual([A, B]);
  }, 300_000);

  it('keeps a lane out for a control that was only added, runs it for feedback, and asks a recorded pass again', async () => {
    const project = await patchProject({
      lanes: LANES,
      acceptance: [{ id: 'wording', reason: 'A person reads the strings.', paths: ['strings/**'] }],
    });
    await writeTree(project.root, { 'tools/.keep': '' });
    await writeScriptMutation(
      project.engine,
      'mochitest',
      harness({ [B]: 'the guard holds' }),
      join(project.root, 'tools/guard.diff')
    );
    await commitAll(project.root, 'a diff');
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ outcome: 'pending' });
    await cli(project, 'gate', 'accept', 'wording', '--note', 'reads well');
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });

    // fireforge.json differs only inside gate.controls, beside product code: lane a stays out.
    await reconfigure(
      project,
      (config) => {
        config.gate['controls'] = [
          { id: 'guard', diff: 'tools/guard.diff', test: B, assertions: ['the guard holds'] },
        ];
      },
      { 'tools/product.mjs': 'export {};\n', 'strings/en.txt': 'words\n' }
    );
    const [added, addedRan] = await ranBy(project, () => cli(project, 'gate', '--json'));
    expect(json(added)).toMatchObject({ outcome: 'pending', basis: 'run', pending: ['wording'] });
    expect(ids(added)).toEqual(['check', 'build', 'lane:b', 'control:guard']);
    expect(notRun(added)).toMatchObject([{ id: 'lane:a', state: 'not-owed' }]);
    expect(addedRan).not.toContain(A);

    // The recorded pass stands while lane a is still not owed, and no longer under --all-lanes.
    const [stands, standsRan] = await ranBy(project, () => cli(project, 'gate', '--json'));
    expect(json(stands)).toMatchObject({ basis: 'recorded', outcome: 'pending' });
    expect(notRun(stands)).toMatchObject([{ id: 'lane:a', state: 'not-owed' }]);
    expect(standsRan).toEqual([]);
    const [all, allRan] = await ranBy(project, () => cli(project, 'gate', '--all-lanes', '--json'));
    expect(all.stderr).toContain('not every lane ran in it, and --all-lanes asks for every one');
    expect(json(all)).toMatchObject({ basis: 'run', outcome: 'pending', notRun: [] });
    expect(allRan).toContain(A);

    // A feedback run runs what it is asked for, whatever the paths say.
    const [feedback, feedbackRan] = await ranBy(project, () => cli(project, 'gate', '--lane', 'a'));
    expect(feedback.exitCode).toBe(ExitCode.SUCCESS);
    expect(feedbackRan).toEqual([A]);
  }, 300_000);

  it('runs a lane an acceptance the commit owes stands on, whatever its paths say', async () => {
    const project = await patchProject({
      lanes: LANES,
      acceptance: [{ id: 'visual', reason: 'A person looks at lane a.', evidence: ['lane:a'] }],
    });
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ outcome: 'pending' });
    await cli(project, 'gate', 'accept', 'visual', '--note', 'fine');
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });

    await commit(project, { 'tools/other.mjs': 'export {};\n' });
    const status = json(await cli(project, 'gate', 'status', '--json'));
    expect(status['lanes']).toMatchObject([
      { id: 'lane:a', state: 'owed', why: 'acceptance "visual" stands on it' },
      { id: 'lane:b' },
    ]);
    const [owed, owedRan] = await ranBy(project, () => cli(project, 'gate', '--json'));
    expect(json(owed)).toMatchObject({ outcome: 'pending', pending: ['visual'], notRun: [] });
    expect(owedRan).toEqual([A, B]);
    expect((await cli(project, 'gate', 'accept', 'visual', '--note', 'still fine')).exitCode).toBe(
      ExitCode.SUCCESS
    );
  }, 240_000);
});

describe('fireforge gate and the tests of a lane with paths', () => {
  it('owes a lane a change beside its own tests, whatever its paths name', async () => {
    await seedPristine(host(), {
      ...TEST_ENGINE_FILES,
      '.mach-state/script-mochitest.json': JSON.stringify(harness()),
    });
    const project = await makeSourceProject(dir(), {
      config: {
        test: { mochitestPorts: 'auto' },
        gate: {
          lanes: [
            { id: 'a', files: [A], paths: ['tools/a/**'] },
            { id: 'x', files: [`${TEST_PATHS.xpcshellDir}/test_*.js`], paths: ['tools/x/**'] },
          ],
        },
      },
    });
    expect(json(await cli(project, 'gate', '--lane', 'a', '--json'))).toMatchObject({ pass: true });
    await git(project.root, ['update-ref', VERIFIED, 'HEAD']);
    const lanes = async (): Promise<unknown> =>
      json(await cli(project, 'gate', 'status', '--json'))['lanes'];

    // An owned file elsewhere in the engine is nothing either lane names.
    await writeTree(project.root, { 'src/browser/base/content/other.js': 'export {};\n' });
    await commitAll(project.root, 'product code');
    expect(await lanes()).toMatchObject([
      { id: 'lane:a', state: 'not-owed' },
      { id: 'lane:x', state: 'not-owed' },
    ]);

    // A support file beside the tests of lane a, and nothing its paths name.
    await writeTree(project.root, { [`src/${TEST_PATHS.browserSupport}`]: '// changed\n' });
    await commitAll(project.root, 'a head file');
    expect(await lanes()).toMatchObject([
      {
        id: 'lane:a',
        state: 'owed',
        why: `${TEST_PATHS.browserSupport}, in the directory of its tests, changed since the verified commit`,
      },
      { id: 'lane:x', state: 'not-owed' },
    ]);

    // A test a glob of lane x selects.
    await writeTree(project.root, { [`src/${TEST_PATHS.xpcshellY}`]: '// changed\n' });
    await commitAll(project.root, 'a test');
    expect(await lanes()).toMatchObject([
      { id: 'lane:a', state: 'owed' },
      { id: 'lane:x', state: 'owed', why: expect.stringContaining(TEST_PATHS.xpcshellY) as string },
    ]);
  }, 240_000);
});

describe('fireforge gate and the tests of a lane declared with engine/', () => {
  it('derives the directory of its tests as the planner reads the declaration', async () => {
    await seedPristine(host(), {
      ...TEST_ENGINE_FILES,
      '.mach-state/script-mochitest.json': JSON.stringify(harness()),
    });
    const project = await makeSourceProject(dir(), {
      config: {
        test: { mochitestPorts: 'auto' },
        gate: { lanes: [{ id: 'a', files: [`engine/${A}`], paths: ['tools/a/**'] }] },
      },
    });
    expect(json(await cli(project, 'gate', '--lane', 'a', '--json'))).toMatchObject({ pass: true });
    await git(project.root, ['update-ref', VERIFIED, 'HEAD']);
    await writeTree(project.root, { [`src/${TEST_PATHS.browserSupport}`]: '// changed\n' });
    await commitAll(project.root, 'a head file');
    expect(json(await cli(project, 'gate', 'status', '--json'))['lanes']).toMatchObject([
      {
        id: 'lane:a',
        state: 'owed',
        why: `${TEST_PATHS.browserSupport}, in the directory of its tests, changed since the verified commit`,
      },
    ]);
  }, 240_000);
});

describe('fireforge gate and the deep run', () => {
  const SLOW = { id: 'slow', files: [B], deep: true };
  const GUARD = {
    id: 'guard',
    diff: 'tools/guard.diff',
    test: A,
    assertions: ['the guard holds'],
    deep: true,
  };
  const LANE_A = { id: 'a', files: [A] };

  /** A project with a landing lane, a deep lane and a deep control, committed with the control's diff. */
  async function deepProject(gate: Record<string, unknown> = {}): Promise<Project> {
    const project = await patchProject({ lanes: [LANE_A, SLOW], controls: [GUARD], ...gate });
    await writeTree(project.root, { 'tools/.keep': '' });
    await writeScriptMutation(
      project.engine,
      'mochitest',
      harness({ [A]: 'the guard holds' }),
      join(project.root, 'tools/guard.diff')
    );
    await commitAll(project.root, 'a deep control');
    return project;
  }

  type Deep = {
    scheduled: boolean;
    commit: string | null;
    ahead: number | null;
    ageDays: number | null;
    owed: boolean;
    reasons: { reason: string; detail: string }[];
    owedSince: string | null;
    forced: boolean;
  };
  const deepOf = async (project: Project): Promise<Deep> =>
    json(await cli(project, 'gate', 'status', '--json'))['deep'] as Deep;
  const reasons = async (project: Project): Promise<string[]> =>
    (await deepOf(project)).reasons.map((entry) => entry.reason);

  /** Replaces the times kept for the deep run, as time passing would leave them. */
  async function keepState(project: Project, state: Record<string, unknown>): Promise<void> {
    const blob = (
      await gitBytes(
        project.root,
        ['hash-object', '-w', '--stdin'],
        JSON.stringify({ version: 1, ...state })
      )
    )
      .toString('utf8')
      .trim();
    await git(project.root, ['update-ref', STATE, blob]);
  }

  it('leaves deep entries out of a landing gate, runs them with --deep and then moves the deep ref', async () => {
    const project = await deepProject();
    const head = (await git(project.root, ['rev-parse', 'HEAD'])).trim();
    const [landing, landingRan] = await ranBy(project, () => cli(project, 'gate', '--json'));
    expect(landing.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(landing)).toMatchObject({
      outcome: 'verified',
      deep: { ran: false, why: null, commit: null },
    });
    expect(ids(landing)).toEqual(['check', 'build', 'lane:a']);
    expect(notRun(landing)).toMatchObject([
      { id: 'lane:slow', state: 'deep' },
      { id: 'control:guard', state: 'deep' },
    ]);
    expect(landingRan).toEqual([A]);
    expect(landing.stderr).toContain('2 deep entries are left to "fireforge gate --deep".');
    expect(await refAt(project, VERIFIED)).toBe(head);
    expect(await refAt(project, DEEP)).toBe('');

    // Without gate.deep nothing is ever owed, whatever a landing gate left out.
    expect(await deepOf(project)).toMatchObject({
      scheduled: false,
      commit: null,
      ahead: null,
      owed: false,
      reasons: [],
      owedSince: null,
      forced: false,
    });
    const status = await cli(project, 'gate', 'status');
    expect(status.stdout).toContain('No deep run has passed yet.');
    expect(status.stdout).toContain('No gate.deep is declared: a deep run is never owed');
    expect(await refAt(project, STATE)).toBe('');

    // A verified commit still has its deep entries to run; what passed on it is not run again.
    const [deep, deepRan] = await ranBy(project, () => cli(project, 'gate', '--deep', '--json'));
    expect(deep.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(deep)).toMatchObject({
      outcome: 'verified',
      basis: 'run',
      notRun: [],
      deep: { ran: true, why: null, commit: head },
      resume: { reused: ['lane:a'] },
    });
    expect(ids(deep)).toEqual(['check', 'build', 'lane:a', 'lane:slow', 'control:guard']);
    expect(deepRan).toContain(B);
    expect(await refAt(project, DEEP)).toBe(head);
    expect(await deepOf(project)).toMatchObject({ commit: head, ahead: 0, owed: false });

    const again = await cli(project, 'gate', '--deep', '--json');
    expect(json(again)).toMatchObject({ basis: 'already-verified', deep: { commit: head } });

    // The next landing gate leaves them out again, and the deep ref stays behind.
    const next = await commit(project, { 'tools/other.mjs': 'export {};\n' });
    const text = await cli(project, 'gate');
    expect(text.stdout).toMatch(/^lane:slow +deep +a landing gate leaves it to/m);
    expect(verdict(text)).toBe(
      `FIREFORGE-VERDICT: PASS result=verified commit=${next} deep-left=2`
    );
    expect(await refAt(project, DEEP)).toBe(head);
    expect(await deepOf(project)).toMatchObject({ commit: head, ahead: 1, owed: false });
    expect((await cli(project, 'gate', 'status')).stdout).toMatch(
      new RegExp(
        `HEAD is 1 commit\\(s\\) ahead of ${DEEP} \\(${head.slice(0, 12)}, [0-9.]+ day\\(s\\) ago\\)\\.`
      )
    );

    // The deep run of the new commit carries the control: its inputs did not change.
    const second = await cli(project, 'gate', '--deep');
    expect(second.stdout).toContain('This was a deep run');
    expect(second.stdout).toContain(`${DEEP} is now at ${next.slice(0, 12)}.`);
    expect(verdict(second)).toMatch(/ reused=lane:a carried=1 deep=ran$/);
    expect(await refAt(project, DEEP)).toBe(next);
  }, 300_000);

  it('keeps the deep ref where it was when a deep entry is red, and refuses to move it off its line', async () => {
    const project = await deepProject();
    const start = (await git(project.root, ['rev-parse', 'HEAD'])).trim();
    const first = await commit(project, { 'tools/main.mjs': 'export {};\n' });
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await refAt(project, DEEP)).toBe(first);

    // A deep control that no longer catches its mutation fails the deep run, and only that.
    await writeScriptMutation(
      project.engine,
      'mochitest',
      harness(),
      join(project.root, 'tools/guard.diff')
    );
    const missed = await commitAll(project.root, 'a control that misses');
    const landing = await cli(project, 'gate', '--json');
    expect(json(landing)).toMatchObject({ outcome: 'verified' });
    expect(await refAt(project, VERIFIED)).toBe(missed);
    const red = await cli(project, 'gate', '--deep');
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(red.stdout).toMatch(/^control:guard +fail .*missed/m);
    expect(red.stdout).toContain('This was a deep run');
    expect(await refAt(project, DEEP)).toBe(first);

    // The verified ref moved to another line of work: the deep ref does not follow unasked.
    await git(project.root, ['checkout', '--quiet', '-b', 'side', start]);
    const side = await commit(project, { 'tools/side.mjs': 'export {};\n' });
    expect((await cli(project, 'gate', '--allow-rewrite')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await refAt(project, VERIFIED)).toBe(side);
    const refused = await cli(project, 'gate', '--deep');
    expect(refused.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(refused.stderr).toContain('error[gate-deep-not-fast-forward]');
    expect(refused.stderr).toContain('--allow-rewrite');
    expect(await refAt(project, DEEP)).toBe(first);
    expect((await cli(project, 'gate', '--deep', '--allow-rewrite')).exitCode).toBe(
      ExitCode.SUCCESS
    );
    expect(await refAt(project, DEEP)).toBe(side);
  }, 300_000);

  it('finds a deep run owed by each thing gate.deep declares, and keeps since when', async () => {
    const project = await deepProject({ deep: { paths: ['tools/deep/**'], commits: 2, days: 30 } });
    const first = await commit(project, {
      'package.json': JSON.stringify({ devDependencies: { [await packageName()]: '1.0.0' } }),
    });

    // With gate.deep declared, a repository whose deep entries never ran owes a deep run.
    const never = await deepOf(project);
    expect(never).toMatchObject({ scheduled: true, commit: null, owed: true, forced: false });
    expect(never.reasons).toEqual([{ reason: 'never-run', detail: 'no deep run has passed yet' }]);
    expect(Date.parse(never.owedSince ?? '')).toBeGreaterThan(Date.now() - 60_000);
    expect((await deepOf(project)).owedSince).toBe(never.owedSince);
    const human = await cli(project, 'gate', 'status');
    expect(human.stdout).toContain(`A deep run is owed since ${never.owedSince ?? ''}:`);
    expect(human.stdout).toContain('  never-run: no deep run has passed yet');
    expect(human.stdout).toContain('Run it with: fireforge gate --deep');

    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await deepOf(project)).toMatchObject({
      commit: first,
      ahead: 0,
      owed: false,
      reasons: [],
      owedSince: null,
    });

    // A path gate.deep names.
    await commit(project, { 'tools/other.mjs': 'export {};\n' });
    expect(await reasons(project)).toEqual([]);
    await commit(project, { 'tools/deep/budget.json': '{}\n' });
    const paths = await deepOf(project);
    expect(paths).toMatchObject({ owed: true, ahead: 2 });
    expect(paths.reasons).toEqual([
      { reason: 'paths', detail: 'tools/deep/budget.json changed since the last deep pass' },
    ]);
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await reasons(project)).toEqual([]);

    // More commits than allowed.
    for (const name of ['one', 'two'])
      await commit(project, { [`tools/${name}.mjs`]: 'export {};\n' });
    expect(await reasons(project)).toEqual([]);
    await commit(project, { 'tools/three.mjs': 'export {};\n' });
    expect((await deepOf(project)).reasons).toEqual([
      {
        reason: 'commits',
        detail: 'HEAD is 3 commit(s) ahead of the last deep pass, more than 2',
      },
    ]);
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    const passed = (await git(project.root, ['rev-parse', 'HEAD'])).trim();
    expect(await reasons(project)).toEqual([]);

    // A pass older than allowed.
    await keepState(project, {
      passed: { commit: passed, at: new Date(Date.now() - 40 * DAY_MS).toISOString() },
    });
    const old = await deepOf(project);
    expect(old.reasons.map((entry) => entry.reason)).toEqual(['days']);
    expect(old.ageDays).toBeGreaterThan(39);
    await keepState(project, { passed: { commit: passed, at: new Date().toISOString() } });
    expect(await reasons(project)).toEqual([]);

    // The FireForge the project pins, and the pinned Firefox.
    await commit(project, {
      'package.json': JSON.stringify({ devDependencies: { [await packageName()]: '1.1.0' } }),
    });
    expect(await reasons(project)).toEqual(['fireforge']);
    await reconfigure(project, (config) => {
      config['firefox'] = { ...(config['firefox'] as object), version: '999.0esr' };
    });
    expect(await reasons(project)).toEqual(['pin', 'fireforge']);
  }, 400_000);

  it('runs the deep entries in a landing gate once a deep run was owed for the grace, and says why', async () => {
    const project = await deepProject({ deep: { commits: 0, grace: 2 } });
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    const passed = (await git(project.root, ['rev-parse', 'HEAD'])).trim();

    // Owed from the first commit on, and within the grace a landing gate still leaves the entries out.
    const second = await commit(project, { 'tools/one.mjs': 'export {};\n' });
    const [within, withinRan] = await ranBy(project, () => cli(project, 'gate', '--json'));
    expect(json(within)).toMatchObject({
      outcome: 'verified',
      deep: { ran: false, commit: passed },
    });
    expect(withinRan).toEqual([A]);
    const owed = await deepOf(project);
    expect(owed).toMatchObject({ owed: true, forced: false, commit: passed });
    expect(owed.owedSince).not.toBeNull();

    // Three days later.
    await keepState(project, {
      passed: { commit: passed, at: new Date(Date.now() - 4 * DAY_MS).toISOString() },
      owed: { since: new Date(Date.now() - 3 * DAY_MS).toISOString(), deep: passed },
    });
    expect(await deepOf(project)).toMatchObject({ owed: true, forced: true });
    expect((await cli(project, 'gate', 'status')).stdout).toContain(
      'The next "fireforge gate" runs the deep entries itself: gate.deep.grace has passed.'
    );
    // A commit that is already verified has no gate left to run them in.
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ basis: 'already-verified' });
    expect(second).toBe(await refAt(project, VERIFIED));

    const third = await commit(project, { 'tools/two.mjs': 'export {};\n' });
    const [forced, forcedRan] = await ranBy(project, () => cli(project, 'gate', '--json'));
    expect(forced.exitCode).toBe(ExitCode.SUCCESS);
    expect(forced.stderr).toContain(
      'This gate runs the deep entries too: a deep run has been owed since'
    );
    expect(json(forced)).toMatchObject({
      outcome: 'verified',
      notRun: [],
      deep: { ran: true, commit: third },
    });
    expect((json(forced)['deep'] as { why: string }).why).toContain('gate.deep.grace');
    expect(ids(forced)).toContain('lane:slow');
    expect(forcedRan).toContain(B);
    expect(await refAt(project, DEEP)).toBe(third);
    expect(await deepOf(project)).toMatchObject({ owed: false, owedSince: null, forced: false });

    // The record of a time that was owed against an earlier pass counts for nothing.
    await commit(project, { 'tools/three.mjs': 'export {};\n' });
    await keepState(project, {
      owed: { since: new Date(Date.now() - 30 * DAY_MS).toISOString(), deep: passed },
    });
    expect(await deepOf(project)).toMatchObject({ owed: true, forced: false });
  }, 400_000);

  /** A project whose deep run passed on its first commit and has been owed for longer than the grace. */
  async function overdueProject(
    gate: Record<string, unknown> = {},
    files: Readonly<Record<string, string>> = {}
  ): Promise<{ project: Project; passed: string; since: string }> {
    const project = await patchProject({
      lanes: [LANE_A, SLOW],
      deep: { commits: 0, grace: 2 },
      ...gate,
    });
    await commit(project, { 'tools/.keep': '', ...files });
    const first = await cli(project, 'gate', '--deep', '--json');
    for (const id of json(first)['pending'] as string[]) {
      await cli(project, 'gate', 'accept', id, '--note', 'seen');
    }
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    const passed = await refAt(project, DEEP);
    const since = new Date(Date.now() - 3 * DAY_MS).toISOString();
    await commit(project, { 'tools/one.mjs': 'export {};\n' });
    await keepState(project, {
      passed: { commit: passed, at: new Date(Date.now() - 4 * DAY_MS).toISOString() },
      owed: { since, deep: passed },
    });
    return { project, passed, since };
  }

  /** An overdue project whose deep lane is red while the file `flag`, outside the repository, exists. */
  async function flaggedProject(): Promise<
    Awaited<ReturnType<typeof overdueProject>> & { flag: string }
  > {
    const flag = join(dir(), 'deep-lane-is-red');
    const made = await overdueProject(
      { lanes: [LANE_A, { ...SLOW, validate: { command: ['node', 'tools/judge.mjs'] } }] },
      {
        'tools/judge.mjs': `import { existsSync } from 'node:fs';\nprocess.exit(existsSync(${JSON.stringify(flag)}) ? 1 : 0);\n`,
      }
    );
    return { ...made, flag };
  }

  it('takes the landing passes of a gate that verified with a red deep entry in the deep run of the commit', async () => {
    const { project, passed, flag } = await flaggedProject();
    const head = (await git(project.root, ['rev-parse', 'HEAD'])).trim();
    await writeFile(flag, '');
    expect(verdict(await cli(project, 'gate'))).toBe(
      `FIREFORGE-VERDICT: PASS result=verified commit=${head} deep=failed deep-red=lane:slow`
    );
    expect(await refAt(project, DEEP)).toBe(passed);

    // The deep lane is fixed outside the commit: its deep run runs that lane and nothing else.
    await rm(flag);
    const [deep, deepRan] = await ranBy(project, () => cli(project, 'gate', '--deep', '--json'));
    expect(deep.exitCode).toBe(ExitCode.SUCCESS);
    expect(deep.stderr).toContain('which passed on its landing entries: 1 entry that passed in it');
    expect(json(deep)).toMatchObject({
      outcome: 'verified',
      basis: 'run',
      resume: { reused: ['lane:a'] },
      deep: { ran: true, red: [], commit: head },
    });
    expect(deepRan).toEqual([B]);
    expect(await refAt(project, DEEP)).toBe(head);
    expect(await deepOf(project)).toMatchObject({ owed: false, owedSince: null });
  }, 300_000);

  it('verifies a commit on its landing entries when a deep entry is red in a gate that runs them for the grace', async () => {
    const { project, passed, since, flag } = await flaggedProject();
    const first = (await git(project.root, ['rev-parse', 'HEAD'])).trim();
    const owedBefore = await deepOf(project);
    expect(owedBefore).toMatchObject({ owed: true, owedSince: since, forced: true });
    await writeFile(flag, '');

    const [forced, forcedRan] = await ranBy(project, () => cli(project, 'gate'));
    expect(forced.exitCode).toBe(ExitCode.SUCCESS);
    expect(forcedRan).toEqual([A, B]);
    expect(forced.stdout).toMatch(/^lane:slow +fail /m);
    expect(forced.stdout).toContain(
      `${first.slice(0, 12)} is verified on its landing entries alone, and the deep run is still owed: lane:slow did not pass`
    );
    expect(forced.stdout).toContain(`${DEEP} was not moved.`);
    expect(verdict(forced)).toBe(
      `FIREFORGE-VERDICT: PASS result=verified commit=${first} deep=failed deep-red=lane:slow`
    );
    expect(await refAt(project, VERIFIED)).toBe(first);
    expect(await refAt(project, DEEP)).toBe(passed);

    // The status: verified, and the deep run owed since the same time for the same reason.
    const status = json(await cli(project, 'gate', 'status', '--json'));
    expect(status).toMatchObject({ relation: 'verified', result: { pass: true } });
    expect(status['deep']).toMatchObject({
      commit: passed,
      owed: true,
      owedSince: since,
      forced: true,
      reasons: owedBefore.reasons,
    });
    expect((await cli(project, 'gate', 'status')).stdout).toContain(
      `A deep run is owed since ${since}:`
    );

    // The recorded result is no deep pass: a plain gate has nothing to do, and a deep run of the
    // commit that resumes runs the deep entry that did not pass, and is red on it as any deep run is.
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ basis: 'already-verified' });
    expect(await refAt(project, DEEP)).toBe(passed);
    const [asked, askedRan] = await ranBy(project, () =>
      cli(project, 'gate', '--deep', '--resume', '--json')
    );
    expect(asked.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(asked.stderr).toContain('a deep entry did not pass in it');
    expect(json(asked)).toMatchObject({
      outcome: 'failed',
      resume: { reused: ['lane:a'] },
      deep: { ran: true, red: [], commit: passed },
    });
    expect(askedRan).toEqual([B]);

    // A deep run that was asked for is red on the next commit too, and verifies nothing.
    const second = await commit(project, { 'tools/two.mjs': 'export {};\n' });
    const deep = await cli(project, 'gate', '--deep');
    expect(deep.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(verdict(deep)).toContain('result=failed reason=gate-failed failed=lane:slow');
    expect(await refAt(project, VERIFIED)).toBe(first);

    // The next landing gate runs the deep entries again, and the grace is where it was.
    const [next, nextRan] = await ranBy(project, () => cli(project, 'gate', '--json'));
    expect(next.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(next)).toMatchObject({
      outcome: 'verified',
      pass: true,
      deep: { ran: true, red: ['lane:slow'], accept: [], commit: passed },
    });
    expect(nextRan).toEqual([A, B]);
    expect(await refAt(project, VERIFIED)).toBe(second);
    expect(await deepOf(project)).toMatchObject({ owed: true, owedSince: since, forced: true });

    // Once the deep entries pass, such a gate moves both refs.
    await rm(flag);
    const third = await commit(project, { 'tools/three.mjs': 'export {};\n' });
    const green = await cli(project, 'gate');
    expect(verdict(green)).toBe(`FIREFORGE-VERDICT: PASS result=verified commit=${third} deep=ran`);
    expect(await refAt(project, VERIFIED)).toBe(third);
    expect(await refAt(project, DEEP)).toBe(third);
    expect(await deepOf(project)).toMatchObject({ owed: false, owedSince: null, forced: false });
  }, 400_000);

  it('owes an acceptance that stands on a deep entry to the deep ref alone in a gate that runs them for the grace', async () => {
    const { project, passed } = await overdueProject({
      acceptance: [
        { id: 'budget', reason: 'A person reads the numbers.', evidence: ['lane:slow'] },
        { id: 'look', reason: 'A person looks at the product.' },
      ],
    });
    const head = (await git(project.root, ['rev-parse', 'HEAD'])).trim();

    // The landing acceptance is owed for the verified ref as in any landing gate.
    const pending = await cli(project, 'gate');
    expect(verdict(pending)).toBe(
      `FIREFORGE-VERDICT: PASS result=pending commit=${head} accept=look deep=pending deep-accept=budget`
    );
    expect(await refAt(project, VERIFIED)).toBe(passed);
    await cli(project, 'gate', 'accept', 'look', '--note', 'seen');

    // The recorded pass stands, and the acceptance on the deep lane keeps only the deep ref.
    const [landed, landedRan] = await ranBy(project, () => cli(project, 'gate', '--json'));
    expect(json(landed)).toMatchObject({
      outcome: 'verified',
      basis: 'recorded',
      pending: [],
      deep: { ran: true, red: [], accept: ['budget'], commit: passed },
    });
    expect(landedRan).toEqual([]);
    expect(await refAt(project, VERIFIED)).toBe(head);
    expect(await refAt(project, DEEP)).toBe(passed);

    // Recorded, the deep run of the commit takes the same run and moves the deep ref.
    await cli(project, 'gate', 'accept', 'budget', '--note', 'within budget');
    const [deep, deepRan] = await ranBy(project, () => cli(project, 'gate', '--deep', '--json'));
    expect(json(deep)).toMatchObject({ outcome: 'verified', basis: 'recorded' });
    expect(deepRan).toEqual([]);
    expect(await refAt(project, DEEP)).toBe(head);
  }, 400_000);

  it('judges the paths of a deep lane against the last deep pass, not the verified commit', async () => {
    const project = await patchProject({
      lanes: [LANE_A, { ...SLOW, paths: ['tools/slow/**'] }],
    });
    // No deep run has passed: nothing proved the lane yet, whatever the verified commit is.
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    const [first, firstRan] = await ranBy(project, () => cli(project, 'gate', '--deep', '--json'));
    expect(json(first)).toMatchObject({ outcome: 'verified', notRun: [], deep: { ran: true } });
    expect(firstRan).toEqual([B]);

    // A change the lane names lands through a landing gate, which verifies it without the lane.
    await commit(project, { 'tools/slow/budget.json': '{}\n' });
    expect(notRun(await cli(project, 'gate', '--json'))).toMatchObject([
      { id: 'lane:slow', state: 'deep' },
    ]);
    await commit(project, { 'tools/other.mjs': 'export {};\n' });
    const [owed, owedRan] = await ranBy(project, () => cli(project, 'gate', '--deep', '--json'));
    expect(json(owed)).toMatchObject({ outcome: 'verified', notRun: [] });
    expect(owedRan).toContain(B);

    // Nothing it names changed since that deep pass: the next deep run leaves it out and still moves the ref.
    const next = await commit(project, { 'tools/third.mjs': 'export {};\n' });
    const [left, leftRan] = await ranBy(project, () => cli(project, 'gate', '--deep', '--json'));
    expect(json(left)).toMatchObject({ outcome: 'verified', deep: { ran: true, commit: next } });
    expect(notRun(left)).toMatchObject([{ id: 'lane:slow', state: 'not-owed' }]);
    expect(notRun(left)[0]?.why).toContain('no path changed since the last deep pass');
    expect(leftRan).toEqual([A]);
  }, 300_000);

  it('owes an acceptance that stands on a deep entry only to a deep run', async () => {
    const project = await deepProject({
      acceptance: [
        { id: 'budget', reason: 'A person reads the numbers.', evidence: ['lane:slow'] },
      ],
    });
    const landing = await cli(project, 'gate', '--json');
    expect(json(landing)).toMatchObject({ outcome: 'verified', pending: [] });
    expect(json(landing)['notOwed']).toMatchObject([
      {
        id: 'budget',
        why: expect.stringContaining('lane:slow, which only a deep run runs') as string,
      },
    ]);

    const deep = await cli(project, 'gate', '--deep', '--json');
    expect(json(deep)).toMatchObject({
      outcome: 'pending',
      pending: ['budget'],
      deep: { ran: true },
    });
    expect(await refAt(project, DEEP)).toBe('');
    expect(
      (await cli(project, 'gate', 'accept', 'budget', '--note', 'within budget')).exitCode
    ).toBe(ExitCode.SUCCESS);
    // The recorded deep pass stands, whichever way the gate is asked, and moves both refs.
    const moved = await cli(project, 'gate', '--json');
    expect(json(moved)).toMatchObject({ basis: 'already-verified' });
    const done = await cli(project, 'gate', '--deep', '--json');
    expect(json(done)).toMatchObject({
      outcome: 'verified',
      basis: 'recorded',
      deep: { ran: true },
    });
    expect(await refAt(project, DEEP)).toBe(await refAt(project, VERIFIED));
  }, 300_000);

  it('leaves an acceptance with paths on a deep entry to the deep run of the same commit', async () => {
    const project = await deepProject({
      acceptance: [
        {
          id: 'budget',
          reason: 'A person reads the numbers.',
          evidence: ['lane:slow'],
          paths: ['src/**'],
        },
      ],
    });
    // No deep pass yet: the deep run owes it, whatever changed.
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    expect(json(await cli(project, 'gate', '--deep', '--json'))).toMatchObject({
      outcome: 'pending',
      pending: ['budget'],
    });
    await cli(project, 'gate', 'accept', 'budget', '--note', 'within budget');
    expect(json(await cli(project, 'gate', '--deep', '--json'))).toMatchObject({
      outcome: 'verified',
      deep: { ran: true },
    });
    const passed = await refAt(project, DEEP);

    // The landing gate rightly leaves the acceptance to the deep run, and moves the verified ref.
    const changed = await commit(project, { 'src/ui.ts': 'export {};\n' });
    const landing = await cli(project, 'gate', '--json');
    expect(json(landing)).toMatchObject({ outcome: 'verified', pending: [] });
    expect(await refAt(project, VERIFIED)).toBe(changed);

    // The deep run of the same commit compares with the last deep pass, not the verified commit.
    const deep = await cli(project, 'gate', '--deep', '--json');
    expect(json(deep)).toMatchObject({ outcome: 'pending', pending: ['budget'] });
    expect(await refAt(project, DEEP)).toBe(passed);
    expect(
      (await cli(project, 'gate', 'accept', 'budget', '--note', 'ui.ts looked at')).exitCode
    ).toBe(ExitCode.SUCCESS);
    expect(json(await cli(project, 'gate', '--deep', '--json'))).toMatchObject({
      outcome: 'verified',
      deep: { ran: true, commit: changed },
    });

    // A change the paths do not name is not owed, and the message says since when.
    await commit(project, { 'tools/other.mjs': 'export {};\n' });
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    const quiet = await cli(project, 'gate', '--deep', '--json');
    expect(json(quiet)).toMatchObject({ outcome: 'verified', pending: [] });
    expect(json(quiet)['notOwed']).toMatchObject([
      { id: 'budget', why: expect.stringContaining('since the last deep pass') as string },
    ]);
  }, 400_000);

  it('refuses a recorded deep result that would move the deep ref off its line', async () => {
    const project = await deepProject({
      acceptance: [{ id: 'look', reason: 'A person looks at the numbers.' }],
    });
    const start = (await git(project.root, ['rev-parse', 'HEAD'])).trim();
    const settle = async (...args: string[]): Promise<void> => {
      expect(json(await cli(project, 'gate', ...args, '--json'))).toMatchObject({
        outcome: 'pending',
      });
      await cli(project, 'gate', 'accept', 'look', '--note', 'seen');
      expect(json(await cli(project, 'gate', ...args, '--json'))).toMatchObject({
        outcome: 'verified',
      });
    };
    await commit(project, { 'tools/main.mjs': 'export {};\n' });
    await settle('--deep');
    const first = await refAt(project, DEEP);

    // The verified ref moved to another line of work by a rewrite; the deep ref stayed on the old one.
    await git(project.root, ['checkout', '--quiet', '-b', 'side', start]);
    const side = await commit(project, { 'tools/side.mjs': 'export {};\n' });
    await settle('--allow-rewrite');
    expect(await refAt(project, VERIFIED)).toBe(side);

    // A deep run that ends pending records its result; the deep ref stays.
    const later = await commit(project, { 'tools/later.mjs': 'export {};\n' });
    expect(json(await cli(project, 'gate', '--deep', '--allow-rewrite', '--json'))).toMatchObject({
      outcome: 'pending',
      deep: { ran: true },
    });
    await cli(project, 'gate', 'accept', 'look', '--note', 'seen');
    expect(await refAt(project, DEEP)).toBe(first);

    // A plain gate takes that recorded result, and may not move the deep ref with it.
    const refused = await cli(project, 'gate', '--json');
    expect(refused.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(refused.stderr).toContain('error[gate-deep-not-fast-forward]');
    expect(await refAt(project, VERIFIED)).toBe(side);
    expect(await refAt(project, DEEP)).toBe(first);

    // Allowed, it moves both.
    expect(json(await cli(project, 'gate', '--allow-rewrite', '--json'))).toMatchObject({
      outcome: 'verified',
      basis: 'recorded',
      deep: { ran: true, commit: later },
    });
    expect(await refAt(project, VERIFIED)).toBe(later);
    expect(await refAt(project, DEEP)).toBe(later);
  }, 400_000);

  it('keeps since when a deep run is owed for a pass, and lets only a new pass drop it', async () => {
    const project = await deepProject({ deep: { commits: 0, grace: 2 } });
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    const passed = await refAt(project, DEEP);
    const main = (await git(project.root, ['branch', '--show-current'])).trim();
    const since = new Date(Date.now() - 3 * DAY_MS).toISOString();
    await commit(project, { 'tools/one.mjs': 'export {};\n' });
    await keepState(project, {
      passed: { commit: passed, at: new Date(Date.now() - 4 * DAY_MS).toISOString() },
      owed: { since, deep: passed },
    });

    // A checkout that sits at the last deep pass owes nothing, and leaves the time alone.
    await git(project.root, ['checkout', '--quiet', passed]);
    const quiet = await deepOf(project);
    expect(quiet).toMatchObject({ owed: false, owedSince: null, forced: false });
    await git(project.root, ['checkout', '--quiet', main]);
    expect(await deepOf(project)).toMatchObject({ owed: true, owedSince: since, forced: true });
  }, 300_000);

  it('stops a gate, and says so in gate status, while the record of the deep run cannot be read', async () => {
    const project = await deepProject({ deep: { commits: 0, grace: 2 } });
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    await commit(project, { 'tools/one.mjs': 'export {};\n' });
    const blob = (await gitBytes(project.root, ['hash-object', '-w', '--stdin'], 'not a record'))
      .toString('utf8')
      .trim();
    await git(project.root, ['update-ref', STATE, blob]);
    const verifiedBefore = await refAt(project, VERIFIED);

    const [stopped, ran] = await ranBy(project, () => cli(project, 'gate', '--json'));
    expect(stopped.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(stopped.stderr).toContain('error[gate-deep-state-unreadable]');
    expect(ran).toEqual([]);
    expect(await refAt(project, VERIFIED)).toBe(verifiedBefore);
    expect(await refAt(project, STATE)).toBe(blob);

    const status = await cli(project, 'gate', 'status', '--json');
    expect((json(status)['deep'] as { error: string }).error).toContain(
      'The record of the deep run'
    );
    expect(await refAt(project, STATE)).toBe(blob);
  }, 300_000);

  it('writes the time a deep run became owed once, and not from a checkout off the pass', async () => {
    const project = await deepProject({ deep: { commits: 0, grace: 2 } });
    const start = (await git(project.root, ['rev-parse', 'HEAD'])).trim();
    await commit(project, { 'tools/main.mjs': 'export {};\n' });
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    const main = (await git(project.root, ['branch', '--show-current'])).trim();
    const stateBefore = await refAt(project, STATE);

    // A commit the last deep pass is not an ancestor of owes a run for itself and records nothing.
    await git(project.root, ['checkout', '--quiet', '-b', 'side', start]);
    await commit(project, { 'tools/side.mjs': 'export {};\n' });
    const side = await deepOf(project);
    expect(side).toMatchObject({ owed: true, ahead: null });
    expect(side.reasons.map((entry) => entry.reason)).toEqual(['diverged']);
    expect(await refAt(project, STATE)).toBe(stateBefore);

    // The first checkout that descends from the pass writes it, and the next one keeps it.
    await git(project.root, ['checkout', '--quiet', main]);
    await commit(project, { 'tools/two.mjs': 'export {};\n' });
    const first = await deepOf(project);
    expect(first).toMatchObject({ owed: true });
    expect(await refAt(project, STATE)).not.toBe(stateBefore);
    await commit(project, { 'tools/three.mjs': 'export {};\n' });
    expect((await deepOf(project)).owedSince).toBe(first.owedSince);
  }, 300_000);

  /** Removes the loose object of a commit's tree, so that a comparison with the commit cannot be read. */
  async function loseTreeOf(project: Project, commitId: string): Promise<void> {
    const tree = (await git(project.root, ['rev-parse', `${commitId}^{tree}`])).trim();
    await rm(join(project.root, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
  }

  it('stops a gate that cannot read where the deep run stands, and shows the error in the status', async () => {
    const project = await deepProject({ deep: { commits: 0, grace: 2 } });
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    const passed = await refAt(project, DEEP);
    // The verified ref is past the last deep pass, so only the deep run's comparison needs its tree.
    await commit(project, { 'tools/one.mjs': 'export {};\n' });
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    const verified = await refAt(project, VERIFIED);
    await commit(project, { 'tools/two.mjs': 'export {};\n' });
    await loseTreeOf(project, passed);

    const status = json(await cli(project, 'gate', 'status', '--json'));
    expect(status['deep']).toMatchObject({ scheduled: true, error: expect.any(String) as string });
    expect((await cli(project, 'gate', 'status')).stdout).toContain(
      'Where the deep run stands could not be read:'
    );
    const [stopped, ran] = await ranBy(project, () => cli(project, 'gate', '--json'));
    expect(stopped.exitCode).not.toBe(ExitCode.SUCCESS);
    expect(stopped.stdout).not.toContain('"outcome"');
    expect(ran).toEqual([]);
    expect(await refAt(project, VERIFIED)).toBe(verified);
  }, 300_000);
});
