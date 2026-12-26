// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` through the CLI over the stand-in mach, in each mode: what it
 * refuses, what a pass and a red record, when the verified ref moves, the
 * decisions people record, documents-only commits and feedback runs.
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { packageName } from '../cli/version.js';
import { DEFAULT_LICENSE } from '../config/schema/sections.js';
import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { acquireLock } from '../kernel/lock.js';
import { isProcessAlive } from '../kernel/process/identity.js';
import { licenseHeader } from '../project/license.js';
import { cliJson as json, type CliResult, runCli, spawnCli } from '../testing/cli.js';
import { makeEngineProject, makeSourceProject, seedPristine } from '../testing/engine.js';
import {
  type MachScript,
  readMachLog,
  scriptMach,
  SYNTHETIC_FIREFOX_PATHS,
} from '../testing/firefox.js';
import { harness, head, refAt, tests, useGateHost, verdict } from '../testing/gate.js';
import { commitAll, git, initRepo } from '../testing/git.js';
import { TEST_ENGINE_FILES, TEST_PATHS, writeScriptMutation } from '../testing/harness.js';
import { replaceScanner } from '../testing/scanner.js';
import { writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';

// A loaded host, whatever this one is doing: the note on a red entry is then deterministic.
vi.mock('../check/hostLoad.js', () => ({
  sampleLoad: () => ({ load: 60, cpus: 4 }),
  busiestOutsider: () => Promise.resolve({ pid: 4242, name: 'clang', cpu: 310 }),
}));

/** Runs once as a gate enters its commit's run slot: what changed in the checkout while it waited. */
const inSlot = vi.hoisted(() => ({ hook: undefined as (() => Promise<void>) | undefined }));
/** Set: a lane's scene comparison is lost before it is saved. */
const scenesLost = vi.hoisted(() => ({ on: false }));

vi.mock('../check/gateScenes.js', async (original) => {
  const real = await original<typeof import('../check/gateScenes.js')>();
  return {
    ...real,
    compareLaneScenes: (...args: Parameters<typeof real.compareLaneScenes>) =>
      scenesLost.on ? Promise.resolve(undefined) : real.compareLaneScenes(...args),
  };
});

vi.mock('../check/record.js', async (original) => {
  const real = await original<typeof import('../check/record.js')>();
  return {
    ...real,
    withGateRun: (...[project, commit, waitMs, body]: Parameters<typeof real.withGateRun>) =>
      real.withGateRun(project, commit, waitMs, async () => {
        const hook = inSlot.hook;
        inSlot.hook = undefined;
        await hook?.();
        return body();
      }),
  };
});

const { dir, host, cli } = useGateHost();

const { browserA: A, browserB: B } = TEST_PATHS;
const REF = 'refs/fireforge/verified';
const HEADER = `${licenseHeader(DEFAULT_LICENSE, 'js')}\n`;
const LANE_A = { id: 'a', files: [A] };
const LANE_B = { id: 'b', files: [B] };

/** Seeds the pin with the test files, a harness and a browser that prints one line and leaves cleanly. */
async function seed(script: MachScript = harness()): Promise<void> {
  await seedPristine(host(), {
    ...TEST_ENGINE_FILES,
    '.mach-state/script-mochitest.json': JSON.stringify(script),
    '.mach-state/script-run.json': JSON.stringify({
      stdout: [' 0:00.10 /obj/dist/bin/testbrowser -profile /tmp/p', 'console.log: started'],
    }),
  });
}

/** A committed patch-mode project on the downloaded pin. */
async function patchProject(
  gate: Record<string, unknown>,
  config: Record<string, unknown> = {},
  script?: MachScript
): Promise<{ root: string; engine: string }> {
  await seed(script);
  const project = await makeEngineProject(dir(), {
    config: { test: { mochitestPorts: 'auto' }, gate, ...config },
    files: { '.gitignore': 'engine/\n.fireforge/\n' },
  });
  expect((await cli(project, 'download')).exitCode).toBe(ExitCode.SUCCESS);
  await initRepo(project.root);
  return { root: project.root, engine: join(project.root, 'engine') };
}

/** A control's diff: the harness script as `script` says, and the front-end file as `title` says. */
async function writeControl(
  project: { root: string; engine: string },
  path: string,
  script: MachScript,
  title?: string
): Promise<void> {
  await writeScriptMutation(project.engine, 'mochitest', script, join(project.root, path), title);
}

const buildCalls = async (engine: string): Promise<number> =>
  (await readMachLog(engine)).filter((call) => call.args[0] === 'build').length;

const guard = (id: string, test: string, assertion: string): Record<string, unknown> => ({
  id,
  diff: `tools/${id}.diff`,
  test,
  assertions: [assertion],
});

describe('fireforge gate in patch mode', () => {
  it('refuses a dirty tree, then verifies the commit and records the run', async () => {
    const project = await patchProject({ lanes: [LANE_A, LANE_B] });
    expect((await cli(project, 'gate', 'status')).stdout).toContain('No commit is verified yet');

    await writeTree(project.root, { 'notes.txt': 'uncommitted\n' });
    const dirty = await cli(project, 'gate');
    expect(dirty.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(dirty.stderr).toContain('notes.txt');
    expect(verdict(dirty)).toBe('FIREFORGE-VERDICT: FAIL reason=gate-dirty-tree');
    expect(await readMachLog(project.engine)).toEqual([]);

    const lock = join(project.root, 'package-lock.json');
    const pinned = `node_modules/${await packageName()}`;
    await writeFile(lock, JSON.stringify({ packages: { [pinned]: { version: '0.0.1' } } }));
    const other = await cli(project, 'gate');
    expect(verdict(other)).toBe('FIREFORGE-VERDICT: FAIL reason=gate-version');
    expect(other.stderr).toContain('asks for 0.0.1');
    await rm(lock);
    const commit = await commitAll(project.root, 'notes');

    const passed = await cli(project, 'gate');
    expect(passed.stderr).not.toContain('Error');
    expect(passed.exitCode).toBe(ExitCode.SUCCESS);
    expect(passed.stdout).toMatch(/^check +pass/m);
    expect(passed.stdout).toMatch(/^build +pass .*(ui|full) build$/m);
    expect(passed.stdout).toMatch(/^lane:a +pass .*1 test file\(s\)$/m);
    expect(passed.stdout).toContain(`Gate passed: ${REF} is now at ${commit.slice(0, 12)}.`);
    expect(verdict(passed)).toBe(`FIREFORGE-VERDICT: PASS result=verified commit=${commit}`);
    expect(await refAt(project)).toBe(commit);
    expect((await readMachLog(project.engine)).map((call) => call.args[0])).toEqual([
      'build',
      'mochitest',
      'mochitest',
    ]);

    const run = join(project.root, '.fireforge', 'gate', commit);
    const result = JSON.parse(await readFile(join(run, 'result.json'), 'utf8')) as unknown;
    expect(result).toMatchObject({
      commit,
      pass: true,
      entries: [
        { id: 'check' },
        { id: 'build' },
        { id: 'lane:a', artifacts: 'lane-a' },
        { id: 'lane:b' },
      ],
    });
    expect(await readFile(join(run, 'lane-a', 'output.log'), 'utf8')).toContain(`TEST_START: ${A}`);
    expect(await exists(join(run, 'lane-b', 'results.json'))).toBe(true);

    const again = await cli(project, 'gate', '--json');
    expect(json(again)).toMatchObject({ outcome: 'verified', basis: 'already-verified' });
    const status = await cli(project, 'gate', 'status', '--json');
    expect(json(status)).toMatchObject({
      relation: 'verified',
      verified: commit,
      clean: true,
      result: { pass: true },
    });
  });

  it('records no acceptance for a gate that another FireForge version may not run', async () => {
    const project = await patchProject({ acceptance: [{ id: 'look', reason: 'A person looks.' }] });
    const pinned = `node_modules/${await packageName()}`;
    await writeTree(project.root, {
      'package-lock.json': JSON.stringify({ packages: { [pinned]: { version: '0.0.1' } } }),
    });
    await commitAll(project.root, 'another FireForge');
    const accept = ['gate', 'accept', 'look', '--note', 'seen', '--json'];
    const accepted = async (): Promise<string[]> =>
      Object.keys(json(await cli(project, 'gate', 'status', '--json'))['accepted'] as object);
    const refused = await cli(project, ...accept, '--verify');
    expect(refused.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(json(refused)).toMatchObject({ code: 'gate-version' });
    expect(await accepted()).toEqual([]);
    expect(await refAt(project)).toBe('');
    // The decision alone runs no gate.
    expect((await cli(project, ...accept)).exitCode).toBe(ExitCode.SUCCESS);
    expect(await accepted()).toEqual(['look']);
  });

  it('starts no build for a commit that leaves the built engine as it is', async () => {
    const project = await patchProject({ lanes: [LANE_A] });
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await buildCalls(project.engine)).toBe(1);

    await writeTree(project.root, { 'notes.txt': 'unrelated to the engine\n' });
    await commitAll(project.root, 'notes');
    const idle = await cli(project, 'gate');
    expect(idle.exitCode).toBe(ExitCode.SUCCESS);
    expect(idle.stdout).toMatch(/^build +pass .*up to date$/m);
    expect(await buildCalls(project.engine)).toBe(1);
  });

  it('reports every lane of a red run with exit code 5 and leaves the ref', async () => {
    const project = await patchProject({ lanes: [LANE_A, LANE_B] }, {}, harness({ [A]: 'boom' }));
    const red = await cli(project, 'gate', '--json');
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(json(red)).toMatchObject({
      outcome: 'failed',
      pass: false,
      entries: [
        { id: 'check', status: 'pass' },
        { id: 'build', status: 'pass' },
        {
          id: 'lane:a',
          status: 'fail',
          detail: `1 test file(s), reason=test-failures; the red stands: ${A} was red when it ran again`,
        },
        { id: 'lane:b', status: 'pass' },
      ],
    });
    expect(await refAt(project)).toBe('');
    const human = await cli(project, 'gate');
    expect(verdict(human)).toMatch(
      /^FIREFORGE-VERDICT: FAIL result=failed reason=gate-failed failed=lane:a commit=/
    );
    expect(json(await cli(project, 'gate', 'status', '--json'))).toMatchObject({
      relation: 'unverified',
      result: { pass: false },
    });
  });

  it('exits 1 when only the check is red, and skips every entry after a red build', async () => {
    const project = await patchProject(
      { lanes: [LANE_A], build: 'full' },
      {
        check: {
          extraSteps: [{ name: 'policy', command: [process.execPath, '-e', 'process.exit(1)'] }],
        },
      }
    );
    const checkRed = await cli(project, 'gate', '--json');
    expect(checkRed.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(json(checkRed)).toMatchObject({
      entries: [
        { id: 'check', status: 'fail', detail: 'failed: policy' },
        { id: 'build' },
        { id: 'lane:a', status: 'pass' },
      ],
    });

    await writeTree(project.engine, { '.mach-state/fail-build': '' });
    const buildRed = await cli(project, 'gate', '--json');
    expect(buildRed.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(json(buildRed)).toMatchObject({
      entries: [
        { id: 'check' },
        { id: 'build', status: 'fail' },
        { id: 'lane:a', status: 'skipped', detail: 'the build failed' },
      ],
    });
  });

  // A smoke start ends the browser through its process group, which Windows does not have.
  it.skipIf(process.platform === 'win32')(
    'runs stress entries, negative controls and smoke starts with their artifacts',
    async () => {
      const project = await patchProject({
        stress: [{ ...LANE_A, repeat: 2, uploadDir: true, env: { OUT_DIR: '{artifacts}/out' } }],
        controls: [
          { id: 'guard', diff: 'tools/guard.diff', test: A, assertions: ['the guard holds'] },
        ],
        runs: [
          {
            id: 'smoke',
            smokeExit: 60,
            headless: true,
            validate: { command: ['node', 'tools/judge.mjs', '{artifacts}/console.txt'] },
          },
        ],
      });
      await writeTree(project.root, {
        'tools/judge.mjs':
          'import { readFileSync } from "node:fs";\n' +
          'process.exit(readFileSync(process.argv[2], "utf8").includes("started") ? 0 : 1);\n',
      });
      await writeScriptMutation(
        project.engine,
        'mochitest',
        harness({ [A]: 'the guard holds' }),
        join(project.root, 'tools/guard.diff')
      );
      const commit = await commitAll(project.root, 'tools');
      const passed = await cli(project, 'gate', '--deep', '--json');
      expect(passed.stderr).not.toContain('Error');
      expect(json(passed)).toMatchObject({
        outcome: 'verified',
        entries: [
          { id: 'check' },
          { id: 'build' },
          { id: 'stress:a', status: 'pass', detail: '1 test file(s) x 2' },
          { id: 'control:guard', status: 'pass', detail: 'caught' },
          { id: 'run:smoke', status: 'pass' },
        ],
      });
      const run = join(project.root, '.fireforge', 'gate', commit);
      expect(await readFile(join(run, 'run-smoke', 'console.txt'), 'utf8')).toContain('started');
      expect(await exists(join(run, 'stress-a', 'upload'))).toBe(true);
      expect(await exists(join(run, 'control-guard', 'results.json'))).toBe(true);
    },
    120_000
  );

  it('needs only the check for a documents-only commit, and moves the ref fast-forward only', async () => {
    const project = await patchProject({ lanes: [LANE_A], documents: ['docs/**', '*.md'] });
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    const first = await head(project);
    const calls = (await readMachLog(project.engine)).length;

    await writeTree(project.root, {
      'docs/guide/intro.txt': 'words\n',
      'tools/NOTES.md': 'more\n',
    });
    const documents = await commitAll(project.root, 'documents');
    const light = await cli(project, 'gate', '--json');
    expect(json(light)).toMatchObject({
      outcome: 'verified',
      basis: 'documents',
      entries: [{ id: 'check', status: 'pass' }],
    });
    expect(await refAt(project)).toBe(documents);
    expect(await readMachLog(project.engine)).toHaveLength(calls);

    await writeTree(project.root, { 'tools/script.mjs': 'export {};\n' });
    await commitAll(project.root, 'a tool');
    const ahead = json(await cli(project, 'gate', 'status', '--json'));
    expect(ahead).toMatchObject({ relation: 'ahead', ahead: 1, verified: documents });
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ basis: 'run' });
    expect(await tests(project.engine)).toEqual([A, A]);

    await git(project.root, ['checkout', '--quiet', '-b', 'side', first]);
    await writeTree(project.root, { 'tools/other.mjs': 'export {};\n' });
    const side = await commitAll(project.root, 'another line of work');
    const refused = await cli(project, 'gate');
    expect(refused.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(refused.stderr).toContain('--allow-rewrite');
    expect(json(await cli(project, 'gate', 'status', '--json'))).toMatchObject({
      relation: 'diverged',
    });
    expect((await cli(project, 'gate', '--allow-rewrite')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await refAt(project)).toBe(side);
  });

  /**
   * A project whose lane a, as it passes, moves the verified ref to `target`
   * as a gate of another worktree would while this one runs; lane b runs after it.
   */
  const racedProject = (target: string): Promise<{ root: string; engine: string }> =>
    patchProject({
      lanes: [
        { ...LANE_A, validate: { command: ['node', 'tools/move.mjs', REF, target] } },
        LANE_B,
      ],
    });
  const MOVE =
    'import { execFileSync } from "node:child_process";\n' +
    'execFileSync("git", ["update-ref", process.argv[2], process.argv[3]]);\n';

  it('leaves the ref where a concurrent gate put it, and starts no entry after', async () => {
    const project = await racedProject('refs/heads/side');
    const first = await head(project);
    const main = (await git(project.root, ['branch', '--show-current'])).trim();
    await git(project.root, ['checkout', '--quiet', '-b', 'side']);
    await writeTree(project.root, { 'tools/side.mjs': 'export {};\n' });
    const side = await commitAll(project.root, 'another line of work');
    await git(project.root, ['checkout', '--quiet', main]);
    await writeTree(project.root, { 'tools/move.mjs': MOVE });
    const commit = await commitAll(project.root, 'a tool');
    expect(await head(project)).not.toBe(first);
    const raced = await cli(project, 'gate');
    expect(raced.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(raced.stderr).toContain(
      `${REF} moved to ${side.slice(0, 12)} while this gate ran, and ${commit.slice(0, 12)} does not descend from it: no further entry starts`
    );
    expect(raced.stderr).toContain(
      `moved while the gate ran: it is at ${side}, which ${commit} does not descend from`
    );
    expect(verdict(raced)).toBe('FIREFORGE-VERDICT: FAIL reason=gate-ref-moved');
    expect(await refAt(project)).toBe(side);
    // Lane b was not started, and the entries that ended stay recorded.
    expect(await tests(project.engine)).toEqual([A]);
    const result = JSON.parse(
      await readFile(join(project.root, '.fireforge', 'gate', commit, 'result.json'), 'utf8')
    ) as { entries: { id: string; status: string }[] };
    expect(result.entries.map((entry) => [entry.id, entry.status])).toEqual([
      ['check', 'pass'],
      ['build', 'pass'],
      ['lane:a', 'pass'],
      ['lane:b', 'skipped'],
    ]);
  });

  it('goes on when a concurrent gate advanced the ref to an ancestor of its commit', async () => {
    const project = await racedProject('HEAD~1');
    await writeTree(project.root, { 'tools/move.mjs': MOVE });
    const commit = await commitAll(project.root, 'a tool');
    const passed = await cli(project, 'gate', '--json');
    expect(passed.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(passed)).toMatchObject({ outcome: 'verified', basis: 'run' });
    expect(passed.stderr).not.toContain('while this gate ran');
    expect(await refAt(project)).toBe(commit);
    expect(await tests(project.engine)).toEqual([A, B]);
  });

  it('says in its help that --lane is feedback only', async () => {
    const help = (await runCli(['gate', '--help'], { cwd: dir() })).stdout.replace(/\s+/g, ' ');
    expect(help).toContain('--lane is feedback only');
    expect(help).toContain('--lane <id> Feedback only:');
  });

  it('fails a control that goes red at other assertions as wrong-red, not as inconclusive', async () => {
    const project = await patchProject({
      controls: [{ id: 'guard', diff: 'tools/guard.diff', test: A, assertions: ['elsewhere'] }],
    });
    await writeTree(project.root, { 'tools/.keep': '' });
    await writeScriptMutation(
      project.engine,
      'mochitest',
      harness({ [A]: 'the guard holds' }),
      join(project.root, 'tools/guard.diff')
    );
    const wrong = await cli(project, 'gate', '--lane', 'control:guard', '--json');
    expect(wrong.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(json(wrong)).toMatchObject({
      entries: [
        { id: 'build' },
        {
          id: 'control:guard',
          status: 'fail',
          detail: 'wrong-red: expected "elsewhere"; the run was red at "the guard holds"',
        },
      ],
    });
    expect(wrong.stdout + wrong.stderr).not.toContain('inconclusive');
  });

  it('names a lane --setpref that a manifest pins to another value, on stderr and on the lane line', async () => {
    const pref = 'media.cubeb.force_mock_context';
    const project = await patchProject({
      lanes: [
        { ...LANE_A, machArgs: [`--setpref=${pref}=false`] },
        // A pin of the value the lane gives loses nothing.
        { ...LANE_B, machArgs: [`--setpref=${pref}=true`] },
      ],
    });
    await writeTree(project.engine, {
      [`${TEST_PATHS.browserDir}/browser.toml`]: `[DEFAULT]\nsupport-files = ["head.js"]\nprefs = ["${pref}=true"]\n\n["browser_a.js"]\n\n["browser_b.js"]\n`,
    });
    const run = await cli(project, 'gate', '--lane', 'a', '--lane', 'b', '--json');
    expect(run.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(run)).toMatchObject({
      entries: [
        { id: 'build' },
        { id: 'lane:a', status: 'pass', detail: `1 test file(s), pref-pinned=${pref}` },
        { id: 'lane:b', status: 'pass', detail: '1 test file(s)' },
      ],
    });
    expect(run.stderr).toContain(`lane:a: --setpref=${pref}=false has no effect`);
    expect(run.stderr).not.toContain('lane:b: --setpref');
  });

  it('runs a named subset on the working tree for feedback and records nothing', async () => {
    const project = await patchProject({ lanes: [LANE_A, LANE_B] }, {}, harness({ [B]: 'boom' }));
    await writeTree(project.root, { 'notes.txt': 'uncommitted\n' });
    const green = await cli(project, 'gate', '--lane', 'a');
    expect(green.exitCode).toBe(ExitCode.SUCCESS);
    expect(verdict(green)).toBe('FIREFORGE-VERDICT: PASS result=feedback');
    expect(green.stdout).not.toMatch(/^check /m);
    // A glob over the entry IDs names the entries it matches.
    const red = await cli(project, 'gate', '--lane', 'lane:b*', '--json');
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(json(red)).toMatchObject({
      outcome: 'feedback',
      entries: [{ id: 'build' }, { id: 'lane:b', status: 'fail' }],
    });
    expect(await refAt(project)).toBe('');
    expect(await exists(join(project.root, '.fireforge', 'gate', await head(project)))).toBe(false);
    // On a tree with uncommitted changes too, a run replaces only the directories of its own entries.
    const feedback = join(project.root, '.fireforge', 'gate', 'feedback');
    expect(await exists(join(feedback, 'lane-a'))).toBe(true);
    const unknown = await cli(project, 'gate', '--lane', 'nope', '--lane', 'lane:c?');
    expect(unknown.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(unknown.stderr).toContain('The gate declares no "nope"');
    expect(unknown.stderr).toContain('Declared: lane:a, lane:b.');
    const noMatch = await cli(project, 'gate', '--lane', 'lane:c?');
    expect(noMatch.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(noMatch.stderr).toContain('The gate declares no "lane:c?"');
  });

  it('keeps an acceptance owed when the comparison of its lane was not saved', async () => {
    const project = await patchProject({
      lanes: [{ ...LANE_A, scenes: { dir: '{artifacts}/captures', acceptance: 'visual' } }],
      acceptance: [{ id: 'visual', reason: 'Look', evidence: ['lane:a'], paths: ['shots/**'] }],
    });
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ outcome: 'pending' });
    await cli(project, 'gate', 'accept', 'visual', '--note', 'fine');
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    const verified = await refAt(project);
    await writeTree(project.root, { 'tools/script.mjs': 'export {};\n' });
    await commitAll(project.root, 'product code outside the paths of the acceptance');
    scenesLost.on = true;
    try {
      expect(json(await cli(project, 'gate', '--json'))).toMatchObject({
        outcome: 'pending',
        pending: ['visual'],
      });
    } finally {
      scenesLost.on = false;
    }
    expect(await refAt(project)).toBe(verified);
  }, 240_000);
});

describe('fireforge gate in source mode', () => {
  it('stays pending until a person accepts, then verifies from the recorded pass', async () => {
    await seed();
    const project = await makeSourceProject(dir(), {
      files: { 'src/browser/base/content/panel.mjs': `${HEADER}export const panel = 1;\n` },
      config: {
        test: { mochitestPorts: 'auto' },
        gate: {
          lanes: [LANE_A],
          acceptance: [
            { id: 'visual', reason: 'A person looks at the scenes.', evidence: ['lane:a'] },
            { id: 'wording', reason: 'A person reads the strings.' },
          ],
        },
      },
    });
    const commit = await head(project);
    const engine = join(host().workspaces, 'w1', 'engine');

    const early = await cli(project, 'gate', 'accept', 'visual', '--note', 'looks right');
    expect(early.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(early.stderr).toContain('lane:a, which has no recorded pass for this commit');
    const undeclared = await cli(project, 'gate', 'accept', 'nope', '--note', 'x');
    expect(undeclared.exitCode).toBe(ExitCode.INVALID_ARGUMENT);

    const pending = await cli(project, 'gate');
    expect(pending.exitCode).toBe(ExitCode.SUCCESS);
    expect(pending.stdout).toContain('fireforge gate accept visual --note');
    expect(verdict(pending)).toBe(
      `FIREFORGE-VERDICT: PASS result=pending commit=${commit} accept=visual,wording`
    );
    expect(await refAt(project)).toBe('');
    expect(await tests(engine)).toEqual([A]);

    // With no name of its own, the repository records the one the person set for every repository.
    await git(project.root, ['config', '--unset', 'user.name']);
    await writeFile(join(dir(), 'user-gitconfig'), '[user]\n\tname = A Person\n');
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(dir(), 'user-gitconfig'));
    const accepted = await cli(
      project,
      'gate',
      'accept',
      'visual',
      '--note',
      'looks right',
      '--json'
    );
    expect(json(accepted)).toMatchObject({
      id: 'visual',
      commit,
      acceptance: { by: 'A Person', note: 'looks right' },
      pending: ['wording'],
    });
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({
      outcome: 'pending',
      basis: 'recorded',
      pending: ['wording'],
    });
    await cli(project, 'gate', 'accept', 'wording', '--note', 'reads well', '--by', 'An Editor');
    const status = json(await cli(project, 'gate', 'status', '--json'));
    expect(status).toMatchObject({
      relation: 'unverified',
      pending: [],
      accepted: { visual: { by: 'A Person' }, wording: { by: 'An Editor' } },
    });

    const verified = await cli(project, 'gate', '--json');
    expect(json(verified)).toMatchObject({ outcome: 'verified', basis: 'recorded' });
    expect(await refAt(project)).toBe(commit);
    // The recorded pass stood: nothing ran a second time.
    expect(await tests(engine)).toEqual([A]);
  });

  it('refuses an engine with files of nobody before anything is built, and passes once they are gone', async () => {
    await seed();
    const project = await makeSourceProject(dir(), {
      files: { 'src/browser/base/content/panel.mjs': `${HEADER}export const panel = 1;\n` },
      config: { test: { mochitestPorts: 'auto' }, gate: { lanes: [LANE_A] } },
    });
    expect((await cli(project, 'test', A)).exitCode).toBe(ExitCode.SUCCESS);
    const engine = join(host().workspaces, 'w1', 'engine');
    const calls = (await readMachLog(engine)).length;
    const foreign = 'browser/base/content/left-over.mjs';
    await writeTree(engine, { [foreign]: 'export const leftOver = 1;\n' });

    const refused = await cli(project, 'gate');
    expect(refused.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(refused.stdout).toContain(
      `1 file(s) in the engine of workspace "w1" are not as the checkout and its components left them: ${foreign}`
    );
    expect(refused.stderr).toContain('fireforge workspace repair w1');
    expect(await readMachLog(engine)).toHaveLength(calls);
    expect(await refAt(project)).toBe('');

    // A build that leaves such a file is no better.
    await rm(join(engine, foreign));
    const build = 'src/.mach-state/script-build.json';
    const writes = { [join(engine, foreign)]: 'generated' };
    await writeTree(project.root, {
      [build]: JSON.stringify({ writes }),
      'src/browser/base/content/panel.mjs': `${HEADER}export const panel = 2;\n`,
    });
    await commitAll(project.root, 'a build that writes into the engine');
    const left = await cli(project, 'gate');
    expect(left.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(left.stdout).toContain(`not as the checkout and its components left them: ${foreign}`);
    expect(await refAt(project)).toBe('');

    await rm(join(engine, foreign));
    await writeTree(project.root, { [build]: '{}' });
    await commitAll(project.root, 'a build that does not');
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await refAt(project)).toBe(await head(project));
  });

  it.each([
    // Its text may be in the build, or not: the build stays owed.
    ['script', 'browser/base/content/browser.js', 'ui build'],
    ['test', A, 'up to date'],
  ])(
    'judges nothing when a %s is set back to Firefox’s own text while the gate builds',
    async (_kind, file, next) => {
      await seed();
      const engine = join(host().workspaces, 'w1', 'engine');
      const build = 'src/.mach-state/script-build.json';
      const project = await makeSourceProject(dir(), {
        config: { test: { mochitestPorts: 'auto' }, gate: { lanes: [LANE_A] } },
      });
      expect((await cli(project, 'override', file)).exitCode).toBe(ExitCode.SUCCESS);
      const upstream = await readFile(join(project.root, 'src', file), 'utf8');
      const own = `${upstream}// The project's own line.\n`;
      const writes = { [join(engine, file)]: upstream };
      await writeTree(project.root, { [`src/${file}`]: own, [build]: JSON.stringify({ writes }) });
      await commitAll(project.root, 'a build that undoes the change');
      const refused = await cli(project, 'gate');
      expect(refused.exitCode).toBe(ExitCode.INCONCLUSIVE);
      expect(refused.stdout).toContain(`not as the checkout and its components left them: ${file}`);
      expect(await tests(engine)).toEqual([]);
      expect(await refAt(project)).toBe('');

      await writeTree(engine, { [file]: own });
      await writeTree(project.root, { [build]: '{}' });
      await commitAll(project.root, 'a build that leaves the engine alone');
      expect(json(await cli(project, 'gate', '--json'))).toMatchObject({
        outcome: 'verified',
        entries: [{ id: 'check' }, { id: 'build', detail: next }, { id: 'lane:a' }],
      });
    }
  );

  it('judges nothing when the build fails on an engine that changed under it', async () => {
    await seed();
    const engine = join(host().workspaces, 'w1', 'engine');
    const build = 'src/.mach-state/script-build.json';
    const file = 'browser/base/content/browser.js';
    const project = await makeSourceProject(dir(), {
      config: { test: { mochitestPorts: 'auto' }, gate: { lanes: [LANE_A] } },
    });
    expect((await cli(project, 'override', file)).exitCode).toBe(ExitCode.SUCCESS);
    const upstream = await readFile(join(project.root, 'src', file), 'utf8');
    const own = `${upstream}// The project's own line.\n`;
    const writes = { [join(engine, file)]: upstream };
    await writeTree(project.root, {
      [`src/${file}`]: own,
      [build]: JSON.stringify({ writes, exit: 1 }),
    });
    await commitAll(project.root, 'a build that undoes the change and fails');
    const refused = await cli(project, 'gate');
    expect(refused.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(refused.stdout).toContain(`not as the checkout and its components left them: ${file}`);

    // A build that fails on the engine it was given is red.
    await writeTree(engine, { [file]: own });
    await writeTree(project.root, { [build]: JSON.stringify({ exit: 1 }) });
    await commitAll(project.root, 'a build that fails by itself');
    const red = await cli(project, 'gate');
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(red.stdout).toContain('mach build exited 1');
  });

  it('takes no pass of an engine that was changed after its build', async () => {
    await seed();
    const engine = join(host().workspaces, 'w1', 'engine');
    const project = await makeSourceProject(dir(), {
      files: {
        'src/browser/base/content/panel.mjs': `${HEADER}export const panel = 1;\n`,
        'tools/edit.mjs':
          'import { appendFileSync } from "node:fs";\n' +
          `appendFileSync(${JSON.stringify(join(engine, B))}, "// edited\\n");\n`,
      },
      config: {
        test: { mochitestPorts: 'auto' },
        gate: {
          // Between the runs of the two lanes a test file of the second one is edited. No build is owed for it.
          lanes: [{ ...LANE_A, validate: { command: ['node', 'tools/edit.mjs'] } }, LANE_B],
        },
      },
    });
    const report = await cli(project, 'gate', '--json');
    expect(report.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(json(report)).toMatchObject({
      entries: [
        { id: 'check', status: 'pass' },
        { id: 'build', status: 'pass' },
        { id: 'lane:a', status: 'pass' },
        { id: 'lane:b', status: 'fail', blocked: 'inconclusive' },
      ],
    });
    expect(await refAt(project)).toBe('');
  });

  it.runIf(process.platform === 'darwin')(
    'cannot judge a commit when the engine scanner misses a change that git sees',
    async () => {
      await seed();
      const project = await makeSourceProject(dir(), {
        files: { 'src/browser/base/content/panel.mjs': `${HEADER}export const panel = 1;\n` },
        config: { test: { mochitestPorts: 'auto' }, gate: { lanes: [LANE_A] } },
      });
      expect((await cli(project, 'test', A)).exitCode).toBe(ExitCode.SUCCESS);
      const engine = join(host().workspaces, 'w1', 'engine');
      await writeTree(engine, {
        'browser/base/content/left-over.mjs': 'export const leftOver = 1;\n',
      });
      await replaceScanner(dir(), () => ['exit 0']);

      const refused = await cli(project, 'gate');
      expect(refused.exitCode).toBe(ExitCode.INCONCLUSIVE);
      expect(refused.stdout).toContain('The engine scanner missed 1 change(s)');
      expect(refused.stdout).toContain('browser/base/content/left-over.mjs');
      expect(await tests(engine)).toEqual([A]);
      expect(await refAt(project)).toBe('');
      // The scanner's record is gone: git looks now, and finds the file itself.
      expect((await cli(project, 'gate')).stdout).toContain(
        'not as the checkout and its components left them'
      );
    }
  );

  it('judges a control on an engine file the change does not touch, however wide the change is', async () => {
    const scratch = join(dir(), 'scratch');
    await writeTree(scratch, { '.mach-state/script-mochitest.json': JSON.stringify(harness()) });
    await writeScriptMutation(
      scratch,
      'mochitest',
      harness({ [A]: 'the guard holds' }),
      join(dir(), 'guard.diff')
    );
    await seed();
    const wide = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [
        `src/browser/base/content/wide-${index}.mjs`,
        `${HEADER}export const wide = ${index};\n`,
      ])
    );
    const project = await makeSourceProject(dir(), {
      files: { ...wide, 'tools/guard.diff': await readFile(join(dir(), 'guard.diff'), 'utf8') },
      config: {
        test: { mochitestPorts: 'auto' },
        gate: {
          controls: [
            { id: 'guard', diff: 'tools/guard.diff', test: A, assertions: ['the guard holds'] },
          ],
        },
      },
    });
    const full = await cli(project, 'gate', '--deep', '--json');
    expect(full.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(full)).toMatchObject({
      outcome: 'verified',
      entries: [{ id: 'check' }, { id: 'build' }, { id: 'control:guard', detail: 'caught' }],
    });
    const adHoc = await cli(
      project,
      'test',
      A,
      '--control',
      'tools/guard.diff',
      '--expect',
      'the guard holds'
    );
    expect(adHoc.exitCode).toBe(ExitCode.SUCCESS);
    expect(verdict(adHoc)).toMatch(/ control=caught/);
  });
});

describe('fireforge gate and native tests', () => {
  const record = (action: string, fields: Record<string, unknown> = {}): unknown => ({
    action,
    ...fields,
  });
  const native = (failing: boolean): MachScript => ({
    rawLog: [
      record('suite_start', { source: 'gtest', name: 'gtest', tests: {} }),
      record('test_start', { test: 'Layers.Clip' }),
      ...(failing
        ? [
            record('test_status', {
              test: 'Layers.Clip',
              subtest: '',
              status: 'FAIL',
              expected: 'PASS',
              message: 'Value of: radius',
            }),
            record('test_end', { test: 'Layers.Clip', status: 'FAIL', expected: 'PASS' }),
          ]
        : [record('test_end', { test: 'Layers.Clip', status: 'PASS' })]),
      record('suite_end', { source: 'gtest' }),
    ],
    exit: failing ? 1 : 0,
  });

  it('runs a declared gtest entry and reads a failed native test as red', async () => {
    const project = await patchProject({
      lanes: [LANE_A],
      gtest: [{ id: 'layers', filters: ['Layers.*'] }],
    });
    await commitAll(project.root, 'native tests');
    await scriptMach(project.engine, 'gtest', native(false));
    const green = await cli(project, 'gate', '--lane', 'gtest:layers', '--json');
    expect(green.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(green)['entries']).toMatchObject([
      { id: 'build', status: 'pass' },
      { id: 'gtest:layers', status: 'pass', detail: '1 native test(s) of gtest:layers' },
    ]);

    await scriptMach(project.engine, 'gtest', native(true));
    const red = await cli(project, 'gate', '--lane', 'gtest:layers', '--json');
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(json(red)['entries']).toMatchObject([
      { id: 'build', status: 'pass' },
      {
        id: 'gtest:layers',
        status: 'fail',
        detail: '1 native test(s) of gtest:layers, reason=test-failures',
      },
    ]);
  });
});

describe('fireforge gate and its checkout', () => {
  const STRAY = [
    process.execPath,
    '-e',
    "if (require('fs').existsSync('.fireforge/arm')) require('fs').writeFileSync('stray.txt', 'x')",
  ];

  it('refuses the result of a documents-only gate whose check moved the checkout', async () => {
    const project = await patchProject(
      { lanes: [LANE_A], documents: ['docs/**'] },
      { check: { extraSteps: [{ name: 'stray', command: STRAY }] } }
    );
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    const verified = await refAt(project);

    await writeTree(project.root, { 'docs/intro.txt': 'words\n', '.fireforge/arm': '' });
    await commitAll(project.root, 'documents');
    const moved = await cli(project, 'gate');
    expect(moved.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(moved.stderr).toContain('gate-tree-moved');
    expect(verdict(moved)).toBe('FIREFORGE-VERDICT: FAIL reason=gate-tree-moved');
    expect(await refAt(project)).toBe(verified);
  });

  it('publishes no recorded pass for a checkout that changed while the gate waited for its run slot', async () => {
    const project = await patchProject({
      lanes: [LANE_A],
      acceptance: [{ id: 'wording', reason: 'A person reads the strings.' }],
    });
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ outcome: 'pending' });
    await cli(project, 'gate', 'accept', 'wording', '--note', 'fine');
    inSlot.hook = () => writeFile(join(project.root, 'stray.txt'), 'x');
    const moved = await cli(project, 'gate');
    expect(moved.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(moved.stderr).toContain('gate-tree-moved');
    expect(await refAt(project)).toBe('');
  });

  it('reuses nothing of a run whose checkout moved under it', async () => {
    const project = await patchProject(
      { lanes: [LANE_A] },
      { check: { extraSteps: [{ name: 'stray', command: STRAY }] } }
    );
    await writeTree(project.root, { '.fireforge/arm': '' });
    const moved = await cli(project, 'gate');
    expect(moved.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(moved.stderr).toContain('gate-tree-moved');

    await rm(join(project.root, 'stray.txt'));
    await rm(join(project.root, '.fireforge', 'arm'));
    const again = await cli(project, 'gate', '--resume', '--json');
    expect(again.exitCode).toBe(ExitCode.SUCCESS);
    const report = JSON.parse(again.stdout) as { resume?: { reused: string[] } };
    expect(report.resume?.reused).toEqual([]);
  });

  it('ends with the lock-timeout exit code, not as a bad commit, when a lock inside an entry does not come free', async () => {
    const project = await patchProject({
      lanes: [{ id: 'shown', files: [A], headed: true }, LANE_B],
    });
    const display = await acquireLock(join(host().locks, 'display'), { label: 'display' });
    let blocked: CliResult;
    try {
      blocked = await cli(project, 'gate', '--wait-lock', '1', '--json');
    } finally {
      await display.release();
    }
    expect(blocked.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
    expect(json(blocked)).toMatchObject({
      outcome: 'failed',
      entries: [
        { id: 'check', status: 'pass' },
        { id: 'build', status: 'pass' },
        { id: 'lane:shown', status: 'fail', blocked: 'lock-timeout' },
        { id: 'lane:b', status: 'pass' },
      ],
    });
    expect(blocked.stderr).toContain('error[lock-timeout]');
    const human = await cli(project, 'gate', '--wait-lock', '1');
    expect(human.exitCode).toBe(ExitCode.SUCCESS);
    expect(await refAt(project)).toBe(await head(project));
  });

  it('reports blocked entries on the verdict line', async () => {
    const project = await patchProject({ lanes: [{ id: 'shown', files: [A], headed: true }] });
    const display = await acquireLock(join(host().locks, 'display'), { label: 'display' });
    let blocked: CliResult;
    try {
      blocked = await cli(project, 'gate', '--wait-lock', '1');
    } finally {
      await display.release();
    }
    expect(blocked.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
    expect(blocked.stdout).toMatch(/^lane:shown +blocked /m);
    expect(verdict(blocked)).toMatch(
      /^FIREFORGE-VERDICT: FAIL result=failed reason=lock-timeout failed=lane:shown blocked=lane:shown commit=/
    );
  });
});

describe('fireforge gate and negative controls', () => {
  /** A project declaring controls on the front-end file and the harness, committed with their diffs. */
  async function controlProject(
    gate: Record<string, unknown>,
    config: Record<string, unknown> = {}
  ): Promise<{ root: string; engine: string }> {
    const project = await patchProject({ documents: ['docs/**'], ...gate }, config, harness());
    await writeTree(project.root, { 'tools/.keep': '' });
    await writeControl(project, 'tools/one.diff', harness({ [A]: 'one holds' }), 'one');
    await writeControl(project, 'tools/two.diff', harness({ [B]: 'two holds' }), 'two');
    await writeControl(project, 'tools/three.diff', harness({ [A]: 'three holds' }), 'three');
    await commitAll(project.root, 'controls');
    return project;
  }

  const ONE = guard('one', A, 'one holds');
  const TWO = guard('two', B, 'two holds');
  const THREE = guard('three', A, 'three holds');
  const entry = (result: CliResult, id: string): Record<string, unknown> | undefined =>
    (json(result)['entries'] as Record<string, unknown>[]).find(
      (candidate) => candidate['id'] === id
    );

  it('runs every control of a kind in one workspace, one verdict each, and builds the restored engine once', async () => {
    const project = await controlProject({
      controls: [ONE, TWO, { ...THREE, assertions: ['elsewhere'] }],
    });
    const before = await buildCalls(project.engine);
    const ran = await cli(project, 'gate', '--lane', 'control:*', '--json');
    expect(ran.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(json(ran)).toMatchObject({ outcome: 'feedback', pass: false });
    expect(entry(ran, 'control:one')).toMatchObject({ status: 'pass', control: 'caught' });
    expect(entry(ran, 'control:two')).toMatchObject({ status: 'pass', control: 'caught' });
    expect(entry(ran, 'control:three')).toMatchObject({
      status: 'fail',
      control: 'wrong-red',
      detail: 'wrong-red: expected "elsewhere"; the run was red at "three holds"',
    });
    expect((json(ran)['entries'] as unknown[]).length).toBe(4);

    // The gate's build, one build per mutation, and one for the restored engine
    // (not one after each control).
    expect((await buildCalls(project.engine)) - before).toBe(1 + 3 + 1);
    // One and three test the same file on the same engine state: its green run is not repeated.
    expect((await tests(project.engine)).length).toBe(5);
    expect(
      await readFile(join(project.engine, SYNTHETIC_FIREFOX_PATHS.browserScript), 'utf8')
    ).toBe('export const browserTitle = "baseline";\n');
    // The workspace holds no mutated build: a test run needs no build first.
    expect((await cli(project, 'test', A)).exitCode).toBe(ExitCode.SUCCESS);

    const lanes = await cli(project, 'gate', '--lane', 'lane:*');
    expect(lanes.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(lanes.stderr).toContain('The gate declares no "lane:*"');
  });

  it('catches a control whose mutation reddens more than it expects, and reports the red it did not name', async () => {
    const both = {
      diff: 'tools/both.diff',
      test: TEST_PATHS.browserDir,
      assertions: ['one holds'],
    };
    const project = await controlProject({
      controls: [
        { id: 'lenient', ...both, allowed: ['two holds', 'never red'] },
        { id: 'strict', ...both },
      ],
    });
    await writeControl(
      project,
      'tools/both.diff',
      harness({ [A]: 'one holds', [B]: 'two holds' }),
      'both'
    );
    await commitAll(project.root, 'a mutation that reddens two files');

    const ran = await cli(project, 'gate', '--lane', 'control:*', '--json');
    expect(ran.exitCode).toBe(ExitCode.SUCCESS);
    expect(entry(ran, 'control:lenient')).toMatchObject({ status: 'pass', control: 'caught' });
    expect(entry(ran, 'control:strict')).toMatchObject({ status: 'pass', control: 'caught' });
    const recorded = JSON.parse(
      await readFile(join(project.root, '.fireforge', 'gate', 'controls.json'), 'utf8')
    ) as { runs: Record<string, unknown>[] };
    expect(recorded.runs).toMatchObject([
      { id: 'lenient', outcome: 'caught', allow: ['two holds', 'never red'], unexpected: [] },
      { id: 'strict', outcome: 'caught', unexpected: ['two holds'] },
    ]);
    expect(recorded.runs[1]).not.toHaveProperty('allow');
    expect(json(await cli(project, 'gate', 'status', '--json'))['controls']).toEqual([]);
  }, 180_000);

  it('does not run a caught control again while its inputs are unchanged, and runs every one when asked', async () => {
    const project = await controlProject({ controls: [ONE, TWO], lanes: [LANE_A] });
    const first = await cli(project, 'gate', '--deep', '--json');
    expect(first.exitCode).toBe(ExitCode.SUCCESS);
    expect(entry(first, 'control:one')).toMatchObject({ status: 'pass', control: 'caught' });
    expect(entry(first, 'control:one')).not.toHaveProperty('carried');

    // A change that is no document and no input of either control: the lane runs, the controls stand.
    await writeTree(project.root, { 'tools/other.mjs': 'export {};\n' });
    await commitAll(project.root, 'something else');
    const testsBefore = (await tests(project.engine)).length;
    const second = await cli(project, 'gate', '--deep', '--json');
    expect(second.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(second)).toMatchObject({ outcome: 'verified', basis: 'run' });
    expect(entry(second, 'control:one')).toMatchObject({
      status: 'pass',
      control: 'caught',
      carried: { source: 'shared' },
    });
    expect(entry(second, 'control:two')).toHaveProperty('carried');
    expect(entry(second, 'lane:a')).not.toHaveProperty('carried');
    // Only the lane's test ran.
    expect((await tests(project.engine)).length - testsBefore).toBe(1);

    await writeTree(project.root, { 'tools/more.mjs': 'export {};\n' });
    await commitAll(project.root, 'one more');
    const human = await cli(project, 'gate', '--all-controls');
    expect(human.exitCode).toBe(ExitCode.SUCCESS);
    expect(human.stdout).toMatch(/control:one\s+pass/);
    expect(human.stdout).not.toContain('not run: each was caught before');
    expect(verdict(human)).not.toContain('carried=');

    await writeTree(project.root, { 'tools/last.mjs': 'export {};\n' });
    await commitAll(project.root, 'the last');
    const summary = await cli(project, 'gate', '--deep');
    expect(summary.stdout).toContain('2 control(s) not run: each was caught before');
    expect(verdict(summary)).toMatch(/ carried=2( |$)/);
    expect(summary.stdout).not.toMatch(/control:one\s+pass/);
  }, 180_000);

  it('remembers what was seen red and lists the controls still owed, each with its reason', async () => {
    const project = await controlProject({ controls: [ONE, TWO, THREE], lanes: [LANE_A] });
    const status = async (): Promise<Record<string, string>> =>
      Object.fromEntries(
        (
          json(await cli(project, 'gate', 'status', '--json'))['controls'] as {
            id: string;
            reason: string;
          }[]
        ).map((owed) => [owed.id, owed.reason])
      );
    expect(await status()).toEqual({ one: 'never-run', two: 'never-run', three: 'never-run' });
    const human = await cli(project, 'gate', 'status');
    expect(human.stdout).toContain('3 negative control(s) are owed a run');

    // A feedback run on the committed tree is seen, and so is an ad hoc run of a declaration.
    await cli(project, 'gate', '--lane', 'control:one');
    await cli(project, 'test', B, '--control', 'tools/two.diff', '--expect', 'two holds');
    expect(await status()).toEqual({ three: 'never-run' });
    // On a tree with uncommitted changes no proof is judged: the JSON lists those controls too, marked.
    await writeTree(project.root, { 'notes.txt': 'uncommitted\n' });
    expect(await status()).toEqual({ three: 'never-run', one: 'not-judged', two: 'not-judged' });
    expect((await cli(project, 'gate', 'status')).stdout).toContain(
      'Whether 2 negative control(s) are owed a run was not judged: the working tree has uncommitted changes'
    );
    // The document's keys are the ones docs/machine-output.md lists.
    expect(Object.keys(json(await cli(project, 'gate', 'status', '--json'))).sort()).toEqual(
      [
        ...[
          'schemaVersion',
          'head',
          'clean',
          'verified',
          'relation',
          'starting',
          'ahead',
          'accepted',
        ],
        ...['pending', 'reopened', 'notOwed', 'controls', 'scenes', 'lanes', 'deep', 'running'],
        ...['runningElsewhere', 'waitedMs', 'died', 'feedback', 'result'],
      ].sort()
    );
    expect((await cli(project, 'gate', 'status')).stdout).toContain(
      '1 negative control(s) are owed a run'
    );
    await rm(join(project.root, 'notes.txt'));
    const recorded = JSON.parse(
      await readFile(join(project.root, '.fireforge', 'gate', 'controls.json'), 'utf8')
    ) as { runs: Record<string, unknown>[] };
    expect(recorded.runs).toMatchObject([
      { source: 'feedback', id: 'one', outcome: 'caught', red: ['one holds'], unexpected: [] },
      { source: 'test', outcome: 'caught', tests: [B], expect: ['two holds'] },
    ]);
    expect(recorded.runs[0]).toMatchObject({
      diff: { path: 'tools/one.diff' },
      against: { commit: await head(project) },
    });

    // Informs, never blocks: a green feedback run still passes while a control is owed.
    const green = await cli(project, 'gate', '--lane', 'lane:a');
    expect(green.exitCode).toBe(ExitCode.SUCCESS);
    expect(green.stdout).toContain('1 negative control(s) are owed a run');
    expect(verdict(green)).toBe('FIREFORGE-VERDICT: PASS result=feedback controls-owed=three');
    // A feedback run leaves what an earlier one wrote for another entry.
    const feedback = join(project.root, '.fireforge', 'gate', 'feedback');
    expect(await exists(join(feedback, 'control-one'))).toBe(true);
    expect(await exists(join(feedback, 'lane-a'))).toBe(true);

    // Green with the mutation (missed), and red elsewhere than expected (wrong-red).
    await writeControl(project, 'tools/three.diff', harness(), undefined);
    await writeControl(project, 'tools/one.diff', harness({ [A]: 'something else' }), 'one');
    await commitAll(project.root, 'two controls that do not hold');
    expect(await status()).toEqual({ one: 'changed', three: 'never-run' });
    const red = await cli(project, 'gate', '--lane', 'control:*');
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(await status()).toEqual({ one: 'wrong-red', three: 'missed' });
    const after = await cli(project, 'gate', 'status', '--json');
    expect(json(after)['controls']).toMatchObject([
      {
        id: 'one',
        reason: 'wrong-red',
        detail: expect.stringContaining('"something else"') as string,
      },
      { id: 'three', reason: 'missed' },
    ]);
  }, 180_000);

  it('needs only the check for a commit that changes nothing but controls, and says they are owed a run', async () => {
    const project = await controlProject({ controls: [ONE, TWO], lanes: [LANE_A] });
    const first = await cli(project, 'gate', '--deep', '--json');
    expect(json(first)).toMatchObject({ outcome: 'verified', basis: 'run', owed: [] });
    const testsBefore = (await tests(project.engine)).length;

    // Only the diff of `one` changed.
    await writeControl(
      project,
      'tools/one.diff',
      { ...harness({ [A]: 'one holds' }), sleep: 0 },
      'one'
    );
    const edited = await commitAll(project.root, 'edit a control');
    const passesAt = async (): Promise<string> =>
      (
        await git(project.root, [
          'rev-parse',
          '--verify',
          '--quiet',
          'refs/fireforge/passes',
        ]).catch(() => '')
      ).trim();
    const passes = await passesAt();
    const light = await cli(project, 'gate', '--json');
    expect(light.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(light)).toMatchObject({
      outcome: 'verified',
      basis: 'documents',
      pending: [],
      owed: [{ id: 'one', reason: 'changed' }],
    });
    expect((json(light)['entries'] as { id: string }[]).map(({ id }) => id)).toEqual(['check']);
    expect(await refAt(project)).toBe(edited);
    // The check stands for nothing but itself: no recorded result for the commit, and no pass.
    const run = join(project.root, '.fireforge', 'gate', edited);
    expect(await exists(join(run, 'result.json'))).toBe(false);
    expect(await passesAt()).toBe(passes);

    // So does a control added in fireforge.json alone.
    await writeControl(project, 'tools/three.diff', harness({ [A]: 'three holds' }), 'three');
    const raw = JSON.parse(await readFile(join(project.root, 'fireforge.json'), 'utf8')) as {
      gate: { controls: unknown[] };
    };
    raw.gate.controls.push(THREE);
    await writeTree(project.root, { 'fireforge.json': JSON.stringify(raw) });
    const added = await commitAll(project.root, 'declare a third control');
    const third = await cli(project, 'gate', '--json');
    expect(json(third)).toMatchObject({
      outcome: 'verified',
      basis: 'documents',
      owed: [
        { id: 'one', reason: 'changed' },
        { id: 'three', reason: 'never-run' },
      ],
    });
    expect(await refAt(project)).toBe(added);

    // The check is what refuses a diff that does not apply.
    const applies = await readFile(join(project.root, 'tools/two.diff'), 'utf8');
    await writeTree(project.root, {
      'tools/two.diff': applies.replace(/^-(?!--).*$/gm, '-no line of the file'),
    });
    await commitAll(project.root, 'a diff of other lines');
    const refused = await cli(project, 'gate', '--json');
    expect(refused.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(json(refused)).toMatchObject({ outcome: 'failed', basis: 'documents' });
    expect(JSON.stringify(json(refused)['check'])).toMatch(/"two: [^"]*does not apply/);
    expect(await refAt(project)).toBe(added);
    expect((await tests(project.engine)).length).toBe(testsBefore);

    // A control that misses its mutation fails the deep run, and the deep ref stays where it was.
    const deepAt = async (): Promise<string> =>
      (await git(project.root, ['rev-parse', 'refs/fireforge/deep'])).trim();
    const deepBefore = await deepAt();
    await writeControl(project, 'tools/two.diff', harness(), 'two');
    await commitAll(project.root, 'a control that misses');
    const missed = await cli(project, 'gate', '--deep');
    expect(missed.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(missed.stdout).toMatch(/^control:two +fail .*missed/m);
    expect(await refAt(project)).toBe(added);
    expect(await deepAt()).toBe(deepBefore);
    expect(verdict(missed)).toMatch(
      /^FIREFORGE-VERDICT: FAIL result=failed reason=gate-failed failed=control:two commit=\w+ deep=ran controls-owed=two$/
    );

    // Product code in the change takes the full run.
    await writeTree(project.root, { 'tools/script.mjs': 'export {};\n' });
    await writeControl(project, 'tools/two.diff', harness({ [B]: 'two holds' }), 'two');
    await commitAll(project.root, 'product and control');
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ basis: 'run' });
  }, 240_000);

  it('runs in a landing gate the control an acceptance names as evidence and no other, and takes the full run when it changed', async () => {
    const project = await controlProject({
      controls: [ONE, TWO],
      lanes: [LANE_A],
      acceptance: [{ id: 'visual', reason: 'Looked at it', evidence: ['control:one'] }],
    });
    const first = await cli(project, 'gate', '--json');
    expect(json(first)).toMatchObject({ outcome: 'pending', owed: [{ id: 'two' }] });
    expect(entry(first, 'control:one')).toMatchObject({ status: 'pass', control: 'caught' });
    expect(entry(first, 'control:two')).toBeUndefined();
    await cli(project, 'gate', 'accept', 'visual', '--note', 'fine');
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    await writeControl(
      project,
      'tools/one.diff',
      { ...harness({ [A]: 'one holds' }), sleep: 0 },
      'one'
    );
    await commitAll(project.root, 'edit the control');
    expect(json(await cli(project, 'gate', 'status', '--json'))['lanes']).toMatchObject([
      { id: 'lane:a', state: 'owed' },
    ]);
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({
      basis: 'run',
      outcome: 'pending',
      pending: ['visual'],
    });
  }, 240_000);

  it('keeps the proof when only the commit message of the verified commit changed', async () => {
    const project = await patchProject({ lanes: [LANE_A] });
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    const verifiedTree = (await git(project.root, ['rev-parse', `${REF}^{tree}`])).trim();
    const calls = (await readMachLog(project.engine)).length;

    await git(project.root, ['commit', '--amend', '--quiet', '-m', 'A better message']);
    expect((await git(project.root, ['rev-parse', 'HEAD^{tree}'])).trim()).toBe(verifiedTree);
    const refused = await cli(project, 'gate');
    expect(refused.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(refused.stderr).toContain('--allow-rewrite');

    const reworded = await cli(project, 'gate', '--allow-rewrite', '--json');
    expect(json(reworded)).toMatchObject({ outcome: 'verified', basis: 'documents' });
    expect(await refAt(project)).toBe(await head(project));
    expect(await readMachLog(project.engine)).toHaveLength(calls);
  });
});

describe('fireforge gate that outlives its caller', () => {
  const HOLD =
    'import { existsSync, writeFileSync } from "node:fs";\n' +
    'const [, , ready, go] = process.argv;\n' +
    'writeFileSync(ready, "ready");\n' +
    'const until = Date.now() + 90000;\n' +
    'while (!existsSync(go) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));\n';

  it('ends a wait at the first red of the gate of HEAD, and names it while the gate runs', async () => {
    const hold = {
      ...LANE_B,
      validate: { command: ['node', 'tools/hold.mjs', '{artifacts}/ready', '{artifacts}/go'] },
    };
    const project = await patchProject(
      { lanes: [LANE_A, hold] },
      {},
      harness({ [A]: 'the guard holds' })
    );
    await writeTree(project.root, { 'tools/hold.mjs': HOLD });
    const commit = await commitAll(project.root, 'a red lane before one that waits');
    const lane = join(project.root, '.fireforge', 'gate', commit, 'lane-b');
    const running = cli(project, 'gate', '--json');
    const progress = join(project.root, '.fireforge', 'gate', commit, 'progress.json');
    await waitUntil(() => exists(progress), 'the gate to record its progress');
    const waited = await cli(project, 'gate', 'status', '--wait', '--json');
    expect(json(waited)).toMatchObject({
      result: null,
      running: [{ onHead: true, reds: [{ id: 'lane:a', status: 'fail' }] }],
    });
    const human = await cli(project, 'gate', 'status');
    expect(human.stdout).toContain('red already: lane:a  1 test file(s), reason=test-failures');
    expect(human.stdout).toContain('It will not verify the commit');
    await waitUntil(() => exists(join(lane, 'ready')), 'the second lane to be at work');
    await writeFile(join(lane, 'go'), '');
    expect((await running).exitCode).toBe(ExitCode.BUILD_ERROR);
  });

  it('shows the running gate, its entry, and makes a second gate on the commit wait instead of duplicating', async () => {
    const hold = {
      ...LANE_A,
      validate: { command: ['node', 'tools/hold.mjs', '{artifacts}/ready', '{artifacts}/go'] },
    };
    const project = await patchProject({ lanes: [hold, LANE_B] });
    await writeTree(project.root, { 'tools/hold.mjs': HOLD });
    const commit = await commitAll(project.root, 'a lane that waits');
    const lane = join(project.root, '.fireforge', 'gate', commit, 'lane-a');

    const first = cli(project, 'gate', '--json');
    await waitUntil(() => exists(join(lane, 'ready')), 'the lane to write its ready file');

    const status = json(await cli(project, 'gate', 'status', '--json'));
    expect(status['running']).toMatchObject([
      {
        pid: process.pid,
        kind: 'full',
        commit,
        onHead: true,
        entry: { id: 'lane:a', position: 3, total: 4 },
      },
    ]);
    const human = await cli(project, 'gate', 'status');
    expect(human.stdout).toMatch(
      new RegExp(
        `A gate of HEAD \\(${commit.slice(0, 12)}\\) is running in this checkout: PID ${process.pid}, since \\S+, on lane:a \\(entry 3 of 4, since \\S+\\)\\.`
      )
    );

    const buildsBefore = await buildCalls(project.engine);
    const second = await cli(project, 'gate', '--wait-lock', '0');
    expect(second.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
    expect(second.stderr).toContain('A gate of this commit is already running');
    expect(second.stderr).toContain('same commit');
    expect(await buildCalls(project.engine)).toBe(buildsBefore);

    await writeFile(join(lane, 'go'), '');
    const done = await first;
    expect(done.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(done)).toMatchObject({ outcome: 'verified' });
    expect(json(await cli(project, 'gate', 'status', '--json'))['running']).toEqual([]);
    expect(await exists(join(project.root, '.fireforge', 'gate', commit, 'progress.json'))).toBe(
      false
    );

    // A feedback run is waited for as well, and the status says how it ended.
    const feedback = join(project.root, '.fireforge', 'gate', 'feedback');
    const run = cli(project, 'gate', '--lane', 'a');
    await waitUntil(() => exists(join(feedback, 'lane-a', 'ready')), 'the feedback lane');
    const refused = await cli(project, 'gate', 'status', '--wait', '--wait-lock', '0');
    expect(refused.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
    expect(refused.stderr).toContain(
      `Not waiting for the running feedback run (PID ${process.pid}`
    );
    await writeFile(join(feedback, 'lane-a', 'go'), '');
    expect((await run).exitCode).toBe(ExitCode.SUCCESS);
    const ended = await cli(project, 'gate', 'status', '--wait', '--json');
    expect(json(ended)).toMatchObject({
      running: [],
      feedback: [
        {
          dir: feedback,
          pid: process.pid,
          pass: true,
          total: 2,
          entries: [{ id: 'build' }, { id: 'lane:a', status: 'pass' }],
        },
      ],
    });
    expect((await cli(project, 'gate', 'status')).stdout).toMatch(
      /^The last feedback run in \S+feedback \(PID \d+, started \S+\) passed at \S+, 2 of 2 entries ended\.$/m
    );
  });

  it('starts a detached gate that runs on after the command that started it, and is followed to its verdict', async () => {
    const hold = {
      ...LANE_A,
      validate: { command: ['node', 'tools/hold.mjs', '{artifacts}/ready', '{artifacts}/go'] },
    };
    const project = await patchProject({ lanes: [hold] });
    await writeTree(project.root, { 'tools/hold.mjs': HOLD });
    const commit = await commitAll(project.root, 'a lane that waits');
    const lane = join(project.root, '.fireforge', 'gate', commit, 'lane-a');
    const output = join(project.root, '.fireforge', 'gate', 'detached.log');

    const refused = await cli(project, 'gate', '--detach', '--json');
    expect(refused.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(json(refused)).toMatchObject({ code: 'invalid-argument' });
    expect(await exists(output)).toBe(false);

    const against = await spawnCli(['gate', '--detach', '--against', 'HEAD'], {
      cwd: project.root,
      env: { FIREFORGE_HOME: host().root },
    });
    expect(against.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(against.stderr).toContain('--against is only valid with --lane');
    expect(await exists(output)).toBe(false);

    // The real entry point: the gate is another process, and the one that started it ends.
    const started = await spawnCli(['gate', '--detach'], {
      cwd: project.root,
      env: { FIREFORGE_HOME: host().root },
    });
    expect(started.exitCode).toBe(ExitCode.SUCCESS);
    const pid = Number(/^The gate runs detached as PID (\d+);/.exec(started.stdout)?.[1]);
    try {
      expect(started.stdout).toBe(
        `The gate runs detached as PID ${pid}; its output is appended to ${output}.\n` +
          'Follow it with: fireforge gate status --wait\n'
      );
      // It holds its run slot by the time the starting command has returned.
      expect(json(await cli(project, 'gate', 'status', '--json'))['running']).toMatchObject([
        { pid, kind: 'full', commit, onHead: true },
      ]);
      // A gate that never reaches the lane says why in its log, which the failure then carries.
      const reached = await waitUntil(
        async () => (await exists(join(lane, 'ready'))) || !isProcessAlive(pid),
        'the lane to write its ready file'
      ).then(
        () => exists(join(lane, 'ready')),
        () => false
      );
      if (!reached) {
        const printed = await readFile(output, 'utf8').catch(() => '(no log)');
        throw new Error(
          `the lane did not write its ready file; the detached gate (PID ${pid}, ` +
            `${isProcessAlive(pid) ? 'running' : 'ended'}) printed:\n${printed}`
        );
      }
      expect(isProcessAlive(pid)).toBe(true);

      const waiting = cli(project, 'gate', 'status', '--wait', '--json');
      await writeFile(join(lane, 'go'), '');
      const waited = json(await waiting);
      expect(waited).toMatchObject({
        relation: 'verified',
        running: [],
        died: null,
        result: { pass: true, durationMs: expect.any(Number) as number },
      });
      expect(waited['waitedMs']).toBeGreaterThan(0);
    } finally {
      await writeFile(join(lane, 'go'), '').catch(() => undefined);
    }
    await waitUntil(() => !isProcessAlive(pid), 'the detached gate to end');
    expect(await readFile(output, 'utf8')).toContain(
      `FIREFORGE-VERDICT: PASS result=verified commit=${commit}\n`
    );
  }, 180_000);
});

describe('fireforge gate --resume', () => {
  const entriesOf = (result: CliResult): Record<string, Record<string, unknown>> =>
    Object.fromEntries(
      (json(result)['entries'] as Record<string, unknown>[]).map((entry) => [
        String(entry['id']),
        entry,
      ])
    );

  /** A lane that is red while its flag file `.fireforge/<name>` exists, so a test can mend it without a new commit. */
  const flaky = (id: string, file: string, name: string): Record<string, unknown> => ({
    id,
    files: [file],
    validate: { command: ['node', 'tools/judge.mjs', `.fireforge/${name}`] },
  });

  async function flakyProject(
    names: readonly ('a' | 'b')[],
    gate: Record<string, unknown> = {}
  ): Promise<{ root: string; engine: string }> {
    const project = await patchProject({
      lanes: [
        names.includes('a') ? flaky('a', A, 'flaky-a') : LANE_A,
        names.includes('b') ? flaky('b', B, 'flaky-b') : LANE_B,
      ],
      ...gate,
    });
    await writeTree(project.root, {
      'tools/judge.mjs':
        'import { existsSync } from "node:fs";\nprocess.exit(existsSync(process.argv[2]) ? 1 : 0);\n',
    });
    await commitAll(project.root, 'a judge');
    await writeTree(
      project.root,
      Object.fromEntries(names.map((name) => [`.fireforge/flaky-${name}`, '']))
    );
    return project;
  }

  const mend = (project: { root: string }, name: string): Promise<void> =>
    rm(join(project.root, '.fireforge', `flaky-${name}`));

  it('runs again only what was red, keeps the artifacts and marks what it reused', async () => {
    const project = await flakyProject(['a'], {
      acceptance: [{ id: 'visual', reason: 'Look at lane b', evidence: ['lane:b'] }],
    });
    const red = await cli(project, 'gate');
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(red.stdout).toMatch(/^lane:a +fail .*host load 60 at the start/m);
    const commit = await head(project);
    expect(await tests(project.engine)).toEqual([A, B]);
    await mend(project, 'a');

    const resumed = await cli(project, 'gate', '--resume');
    expect(resumed.exitCode).toBe(ExitCode.SUCCESS);
    expect(resumed.stderr).toContain('Resuming the finished run of');
    expect(resumed.stdout).toMatch(/^lane:b +pass .*\[reused: it ran \d{4}-/m);
    expect(resumed.stdout).toMatch(/^lane:a +pass +\S+ +1 test file\(s\)$/m);
    expect(resumed.stdout).toContain(
      '1 entry reused from an earlier run of this commit, not run again: lane:b.'
    );
    expect(verdict(resumed)).toBe(
      `FIREFORGE-VERDICT: PASS result=pending commit=${commit} reused=lane:b accept=visual`
    );
    // Lane b did not run again, and the build the first run made still matches the engine.
    expect(await tests(project.engine)).toEqual([A, B, A]);
    expect(await buildCalls(project.engine)).toBe(1);
    const run = join(project.root, '.fireforge', 'gate', commit);
    expect(await exists(join(run, 'lane-b', 'output.log'))).toBe(true);
    expect(await exists(join(run, 'progress.json'))).toBe(false);

    const result = JSON.parse(await readFile(join(run, 'result.json'), 'utf8')) as {
      pass: boolean;
      entries: { id: string; reused?: boolean; ranAt?: string }[];
    };
    expect(result.pass).toBe(true);
    const lanes = Object.fromEntries(result.entries.map((entry) => [entry.id, entry]));
    expect(lanes['lane:b']).toMatchObject({ reused: true, ranAt: expect.any(String) as string });
    expect(lanes['lane:a']?.reused).toBeUndefined();
    expect(lanes['check']?.reused).toBeUndefined();

    // Evidence for an acceptance stands on the reused entry, and the pass verifies as a full result.
    const accepted = await cli(project, 'gate', 'accept', 'visual', '--note', 'fine');
    expect(accepted.exitCode).toBe(ExitCode.SUCCESS);
    const final = await cli(project, 'gate', '--json');
    expect(json(final)).toMatchObject({ outcome: 'verified', basis: 'recorded' });
    expect(entriesOf(final)['lane:b']).toMatchObject({ reused: true });
    expect(await refAt(project)).toBe(commit);
    expect(await tests(project.engine)).toEqual([A, B, A]);
  }, 240_000);

  it('continues a gate that was killed from the entries it recorded', async () => {
    const project = await flakyProject(['b']);
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.BUILD_ERROR);
    const commit = await head(project);
    const run = join(project.root, '.fireforge', 'gate', commit);
    const result = JSON.parse(await readFile(join(run, 'result.json'), 'utf8')) as {
      entries: { id: string }[];
    } & Record<string, unknown>;
    // The state a kill at lane b leaves: what ended before it, and no result.
    await rm(join(run, 'result.json'));
    await writeFile(
      join(run, 'progress.json'),
      JSON.stringify({
        commit,
        tree: result['tree'],
        tool: result['tool'],
        declaration: result['declaration'],
        pid: 2 ** 22 - 1,
        startedAt: new Date().toISOString(),
        full: true,
        total: 4,
        running: [{ id: 'lane:b', position: 4, since: new Date().toISOString() }],
        entries: result.entries.filter((entry) => entry.id !== 'lane:b'),
      })
    );
    // A run whose process is gone without a result: the status says so, and waits for nothing.
    const status = json(await cli(project, 'gate', 'status', '--wait', '--json'));
    expect(status['running']).toEqual([]);
    expect(status['died']).toMatchObject({
      pid: 2 ** 22 - 1,
      entries: ['lane:b'],
      ended: 3,
      total: 4,
    });
    expect((await cli(project, 'gate', 'status')).stdout).toMatch(
      /^The gate of HEAD that PID 4194303 ran \(started \S+\) ended without a verdict, at lane:b: 3 of 4 entries had ended\. "fireforge gate --resume" runs what did not pass\.$/m
    );
    await mend(project, 'b');

    const resumed = await cli(project, 'gate', '--resume', '--json');
    expect(resumed.stderr).toContain('Resuming the interrupted run of');
    expect(resumed.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(resumed)).toMatchObject({
      outcome: 'verified',
      resume: { reused: ['lane:a'], why: null },
    });
    expect(json(await cli(project, 'gate', 'status', '--json'))['died']).toBeNull();
    expect(await tests(project.engine)).toEqual([A, B, B]);
  }, 240_000);

  it('says why and runs everything when the recorded run does not match', async () => {
    const project = await flakyProject(['a']);
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.BUILD_ERROR);
    const commit = await head(project);
    const path = join(project.root, '.fireforge', 'gate', commit, 'result.json');
    const result = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    await writeFile(path, JSON.stringify({ ...result, tool: '0.0.0-other' }));

    const again = await cli(project, 'gate', '--resume', '--json');
    expect(again.stderr).toContain(
      'Not resuming: the recorded run was made by FireForge 0.0.0-other'
    );
    expect(json(again)).toMatchObject({
      resume: { reused: [], why: expect.stringContaining('0.0.0-other') as string },
    });
    expect(await tests(project.engine)).toEqual([A, B, A, B]);
  }, 240_000);

  it('reuses nothing once a control diff git does not track holds something else', async () => {
    const project = await flakyProject(['a'], {
      controls: [
        { id: 'guard', diff: '.fireforge/guard.diff', test: A, assertions: ['the guard holds'] },
      ],
    });
    await writeControl(project, '.fireforge/guard.diff', harness(), 'one mutation');
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.BUILD_ERROR);
    await mend(project, 'a');
    // The tree is the same commit, and the control now names another mutation.
    await writeControl(project, '.fireforge/guard.diff', harness(), 'another mutation');

    const resumed = await cli(project, 'gate', '--resume', '--json');
    expect(json(resumed)).toMatchObject({
      resume: { reused: [], why: expect.stringContaining('declaration') as string },
    });
  });

  /** Appends to the checkout's control record a newer run of `id` that stayed green with the mutation. */
  async function recordMissed(project: { root: string }, id: string): Promise<void> {
    const path = join(project.root, '.fireforge', 'gate', 'controls.json');
    const file = JSON.parse(await readFile(path, 'utf8')) as {
      runs: (Record<string, unknown> & { id?: string })[];
    };
    const last = file.runs.findLast((run) => run.id === id);
    file.runs.push({ ...last, at: new Date().toISOString(), outcome: 'missed' });
    await writeFile(path, JSON.stringify(file));
  }

  /** A project whose lane a is red until mended, with one control on test b that was caught on the commit. */
  async function carryingProject(
    gate: Record<string, unknown> = {}
  ): Promise<{ root: string; engine: string }> {
    const project = await flakyProject(['a'], {
      controls: [guard('guard', B, 'the guard holds')],
      ...gate,
    });
    await writeControl(project, 'tools/guard.diff', harness({ [B]: 'the guard holds' }), 'guard');
    await commitAll(project.root, 'a control');
    const caught = await cli(project, 'gate', '--lane', 'control:guard');
    expect(caught.exitCode).toBe(ExitCode.SUCCESS);
    return project;
  }

  const entryOf = (result: CliResult, id: string): Record<string, unknown> | undefined =>
    (json(result)['entries'] as Record<string, unknown>[]).find((entry) => entry['id'] === id);

  it('never takes a carried control from the run it resumes: its proof is asked for again', async () => {
    const project = await carryingProject();
    const red = await cli(project, 'gate', '--deep', '--json');
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(entryOf(red, 'control:guard')).toHaveProperty('carried');

    // The control was run here again since, and stayed green: the proof it was carried on is gone.
    await recordMissed(project, 'guard');
    await mend(project, 'a');
    const status = await cli(project, 'gate', 'status');
    expect(status.stdout).toContain('The last run of 1 of them did not catch the mutation:');
    expect(status.stdout).toContain('control:guard  missed');
    const resumed = await cli(project, 'gate', '--resume', '--deep', '--json');
    expect(resumed.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(resumed)).toMatchObject({ resume: { reused: ['lane:b'] } });
    expect(entryOf(resumed, 'control:guard')).toMatchObject({ status: 'pass', control: 'caught' });
    expect(entryOf(resumed, 'control:guard')).not.toHaveProperty('carried');
  }, 180_000);

  it('lets the recorded pass of a landing gate stand whatever a control showed since, and names that control', async () => {
    const project = await carryingProject({
      acceptance: [{ id: 'visual', reason: 'Look at lane b', evidence: ['lane:b'] }],
    });
    await mend(project, 'a');
    const pending = await cli(project, 'gate', '--json');
    expect(json(pending)).toMatchObject({ outcome: 'pending', owed: [] });
    expect(entryOf(pending, 'control:guard')).toBeUndefined();
    expect((await cli(project, 'gate', 'accept', 'visual', '--note', 'ok')).exitCode).toBe(
      ExitCode.SUCCESS
    );

    await recordMissed(project, 'guard');
    const again = await cli(project, 'gate', '--json');
    expect(again.stderr).not.toContain('does not answer this gate');
    expect(json(again)).toMatchObject({ outcome: 'verified', basis: 'recorded' });
    expect(json(again)['owed']).toMatchObject([{ id: 'guard', reason: 'missed' }]);
  }, 180_000);

  it('takes no recorded pass for a deep run once a control it carried has lost its proof', async () => {
    const project = await carryingProject({
      acceptance: [{ id: 'visual', reason: 'Look at lane b', evidence: ['lane:b'] }],
    });
    await mend(project, 'a');
    const pending = await cli(project, 'gate', '--deep', '--json');
    expect(json(pending)).toMatchObject({ outcome: 'pending' });
    expect(entryOf(pending, 'control:guard')).toHaveProperty('carried');
    await cli(project, 'gate', 'accept', 'visual', '--note', 'ok');

    await recordMissed(project, 'guard');
    const again = await cli(project, 'gate', '--deep', '--json');
    expect(again.stderr).toContain(
      'does not answer this gate: control:guard does not stand as caught now'
    );
    expect(json(again)).toMatchObject({ outcome: 'verified', basis: 'run', owed: [] });
    expect(entryOf(again, 'control:guard')).toMatchObject({ status: 'pass', control: 'caught' });
    expect(entryOf(again, 'control:guard')).not.toHaveProperty('carried');
  }, 180_000);

  it('runs every control under --all-controls, whatever was recorded, carried or reused', async () => {
    const project = await carryingProject({ documents: ['docs/**'] });
    await mend(project, 'a');
    const first = await cli(project, 'gate', '--deep', '--json');
    expect(json(first)).toMatchObject({ outcome: 'verified' });
    expect(entryOf(first, 'control:guard')).toHaveProperty('carried');

    // A documents-only commit needs the check alone, unless every control is asked for.
    await writeTree(project.root, { 'docs/notes.txt': 'words\n' });
    await commitAll(project.root, 'documents');
    const before = (await tests(project.engine)).length;
    const all = await cli(project, 'gate', '--all-controls', '--json');
    expect(all.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(all)).toMatchObject({ outcome: 'verified', basis: 'run' });
    expect(entryOf(all, 'control:guard')).toMatchObject({ status: 'pass', control: 'caught' });
    expect(entryOf(all, 'control:guard')).not.toHaveProperty('carried');
    expect((await tests(project.engine)).length).toBeGreaterThan(before);
  }, 180_000);

  it('takes a gate run as evidence only while the gate is declared as it was, with the files it names', async () => {
    const project = await flakyProject([], {
      controls: [
        { id: 'guard', diff: '.fireforge/guard.diff', test: B, assertions: ['the guard holds'] },
      ],
      acceptance: [{ id: 'visual', reason: 'Look at lane b', evidence: ['lane:b'] }],
    });
    await writeControl(project, '.fireforge/guard.diff', harness({ [B]: 'the guard holds' }), 'x');
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ outcome: 'pending' });
    // A file git ignores holds another mutation now: the recorded run is of another gate.
    await writeControl(project, '.fireforge/guard.diff', harness({ [B]: 'the guard holds' }), 'y');
    const refused = await cli(project, 'gate', 'accept', 'visual', '--note', 'ok');
    expect(refused.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(refused.stderr).toContain('gate-evidence-missing');
    expect(refused.stderr).toContain('made under another "gate" declaration');
  }, 180_000);

  it('shares no proof of a control from a gate whose checkout moved', async () => {
    const project = await patchProject(
      { lanes: [LANE_A], controls: [guard('guard', B, 'the guard holds')] },
      {
        check: {
          extraSteps: [
            {
              name: 'stray',
              command: [
                process.execPath,
                '-e',
                "if (require('fs').existsSync('.fireforge/arm')) require('fs').writeFileSync('stray.txt', 'x')",
              ],
            },
          ],
        },
      }
    );
    await writeTree(project.root, { 'tools/.keep': '' });
    await writeControl(project, 'tools/guard.diff', harness({ [B]: 'the guard holds' }), 'guard');
    await commitAll(project.root, 'a control');
    await writeTree(project.root, { '.fireforge/arm': '' });
    const moved = await cli(project, 'gate', '--deep');
    expect(moved.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(moved.stderr).toContain('gate-tree-moved');
    const shared = await git(project.root, ['for-each-ref', 'refs/fireforge/controls']);
    expect(shared.trim()).toBe('');
  }, 180_000);

  it('has nothing to resume on a commit no gate ran on', async () => {
    const project = await patchProject({ lanes: [LANE_A] });
    const fresh = await cli(project, 'gate', '--resume', '--json');
    expect(json(fresh)).toMatchObject({
      outcome: 'verified',
      resume: { reused: [], why: 'no full run of this commit is recorded in this checkout' },
    });
  });

  it('runs as it always did without --resume, and refuses it beside --lane', async () => {
    const project = await flakyProject(['a']);
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.BUILD_ERROR);
    await mend(project, 'a');
    const again = await cli(project, 'gate', '--json');
    expect(json(again)).toMatchObject({ outcome: 'verified', resume: null });
    expect(entriesOf(again)['lane:b']?.['reused']).toBeUndefined();
    expect(await tests(project.engine)).toEqual([A, B, A, B]);
    const refused = await cli(project, 'gate', '--lane', 'a', '--resume');
    expect(refused.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
  }, 240_000);
});

describe('fireforge gate and the host load', () => {
  it('notes the load on a red entry in the line and the JSON, and judges nothing by it', async () => {
    const project = await patchProject({ lanes: [LANE_A, LANE_B] }, {}, harness({ [A]: 'boom' }));
    const red = await cli(project, 'gate', '--json');
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    const entries = (json(red)['entries'] as Record<string, unknown>[]).map((entry) => entry);
    expect(entries.find((entry) => entry['id'] === 'lane:a')).toMatchObject({
      status: 'fail',
      load: { cpus: 4, start: 60, end: 60, busiest: { pid: 4242, name: 'clang', cpu: 310 } },
    });
    expect(entries.find((entry) => entry['id'] === 'lane:b')?.['load']).toBeUndefined();
    expect(entries.find((entry) => entry['id'] === 'build')?.['load']).toBeUndefined();
    const human = await cli(project, 'gate');
    expect(human.stdout).toContain(
      'host load 60 at the start, 60 at the end, on 4 CPUs (above the CPU count); busiest process outside this command: clang (PID 4242, 310% CPU)'
    );
    expect(verdict(human)).toMatch(
      /^FIREFORGE-VERDICT: FAIL result=failed reason=gate-failed failed=lane:a /
    );
  }, 240_000);
});
