// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` through the CLI over the stand-in mach, for the lanes of one gate
 * run from one queue in the built workspaces of the pool that are free.
 */
import { appendFile, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readHostLocks, withCompileLocks } from '../engine/hostLocks.js';
import { listWorkspaces } from '../engine/pool.js';
import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { acquireLock } from '../kernel/lock.js';
import { cliJson as json, type CliResult, startCli } from '../testing/cli.js';
import { makeSourceProject, seedPristine } from '../testing/engine.js';
import { type MachScript, readMachLog } from '../testing/firefox.js';
import { entries, type Entry, entry, head, useGateHost } from '../testing/gate.js';
import { commitAll, git } from '../testing/git.js';
import {
  harnessScript,
  scratchMutation,
  TEST_ENGINE_FILES,
  TEST_PATHS,
} from '../testing/harness.js';
import { paintPng } from '../testing/png.js';
import type { StartedProcess } from '../testing/script.js';
import { writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';

const { dir, host, cli } = useGateHost();

const { browserA: A, browserB: B } = TEST_PATHS;
const LANE_A = { id: 'a', files: [A] };
const LANE_B = { id: 'b', files: [B] };
const SCRIPT = '.mach-state/script-mochitest.json';
/** The header the check asks of a file the project adds. */
const HEADER = '/* SPDX-License-Identifier: EUPL-1.2 */\n';

const engineOf = (name: string): string => join(host().workspaces, name, 'engine');

/** The file a held test file waits for, and where the stand-in mach records when its calls ran. */
const go = (file: string): string => join(dir(), file === A ? 'go-a' : 'go-b');
const release = async (...files: string[]): Promise<void> => {
  for (const file of files) await writeFile(go(file), '');
};
const timesLog = (): string => join(dir(), 'times.jsonl');

/**
 * Each test file passes unless `reds` names the assertion it fails at; a
 * file in `hold` stays at work until it is released.
 */
const harness = (
  options: { reds?: Readonly<Record<string, string>>; hold?: readonly string[] } = {}
): MachScript => ({
  byArg: Object.fromEntries(
    [A, B].map((file) => [
      file,
      {
        ...harnessScript([file], options.reds ?? {}),
        timesLog: timesLog(),
        ...(options.hold?.includes(file) === true ? { waitFor: go(file) } : {}),
      },
    ])
  ),
});

/** One harness call the stand-in mach made, from start to end. */
interface Call {
  engine: string;
  file: string;
  started: number;
  ended: number;
}

/** The harness calls that ended, in the order they ended. */
async function calls(): Promise<Call[]> {
  const text = await readFile(timesLog(), 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Omit<Call, 'file'> & { args: string[] })
    .flatMap((call) =>
      [A, B]
        .filter((file) => call.args.includes(file))
        .map((file) => ({
          engine: call.engine,
          file,
          started: call.started,
          ended: call.ended,
        }))
    );
}

/** The test files a workspace's harness was started for, in order. */
const tests = async (name: string): Promise<string[]> =>
  (await readMachLog(engineOf(name))).flatMap((call) =>
    (call.args[0] === 'mochitest' ? [A, B] : []).filter((file) => call.args.includes(file))
  );

/** Waits until the harness was started for each of `files` once more than `before` says. */
const atWork = (files: readonly string[], before = 0): Promise<void> =>
  waitUntil(
    async () => {
      const all = [...(await tests('w1')), ...(await tests('w2'))];
      return files.every((file) => all.filter((ran) => ran === file).length > before);
    },
    `the harness to be at work on ${files.join(' and ')}`
  );

/** A committed source-mode project with the scripted harness, built in `w1` and `w2`. */
async function sourceProject(
  gate: Record<string, unknown>,
  script: MachScript = harness(),
  more: { files?: Record<string, string | Uint8Array>; config?: Record<string, unknown> } = {}
): Promise<{ root: string }> {
  await seedPristine(host(), { ...TEST_ENGINE_FILES, [SCRIPT]: JSON.stringify(script) });
  const project = await makeSourceProject(dir(), {
    files: more.files ?? {},
    config: { test: { mochitestPorts: 'auto' }, gate, ...more.config },
  });
  expect((await cli(project, 'build')).exitCode).toBe(ExitCode.SUCCESS);
  expect((await cli(project, 'workspace', 'add', 'w2', '--build')).exitCode).toBe(ExitCode.SUCCESS);
  return project;
}

/** Sets keys of the `gate` section in the working tree. */
async function setGate(project: { root: string }, keys: Record<string, unknown>): Promise<void> {
  const path = join(project.root, 'fireforge.json');
  const config = JSON.parse(await readFile(path, 'utf8')) as { gate: Record<string, unknown> };
  Object.assign(config.gate, keys);
  await writeFile(path, JSON.stringify(config));
}

const runDir = (project: { root: string }, commit: string): string =>
  join(project.root, '.fireforge', 'gate', commit);

/** The entries a running gate of the commit has recorded as ended. */
const recorded = async (project: { root: string }, commit: string): Promise<string[]> =>
  (
    JSON.parse(
      await readFile(join(runDir(project, commit), 'progress.json'), 'utf8').catch(() => '{}')
    ) as { entries?: { id: string }[] }
  ).entries?.map((each) => each.id) ?? [];

const noHolders = async (): Promise<void> => {
  for (const workspace of await listWorkspaces(host())) expect(workspace.holders).toEqual([]);
};

describe('fireforge gate and lanes in several workspaces', () => {
  it('runs two lanes in two workspaces at once, each in its own engine, and names both while they run', async () => {
    const shots = {
      ...LANE_B,
      validate: { command: ['node', 'tools/capture.mjs', '{artifacts}/captures'] },
      scenes: { dir: '{artifacts}/captures' },
    };
    const project = await sourceProject(
      { laneWorkers: 2, lanes: [LANE_A, shots] },
      harness({ hold: [A, B] }),
      {
        files: {
          'tools/capture.mjs':
            'import { cpSync, mkdirSync } from "node:fs";\n' +
            'mkdirSync(process.argv[2], { recursive: true });\n' +
            'cpSync("shots/home.png", process.argv[2] + "/home.png");\n',
          'shots/home.png': paintPng(20, 10, () => [100, 100, 100, 255]),
        },
      }
    );
    const commit = await head(project);
    const started = cli(project, 'gate', '--json');
    let done: CliResult;
    try {
      await atWork([A, B]);
      // Both are at work: the status names each with the workspace it runs in.
      const status = json(await cli(project, 'gate', 'status', '--json'));
      const [running] = status['running'] as {
        entry: Record<string, unknown>;
        entries: { id: string }[];
      }[];
      expect(running).toMatchObject({ kind: 'full', commit });
      // In the order they started, which the two workspaces decide between them.
      expect([...(running?.entries ?? [])].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
        {
          id: 'lane:a',
          position: 3,
          total: 4,
          since: expect.any(String) as unknown,
          workspace: 'w1',
        },
        {
          id: 'lane:b',
          position: 4,
          total: 4,
          since: expect.any(String) as unknown,
          workspace: 'w2',
        },
      ]);
      // The entry the gate is on is the one that started first, in the form it always had.
      expect(running?.entry).toMatchObject({ id: running?.entries[0]?.id });
      expect(Object.keys(running?.entry ?? {}).sort()).toEqual([
        'id',
        'position',
        'since',
        'total',
      ]);
      const human = (await cli(project, 'gate', 'status')).stdout;
      expect(human).toMatch(
        /is running in this checkout: PID \d+, since \S+, on lane:[ab] \(.*\) and lane:[ab] \(.*\)\./
      );
      expect(human).toMatch(/lane:a \(entry 3 of 4, since \S+, in w1\)/);
      expect(human).toMatch(/lane:b \(entry 4 of 4, since \S+, in w2\)/);
      // Every workspace the gate holds is named: in the pool and for the worktree.
      const listed = json(await cli(project, 'workspace', 'list', '--json'))['workspaces'] as {
        name: string;
        leased: boolean;
        leases: { command: string }[];
      }[];
      expect(
        listed.filter((workspace) => workspace.leased).map((workspace) => workspace.name)
      ).toEqual(['w1', 'w2']);
      expect(listed.flatMap((workspace) => workspace.leases.map((lease) => lease.command))).toEqual(
        ['gate', 'gate']
      );
      const worktrees = json(await cli(project, 'worktree', 'list', '--json'))['worktrees'] as {
        running: Record<string, unknown>[];
      }[];
      expect(worktrees[0]?.running).toMatchObject([{ command: 'gate', workspace: 'w1, w2' }]);
      const gate = worktrees[0]?.running[0]?.['gate'] as { entries: { id: string }[] };
      expect(gate.entries.map((each) => each.id).sort()).toEqual(['lane:a', 'lane:b']);
      const rows = (await cli(project, 'worktree', 'list')).stdout;
      expect(rows).toMatch(/gate PID \d+ \(w1, w2, on lane:[ab], \d of 4, on lane:[ab], \d of 4\)/);
      expect(rows).toContain('on lane:a, 3 of 4');
      expect(rows).toContain('on lane:b, 4 of 4');
    } finally {
      await release(A, B);
      done = await started;
    }
    expect(done.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(done)).toMatchObject({ outcome: 'verified', basis: 'run' });
    // The summary is in the order declared.
    expect(entries(done).map((each) => each.id)).toEqual(['check', 'build', 'lane:a', 'lane:b']);
    expect(done.stderr).toMatch(
      /Gate: (?:2 entries run in 2 workspaces at once \("w1", "w2"\)|workspace "w2" joined the lanes\.)/
    );

    // The stand-in mach's own records: each lane in its own engine, and the two calls overlapped.
    const [first, second] = [A, B].map(async (file) =>
      (await calls()).find((call) => call.file === file)
    );
    const a = await first;
    const b = await second;
    expect(a?.engine).toBe(engineOf('w1'));
    expect(b?.engine).toBe(engineOf('w2'));
    expect(a?.started).toBeLessThan(b?.ended ?? 0);
    expect(b?.started).toBeLessThan(a?.ended ?? 0);
    expect(await tests('w1')).toEqual([A]);
    expect(await tests('w2')).toEqual([B]);
    for (const [name, file] of [
      ['w1', A],
      ['w2', B],
    ] as const) {
      const call = (await readMachLog(engineOf(name))).find((each) => each.args.includes(file));
      expect(call?.env['FIREFORGE_TEST_ENGINE']).toBe(engineOf(name));
    }
    // What a lane passed names the engine it ran in, for the controls.
    expect(
      JSON.parse(await readFile(join(runDir(project, commit), 'lane-b', 'green.json'), 'utf8'))
    ).toMatchObject([{ from: 'lane:b', engineDir: engineOf('w2') }]);

    // What each lane logged stands together: its own harness output and none of the other's.
    const blocks = done.stderr.split(/^> Gate: (?=lane:)/m).slice(1);
    expect(blocks.map((block) => block.split('\n')[0]).sort()).toEqual(['lane:a', 'lane:b']);
    for (const block of blocks) {
      const [mine, other] = block.startsWith('lane:a') ? [A, B] : [B, A];
      expect(block).toContain(`TEST_START: ${mine}`);
      expect(block).not.toContain(`TEST_START: ${other}`);
    }
    expect(done.stderr).toContain('Gate: lane:b runs in workspace "w2".');
    await noHolders();

    // The lane that ran in the spare had its scenes stored, and the next commit is compared with them.
    expect(entry(done, 'lane:b')).toMatchObject({ detail: '1 test file(s), no scene baseline' });
    const [repository = ''] = await readdir(host().scenes);
    expect(await readdir(join(host().scenes, repository, commit, 'b'))).toContain('home.png');
    await writeTree(project.root, { 'shots/home.png': paintPng(20, 10, () => [255, 0, 0, 255]) });
    await commitAll(project.root, 'another picture');
    const next = await cli(project, 'gate', '--json');
    expect(json(next)).toMatchObject({ outcome: 'verified' });
    expect(entry(next, 'lane:b')).toMatchObject({
      detail: '1 test file(s), scenes-changed=1',
      scenes: { baseline: commit, differing: 1 },
    });
    // That run hands out the lanes by the times the first one recorded, so either workspace ran the lane.
    const ranB = [...(await tests('w1')), ...(await tests('w2'))].filter((file) => file === B);
    expect(ranB).toHaveLength(2);
  }, 400_000);

  it('runs the lanes in turn, without waiting, when no second built workspace is free', async () => {
    const project = await sourceProject({ laneWorkers: 2, lanes: [LANE_A, LANE_B] });
    const lease = await acquireLock(join(host().locks, 'workspace-w2'), {
      info: { command: 'build' },
    });
    let ran: CliResult;
    try {
      ran = await cli(project, 'gate', '--json');
    } finally {
      await lease.release();
    }
    expect(ran.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(ran)).toMatchObject({ outcome: 'verified' });
    expect(ran.stderr).not.toContain('at once');
    expect(ran.stderr).not.toContain('Waiting for');
    expect(await tests('w1')).toEqual([A, B]);
    expect(await tests('w2')).toEqual([]);
    const [a, b] = await calls();
    expect(a?.ended).toBeLessThanOrEqual(b?.started ?? 0);
  }, 400_000);

  it('runs the lanes in turn by default and with laneWorkers at 1, and a feedback run of two lanes shares the workspaces', async () => {
    const project = await sourceProject({ lanes: [LANE_A, LANE_B] });
    const feedback = (): Promise<CliResult> =>
      cli(project, 'gate', '--lane', 'a', '--lane', 'b', '--json');

    /** What a run added to the harness calls of each workspace, the workspace that ran any first. */
    let seen = { w1: 0, w2: 0 };
    const added = async (): Promise<string[][]> => {
      const now = { w1: await tests('w1'), w2: await tests('w2') };
      const fresh = [now.w1.slice(seen.w1), now.w2.slice(seen.w2)];
      seen = { w1: now.w1.length, w2: now.w2.length };
      return fresh.sort((a, b) => b.length - a.length);
    };
    /** Whether no harness call of the last `count` began before the one before it had ended. */
    const inTurn = async (count: number): Promise<boolean> => {
      const last = (await calls()).slice(-count);
      return last.every(
        (call, index) => index === 0 || (last[index - 1]?.ended ?? 0) <= call.started
      );
    };

    const byDefault = await feedback();
    expect(byDefault.exitCode).toBe(ExitCode.SUCCESS);
    expect(byDefault.stderr).not.toContain('at once');
    // Both lanes in one workspace, one after the other; the other workspace ran nothing.
    expect(await added()).toEqual([[A, B], []]);
    expect(await inTurn(2)).toBe(true);

    await setGate(project, { laneWorkers: 1 });
    const one = await feedback();
    expect(one.exitCode).toBe(ExitCode.SUCCESS);
    expect(one.stderr).not.toContain('at once');
    expect(await added()).toEqual([[A, B], []]);
    expect(await inTurn(2)).toBe(true);

    await setGate(project, { laneWorkers: 2 });
    const shared = await feedback();
    expect(shared.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(shared)).toMatchObject({ outcome: 'feedback', pass: true });
    expect(shared.stderr).toMatch(
      /Gate: (?:2 entries run in 2 workspaces at once|workspace "w2" joined the lanes\.)/
    );
    expect(entries(shared).map((each) => each.id)).toEqual(['build', 'lane:a', 'lane:b']);
    // One lane in each workspace.
    expect((await added()).map((files) => files.length)).toEqual([1, 1]);
    // One lane alone asks for no second workspace.
    const single = await cli(project, 'gate', '--lane', 'b', '--json');
    expect(single.stderr).not.toContain('at once');
    expect(await added()).toEqual([[B], []]);
    await noHolders();
  }, 400_000);

  it('names the entries of a feedback run with their workspaces while it runs, and nothing of it once it ended', async () => {
    const project = await sourceProject(
      { laneWorkers: 2, lanes: [LANE_A, LANE_B] },
      harness({ hold: [A, B] })
    );
    const commit = await head(project);
    const started = cli(project, 'gate', '--lane', 'a', '--lane', 'b', '--json');
    try {
      await atWork([A, B]);
      const [running] = json(await cli(project, 'gate', 'status', '--json'))['running'] as {
        entries: { id: string }[];
      }[];
      expect(running).toMatchObject({ kind: 'feedback', commit: null, onHead: false });
      expect([...(running?.entries ?? [])].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
        {
          id: 'lane:a',
          position: 2,
          total: 3,
          since: expect.any(String) as unknown,
          workspace: 'w1',
        },
        {
          id: 'lane:b',
          position: 3,
          total: 3,
          since: expect.any(String) as unknown,
          workspace: 'w2',
        },
      ]);
      const human = (await cli(project, 'gate', 'status')).stdout;
      expect(human).toMatch(
        /^A feedback run of "gate --lane" is running in this checkout: PID \d+, since \S+, on lane:[ab] \(.*\) and lane:[ab] \(.*\)\.$/m
      );
      expect(human).toContain('lane:b (entry 3 of 3, since ');
      expect(human).toMatch(/lane:a \(entry 2 of 3, since \S+, in w1\)/);
      // It is no run of the commit: nothing a later gate could resume or take for a result.
      expect(await recorded(project, commit)).toEqual([]);
    } finally {
      await release(A, B);
    }
    expect(json(await started)).toMatchObject({ outcome: 'feedback', pass: true });
    const after = json(await cli(project, 'gate', 'status', '--json'));
    // What stays of it says how it ended, as a feedback run and no result of the commit.
    expect(after).toMatchObject({
      running: [],
      died: null,
      result: null,
      feedback: [{ pass: true, total: 3, endedAt: expect.any(String) as unknown }],
    });
    expect(await recorded(project, commit)).toEqual([]);
  }, 400_000);

  it('gives a spare the build that catches up when it compiles nothing, runs nothing in one whose build would compile sources, and verifies either way', async () => {
    const project = await sourceProject({ laneWorkers: 2, lanes: [LANE_A, LANE_B] });
    const builds = async (name: string): Promise<string[][]> =>
      (await readMachLog(engineOf(name)))
        .filter((call) => call.args[0] === 'build')
        .map((call) => call.args);

    // A front-end file the second workspace's build has not seen.
    await writeTree(project.root, {
      'src/browser/base/content/extra.js': `${HEADER}export {};\n`,
    });
    await commitAll(project.root, 'a front-end file');
    const before = (await builds('w2')).length;
    const ui = await cli(project, 'gate', '--json');
    expect(ui.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(ui)).toMatchObject({ outcome: 'verified' });
    expect(ui.stderr).toContain('Gate: workspace "w2" gets a UI build before it runs lanes.');
    expect((await builds('w2'))[before]).toEqual(['build', 'faster']);
    expect([...(await tests('w1')), ...(await tests('w2'))].sort()).toEqual([A, B].sort());

    // A moz.build that lists one more script module: no source is compiled, so the spare is built and works.
    const mozbuild = 'browser/base/moz.build';
    expect((await cli(project, 'override', mozbuild)).exitCode).toBe(ExitCode.SUCCESS);
    const listedText = `${await readFile(join(project.root, 'src', mozbuild), 'utf8')}\nEXTRA_JS_MODULES += ["Extra.sys.mjs"]\n`;
    await writeTree(project.root, { [`src/${mozbuild}`]: listedText });
    await commitAll(project.root, 'a script module listed');
    const listedBefore = (await readMachLog(engineOf('w2'))).length;
    const listed = await cli(project, 'gate', '--json');
    expect(listed.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(listed)).toMatchObject({ outcome: 'verified' });
    expect(listed.stderr).not.toContain('runs no lanes of this gate');
    expect(listed.stderr).toContain('Gate: workspace "w2" gets a UI build before it runs lanes.');
    expect(
      (await readMachLog(engineOf('w2')))
        .slice(listedBefore)
        .filter((call) => call.args[0]?.startsWith('build') === true)
        .map((call) => call.args.join(' '))
    ).toEqual(['build-backend', 'build faster']);

    // A compiled source: the gate's own workspace gets its full build, a second one is not worth it.
    await writeTree(project.root, {
      'src/toolkit/components/example/native.cpp': `${HEADER}int native() { return 1; }\n`,
    });
    await commitAll(project.root, 'a compiled source');
    const testsBeforeFull = (await tests('w2')).length;
    const full = await cli(project, 'gate', '--json');
    expect(full.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(full)).toMatchObject({ outcome: 'verified' });
    expect(
      full.stderr.split('\n').filter((line) => line.includes('runs no lanes of this gate'))
    ).toEqual([
      expect.stringMatching(
        /^Gate: workspace "w2" runs no lanes of this gate: its build would compile sources first \(.*\)\.$/
      ),
    ]);
    expect(full.stderr).not.toContain('at once');
    expect(entries(full).map((each) => `${each.id} ${String(each['status'])}`)).toEqual([
      'check pass',
      'build pass',
      'lane:a pass',
      'lane:b pass',
    ]);
    // The spare ran nothing and was not built in full for it.
    expect(await tests('w2')).toHaveLength(testsBeforeFull);
    expect((await builds('w2')).filter((args) => args.length === 1)).toHaveLength(1);
    await noHolders();
  }, 400_000);

  it('runs no lane in a spare workspace that was prepared after the checkout moved', async () => {
    const project = await sourceProject({ laneWorkers: 2, lanes: [LANE_A, LANE_B] }, harness(), {
      // A step of the check moves the checkout once the gate's own workspace is ready, before a spare is leased.
      config: {
        check: { extraSteps: [{ name: 'move', command: ['node', 'tools/move.mjs'] }] },
      },
      files: {
        'tools/move.mjs':
          'import { existsSync, readFileSync } from "node:fs";\n' +
          'import { execFileSync } from "node:child_process";\n' +
          'if (existsSync(".git/move-to")) execFileSync("git", ["checkout", "-q", "--detach", readFileSync(".git/move-to", "utf8").trim()]);\n',
      },
    });
    const first = await head(project);
    await writeTree(project.root, { 'tools/other.mjs': 'export {};\n' });
    const other = await commitAll(project.root, 'something else');
    await git(project.root, ['checkout', '-q', '--detach', first]);
    await writeFile(join(project.root, '.git', 'move-to'), other);

    const ran = await cli(project, 'gate', '--json');
    // The checkout moved under the gate: its result is void, and the spare took no lane.
    expect(ran.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(ran.stderr).toContain('gate-tree-moved');
    expect(ran.stderr).toMatch(
      /^Gate: workspace "w2" runs no lanes of this gate: The working tree or HEAD changed/m
    );
    expect(ran.stderr).not.toContain('at once');
    expect(await tests('w2')).toEqual([]);
    await noHolders();
  }, 400_000);

  it('runs no lane in a spare workspace whose engine holds an upstream file edited by hand', async () => {
    const project = await sourceProject({ laneWorkers: 2, lanes: [LANE_A, LANE_B] });
    // An upstream file no owned file covers: nothing in the materialization ledger knows it.
    await appendFile(join(engineOf('w2'), TEST_PATHS.xpcshellX), '// edited by hand\n');
    const ran = await cli(project, 'gate', '--json');
    expect(ran.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(ran)).toMatchObject({ outcome: 'verified' });
    expect(ran.stderr).toContain(
      'Gate: workspace "w2" runs no lanes of this gate: its engine holds files that are not the gate\'s own.'
    );
    expect(ran.stderr).not.toContain('at once');
    expect(await tests('w1')).toEqual([A, B]);
    expect(await tests('w2')).toEqual([]);
    await noHolders();
  }, 400_000);

  it('runs the validators of two lanes that run at once one after the other', async () => {
    const validated = (lane: { id: string; files: string[] }): Record<string, unknown> => ({
      ...lane,
      validate: {
        command: [
          'node',
          'tools/validate.mjs',
          '{artifacts}',
          '.fireforge/validators.log',
          '.fireforge/go-',
        ],
      },
    });
    const project = await sourceProject(
      { laneWorkers: 2, lanes: [validated(LANE_A), validated(LANE_B)] },
      harness(),
      {
        files: {
          // Records when it ran, and waits until it is released: a second validator at once would show.
          'tools/validate.mjs':
            'import { appendFileSync, existsSync } from "node:fs";\n' +
            'import { basename } from "node:path";\n' +
            'const [dir, log, go] = process.argv.slice(2);\n' +
            'const id = basename(dir);\n' +
            'appendFileSync(log, `start ${id}\\n`);\n' +
            'while (!existsSync(go + id)) await new Promise((resolve) => setTimeout(resolve, 20));\n' +
            'appendFileSync(log, `end ${id}\\n`);\n',
        },
      }
    );
    const log = async (): Promise<string[]> =>
      (await readFile(join(project.root, '.fireforge', 'validators.log'), 'utf8').catch(() => ''))
        .split('\n')
        .filter((line) => line !== '');
    const started = cli(project, 'gate', '--json');
    let done: CliResult;
    try {
      // Both lanes have run their tests, and one validator is at work.
      await waitUntil(async () => (await calls()).length === 2, 'both lanes to end their tests');
      await waitUntil(async () => (await log()).length >= 1, 'a validator to start');
      const [first = ''] = await log();
      const lane = first.slice('start '.length);
      expect(first).toMatch(/^start lane-[ab]$/);
      // Released one at a time: the second starts only after the first has ended.
      await writeFile(join(project.root, '.fireforge', `go-${lane}`), '');
      await waitUntil(async () => (await log()).length >= 3, 'the second validator to start');
      const next = (await log())[2]?.slice('start '.length) ?? '';
      await writeFile(join(project.root, '.fireforge', `go-${next}`), '');
    } finally {
      for (const lane of ['lane-a', 'lane-b']) {
        await writeFile(join(project.root, '.fireforge', `go-${lane}`), '');
      }
      done = await started;
    }
    expect(done.exitCode).toBe(ExitCode.SUCCESS);
    const events = await log();
    expect(events).toHaveLength(4);
    // Never two starts before an end: the validators did not run together.
    expect(events[1]).toBe(`end ${events[0]?.slice('start '.length)}`);
    expect(events[2]).toMatch(/^start lane-[ab]$/);
    expect(events[2]).not.toBe(events[0]);
    expect(events[3]).toBe(`end ${events[2]?.slice('start '.length)}`);
    // The tests of the two lanes did overlap, in two engines.
    const [a, b] = [A, B].map(async (file) => (await calls()).find((call) => call.file === file));
    expect((await a)?.engine).not.toBe((await b)?.engine);
  }, 400_000);

  it('goes on in both workspaces after a red lane, and ends failed with every result', async () => {
    const judged = {
      ...LANE_A,
      validate: { command: ['node', 'tools/judge.mjs', '{artifacts}'] },
    };
    const project = await sourceProject(
      { laneWorkers: 2, lanes: [judged, LANE_B, { id: 'c', files: [B] }] },
      harness({ reds: { [A]: 'boom' } }),
      {
        files: {
          'tools/judge.mjs':
            'import { basename } from "node:path";\n' +
            'console.log(`judged ${basename(process.argv[2])}`);\n' +
            'console.log("red  menu.png is blank");\nprocess.exit(2);\n',
        },
      }
    );
    const ran = await cli(project, 'gate', '--json');
    expect(ran.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(json(ran)).toMatchObject({ outcome: 'failed', pass: false });
    expect(entries(ran).map((each) => `${each.id} ${String(each['status'])}`)).toEqual([
      'check pass',
      'build pass',
      'lane:a fail',
      'lane:b pass',
      'lane:c pass',
    ]);
    // Its tests ran to their end, so its validator judged what they wrote: the lane names both reds.
    expect(entry(ran, 'lane:a')).toMatchObject({
      detail: '1 test file(s), reason=test-failures; its validator exited 2',
      findings: ['red  menu.png is blank'],
    });
    expect((await cli(project, 'gate', 'status')).stdout).toContain(
      '  lane:a\n    red  menu.png is blank\n'
    );
    expect(ran.stderr).toContain('judged lane-a');
    expect(
      JSON.parse(
        await readFile(
          join(runDir(project, String(json(ran)['commit'])), 'lane-a', 'results.json'),
          'utf8'
        )
      )
    ).toMatchObject({ validateExit: 2 });
    // The red lane ran in the gate's own workspace; the queue went on in both.
    expect((await tests('w1'))[0]).toBe(A);
    expect([...(await tests('w1')), ...(await tests('w2'))].sort()).toEqual([A, B, B]);
    await noHolders();
  }, 400_000);

  it('names a red only once its file was run by itself, and moves the ref when that excused it', async () => {
    const both = { id: 'both', files: [A, B], dispatch: 'one-browser' };
    // The browser with both files is the one A comes first in; B by itself is held.
    const project = await sourceProject(
      { lanes: [both] },
      {
        byArg: {
          [A]: harnessScript([A, B], { [B]: 'the row is drawn' }),
          [B]: { ...harnessScript([B]), waitFor: go(B) },
        },
      }
    );
    const commit = await head(project);
    const running = cli(project, 'gate');
    let done: CliResult;
    try {
      await waitUntil(
        async () =>
          (await readMachLog(engineOf('w1'))).some(
            ({ args }) => args.includes(B) && !args.includes(A)
          ),
        'the red file to run by itself'
      );
      expect(await recorded(project, commit)).not.toContain('lane:both');
      await release(B);
    } finally {
      done = await running;
    }
    expect(done.exitCode).toBe(ExitCode.SUCCESS);
    expect(done.stdout).toContain(`flaky: ${B} (red once`);
    expect(done.stdout.trimEnd().split('\n').at(-1)).toBe(
      `FIREFORGE-VERDICT: PASS result=verified commit=${commit} flaky=${B}`
    );
    const result = JSON.parse(
      await readFile(join(runDir(project, commit), 'result.json'), 'utf8')
    ) as { entries: Entry[] };
    expect(result.entries.find(({ id }) => id === 'lane:both')).toMatchObject({
      status: 'pass',
      flaky: [B],
    });
    expect((await git(project.root, ['rev-parse', 'refs/fireforge/verified'])).trim()).toBe(commit);
  });

  it('takes a pass made in the spare workspace when it is resumed', async () => {
    const flaky = {
      ...LANE_A,
      validate: { command: ['node', 'tools/judge.mjs', '.fireforge/flaky-a'] },
    };
    const project = await sourceProject({ laneWorkers: 2, lanes: [flaky, LANE_B] }, harness(), {
      files: {
        'tools/judge.mjs':
          'import { existsSync } from "node:fs";\nprocess.exit(existsSync(process.argv[2]) ? 1 : 0);\n',
      },
    });
    await writeTree(project.root, { '.fireforge/flaky-a': '' });
    const red = await cli(project, 'gate', '--json');
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(entry(red, 'lane:a')).toMatchObject({ status: 'fail' });
    expect(entry(red, 'lane:b')).toMatchObject({ status: 'pass' });
    expect(await tests('w2')).toEqual([B]);
    await rm(join(project.root, '.fireforge', 'flaky-a'));

    const resumed = await cli(project, 'gate', '--resume', '--json');
    expect(resumed.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(resumed)).toMatchObject({ outcome: 'verified', resume: { reused: ['lane:b'] } });
    expect(entry(resumed, 'lane:b')).toMatchObject({ status: 'pass', reused: true });
    expect(entry(resumed, 'lane:a')).toMatchObject({ status: 'pass' });
    // Only the lane that was red ran again; one entry asks for no second workspace.
    expect(await tests('w1')).toEqual([A, A]);
    expect(await tests('w2')).toEqual([B]);
    expect(resumed.stderr).not.toContain('at once');
  }, 400_000);
});

describe('fireforge gate, lanes in several workspaces and what follows them', () => {
  const guard = (id: string, test: string, assertion: string): Record<string, unknown> => ({
    id,
    diff: `tools/${id}.diff`,
    test,
    assertions: [assertion],
  });
  const ONE = guard('one', A, 'one holds');
  const TWO = guard('two', B, 'two holds');

  /** The diff of a control: its test file red at `label`, and a front-end file changed, so the mutation needs a build. */
  const controlDiff = (
    options: Parameters<typeof harness>[0],
    file: string,
    label: string
  ): Promise<string> =>
    scratchMutation(
      join(dir(), 'scratch'),
      harness(options),
      harness({ ...options, reds: { [file]: label } }),
      label
    );

  const withControls = async (
    gate: Record<string, unknown>,
    options: Parameters<typeof harness>[0] = {}
  ): Promise<{ root: string }> =>
    sourceProject({ ...gate, controls: [ONE, TWO] }, harness(options), {
      files: {
        'tools/one.diff': await controlDiff(options, A, 'one holds'),
        'tools/two.diff': await controlDiff(options, B, 'two holds'),
      },
    });

  it('starts the controls only after the last lane has ended in every workspace', async () => {
    const project = await withControls({ laneWorkers: 2, lanes: [LANE_A, LANE_B] }, { hold: [B] });
    const commit = await head(project);
    const started = cli(project, 'gate', '--deep', '--json');
    let done: CliResult;
    try {
      // Lane a has ended in the gate's own workspace; lane b is still at work in the spare.
      await waitUntil(async () => {
        const ended = await recorded(project, commit);
        return ended.includes('lane:a') && ended.includes('check');
      }, 'the check and lane a to end');
      for (let look = 0; look < 2; look += 1) {
        const status = json(await cli(project, 'gate', 'status', '--json'));
        expect(status['running']).toMatchObject([{ entries: [{ id: 'lane:b' }] }]);
        expect((await recorded(project, commit)).sort()).toEqual(['build', 'check', 'lane:a']);
      }
    } finally {
      await release(B);
      done = await started;
    }
    expect(done.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(done)).toMatchObject({ outcome: 'verified' });
    expect(entries(done).map((each) => each.id)).toEqual([
      'check',
      'build',
      'lane:a',
      'lane:b',
      'control:one',
      'control:two',
    ]);
    // From the stand-in mach's records: every harness call of a control began after the held lane's ended.
    const [laneA, ...rest] = await calls();
    expect(laneA).toMatchObject({ file: A, engine: engineOf('w1') });
    const laneB = rest.find((call) => call.file === B && call.engine === engineOf('w2'));
    const ofControls = rest.filter((call) => call !== laneB);
    expect(ofControls.length).toBeGreaterThanOrEqual(2);
    for (const call of ofControls) {
      expect(call.started).toBeGreaterThanOrEqual(laneB?.ended ?? Number.POSITIVE_INFINITY);
    }
    // And from the gate's own: each control began after the last lane was recorded.
    const begun = (each: Entry): number =>
      Date.parse(String(each['ranAt'])) - Number(each['durationMs']);
    const lastLane = Date.parse(String(entry(done, 'lane:b')?.['ranAt']));
    for (const id of ['control:one', 'control:two']) {
      const control = entry(done, id);
      expect(control).toMatchObject({ control: 'caught' });
      expect(control === undefined ? 0 : begun(control)).toBeGreaterThanOrEqual(lastLane);
    }
    await noHolders();
  }, 400_000);

  it('gives a control the baseline of a lane from its own workspace or another workspace of the same gate on the same tree', async () => {
    const project = await withControls({ laneWorkers: 2, lanes: [LANE_A, LANE_B] });
    const full = await cli(project, 'gate', '--deep', '--json');
    expect(full.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(full)).toMatchObject({ outcome: 'verified' });
    // Lane a ran in the gate's own workspace and lane b in the spare: each control runs where its lane ran.
    expect(entry(full, 'control:one')).toMatchObject({ control: 'caught', baseline: 'lane:a' });
    expect(entry(full, 'control:two')).toMatchObject({ control: 'caught', baseline: 'lane:b' });
    expect(full.stderr).toContain(
      '2 control(s) take the result of a lane of this gate as their baseline'
    );
    // In each workspace: the lane, then the mutated run of its control, and no unmutated run between.
    expect(await tests('w1')).toEqual([A, A]);
    expect(await tests('w2')).toEqual([B, B]);

    // With the controls in the gate's own workspace alone, the lane that ran in the spare on the same tree still gives its baseline.
    await setGate(project, { controlWorkers: 1 });
    await commitAll(project.root, 'controls in one workspace');
    const one = await cli(project, 'gate', '--all-controls', '--json');
    expect(one.exitCode).toBe(ExitCode.SUCCESS);
    // The lanes are handed out longest first by the times the first gate recorded, so either may have run in the gate's own workspace.
    const [own] = (await tests('w1')).slice(2);
    const spare = own === A ? B : A;
    expect(entry(one, 'control:one')).toMatchObject({ control: 'caught', baseline: 'lane:a' });
    expect(entry(one, 'control:two')).toMatchObject({ control: 'caught', baseline: 'lane:b' });
    // The lane and the two mutated runs (no redundant unmutated run of the spare lane's file); the spare ran its lane.
    expect((await tests('w1')).slice(2)).toEqual([own, A, B]);
    expect((await tests('w2')).slice(2)).toEqual([spare]);
    await noHolders();
  }, 400_000);

  it('runs two quiet lanes at once while a compile waits for both', async () => {
    const quiet = (lane: { id: string; files: string[] }): Record<string, unknown> => ({
      ...lane,
      quiet: true,
    });
    const project = await sourceProject(
      { laneWorkers: 2, lanes: [quiet(LANE_A), quiet(LANE_B)] },
      harness({ hold: [A, B] })
    );
    const commit = await head(project);
    const started = cli(project, 'gate', '--json');
    let compiledAt = 0;
    let compiled: Promise<void> | undefined;
    let done: CliResult;
    try {
      // Both quiet lanes are at work under one hold of the quiet lock.
      await atWork([A, B]);
      expect((await readHostLocks(host())).quiet.holders).toMatchObject([
        { pid: process.pid, mode: 'exclusive', info: { command: 'gate' } },
      ]);
      // A compile of another session waits.
      compiled = withCompileLocks(host(), { waitMs: 300_000, info: { command: 'build' } }, () => {
        compiledAt = Date.now() / 1000;
        return Promise.resolve();
      });
      await waitUntil(
        async () => (await readHostLocks(host())).quiet.waiting === 1,
        'the compile to wait for the quiet lock'
      );
      await release(A);
      await waitUntil(
        async () => (await recorded(project, commit)).includes('lane:a'),
        'the first quiet lane to end'
      );
      // One quiet lane is left: the lock is still held alone, and a compile that does not wait is refused.
      expect((await readHostLocks(host())).quiet.holders).toMatchObject([{ mode: 'exclusive' }]);
      await expect(
        withCompileLocks(host(), { waitMs: 0 }, () => Promise.resolve())
      ).rejects.toMatchObject({ code: 'lock-timeout' });
      expect(compiledAt).toBe(0);
    } finally {
      await release(A, B);
      done = await started;
      await compiled;
    }
    expect(done.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(done)).toMatchObject({ outcome: 'verified' });
    const [a, b] = [A, B].map(async (file) => (await calls()).find((call) => call.file === file));
    const first = await a;
    const second = await b;
    // The two quiet lanes overlapped, in two engines, and the compile came after the last of them.
    expect(first?.engine).not.toBe(second?.engine);
    expect(first?.started).toBeLessThan(second?.ended ?? 0);
    expect(second?.started).toBeLessThan(first?.ended ?? 0);
    expect(compiledAt).toBeGreaterThanOrEqual(second?.ended ?? Number.POSITIVE_INFINITY);
    expect((await readHostLocks(host())).quiet.holders).toEqual([]);
  }, 400_000);
});

describe('fireforge gate with lanes in several workspaces, interrupted', () => {
  const children: StartedProcess[] = [];
  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
  });

  // Windows has no SIGINT to deliver: `kill('SIGINT')` ends the process outright, so no handler runs.
  it.skipIf(process.platform === 'win32')(
    'stops the lanes of both workspaces, and leaves each as an interrupted gate leaves its one',
    async () => {
      const project = await sourceProject(
        // The third lane is queued behind the two at work, and an interrupt must not start it.
        { laneWorkers: 2, lanes: [LANE_A, LANE_B, { id: 'c', files: [B] }] },
        harness({ hold: [A, B] })
      );
      const commit = await head(project);
      const child = startCli(['gate'], { cwd: project.root, env: { FIREFORGE_HOME: host().root } });
      children.push(child);
      await atWork([A, B]);
      child.kill('SIGINT');
      const ended = await child.result;
      expect(ended.exitCode).toBe(ExitCode.USER_CANCELLED);
      expect(ended.stdout).toContain('FAIL reason=killed signal=SIGINT');

      // Neither harness call ran to its end, and no process of either is left holding a workspace.
      expect(await calls()).toEqual([]);
      await noHolders();
      expect(await exists(go(A))).toBe(false);
      // The queued lane never started, in either workspace.
      expect(await tests('w1')).toEqual([A]);
      expect(await tests('w2')).toEqual([B]);
      expect(ended.stderr).not.toContain('Gate: lane:c');
      // No lane is recorded as judged, and neither engine holds a change waiting to be undone.
      expect(await recorded(project, commit)).toEqual(['check', 'build']);
      for (const name of ['w1', 'w2']) {
        expect(await readdir(join(host().workspaces, name, 'journals')).catch(() => [])).toEqual(
          []
        );
      }

      // The next gate of the commit runs both lanes and verifies.
      await release(A, B);
      const next = await cli(project, 'gate', '--json');
      expect(next.exitCode).toBe(ExitCode.SUCCESS);
      expect(json(next)).toMatchObject({ outcome: 'verified' });
      expect(entries(next).map((each) => `${each.id} ${String(each['status'])}`)).toEqual([
        'check pass',
        'build pass',
        'lane:a pass',
        'lane:b pass',
        'lane:c pass',
      ]);
    },
    400_000
  );
});
