// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate --deep` of the verified commit through the CLI over the stand-in
 * mach: it gives way once a landing gate is at work, and goes on with what
 * is left when that gate has ended. And a gate whose wait for running tests
 * is interrupted.
 */
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CancelledError, ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { readLockStatus } from '../kernel/lock.js';
import { type HostPaths, hostPaths } from '../project/project.js';
import { cliJson as json, type CliResult, runCli } from '../testing/cli.js';
import { makeSourceProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import type { MachScript } from '../testing/firefox.js';
import { git } from '../testing/git.js';
import { harnessScript, scratchMutation, TEST_ENGINE_FILES } from '../testing/harness.js';
import { useTempDir } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';

const state = vi.hoisted(() => ({
  asked: 0,
  landings: [] as number[],
  landingWhen: undefined as (() => Promise<boolean>) | undefined,
  waits: 0,
  betweenStretches: undefined as (() => Promise<void>) | undefined,
  interruptWait: false,
}));

vi.mock('../check/hostBackpressure.js', async (original) => ({
  ...(await original<typeof import('../check/hostBackpressure.js')>()),
  // A landing gate is at work each time the deep run asks for the time that `landings` names.
  landingAtWork: async () =>
    state.landings.includes((state.asked += 1)) || (await state.landingWhen?.()) === true,
  // The first wait is the one before the first stretch.
  waitForHostCapacity: async () => {
    if ((state.waits += 1) > 1) await state.betweenStretches?.();
    return { waitedMs: 0, yieldedToGate: false, waitedForLoad: false };
  },
  waitForRunningTests: () =>
    state.interruptWait
      ? Promise.reject(new CancelledError('interrupted while waiting'))
      : Promise.resolve(0),
}));

const dir = useTempDir();
useMachSandbox();

const DIR = 'browser/base/content/test/own';
const A = `${DIR}/browser_a.js`;
const B = `${DIR}/browser_b.js`;
const JS = '/* SPDX-License-Identifier: EUPL-1.2 */\n';

const host = (): HostPaths => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });

const cli = (project: { root: string }, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: host().root } });

const harness = (reds: Readonly<Record<string, string>> = {}): MachScript => ({
  byArg: { [A]: harnessScript([A], reds), [B]: harnessScript([B], reds) },
});

/** `reds` are those the stand-in runs show without the mutation. */
const controlDiff = (
  file: string,
  label: string,
  reds: Readonly<Record<string, string>> = {}
): Promise<string> =>
  scratchMutation(
    join(dir(), `scratch-${label.replaceAll(' ', '-')}`),
    harness(reds),
    harness({ ...reds, [file]: label }),
    label
  );

beforeEach(() => {
  state.asked = 0;
  state.landings = [];
  state.landingWhen = undefined;
  state.waits = 0;
  state.betweenStretches = undefined;
  state.interruptWait = false;
});

/** A project with the tests a and b, whose stand-in runs are red as `reds` says. */
async function project(
  gate: Record<string, unknown>,
  options: { files?: Record<string, string>; reds?: Record<string, string> } = {}
): Promise<{ root: string }> {
  await seedPristine(host(), {
    ...TEST_ENGINE_FILES,
    '.mach-state/script-mochitest.json': JSON.stringify(harness(options.reds)),
  });
  return makeSourceProject(dir(), {
    files: {
      [`src/${DIR}/browser.toml`]:
        '# SPDX-License-Identifier: EUPL-1.2\n[DEFAULT]\n\n["browser_a.js"]\n\n["browser_b.js"]\n',
      [`src/${A}`]: `${JS}add_task(async function a() {\n  ok(true, "one holds");\n});\n`,
      [`src/${B}`]: `${JS}add_task(async function b() {\n  ok(true, "two holds");\n});\n`,
      ...options.files,
    },
    config: { test: { mochitestPorts: 'auto' }, gate },
  });
}

const ref = async (at: { root: string }, name: string): Promise<string> =>
  (await git(at.root, ['rev-parse', '--verify', '--quiet', name]).catch(() => '')).trim();
const VERIFIED = 'refs/fireforge/verified';
const DEEP = 'refs/fireforge/deep';

/** A verified commit whose deep run has one lane to run. */
async function verifiedWithDeepLane(): Promise<{
  root: string;
  commit: string;
}> {
  const at = await project({
    lanes: [
      { id: 'a', files: [A] },
      { id: 'b', files: [B], deep: true },
    ],
  });
  expect((await cli(at, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
  return { root: at.root, commit: await ref(at, 'HEAD') };
}

describe('a deep run of the verified commit', () => {
  it('gives way to a landing gate, and goes on with the controls that are left', async () => {
    const at = await project(
      {
        lanes: [{ id: 'a', files: [A] }],
        controlWorkers: 1,
        controls: [
          { id: 'one', diff: 'tools/one.diff', test: A, assertions: ['one holds'], deep: true },
          { id: 'two', diff: 'tools/two.diff', test: B, assertions: ['two holds'], deep: true },
        ],
      },
      {
        files: {
          'tools/one.diff': await controlDiff(A, 'one holds'),
          'tools/two.diff': await controlDiff(B, 'two holds'),
        },
      }
    );
    expect((await cli(at, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    expect(state.asked).toBe(0);
    const owed = async (): Promise<unknown[]> =>
      (json(await cli(at, 'gate', 'status', '--json'))['controls'] as { id: string }[]).map(
        (control) => control.id
      );
    expect(await owed()).toEqual(['one', 'two']);

    // Once at the first entry, and once in the middle of the controls.
    state.landings = [1, 8];
    const deep = await cli(at, 'gate', '--deep', '--json');
    expect(deep.exitCode).toBe(ExitCode.SUCCESS);
    expect(deep.stderr.match(/The deep run gives way to a landing gate/g)).toHaveLength(2);
    expect(deep.stderr).toContain('Continuing the unfinished run of');
    const { outcome, entries } = json(deep) as {
      outcome: string;
      entries: { id: string; status: string; reused?: boolean }[];
    };
    expect(outcome).toBe('verified');
    expect(entries.every((entry) => entry.status === 'pass')).toBe(true);
    expect(entries.map((entry) => entry.id)).toEqual(
      expect.arrayContaining(['lane:a', 'control:one', 'control:two'])
    );
    // The landing gate passed the lane on this commit: no stretch of the deep run repeats it.
    expect(entries.find((entry) => entry.id === 'lane:a')?.reused).toBe(true);
    expect(await owed()).toEqual([]);
  }, 240_000);

  it('moves the deep ref alone when a landing gate advanced the verified ref in between', async () => {
    const at = await verifiedWithDeepLane();
    let later = '';
    state.landings = [1];
    state.betweenStretches = async () => {
      later = (await git(at.root, ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'x'])).trim();
      await git(at.root, ['update-ref', VERIFIED, later]);
    };
    const deep = await cli(at, 'gate', '--deep');
    expect(deep.exitCode).toBe(ExitCode.SUCCESS);
    expect(await ref(at, VERIFIED)).toBe(later);
    expect(await ref(at, DEEP)).toBe(at.commit);
    expect(deep.stdout).toContain(
      `Gate passed for ${at.commit.slice(0, 12)}, which was verified before.`
    );
    expect(deep.stdout).not.toContain(`${VERIFIED} is now at`);
  }, 240_000);

  it('ends when the verified ref dropped its commit in between', async () => {
    const at = await verifiedWithDeepLane();
    state.landings = [1];
    state.betweenStretches = async () => {
      const other = (await git(at.root, ['commit-tree', 'HEAD^{tree}', '-m', 'x'])).trim();
      await git(at.root, ['update-ref', VERIFIED, other]);
    };
    const deep = await cli(at, 'gate', '--deep');
    expect(deep.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(deep.stdout + deep.stderr).toContain('gate-ref-moved');
    expect(await ref(at, DEEP)).toBe('');
  }, 240_000);

  it('keeps what passed when the checkout changed in between', async () => {
    const at = await verifiedWithDeepLane();
    const stray = join(at.root, 'stray.txt');
    let status = '';
    state.landings = [1];
    state.betweenStretches = async () => {
      status = (await cli(at, 'gate', 'status')).stdout;
      await writeFile(stray, 'x');
    };
    const moved = await cli(at, 'gate', '--deep');
    expect(moved.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(moved.stdout + moved.stderr).toContain('gate-tree-moved');
    expect(status).toContain('stopped early');
    expect(status).not.toContain('The gate failed on HEAD');

    await rm(stray);
    state.betweenStretches = undefined;
    const deep = json(await cli(at, 'gate', '--deep', '--json'));
    expect(deep).toMatchObject({ outcome: 'verified', resume: { reused: ['lane:a'] } });
  }, 240_000);

  it('ends with a red entry, landing gate or not', async () => {
    const reds = { [B]: 'b is red' };
    const at = await project(
      {
        lanes: [
          { id: 'a', files: [A] },
          { id: 'b', files: [B], deep: true },
        ],
        controls: [
          { id: 'one', diff: 'tools/one.diff', test: A, assertions: ['one holds'], deep: true },
        ],
      },
      { reds, files: { 'tools/one.diff': await controlDiff(A, 'one holds', reds) } }
    );
    expect((await cli(at, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    const lane = join(at.root, '.fireforge', 'gate', await ref(at, 'HEAD'), 'lane-b');
    // A landing gate begins while the red lane runs, and the control behind it is not started.
    state.landingWhen = () => exists(lane);
    const deep = await cli(at, 'gate', '--deep', '--json');
    expect(deep.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(json(deep)['entries']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'lane:b', status: 'fail' }),
        expect.objectContaining({ id: 'control:one', status: 'skipped' }),
      ])
    );
    expect(deep.stderr).not.toContain('gives way');
    expect(state.waits).toBe(1);
    expect(await ref(at, DEEP)).toBe('');
  }, 240_000);

  it('reports the red of another deep run it waited for', async () => {
    const at = await project(
      {
        lanes: [
          { id: 'a', files: [A] },
          {
            id: 'b',
            files: [A],
            deep: true,
            validate: { command: ['node', 'tools/hold.mjs', '{artifacts}'] },
          },
        ],
      },
      {
        files: {
          'tools/hold.mjs':
            'import { existsSync, writeFileSync } from "node:fs";\n' +
            'const dir = process.argv[2];\n' +
            'writeFileSync(`${dir}/ready`, "");\n' +
            'const until = Date.now() + 90000;\n' +
            'while (!existsSync(`${dir}/go`) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));\n' +
            'process.exit(1);\n',
        },
      }
    );
    expect((await cli(at, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    const commit = await ref(at, 'HEAD');
    const gates = join(at.root, '.fireforge', 'gate');
    const first = cli(at, 'gate', '--deep', '--json');
    await waitUntil(() => exists(join(gates, commit, 'lane-b', 'ready')), 'the deep lane');
    const second = cli(at, 'gate', '--deep', '--json');
    await waitUntil(
      async () => (await readLockStatus(join(gates, `.lock-${commit.slice(0, 2)}`))).waiting > 0,
      'the second deep run to wait'
    );
    await writeFile(join(gates, commit, 'lane-b', 'go'), '');
    expect(json(await first)).toMatchObject({ outcome: 'failed', basis: 'run' });
    expect(json(await second)).toMatchObject({
      outcome: 'failed',
      basis: 'recorded',
      waited: true,
    });
  }, 240_000);

  it('waits for nothing once the deep ref is at the commit', async () => {
    const at = await verifiedWithDeepLane();
    expect((await cli(at, 'gate', '--deep')).exitCode).toBe(ExitCode.SUCCESS);
    state.waits = 0;
    const again = await cli(at, 'gate', '--deep', '--json');
    expect(json(again)).toMatchObject({ outcome: 'verified', basis: 'already-verified' });
    expect(state.waits).toBe(0);
  }, 240_000);

  it('does not give way when everything is to run anew', async () => {
    const at = await project({ lanes: [{ id: 'a', files: [A] }] });
    expect((await cli(at, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    const deep = await cli(at, 'gate', '--deep', '--fresh', '--json');
    expect(json(deep)).toMatchObject({ outcome: 'verified', deep: { ran: true } });
    expect(state.asked).toBe(0);
  }, 240_000);
});

describe('a gate that waits for running tests', () => {
  it('keeps what an earlier run passed when the wait is interrupted', async () => {
    const lanes = [
      { id: 'a', files: [A] },
      { id: 'b', files: [B] },
    ];
    const at = await project({ lanes }, { reds: { [A]: 'a is red' } });
    expect((await cli(at, 'gate')).exitCode).toBe(ExitCode.BUILD_ERROR);
    state.interruptWait = true;
    expect((await cli(at, 'gate', '--resume')).exitCode).not.toBe(ExitCode.SUCCESS);
    state.interruptWait = false;
    const resumed = await cli(at, 'gate', '--resume', '--json');
    expect(json(resumed)['resume']).toMatchObject({
      reused: expect.arrayContaining(['lane:b']) as string[],
    });
  }, 240_000);
});
