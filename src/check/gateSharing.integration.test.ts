// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` through the CLI where several sessions share a host and a
 * repository: a wait that starts nothing, a gate that waited for another and
 * reports its result, a lane that keeps compiles off the host, a disk about
 * to fill up, acceptances owed by path, and the user's own ignore file.
 */
import { spawn } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { diskReader } from '../kernel/disk.js';
import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { acquireLock, readLockStatus } from '../kernel/lock.js';
import { processIdentity } from '../kernel/process/identity.js';
import { type HostPaths, hostPaths } from '../project/project.js';
import { cliJson as json, type CliResult, runCli } from '../testing/cli.js';
import { makeEngineProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import { type MachScript, readMachLog } from '../testing/firefox.js';
import { commitAll, git, initRepo } from '../testing/git.js';
import {
  harnessScript,
  TEST_ENGINE_FILES,
  TEST_PATHS,
  writeScriptMutation,
} from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';

vi.mock('./hostLoad.js', () => ({
  sampleLoad: () => ({ load: 1, cpus: 4 }),
  busiestOutsider: () => Promise.resolve(undefined),
}));

const dir = useTempDir();
useMachSandbox();
afterEach(() => {
  vi.unstubAllEnvs();
});

const { browserA: A, browserB: B } = TEST_PATHS;
const REF = 'refs/fireforge/verified';
const LANE_A = { id: 'a', files: [A] };
const LANE_B = { id: 'b', files: [B] };
const GIGABYTE = 1024 ** 3;

const host = (): HostPaths => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });

const cli = (project: { root: string }, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: host().root } });

const verdict = (result: CliResult): string => result.stdout.trimEnd().split('\n').at(-1) ?? '';

const refAt = async (project: { root: string }): Promise<string> =>
  (await git(project.root, ['rev-parse', '--verify', '--quiet', REF]).catch(() => '')).trim();

const head = async (project: { root: string }): Promise<string> =>
  (await git(project.root, ['rev-parse', 'HEAD'])).trim();

/** Each test file passes unless `reds` names the assertion it fails at. */
const harness = (reds: Readonly<Record<string, string>> = {}): MachScript => ({
  byArg: { [A]: harnessScript([A], reds), [B]: harnessScript([B], reds) },
});

/** A committed patch-mode project on the downloaded pin. */
async function patchProject(
  gate: Record<string, unknown>,
  script: MachScript = harness(),
  files: Readonly<Record<string, string>> = {}
): Promise<{ root: string; engine: string }> {
  await seedPristine(host(), {
    ...TEST_ENGINE_FILES,
    '.mach-state/script-mochitest.json': JSON.stringify(script),
  });
  const project = await makeEngineProject(dir(), {
    config: { test: { mochitestPorts: 'auto' }, gate },
    files: { '.gitignore': 'engine/\n.fireforge/\n', ...files },
  });
  expect((await cli(project, 'download')).exitCode).toBe(ExitCode.SUCCESS);
  await initRepo(project.root);
  return { root: project.root, engine: join(project.root, 'engine') };
}

const tests = async (engine: string): Promise<string[]> =>
  (await readMachLog(engine)).flatMap((call) =>
    (call.args[0] === 'mochitest' ? [A, B] : []).filter((file) => call.args.includes(file))
  );

const HOLD =
  'import { existsSync, writeFileSync } from "node:fs";\n' +
  'const [, , ready, go] = process.argv;\n' +
  'writeFileSync(ready, "ready");\n' +
  'const until = Date.now() + 90000;\n' +
  'while (!existsSync(go) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));\n';

const until = (done: () => Promise<boolean>): Promise<void> => waitUntil(done, 'the state');

/** Waits until `count` commands queue for the run slot of the commit. */
const queued = (project: { root: string }, commit: string, count: number): Promise<void> =>
  waitUntil(
    async () =>
      (
        await readLockStatus(
          join(project.root, '.fireforge', 'gate', `.lock-${commit.slice(0, 2)}`)
        )
      ).waiting >= count,
    `${count} commands to wait for the run slot`
  );

describe('fireforge gate status beside a detached gate that has yet to start', () => {
  it('names it, and with --wait goes on waiting until it has ended', async () => {
    const project = await patchProject({ lanes: [LANE_A] });
    const waiting = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    try {
      const pid = waiting.pid ?? 0;
      const { start = '' } = (await processIdentity(pid)) ?? {};
      await writeTree(project.root, { '.fireforge/gate/detached.pid': `${pid} ${start}\n` });

      expect(json(await cli(project, 'gate', 'status', '--json'))).toMatchObject({
        running: [],
        starting: { pid, output: expect.stringContaining('detached.log') as unknown },
      });
      expect((await cli(project, 'gate', 'status')).stdout).toContain(
        `A detached gate (PID ${pid}) has yet to start in this checkout`
      );
      const impatient = await cli(project, 'gate', 'status', '--wait', '--wait-lock', '0');
      expect(impatient.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
      expect(impatient.stderr).toContain(`detached gate (PID ${pid}) to start and end`);

      const waiter = cli(project, 'gate', 'status', '--wait', '--json');
      setTimeout(() => waiting.kill('SIGKILL'), 1_500);
      const waited = json(await waiter);
      expect(waited).toMatchObject({ running: [], starting: null });
      expect(waited['waitedMs']).toBeGreaterThan(1_000);
    } finally {
      waiting.kill('SIGKILL');
    }
  }, 60_000);
});

describe('fireforge gate beside a running gate of its commit', () => {
  it('waits without starting anything, and reports the red the other gate recorded instead of repeating it', async () => {
    const hold = {
      ...LANE_A,
      validate: { command: ['node', 'tools/hold.mjs', '{artifacts}/ready', '{artifacts}/go'] },
    };
    const project = await patchProject({ lanes: [hold, LANE_B] }, harness({ [B]: 'boom' }), {
      'tools/hold.mjs': HOLD,
    });
    const commit = await head(project);
    const lane = join(project.root, '.fireforge', 'gate', commit, 'lane-a');

    const idle = await cli(project, 'gate', 'status', '--wait', '--json');
    expect(idle.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(idle)).toMatchObject({ running: [], result: null });
    expect(json(idle)['waitedMs']).toBeLessThan(5_000);

    const first = cli(project, 'gate', '--json');
    await until(() => exists(join(lane, 'ready')));

    const impatient = await cli(project, 'gate', 'status', '--wait', '--wait-lock', '0');
    expect(impatient.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
    expect(impatient.stderr).toContain(`the running gate of ${commit.slice(0, 12)}`);
    expect(impatient.stderr).toContain('on lane:a (entry 3 of 4');

    const second = cli(project, 'gate', '--json');
    let said = '';
    const waiter = runCli(['gate', 'status', '--wait', '--json'], {
      cwd: project.root,
      env: { FIREFORGE_HOME: host().root },
      onStderr: (text) => (said += text),
    });
    // The second gate holds a place in line; the status only reads, so it shows only in what it says.
    await queued(project, commit, 1);
    await until(() => Promise.resolve(said.includes('Nothing is started')));
    await writeFile(join(lane, 'go'), '');

    const done = await first;
    expect(done.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(json(done)).toMatchObject({ outcome: 'failed', basis: 'run', waited: false });

    const reported = await second;
    expect(reported.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(json(reported)).toMatchObject({
      outcome: 'failed',
      basis: 'recorded',
      waited: true,
      entries: [
        { id: 'check', status: 'pass' },
        { id: 'build', status: 'pass' },
        { id: 'lane:a', status: 'pass' },
        { id: 'lane:b', status: 'fail' },
      ],
    });
    expect(json(reported)['recordedAt']).toEqual(expect.any(String));
    // The one run: nothing ran a second time.
    expect(await tests(project.engine)).toEqual([A, B]);

    const waited = await waiter;
    expect(waited.exitCode).toBe(ExitCode.SUCCESS);
    expect(waited.stderr).toContain('Nothing is started');
    expect(json(waited)).toMatchObject({ running: [], result: { pass: false } });
    expect(json(waited)['waitedMs']).toBeGreaterThan(0);

    // Asked to, a gate runs what did not pass.
    const resumed = await cli(project, 'gate', '--resume');
    expect(resumed.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(await tests(project.engine)).toEqual([A, B, B]);
    expect(await refAt(project)).toBe('');
  }, 180_000);

  it('waits for a gate of its commit that waits in line for the run slot', async () => {
    const project = await patchProject({ lanes: [LANE_A] });
    const commit = await head(project);
    // Something other than a gate holds the slot, so the gate behind it is in line and not running.
    const slot = await acquireLock(
      join(project.root, '.fireforge', 'gate', `.lock-${commit.slice(0, 2)}`),
      { info: { command: 'test' } }
    );
    let released = false;
    const release = async (): Promise<void> => {
      if (!released) await slot.release();
      released = true;
    };
    try {
      const gate = cli(project, 'gate', '--json');
      await queued(project, commit, 1);

      const impatient = await cli(project, 'gate', 'status', '--wait', '--wait-lock', '0');
      expect(impatient.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
      expect(impatient.stderr).toContain(
        `Not waiting for the gate of ${commit.slice(0, 12)} waiting in line for its run slot.`
      );

      let said = '';
      const waiter = runCli(['gate', 'status', '--wait', '--json'], {
        cwd: project.root,
        env: { FIREFORGE_HOME: host().root },
        onStderr: (text) => (said += text),
      });
      await until(() => Promise.resolve(said.includes('Nothing is started')));
      await release();
      expect((await gate).exitCode).toBe(ExitCode.SUCCESS);
      const waited = await waiter;
      expect(waited.exitCode).toBe(ExitCode.SUCCESS);
      // It reports the run the queued gate made, not the state before it.
      expect(json(waited)).toMatchObject({ running: [], result: { pass: true } });
      expect(await refAt(project)).toBe(commit);
    } finally {
      await release();
    }
  }, 180_000);

  it('says in the report that it ran nothing', async () => {
    const hold = {
      ...LANE_A,
      validate: { command: ['node', 'tools/hold.mjs', '{artifacts}/ready', '{artifacts}/go'] },
    };
    const project = await patchProject({ lanes: [hold, LANE_B] }, harness({ [B]: 'boom' }), {
      'tools/hold.mjs': HOLD,
    });
    const commit = await head(project);
    const lane = join(project.root, '.fireforge', 'gate', commit, 'lane-a');
    const first = cli(project, 'gate');
    await until(() => exists(join(lane, 'ready')));
    const second = cli(project, 'gate');
    await queued(project, commit, 1);
    await writeFile(join(lane, 'go'), '');
    const ran = await first;
    const reported = await second;
    // Both run in this process, so a progress line lands in either capture.
    expect(ran.stderr + reported.stderr).toContain('A gate of this commit is already running');
    expect(reported.stdout).toMatch(
      /This is what the gate of this commit recorded at \S+ while this one waited for it; this invocation ran nothing\. "fireforge gate --resume" runs what did not pass/
    );
    expect(verdict(reported)).toMatch(
      /^FIREFORGE-VERDICT: FAIL result=failed reason=gate-failed failed=lane:b commit=/
    );
  }, 180_000);
});

describe('fireforge gate and a quiet lane', () => {
  it('keeps the lane from running beside a compile, and blocks it when the compile does not end', async () => {
    const project = await patchProject({ lanes: [{ ...LANE_A, quiet: true }, LANE_B] });
    const compile = await acquireLock(join(host().locks, 'quiet'), {
      mode: 'shared',
      label: 'quiet host',
      info: { command: 'build', checkout: '/elsewhere' },
    });
    let blocked: CliResult;
    try {
      blocked = await cli(project, 'gate', '--wait-lock', '1', '--json');
    } finally {
      await compile.release();
    }
    expect(blocked.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
    expect(json(blocked)).toMatchObject({
      outcome: 'failed',
      entries: [
        { id: 'check', status: 'pass' },
        { id: 'build', status: 'pass' },
        { id: 'lane:a', status: 'fail', blocked: 'lock-timeout' },
        { id: 'lane:b', status: 'pass' },
      ],
    });
    expect(blocked.stderr).toContain('the quiet host lock');
    expect(blocked.stderr).toContain('command=build');
    expect(await tests(project.engine)).toEqual([B]);

    // Nothing was red, so the next gate continues the run: only the lane that was blocked runs.
    const free = await cli(project, 'gate', '--wait-lock', '1');
    expect(free.exitCode).toBe(ExitCode.SUCCESS);
    expect(await tests(project.engine)).toEqual([B, A]);
    expect(await refAt(project)).toBe(await head(project));
  }, 120_000);

  it('makes a compile wait for a quiet run', async () => {
    const project = await patchProject({ lanes: [LANE_A] });
    const builds = async (): Promise<number> =>
      (await readMachLog(project.engine)).filter((call) => call.args[0] === 'build').length;
    const quiet = await acquireLock(join(host().locks, 'quiet'), {
      label: 'quiet host',
      info: { command: 'gate', entry: 'lane:tiles' },
    });
    let waited: CliResult;
    try {
      waited = await cli(project, 'build', '--wait-lock', '1');
    } finally {
      await quiet.release();
    }
    expect(waited.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
    expect(waited.stderr).toContain('the quiet host lock');
    expect(waited.stderr).toContain('entry=lane:tiles');
    expect(await builds()).toBe(0);
    expect((await cli(project, 'build', '--wait-lock', '1')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await builds()).toBe(1);
  }, 120_000);
});

describe('fireforge gate and a disk that fills up', () => {
  it('starts nothing below the floor of the host', async () => {
    const project = await patchProject({ lanes: [LANE_A] });
    diskReader.free = () => Promise.resolve(3 * GIGABYTE);
    const refused = await cli(project, 'gate');
    expect(refused.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(refused.stderr).toContain('error[disk-low]');
    expect(refused.stderr).toContain('Only 3.0 GB are free');
    expect(refused.stderr).toContain('"minFreeGb" in host.json');
    expect(verdict(refused)).toBe('FIREFORGE-VERDICT: FAIL reason=disk-low');
    expect(await readMachLog(project.engine)).toEqual([]);
    expect((await cli(project, 'gate', '--lane', 'a')).exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(await readMachLog(project.engine)).toEqual([]);

    await writeFile(join(host().root, 'host.json'), JSON.stringify({ minFreeGb: 2 }));
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
  }, 120_000);

  it('blocks the entries that follow, and the next gate runs only those', async () => {
    const fills = {
      ...LANE_A,
      validate: { command: ['node', 'tools/fill.mjs'] },
    };
    const project = await patchProject({ lanes: [fills, LANE_B] }, harness(), {
      'tools/fill.mjs':
        'import { writeFileSync } from "node:fs";\nwriteFileSync(".fireforge/full", "");\n',
    });
    const full = join(project.root, '.fireforge', 'full');
    diskReader.free = async () => ((await exists(full)) ? GIGABYTE : 500 * GIGABYTE);

    const blocked = await cli(project, 'gate');
    expect(blocked.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(blocked.stdout).toMatch(/^lane:a +pass /m);
    expect(blocked.stdout).toMatch(/^lane:b +blocked .*Only 1\.0 GB are free/m);
    expect(blocked.stderr).toContain('error[disk-low]');
    expect(blocked.stderr).toContain('Free disk space, then run the gate again');
    expect(verdict(blocked)).toMatch(
      /^FIREFORGE-VERDICT: FAIL result=failed reason=disk-low failed=lane:b blocked=lane:b commit=/
    );
    expect(await tests(project.engine)).toEqual([A]);
    const recorded = json(await cli(project, 'gate', 'status', '--json'))['result'] as {
      entries: Record<string, unknown>[];
    };
    expect(recorded.entries.at(-1)).toMatchObject({ id: 'lane:b', blocked: 'disk' });

    await rm(full);
    const resumed = await cli(project, 'gate', '--json');
    expect(resumed.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(resumed)).toMatchObject({ outcome: 'verified', resume: { reused: ['lane:a'] } });
    expect(await tests(project.engine)).toEqual([A, B]);
  }, 120_000);

  it('runs no test of the controls ahead of them on a volume that filled up', async () => {
    const fills = { ...LANE_A, validate: { command: ['node', 'tools/fill.mjs'] } };
    const control = (id: string): Record<string, unknown> => ({
      id,
      diff: `tools/${id}.diff`,
      test: B,
      assertions: ['the guard holds'],
    });
    const project = await patchProject(
      { lanes: [fills], controls: [control('one'), control('two')] },
      harness(),
      {
        'tools/fill.mjs':
          'import { writeFileSync } from "node:fs";\nwriteFileSync(".fireforge/full", "");\n',
      }
    );
    for (const id of ['one', 'two']) {
      await writeScriptMutation(
        project.engine,
        'mochitest',
        harness({ [B]: 'the guard holds' }),
        join(project.root, 'tools', `${id}.diff`)
      );
    }
    await commitAll(project.root, 'two controls');
    const full = join(project.root, '.fireforge', 'full');
    diskReader.free = async () => ((await exists(full)) ? GIGABYTE : 500 * GIGABYTE);

    const blocked = await cli(project, 'gate');
    expect(blocked.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(blocked.stdout).toMatch(/^control:one +blocked /m);
    expect(blocked.stdout).toMatch(/^control:two +blocked /m);
    // The lane's test, and nothing of the controls: not even their tests without the mutation.
    expect(await tests(project.engine)).toEqual([A]);
  }, 120_000);
});

describe('fireforge gate and an acceptance owed by path', () => {
  it('owes the acceptance only when a matching path changed since the verified commit', async () => {
    const project = await patchProject({
      lanes: [LANE_A],
      acceptance: [{ id: 'visual', reason: 'A person looks at the scenes.', paths: ['ui/**'] }],
    });
    // Nothing is verified yet, so there is nothing to compare against: it is owed.
    const pending = await cli(project, 'gate');
    expect(verdict(pending)).toMatch(/^FIREFORGE-VERDICT: PASS result=pending .* accept=visual$/);
    await cli(project, 'gate', 'accept', 'visual', '--note', 'looked');
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });

    await writeTree(project.root, { 'tools/script.mjs': 'export {};\n' });
    const tool = await commitAll(project.root, 'a tool');
    expect(json(await cli(project, 'gate', 'status', '--json'))).toMatchObject({
      pending: [],
      notOwed: [{ id: 'visual', why: expect.stringContaining('ui/**') as unknown }],
    });
    expect((await cli(project, 'gate', 'status')).stdout).toMatch(/^not owed {2}visual: /m);
    const unowed = await cli(project, 'gate');
    expect(unowed.exitCode).toBe(ExitCode.SUCCESS);
    expect(unowed.stdout).toContain('Acceptance "visual" is not owed: no path changed');
    expect(verdict(unowed)).toBe(`FIREFORGE-VERDICT: PASS result=verified commit=${tool}`);
    expect(await refAt(project)).toBe(tool);

    await writeTree(project.root, { 'ui/panel.txt': 'pixels\n' });
    await commitAll(project.root, 'a panel');
    const owed = await cli(project, 'gate', '--json');
    expect(json(owed)).toMatchObject({ outcome: 'pending', pending: ['visual'], notOwed: [] });
    expect(await refAt(project)).toBe(tool);
    expect((await cli(project, 'gate', 'accept', 'visual', '--note', 'again')).exitCode).toBe(
      ExitCode.SUCCESS
    );
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
  }, 180_000);

  it('records a decision on a red run without calling the commit ready', async () => {
    const project = await patchProject(
      { lanes: [LANE_A], acceptance: [{ id: 'visual', reason: 'A person looks.' }] },
      harness({ [A]: 'boom' })
    );
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.BUILD_ERROR);
    const accepted = await cli(project, 'gate', 'accept', 'visual', '--note', 'looked');
    expect(accepted.exitCode).toBe(ExitCode.SUCCESS);
    expect(accepted.stdout).toContain(
      'The gate of this commit is red, so it is not verified: lane:a.'
    );
    expect(accepted.stdout).not.toContain('to move the verified ref');
    // --verify runs no second gate over a red whose cause nobody has read.
    const verified = await cli(
      project,
      'gate',
      'accept',
      'visual',
      '--note',
      'x',
      '--verify',
      '--json'
    );
    expect(verified.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(verified.stdout).toContain('"failed":["lane:a"]');
    expect(await tests(project.engine)).toEqual([A]);
  }, 180_000);

  it('owes an acceptance whose ID is also the name of an object property', async () => {
    const project = await patchProject({
      lanes: [LANE_A],
      acceptance: [{ id: 'constructor', reason: 'A person looks.' }],
    });
    expect(json(await cli(project, 'gate', 'status', '--json'))).toMatchObject({
      pending: ['constructor'],
    });
  }, 60_000);

  it('takes no evidence from a recorded run that names no declaration', async () => {
    const project = await patchProject({
      lanes: [LANE_A],
      acceptance: [{ id: 'visual', reason: 'A person looks.', evidence: ['lane:a'] }],
    });
    expect(json(await cli(project, 'gate', '--json'))).toMatchObject({ outcome: 'pending' });
    const file = join(project.root, '.fireforge', 'gate', await head(project), 'result.json');
    const recorded = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    delete recorded['declaration'];
    await writeFile(file, JSON.stringify(recorded));
    const refused = await cli(project, 'gate', 'accept', 'visual', '--note', 'ok');
    expect(refused.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(refused.stderr).toContain('gate-evidence-missing');
  }, 180_000);
});

describe('fireforge gate and the files a person ignores everywhere', () => {
  it('calls a tree clean when only the user ignore file excludes its untracked file', async () => {
    const project = await patchProject({ lanes: [LANE_A] });
    const ignore = join(dir(), 'user-ignore');
    const config = join(dir(), 'user-gitconfig');
    await writeFile(ignore, 'scratch.local\n');
    // Git reads a backslash in a configuration value as an escape, so the path is written with slashes.
    await writeFile(config, `[core]\n\texcludesFile = ${ignore.replaceAll('\\', '/')}\n`);
    await writeTree(project.root, { 'scratch.local': 'mine\n' });

    expect(json(await cli(project, 'gate', 'status', '--json'))).toMatchObject({ clean: false });
    vi.stubEnv('GIT_CONFIG_GLOBAL', config);
    expect(json(await cli(project, 'gate', 'status', '--json'))).toMatchObject({ clean: true });

    await writeTree(project.root, { 'notes.txt': 'not ignored\n' });
    const dirty = await cli(project, 'gate');
    expect(dirty.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(dirty.stderr).toContain('notes.txt');
    expect(dirty.stderr).not.toContain('scratch.local');
    await rm(join(project.root, 'notes.txt'));
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await refAt(project)).toBe(await head(project));
  }, 120_000);
});

describe('fireforge gate, its hints and its options', () => {
  it('says how to reach a commit the ref can move to, takes --all-controls, and runs a headed control with a window', async () => {
    const project = await patchProject({
      controls: [
        { id: 'guard', diff: 'tools/guard.diff', test: A, assertions: ['guard'], headed: true },
      ],
    });
    await writeTree(project.root, { 'tools/.keep': '' });
    await writeScriptMutation(
      project.engine,
      'mochitest',
      harness({ [A]: 'guard' }),
      join(project.root, 'tools/guard.diff')
    );
    const first = await commitAll(project.root, 'a control');

    const both = await cli(project, 'gate', '--all-controls', '--lane', 'control:guard');
    expect(both.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    const passed = await cli(project, 'gate', '--all-controls', '--json');
    expect(passed.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(passed)).toMatchObject({
      outcome: 'verified',
      entries: [{ id: 'check' }, { id: 'build' }, { id: 'control:guard', control: 'caught' }],
    });
    const runs = (await readMachLog(project.engine)).filter((call) => call.args[0] === 'mochitest');
    expect(runs.length).toBeGreaterThan(0);
    for (const call of runs) expect(call.args).not.toContain('--headless');

    await git(project.root, ['checkout', '--quiet', '--detach', `${first}~1`]);
    await writeTree(project.root, { 'tools/other.mjs': 'export {};\n' });
    await commitAll(project.root, 'another line of work');
    const refused = await cli(project, 'gate');
    expect(refused.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(refused.stderr).toContain('merge the verified commit');
    expect(refused.stderr).toContain('instead of rebasing a verified commit');
  }, 120_000);
});
