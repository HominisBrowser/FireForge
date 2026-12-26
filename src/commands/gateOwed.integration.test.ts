// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` through the CLI over the stand-in mach, for what a gate leaves out:
 * a lane whose paths the change does not match, and the entries declared
 * deep, with the deep ref and what makes a deep run owed.
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { recordDeepFailure } from '../check/gateDeep.js';
import { redStore } from '../check/gatePasses.js';
import { packageName, packageVersion, proofSemanticsVersion } from '../cli/version.js';
import { ExitCode } from '../kernel/errors.js';
import { cliJson as json, type CliResult } from '../testing/cli.js';
import { makeEngineProject, makeSourceProject, seedPristine } from '../testing/engine.js';
import type { MachScript } from '../testing/firefox.js';
import { harness, refAt, tests, useGateHost, verdict } from '../testing/gate.js';
import { commitAll, git, gitBytes, initRepo } from '../testing/git.js';
import { TEST_ENGINE_FILES, TEST_PATHS, writeScriptMutation } from '../testing/harness.js';
import { writeTree } from '../testing/temp.js';

const { dir, host, cli } = useGateHost();

const { browserA: A, browserB: B } = TEST_PATHS;
const VERIFIED = 'refs/fireforge/verified';
const DEEP = 'refs/fireforge/deep';
const STATE = 'refs/fireforge/deep-state';
const DAY_MS = 24 * 60 * 60 * 1000;

/** A run of one native test, which passes. */
const NATIVE: MachScript = {
  rawLog: [
    { action: 'suite_start', source: 'gtest', name: 'gtest', tests: {} },
    { action: 'test_start', test: 'Layers.Clip' },
    { action: 'test_end', test: 'Layers.Clip', status: 'PASS' },
    { action: 'suite_end', source: 'gtest' },
  ],
};

type Project = { root: string; engine: string };

/** A committed patch-mode project on the downloaded pin. */
async function patchProject(gate: Record<string, unknown>): Promise<Project> {
  await seedPristine(host(), {
    ...TEST_ENGINE_FILES,
    '.mach-state/script-mochitest.json': JSON.stringify(harness()),
    '.mach-state/script-gtest.json': JSON.stringify(NATIVE),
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
const entryOf = (result: CliResult, id: string): Record<string, unknown> | undefined =>
  (json(result)['entries'] as Record<string, unknown>[]).find((entry) => entry['id'] === id);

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
      'package.json': JSON.stringify({
        devDependencies: { [await packageName()]: await packageVersion() },
      }),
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

    // At a verified commit it runs the lanes that were left out there.
    await commit(project, { 'tools/again.mjs': 'export {};\n' });
    expect((await ranBy(project, () => cli(project, 'gate')))[1]).toEqual([B]);
    const [verified, verifiedRan] = await ranBy(project, () =>
      cli(project, 'gate', '--all-lanes', '--json')
    );
    expect(json(verified)).toMatchObject({ basis: 'run', outcome: 'verified', notRun: [] });
    expect(verifiedRan).toEqual([A]);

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
      'package.json': JSON.stringify({
        devDependencies: { [await packageName()]: `^${await packageVersion()}` },
      }),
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
    expect(ids(added)).toEqual(['check', 'build', 'lane:b']);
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
    await writeTree(
      project.root,
      Object.fromEntries(
        Object.entries(TEST_ENGINE_FILES)
          .filter(([path]) => path.startsWith('browser/'))
          .map(([path, text]) => [`src/${path}`, text])
      )
    );
    await commitAll(project.root, 'the tests');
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
  const GUARD = { id: 'guard', diff: 'tools/guard.diff', test: A, assertions: ['the guard holds'] };
  const LANE_A = { id: 'a', files: [A] };

  /** A project with a landing lane, a deep lane and a control, committed with the control's diff. */
  async function deepProject(gate: Record<string, unknown> = {}): Promise<Project> {
    const project = await patchProject({ lanes: [LANE_A, SLOW], controls: [GUARD], ...gate });
    await writeTree(project.root, { 'tools/.keep': '' });
    await writeScriptMutation(
      project.engine,
      'mochitest',
      harness({ [A]: 'the guard holds' }),
      join(project.root, 'tools/guard.diff')
    );
    await commitAll(project.root, 'a control');
    return project;
  }

  type Deep = {
    scheduled: boolean;
    commit: string | null;
    ahead: number | null;
    ageDays: number | null;
    owed: boolean;
    reasons: { reason: string; detail: string }[];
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

  it('leaves deep entries and controls out of a landing gate, runs them with --deep and then moves the deep ref', async () => {
    const project = await deepProject();
    const head = (await git(project.root, ['rev-parse', 'HEAD'])).trim();
    const [landing, landingRan] = await ranBy(project, () => cli(project, 'gate', '--json'));
    expect(landing.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(landing)).toMatchObject({
      outcome: 'verified',
      deep: { ran: false, commit: null },
    });
    expect(ids(landing)).toEqual(['check', 'build', 'lane:a']);
    expect(notRun(landing)).toMatchObject([{ id: 'lane:slow', state: 'deep' }]);
    expect(landingRan).toEqual([A]);
    expect(landing.stderr).toContain('1 deep entry is left to "fireforge gate --deep".');
    expect(landing.stderr).toContain(
      '1 negative control(s) are left to "fireforge gate --deep", which runs those that are owed a run.'
    );
    expect(json(landing)['owed']).toMatchObject([{ id: 'guard', reason: 'never-run' }]);
    expect(await refAt(project, VERIFIED)).toBe(head);
    expect(await refAt(project, DEEP)).toBe('');

    // Without gate.deep nothing is ever owed, whatever a landing gate left out.
    expect(await deepOf(project)).toMatchObject({
      scheduled: false,
      commit: null,
      ahead: null,
      owed: false,
      reasons: [],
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
      deep: { ran: true, commit: head },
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
      `FIREFORGE-VERDICT: PASS result=verified commit=${next} deep-left=1`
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

    // A control that no longer catches its mutation fails the deep run, and only that.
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

  it('finds a deep run owed by each thing gate.deep declares', async () => {
    const project = await deepProject({ deep: { paths: ['tools/deep/**'], commits: 2, days: 30 } });
    const first = await commit(project, {
      'package.json': JSON.stringify({
        devDependencies: { [await packageName()]: await packageVersion() },
      }),
    });

    // With gate.deep declared, a repository whose deep entries never ran owes a deep run.
    const never = await deepOf(project);
    expect(never).toMatchObject({ scheduled: true, commit: null, owed: true });
    expect(never.reasons).toEqual([{ reason: 'never-run', detail: 'no deep run has passed yet' }]);
    const human = await cli(project, 'gate', 'status');
    expect(human.stdout).toContain('A deep run is owed:');
    expect(human.stdout).toContain('  never-run: no deep run has passed yet');
    expect(human.stdout).toContain('Run it with: fireforge gate --deep');

    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await deepOf(project)).toMatchObject({
      commit: first,
      ahead: 0,
      owed: false,
      reasons: [],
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

    // A pass older than allowed: at its own commit there is nothing newer to prove, and past it there is.
    await keepState(project, {
      passed: { commit: passed, at: new Date(Date.now() - 40 * DAY_MS).toISOString() },
    });
    expect(await deepOf(project)).toMatchObject({ owed: false, reasons: [] });
    await commit(project, { 'tools/four.mjs': 'export {};\n' });
    const old = await deepOf(project);
    expect(old.reasons.map((entry) => entry.reason)).toEqual(['days']);
    expect(old.ageDays).toBeGreaterThan(39);
    await git(project.root, ['reset', '--quiet', '--hard', passed]);
    await keepState(project, { passed: { commit: passed, at: new Date().toISOString() } });
    expect(await reasons(project)).toEqual([]);

    // The FireForge the project pins, and the pinned Firefox.
    await commit(project, {
      'package.json': JSON.stringify({
        devDependencies: { [await packageName()]: `^${await packageVersion()}` },
      }),
    });
    expect(await reasons(project)).toEqual(['fireforge']);
    await reconfigure(project, (config) => {
      config['firefox'] = { ...(config['firefox'] as object), version: '999.0esr' };
    });
    expect(await reasons(project)).toEqual(['pin', 'fireforge']);
  }, 400_000);

  it('runs a deep lane that was red since the last deep pass, whatever its paths say', async () => {
    const project = await deepProject({
      lanes: [
        LANE_A,
        { ...SLOW, paths: ['tools/slow/**'], validate: { command: ['node', 'tools/judge.mjs'] } },
      ],
      deep: {},
    });
    await commit(project, {
      'tools/judge.mjs':
        'import { existsSync } from "node:fs";\nprocess.exit(existsSync(".fireforge/slow") ? 1 : 0);\n',
    });
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    const red = async (on: boolean): Promise<void> => {
      const path = join(project.root, '.fireforge', 'slow');
      await (on ? writeFile(path, '') : rm(path));
    };
    const slowDeep = async (): Promise<unknown> => {
      const deep = await cli(project, 'gate', '--deep', '--json');
      return entryOf(deep, 'lane:slow')?.['status'];
    };

    // In a feedback run at the commit that passed: a landing gate is not concerned, a deep run is owed.
    const head = await refAt(project, 'HEAD');
    await red(true);
    expect((await cli(project, 'gate', '--lane', 'slow')).exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ basis: 'already-verified' });
    expect(await deepOf(project)).toMatchObject({
      owed: true,
      reasons: [
        {
          reason: 'failed',
          detail: `lane:slow: it was red at ${head.slice(0, 12)} and has not passed since`,
        },
      ],
    });
    expect(await slowDeep()).toBe('fail');
    await red(false);
    expect(await slowDeep()).toBe('pass');
    expect(await deepOf(project)).toMatchObject({ owed: false, reasons: [] });

    // In a deep run asked for every lane, of a commit that changes nothing the lane is about.
    await commit(project, { 'tools/five.mjs': 'export {};\n' });
    await red(true);
    const every = await cli(project, 'gate', '--deep', '--all-lanes', '--json');
    expect(entryOf(every, 'lane:slow')).toMatchObject({ status: 'fail' });
    expect(await slowDeep()).toBe('fail');
    expect(await refAt(project, DEEP)).toBe(head);
    await red(false);
    expect(await slowDeep()).toBe('pass');
    expect(await refAt(project, DEEP)).toBe(await refAt(project, 'HEAD'));
  }, 400_000);

  it('has something to run at a commit a deep run passed once an entry of it was red again', async () => {
    const project = await deepProject({
      lanes: [LANE_A, { ...SLOW, validate: { command: ['node', 'tools/slow.mjs'] } }],
      deep: {},
    });
    const head = await commit(project, {
      'tools/slow.mjs':
        'import { existsSync } from "node:fs";\nprocess.exit(existsSync(".fireforge/slow") ? 1 : 0);\n',
    });
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    const release = async (): Promise<{ owed: boolean; controls: string[] }> => {
      const status = json(await cli(project, 'gate', 'status', '--json'));
      return {
        owed: (status['deep'] as Deep).owed,
        controls: (status['controls'] as { id: string; reason: string }[]).map(
          ({ id, reason }) => `${id}:${reason}`
        ),
      };
    };
    expect(await release()).toEqual({ owed: false, controls: [] });

    // The control did not catch its mutation in a later run on the same tree.
    const records = join(project.root, '.fireforge/gate/controls.json');
    const kept = JSON.parse(await readFile(records, 'utf8')) as { runs: object[] };
    const later = new Date(Date.now()).toISOString();
    kept.runs.push({ ...kept.runs.at(-1), at: later, outcome: 'missed' });
    await writeFile(records, JSON.stringify(kept));
    expect(await release()).toEqual({ owed: false, controls: ['guard:missed'] });
    const control = await cli(project, 'gate', '--deep', '--json');
    expect(json(control)).toMatchObject({ outcome: 'verified', basis: 'run' });
    expect(entryOf(control, 'control:guard')).toMatchObject({ status: 'pass', control: 'caught' });
    expect(entryOf(control, 'control:guard')).not.toHaveProperty('reused');
    expect(await release()).toEqual({ owed: false, controls: [] });

    // A deep lane that is red in a run made anew, once the record of the one that passed is gone.
    await writeFile(join(project.root, '.fireforge', 'slow'), '');
    await rm(join(project.root, '.fireforge', 'gate', head), { recursive: true });
    const red = await cli(project, 'gate', '--deep', '--all-controls');
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(await refAt(project, DEEP)).toBe(head);
    expect((await deepOf(project)).reasons).toEqual([
      {
        reason: 'failed',
        detail: `the last deep run, of ${head.slice(0, 12)}, was red: lane:slow`,
      },
    ]);
    await rm(join(project.root, '.fireforge', 'slow'));
    expect(json(await cli(project, 'gate', '--deep', '--json'))).toMatchObject({
      outcome: 'verified',
      basis: 'run',
    });
    expect(await release()).toEqual({ owed: false, controls: [] });
    expect(json(await cli(project, 'gate', '--deep', '--json'))).toMatchObject({
      basis: 'already-verified',
    });
  }, 400_000);

  it('takes no pass from before another deep run was red on the entry', async () => {
    const project = await deepProject({ gtest: [{ id: 'layers', filters: ['Layers.*'] }] });
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    const commit = await refAt(project, 'HEAD');
    /** What a deep run of the commit in another checkout leaves when it is red. */
    const redElsewhere = (...entries: string[]): Promise<void> =>
      recordDeepFailure({ repository: project.root, commit, tree: '' }, entries);
    const deep = async (): Promise<CliResult> => cli(project, 'gate', '--deep', '--json');

    // The landing gate passed both, and one of them was red since.
    await redElsewhere('gtest:layers');
    const continued = await deep();
    expect(json(continued)).toMatchObject({
      outcome: 'verified',
      resume: { reused: ['lane:a'] },
    });
    expect(entryOf(continued, 'control:guard')).toMatchObject({ control: 'caught' });

    // Neither does the recorded result of a deep run answer, nor the proof its control left.
    await redElsewhere('gtest:layers', 'control:guard');
    const again = await deep();
    expect(json(again)).toMatchObject({
      outcome: 'verified',
      basis: 'run',
      resume: { reused: ['lane:a', 'lane:slow'] },
    });
    expect(entryOf(again, 'control:guard')).not.toHaveProperty('carried');
    expect(json(await deep())).toMatchObject({ basis: 'already-verified' });

    // While the record cannot be read, any entry may have been red.
    const blob = await gitBytes(project.root, ['hash-object', '-w', '--stdin'], 'not a record');
    const unreadDeep = async (): Promise<{ stderr: string; taken: unknown[] }> => {
      await git(project.root, ['update-ref', STATE, blob.toString().trim()]);
      const unread = await deep();
      expect(json(unread)).toMatchObject({ outcome: 'verified', basis: 'run' });
      const taken = (json(unread)['entries'] as Record<string, unknown>[]).filter(
        (entry) => entry['reused'] === true || 'carried' in entry || 'stood' in entry
      );
      return { stderr: unread.stderr, taken: taken.map((entry) => entry['id']) };
    };
    expect((await unreadDeep()).taken).toEqual([]);
    expect(json(await deep())).toMatchObject({ basis: 'already-verified' });
    // Nor does the recorded pass of a lane stand on a later commit: its red may be in that record alone.
    await git(project.root, ['commit', '--allow-empty', '-m', 'later']);
    const later = await unreadDeep();
    expect(later.taken).toEqual([]);
    expect(later.stderr).toContain('so this gate takes nothing from an earlier run');
  }, 400_000);

  it('goes by the later of two reds of a lane when only one is recorded as that of a lane', async () => {
    const project = await deepProject({ controls: [] });
    const [commit, tree] = [await refAt(project, 'HEAD'), await refAt(project, 'HEAD^{tree}')];
    const head = { repository: project.root, commit, tree };
    await recordDeepFailure(head, ['lane:a'], ['lane:a']);
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    const made = {
      tool: await proofSemanticsVersion(),
      platform: process.platform,
      arch: process.arch,
    };
    const red = { commit, tree, ...made, at: new Date().toISOString() };
    await redStore.merge(project.root, { 'lane:a': [red] });
    const [deep, ran] = await ranBy(project, () => cli(project, 'gate', '--deep', '--json'));
    expect(json(deep)).toMatchObject({ outcome: 'verified', basis: 'run' });
    expect(ran.sort()).toEqual([A, B].sort());
  }, 400_000);

  it('runs a lane anew at its commit once the pass that answered a red is no longer kept', async () => {
    const project = await deepProject({ deep: {}, controls: [] });
    // Reds of a FireForge with other rules, in which no pass of this one is noted.
    const made = { tool: 'other', platform: process.platform, arch: process.arch };
    const redAtHead = async (id: string): Promise<void> => {
      const [commit, tree] = [await refAt(project, 'HEAD'), await refAt(project, 'HEAD^{tree}')];
      const red = { commit, tree, ...made, at: new Date().toISOString() };
      await redStore.merge(project.root, { [id]: [red] });
    };
    await redAtHead('lane:a');
    await commit(project, { 'tools/later.mjs': 'export {};\n' });
    await redAtHead('lane:slow');
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await reasons(project)).toEqual([]);
    await git(project.root, ['update-ref', '-d', 'refs/fireforge/passes']);
    expect(await reasons(project)).toEqual(['failed']);
    // The recorded result holds the passes, but would leave the lanes owed.
    const [deep, ran] = await ranBy(project, () => cli(project, 'gate', '--deep', '--json'));
    expect(json(deep)).toMatchObject({ outcome: 'verified', basis: 'run' });
    expect(ran.sort()).toEqual([A, B].sort());
    expect(await reasons(project)).toEqual([]);
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ basis: 'already-verified' });
  }, 400_000);

  it('takes the recorded result of a lane that stood in it on a pass from after its red', async () => {
    const project = await deepProject({
      controls: [],
      acceptance: [{ id: 'look', reason: 'A person looks.', evidence: ['lane:slow'] }],
    });
    const [commit, tree] = [await refAt(project, 'HEAD'), await refAt(project, 'HEAD^{tree}')];
    await recordDeepFailure({ repository: project.root, commit, tree }, ['lane:a'], ['lane:a']);
    expect((await cli(project, 'gate', '--lane', 'a')).exitCode).toBe(ExitCode.SUCCESS);
    const deep = await cli(project, 'gate', '--deep', '--json');
    expect(json(deep)).toMatchObject({ outcome: 'pending' });
    expect(entryOf(deep, 'lane:a')?.['stood']).toBeDefined();
    const accepted = await cli(project, 'gate', 'accept', 'look', '--note', 'seen');
    expect(accepted.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(await cli(project, 'gate', '--deep', '--json'))).toMatchObject({
      outcome: 'verified',
      basis: 'recorded',
    });
  }, 400_000);

  it('answers a red deep run with a new one, also once the lane it was red on has passed again', async () => {
    const project = await deepProject({ deep: {} });
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    // A deep run in another checkout was red on the lane, which then passed there by itself.
    const [commit, tree] = [await refAt(project, 'HEAD'), await refAt(project, 'HEAD^{tree}')];
    const head = { repository: project.root, commit, tree };
    const red = {
      commit,
      tree,
      tool: await proofSemanticsVersion(),
      platform: process.platform,
      arch: process.arch,
      at: new Date().toISOString(),
    };
    await redStore.merge(project.root, { 'lane:slow': [red] });
    await recordDeepFailure(head, ['lane:slow']);
    expect((await cli(project, 'gate', '--lane', 'slow')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await reasons(project)).toEqual(['failed']);
    const deep = await cli(project, 'gate', '--deep', '--json');
    expect(json(deep)).toMatchObject({
      outcome: 'verified',
      basis: 'run',
      resume: { reused: ['lane:a', 'lane:slow'] },
    });
    expect(await reasons(project)).toEqual([]);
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
    const early = await cli(project, 'gate', 'accept', 'budget', '--note', 'not seen');
    expect(early.stderr).toContain('Run "fireforge gate --deep" here first');

    const deep = await cli(project, 'gate', '--deep', '--json');
    expect(json(deep)).toMatchObject({
      outcome: 'pending',
      pending: ['budget'],
      deep: { ran: true },
    });
    expect(await refAt(project, DEEP)).toBe('');
    const accepted = await cli(project, 'gate', 'accept', 'budget', '--note', 'within budget');
    expect(accepted.stdout).toContain('run "fireforge gate --deep" to move the verified and the');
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
    // The gate of --verify is a deep run again: no other moves the deep ref at a verified commit.
    const accept = ['accept', 'budget', '--note', 'ui.ts looked at', '--verify', '--json'];
    expect(json(await cli(project, 'gate', ...accept))).toMatchObject({
      deep: true,
      gateOutcome: 'verified',
    });
    expect(await refAt(project, DEEP)).toBe(changed);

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

  it('lands beside a record of the deep run that cannot be read, which the status names and a deep pass repairs', async () => {
    const project = await deepProject({ deep: { commits: 0 } });
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    const head = await commit(project, { 'tools/one.mjs': 'export {};\n' });
    const blob = (await gitBytes(project.root, ['hash-object', '-w', '--stdin'], 'not a record'))
      .toString('utf8')
      .trim();
    await git(project.root, ['update-ref', STATE, blob]);

    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await refAt(project, VERIFIED)).toBe(head);
    expect((await deepOf(project)) as unknown).toMatchObject({
      owed: true,
      error: expect.stringContaining('The record of the deep run') as string,
    });
    expect(await refAt(project, STATE)).toBe(blob);
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await deepOf(project)).toMatchObject({ owed: false, commit: head, error: null });
  }, 300_000);

  /** Removes the loose object of a commit's tree, so that a comparison with the commit cannot be read. */
  async function loseTreeOf(project: Project, commitId: string): Promise<void> {
    const tree = (await git(project.root, ['rev-parse', `${commitId}^{tree}`])).trim();
    await rm(join(project.root, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
  }

  it('shows in the status that where the deep run stands cannot be read', async () => {
    const project = await deepProject({ deep: { commits: 0 } });
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    const passed = await refAt(project, DEEP);
    // The verified ref is past the last deep pass, so only the deep run's comparison needs its tree.
    await commit(project, { 'tools/one.mjs': 'export {};\n' });
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    await commit(project, { 'tools/two.mjs': 'export {};\n' });
    await loseTreeOf(project, passed);

    const status = json(await cli(project, 'gate', 'status', '--json'));
    // A release script reads `owed` alone, so what cannot be read is owed.
    expect(status['deep']).toMatchObject({
      scheduled: true,
      owed: true,
      error: expect.any(String) as string,
    });
    expect((await cli(project, 'gate', 'status')).stdout).toContain(
      'Where the deep run stands could not be read, so one is owed:'
    );
  }, 300_000);

  it('lists every control in the status while their proofs cannot be judged', async () => {
    const project = await deepProject();
    expect((await cli(project, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    const controls = async (): Promise<unknown> =>
      json(await cli(project, 'gate', 'status', '--json'))['controls'];
    expect(await controls()).toEqual([]);
    await commit(project, { 'furnace.json': '{' });
    expect(await controls()).toEqual([
      {
        id: 'guard',
        reason: 'not-judged',
        detail: expect.stringContaining('its proof could not be judged: ') as string,
      },
    ]);
  }, 300_000);
});
