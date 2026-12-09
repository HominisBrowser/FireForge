// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` through the CLI on a host that sleeps or loses its network while an
 * entry runs: which reds run once more, what the second run decides, and
 * which earlier run the next gate of the commit continues.
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { type HostPaths, hostPaths } from '../project/project.js';
import { cliJson as json, type CliResult, runCli } from '../testing/cli.js';
import { makeEngineProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import { readMachLog } from '../testing/firefox.js';
import { commitAll, git, initRepo } from '../testing/git.js';
import { harnessScript, TEST_ENGINE_FILES, TEST_PATHS } from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import type * as HostWatch from './hostWatch.js';

/** What the host did during each successive run of an entry, by entry ID; a run not listed saw nothing. */
const hostDid = vi.hoisted(() => new Map<string, HostWatch.Disturbance[][]>());
/** The least idle time each successive run of an entry reads, by entry ID; an entry with none reads nothing. */
const hostIdle = vi.hoisted(() => new Map<string, number[]>());
/** Whether the watch of an entry's latest run was asked to watch for input, by entry ID. */
const inputWatched = vi.hoisted(() => new Map<string, boolean>());

vi.mock('./hostWatch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HostWatch>();
  const decide: typeof actual.decide = (id, work, red, between, readers) =>
    actual.decide(id, work, red, between, {
      ...(readers?.input === true ? { input: true } : {}),
      watch: (options) => {
        inputWatched.set(id, options?.input === true);
        return {
          stop: () => Promise.resolve(hostDid.get(id)?.shift() ?? []),
          leastIdle: () => (options?.input === true ? hostIdle.get(id)?.shift() : undefined),
        };
      },
      back: () => Promise.resolve(true),
    });
  return { ...actual, decide };
});

vi.mock('./hostLoad.js', () => ({
  sampleLoad: () => ({ load: 1, cpus: 4 }),
  busiestOutsider: () => Promise.resolve(undefined),
}));

const dir = useTempDir();
useMachSandbox();
beforeEach(() => {
  hostDid.clear();
  hostIdle.clear();
  inputWatched.clear();
});

const { browserA: A, browserB: B } = TEST_PATHS;
const REF = 'refs/fireforge/verified';
const LOST: HostWatch.Disturbance[] = [{ kind: 'network-lost', after: 1500, seconds: 40 }];
const SLEPT: HostWatch.Disturbance[] = [{ kind: 'suspended', after: 60, seconds: 600 }];
const DARK: HostWatch.Disturbance[] = [{ kind: 'display-asleep', after: 30 }];
const TYPED: HostWatch.Disturbance[] = [{ kind: 'input', after: 12, seconds: 0 }];

const host = (): HostPaths => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });

const cli = (project: { root: string }, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: host().root } });

const verdict = (result: CliResult): string => result.stdout.trimEnd().split('\n').at(-1) ?? '';

const head = async (project: { root: string }): Promise<string> =>
  (await git(project.root, ['rev-parse', 'HEAD'])).trim();

const refAt = async (project: { root: string }): Promise<string> =>
  (await git(project.root, ['rev-parse', '--verify', '--quiet', REF]).catch(() => '')).trim();

const tests = async (engine: string): Promise<string[]> =>
  (await readMachLog(engine)).flatMap((call) =>
    (call.args[0] === 'mochitest' ? [A, B] : []).filter((file) => call.args.includes(file))
  );

type Entry = Record<string, unknown> & { id: string };

const recorded = async (project: { root: string }): Promise<Record<string, Entry>> => {
  const path = join(project.root, '.fireforge', 'gate', await head(project), 'result.json');
  const result = JSON.parse(await readFile(path, 'utf8')) as { entries: Entry[] };
  return Object.fromEntries(result.entries.map((entry) => [entry.id, entry]));
};

/**
 * A committed project with lanes `a` and `b`. Lane `a` is red for as many
 * runs as `.fireforge/reds-a` says, so a test makes it red once or twice
 * without a new commit. With `redB`, the test file of lane `b` fails an
 * assertion in every run, and its log says when the file ended.
 */
async function project(
  redsOfA: number,
  redB = false,
  headedA = false
): Promise<{ root: string; engine: string }> {
  await seedPristine(host(), {
    ...TEST_ENGINE_FILES,
    '.mach-state/script-mochitest.json': JSON.stringify({
      byArg: {
        [A]: harnessScript([A]),
        [B]: harnessScript([B], redB ? { [B]: 'the tile is shown' } : {}),
      },
    }),
  });
  const made = await makeEngineProject(dir(), {
    config: {
      test: { mochitestPorts: 'auto' },
      // Red for as many runs as `.fireforge/reds-check` says.
      check: {
        extraSteps: [
          { name: 'judge', command: ['node', 'tools/judge.mjs', '.fireforge/reds-check'] },
        ],
      },
      gate: {
        documents: ['*.md'],
        lanes: [
          {
            id: 'a',
            files: [A],
            ...(headedA ? { headed: true } : {}),
            validate: { command: ['node', 'tools/judge.mjs', '.fireforge/reds-a'] },
          },
          { id: 'b', files: [B] },
        ],
      },
    },
    files: {
      '.gitignore': 'engine/\n.fireforge/\n',
      'tools/judge.mjs': [
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        'const file = process.argv[2];',
        'const left = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;',
        'if (left > 0) {',
        '  writeFileSync(file, String(left - 1));',
        '  process.exit(1);',
        '}',
        '',
      ].join('\n'),
    },
  });
  expect((await cli(made, 'download')).exitCode).toBe(ExitCode.SUCCESS);
  await initRepo(made.root);
  await commitAll(made.root, 'lanes');
  await writeTree(made.root, { '.fireforge/reds-a': String(redsOfA) });
  return { root: made.root, engine: join(made.root, 'engine') };
}

describe('fireforge gate on a host that was disturbed', () => {
  it('runs a lane that was red while the network was away once more, and its pass stands', async () => {
    const made = await project(1);
    hostDid.set('lane:a', [LOST]);
    const result = await cli(made, 'gate');
    // The gate's own lines say which entry was red when this is not a pass.
    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(ExitCode.SUCCESS);
    expect(result.stderr).toContain(
      'Gate: lane:a was red while the network went away 25m 0s in for 40s, which says nothing about the commit; it runs once more.'
    );
    expect(result.stdout).toMatch(
      /^lane:a +pass .*\[ran twice: the first run was red \(1 test file\(s\), reason=\S+\) while the network went away 25m 0s in for 40s; its output is in disturbed\/lane-a\]$/m
    );
    const commit = await head(made);
    expect(verdict(result)).toBe(
      `FIREFORGE-VERDICT: PASS result=verified commit=${commit} rerun=lane:a`
    );
    expect(await refAt(made)).toBe(commit);
    expect(await tests(made.engine)).toEqual([A, A, B]);
    const run = join(made.root, '.fireforge', 'gate', commit);
    expect(await exists(join(run, 'lane-a', 'output.log'))).toBe(true);
    expect(await exists(join(run, 'disturbed', 'lane-a', 'output.log'))).toBe(true);
    const entries = await recorded(made);
    expect(entries['lane:a']).toMatchObject({
      status: 'pass',
      rerun: { disturbed: LOST, artifacts: 'disturbed/lane-a' },
    });
    expect(entries['lane:a']?.['blocked']).toBeUndefined();
    expect(entries['lane:b']?.['rerun']).toBeUndefined();
  }, 240_000);

  it('runs a lane that was red while no display was awake once more, and records what it saw', async () => {
    const made = await project(1);
    hostDid.set('lane:a', [DARK]);
    const result = await cli(made, 'gate');
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(result.stdout).toMatch(
      /^lane:a +pass .*while no display was awake 30s in and none woke; its output is in disturbed\/lane-a\]$/m
    );
    expect((await recorded(made))['lane:a']).toMatchObject({ rerun: { disturbed: DARK } });
    // The recorded result is read back with what the host did in it.
    const status = json(await cli(made, 'gate', 'status', '--json'));
    expect(status['result']).toMatchObject({ pass: true });
    expect(await tests(made.engine)).toEqual([A, A, B]);
  }, 240_000);

  it('runs a headed lane that was red while input reached the host once more, and records what it saw', async () => {
    const made = await project(1, false, true);
    hostDid.set('lane:a', [TYPED]);
    const result = await cli(made, 'gate');
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(result.stderr).toContain(
      'Gate: lane:a was red while input reached the host 12s in, which says nothing about the commit; it runs once more.'
    );
    expect((await recorded(made))['lane:a']).toMatchObject({
      status: 'pass',
      rerun: { disturbed: TYPED },
    });
    // Input is watched for the headed lane and for no other entry.
    expect(inputWatched.get('lane:a')).toBe(true);
    expect(inputWatched.get('lane:b')).toBe(false);
    expect(inputWatched.get('build')).toBe(false);
    expect(await tests(made.engine)).toEqual([A, A, B]);
  }, 240_000);

  it('notes the least time since the last input on a headed red nobody disturbed, and runs it no more than once', async () => {
    const made = await project(1, false, true);
    hostIdle.set('lane:a', [480]);
    const result = await cli(made, 'gate');
    expect(result.exitCode).toBe(ExitCode.BUILD_ERROR);
    const entry = (await recorded(made))['lane:a'];
    expect(entry).toMatchObject({ status: 'fail', load: { idle: 480 } });
    expect(entry?.['rerun']).toBeUndefined();
    expect(result.stdout).toContain("least time since the host's last input while it ran: 480 s");
    expect(await tests(made.engine)).toEqual([A, B]);
  }, 240_000);

  it('watches no input for a lane without a window', async () => {
    const made = await project(1);
    hostIdle.set('lane:a', [3]);
    const result = await cli(made, 'gate');
    expect(result.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(inputWatched.get('lane:a')).toBe(false);
    expect((await recorded(made))['lane:a']?.['load']).not.toHaveProperty('idle');
  }, 240_000);

  it('lets a red stand whose failing test file had ended before the network went away', async () => {
    const made = await project(0, true);
    hostDid.set('lane:b', [LOST]);
    const result = await cli(made, 'gate');
    expect(result.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(verdict(result)).toBe(
      `FIREFORGE-VERDICT: FAIL result=failed reason=gate-failed failed=lane:b commit=${await head(made)}`
    );
    const why = `the host was disturbed only after the failing tests had ended: ${B} ended 0s in, and the network went away 25m 0s in for 40s`;
    expect(result.stdout).toContain(`reason=test-failures [not run again: ${why}`);
    expect(result.stderr).not.toContain('it runs once more');
    expect(await tests(made.engine)).toEqual([A, B]);
    expect((await recorded(made))['lane:b']).toMatchObject({ status: 'fail', notExcused: why });
    expect((await recorded(made))['lane:b']?.['rerun']).toBeUndefined();
  }, 240_000);

  it('does not run a pass again, whatever the host did meanwhile', async () => {
    const made = await project(0);
    hostDid.set('lane:a', [SLEPT]);
    hostDid.set('build', [LOST]);
    const result = await cli(made, 'gate', '--json');
    expect(json(result)).toMatchObject({ outcome: 'verified' });
    expect(await tests(made.engine)).toEqual([A, B]);
    expect((await recorded(made))['lane:a']?.['rerun']).toBeUndefined();
  }, 240_000);

  it('reads a second red on a quiet host as the commit being red', async () => {
    const made = await project(2);
    hostDid.set('lane:a', [LOST, []]);
    const result = await cli(made, 'gate');
    expect(result.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(verdict(result)).toMatch(
      /^FIREFORGE-VERDICT: FAIL result=failed reason=gate-failed failed=lane:a commit=\S+ rerun=lane:a$/
    );
    expect(result.stdout).toMatch(/^lane:a +fail .*\[ran twice: /m);
    expect(await tests(made.engine)).toEqual([A, A, B]);
    expect(await refAt(made)).toBe('');
    // A run that judged something red is not continued: the next gate runs everything.
    const again = await cli(made, 'gate', '--json');
    expect(json(again)).toMatchObject({ outcome: 'verified', resume: null });
    expect(await tests(made.engine)).toEqual([A, A, B, A, B]);
  }, 240_000);

  it('reads a red on a host disturbed twice as no judgement, and the next gate continues the run', async () => {
    const made = await project(2);
    hostDid.set('lane:a', [LOST, SLEPT]);
    const blocked = await cli(made, 'gate');
    expect(blocked.exitCode).toBe(ExitCode.INCONCLUSIVE);
    const commit = await head(made);
    expect(verdict(blocked)).toBe(
      `FIREFORGE-VERDICT: FAIL result=failed reason=gate-host-disturbed failed=lane:a blocked=lane:a commit=${commit} rerun=lane:a`
    );
    expect(blocked.stdout).toMatch(/^lane:a +blocked .*the host did not run for 10m 0s, 1m 0s in/m);
    expect(blocked.stderr).toContain(
      'Run the gate again on a host that stays awake and online; what passed is not run again.'
    );
    expect(await tests(made.engine)).toEqual([A, A, B]);
    expect(await refAt(made)).toBe('');
    expect((await cli(made, 'gate', 'status')).stdout).toContain(': lane:a blocked.');

    const continued = await cli(made, 'gate', '--json');
    expect(continued.stderr).toContain('Continuing the blocked run of');
    expect(continued.stderr).toContain('"fireforge gate --fresh" runs everything.');
    expect(json(continued)).toMatchObject({
      outcome: 'verified',
      resume: { reused: ['lane:b'], why: null },
    });
    expect(await tests(made.engine)).toEqual([A, A, B, A]);
    expect(await refAt(made)).toBe(commit);
  }, 240_000);

  it('watches the check of a documents-only commit too', async () => {
    const made = await project(0);
    expect((await cli(made, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    await writeTree(made.root, { 'NOTES.md': 'words\n' });
    const documents = await commitAll(made.root, 'documents');
    await writeTree(made.root, { '.fireforge/reds-check': '1' });
    hostDid.set('check', [SLEPT]);
    const light = await cli(made, 'gate', '--json');
    expect(json(light)).toMatchObject({
      outcome: 'verified',
      basis: 'documents',
      entries: [{ id: 'check', status: 'pass', rerun: { disturbed: SLEPT } }],
    });
    expect(await refAt(made)).toBe(documents);

    // On a quiet host the same red is the commit's.
    await writeTree(made.root, { 'MORE.md': 'words\n' });
    await commitAll(made.root, 'more documents');
    await writeTree(made.root, { '.fireforge/reds-check': '1' });
    const red = await cli(made, 'gate', '--json');
    expect(red.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(await refAt(made)).toBe(documents);
  }, 240_000);

  it('runs everything with --fresh, which --resume and --lane refuse beside them', async () => {
    const made = await project(2);
    hostDid.set('lane:a', [LOST, SLEPT]);
    expect((await cli(made, 'gate')).exitCode).toBe(ExitCode.INCONCLUSIVE);
    const fresh = await cli(made, 'gate', '--fresh', '--json');
    expect(json(fresh)).toMatchObject({ outcome: 'verified', resume: null });
    expect(await tests(made.engine)).toEqual([A, A, B, A, B]);
    expect((await cli(made, 'gate', '--fresh', '--resume')).exitCode).toBe(
      ExitCode.INVALID_ARGUMENT
    );
    expect((await cli(made, 'gate', '--fresh', '--lane', 'a')).exitCode).toBe(
      ExitCode.INVALID_ARGUMENT
    );
  }, 240_000);
});

describe('fireforge gate after a gate that was killed', () => {
  /** Leaves what a kill at lane `b` leaves: the entries that ended before it, and no result. */
  async function killAtB(made: { root: string }, keep: (entry: Entry) => boolean): Promise<void> {
    const run = join(made.root, '.fireforge', 'gate', await head(made));
    const result = JSON.parse(await readFile(join(run, 'result.json'), 'utf8')) as {
      entries: Entry[];
    } & Record<string, unknown>;
    await rm(join(run, 'result.json'));
    await writeFile(
      join(run, 'progress.json'),
      JSON.stringify({
        commit: result['commit'],
        tree: result['tree'],
        tool: result['tool'],
        declaration: result['declaration'],
        pid: 2 ** 22 - 1,
        startedAt: new Date().toISOString(),
        full: true,
        total: 4,
        current: { id: 'lane:b', position: 4, since: new Date().toISOString() },
        entries: result.entries.filter(keep),
      })
    );
  }

  it('continues it without being asked when nothing in it was red', async () => {
    const made = await project(2);
    hostDid.set('lane:a', [LOST, SLEPT]);
    expect((await cli(made, 'gate')).exitCode).toBe(ExitCode.INCONCLUSIVE);
    // Killed while lane b ran, after lane a had passed.
    await killAtB(made, (entry) => entry.id !== 'lane:b');
    const run = join(made.root, '.fireforge', 'gate', await head(made));
    const progress = JSON.parse(await readFile(join(run, 'progress.json'), 'utf8')) as {
      entries: Entry[];
    };
    progress.entries = progress.entries.map((entry) =>
      entry.id === 'lane:a'
        ? { id: 'lane:a', status: 'pass', detail: 'ok', durationMs: 1, artifacts: 'lane-a' }
        : entry
    );
    await writeFile(join(run, 'progress.json'), JSON.stringify(progress));

    const continued = await cli(made, 'gate', '--json');
    expect(continued.stderr).toContain('Continuing the interrupted run of');
    expect(json(continued)).toMatchObject({
      outcome: 'verified',
      resume: { reused: ['lane:a'], why: null },
    });
    expect(await tests(made.engine)).toEqual([A, A, B, B]);
  }, 240_000);

  it('runs everything when an entry in it was red', async () => {
    const made = await project(1);
    expect((await cli(made, 'gate')).exitCode).toBe(ExitCode.BUILD_ERROR);
    await killAtB(made, (entry) => entry.id !== 'lane:b');
    const again = await cli(made, 'gate', '--json');
    expect(again.stderr).not.toContain('Continuing');
    expect(json(again)).toMatchObject({ outcome: 'verified', resume: null });
    expect(await tests(made.engine)).toEqual([A, B, A, B]);
  }, 240_000);
});
