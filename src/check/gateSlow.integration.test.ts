// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` through the CLI on a host that runs short processes slowly: a gate
 * that stops before it starts work, one that reads the host a second time, a
 * limit of 0, and the reading a red entry carries.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { speedReader } from '../git/speed.js';
import { ExitCode } from '../kernel/errors.js';
import { type HostPaths, hostPaths } from '../project/project.js';
import { cliJson as json, type CliResult, runCli } from '../testing/cli.js';
import { makeEngineProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import { type MachScript, readMachLog } from '../testing/firefox.js';
import { commitAll, initRepo } from '../testing/git.js';
import { harnessScript, TEST_ENGINE_FILES, TEST_PATHS } from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';

const sampling = vi.hoisted(() => ({ loadAverage: true }));

vi.mock('./hostLoad.js', () => ({
  sampleLoad: () => (sampling.loadAverage ? { load: 1, cpus: 4 } : undefined),
  busiestOutsider: () => Promise.resolve(undefined),
}));

const dir = useTempDir();
useMachSandbox();

const { browserA: A } = TEST_PATHS;

const host = (): HostPaths => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });

const cli = (project: { root: string }, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: host().root } });

const verdict = (result: CliResult): string => result.stdout.trimEnd().split('\n').at(-1) ?? '';

/** A committed patch-mode project with one lane, red when `red` is set. */
async function project(
  red = false,
  extra: { gate?: Record<string, unknown>; check?: Record<string, unknown> } = {}
): Promise<{ root: string; engine: string }> {
  const script: MachScript = {
    byArg: { [A]: harnessScript([A], red ? { [A]: 'boom' } : {}) },
  };
  await seedPristine(host(), {
    ...TEST_ENGINE_FILES,
    '.mach-state/script-mochitest.json': JSON.stringify(script),
  });
  const made = await makeEngineProject(dir(), {
    config: {
      test: { mochitestPorts: 'auto' },
      gate: { lanes: [{ id: 'a', files: [A] }], ...extra.gate },
      ...(extra.check === undefined ? {} : { check: extra.check }),
    },
    files: { '.gitignore': 'engine/\n.fireforge/\n' },
  });
  expect((await cli(made, 'download')).exitCode).toBe(ExitCode.SUCCESS);
  await initRepo(made.root);
  return { root: made.root, engine: join(made.root, 'engine') };
}

/** Makes the host read `readings` in turn, then fast; notes each pause. */
function reads(...readings: number[]): { paused: number[]; taken: () => number } {
  const paused: number[] = [];
  let taken = 0;
  speedReader.callMs = () => {
    taken += 1;
    return Promise.resolve(readings.shift() ?? 9);
  };
  speedReader.pause = (ms) => {
    paused.push(ms);
    return Promise.resolve();
  };
  return { paused, taken: () => taken };
}

const limit = async (slowCallMs: number): Promise<void> => {
  await mkdir(host().root, { recursive: true });
  await writeFile(join(host().root, 'host.json'), JSON.stringify({ slowCallMs }));
};

describe('fireforge gate on a host that is slow', () => {
  it('stops before any work on two slow readings, with the exit code of a full disk', async () => {
    const made = await project();
    const seen = reads(180, 310);
    const refused = await cli(made, 'gate');
    expect(refused.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(refused.stderr).toContain('error[host-slow]');
    expect(refused.stderr).toContain('a git call took 180 ms and 310 ms three seconds later');
    expect(refused.stderr).toContain('limit 75 ms, usual about 10 ms');
    expect(refused.stderr).toContain('"slowCallMs" in host.json');
    expect(verdict(refused)).toBe('FIREFORGE-VERDICT: FAIL reason=host-slow');
    expect(seen.paused).toEqual([3_000]);
    expect(await readMachLog(made.engine)).toEqual([]);

    // A feedback run is stopped the same way.
    const again = reads(180, 310);
    const feedback = await cli(made, 'gate', '--lane', 'a');
    expect(feedback.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(feedback.stderr).toContain('error[host-slow]');
    expect(again.paused).toEqual([3_000]);
    expect(await readMachLog(made.engine)).toEqual([]);
  }, 120_000);

  it('runs when the second reading is within the limit', async () => {
    const made = await project();
    const seen = reads(180, 40);
    const result = await cli(made, 'gate');
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(seen.paused).toEqual([3_000]);
    expect(await readMachLog(made.engine)).not.toEqual([]);
  }, 120_000);

  it('takes no reading when the limit is 0, and reads the limit from host.json', async () => {
    const made = await project();
    await limit(0);
    const off = reads(5_000, 5_000);
    expect((await cli(made, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    expect(off.taken()).toBe(0);
    await limit(400);
    reads(180, 310);
    expect((await cli(made, 'gate', '--fresh')).exitCode).toBe(ExitCode.SUCCESS);
  }, 120_000);

  it('takes no reading for a commit that is already verified', async () => {
    const made = await project();
    expect((await cli(made, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    const seen = reads(180, 310);
    expect((await cli(made, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    expect((await cli(made, 'gate', 'status')).exitCode).toBe(ExitCode.SUCCESS);
    expect(seen.taken()).toBe(0);
  }, 120_000);

  it('notes the reading on a red entry, in the line and the JSON, and judges nothing by it', async () => {
    const made = await project(true);
    reads(9, 180);
    const red = await cli(made, 'gate', '--json');
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    const entries = json(red)['entries'] as Record<string, unknown>[];
    expect(entries.find((entry) => entry['id'] === 'lane:a')).toMatchObject({
      status: 'fail',
      load: { cpus: 4, start: 1, end: 1, callMs: 180, limitMs: 75 },
    });
    expect(entries.find((entry) => entry['id'] === 'build')?.['load']).toBeUndefined();
    expect(entries.find((entry) => entry['id'] === 'check')?.['load']).toBeUndefined();
    reads(9, 180);
    const human = await cli(made, 'gate', '--fresh');
    expect(human.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(human.stdout).toMatch(
      /^lane:a +fail .*host slow: a git call takes 180 ms \(limit 75\)/m
    );

    // A host within the limit says nothing of speed.
    reads();
    const quiet = await cli(made, 'gate', '--fresh', '--json');
    const lane = (json(quiet)['entries'] as Record<string, unknown>[]).find(
      (entry) => entry['id'] === 'lane:a'
    );
    expect(lane).toMatchObject({ load: { callMs: 9, limitMs: 75 } });
    expect(quiet.stdout).not.toContain('host slow');
  }, 240_000);

  it('notes the reading on the red check of a documents-only commit, with or without a load average', async () => {
    const made = await project(false, {
      gate: { documents: ['docs/**'] },
      check: {
        extraSteps: [
          {
            name: 'policy',
            command: [
              process.execPath,
              '-e',
              "process.exit(require('node:fs').existsSync('docs/RED') ? 1 : 0)",
            ],
          },
        ],
      },
    });
    expect((await cli(made, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    await writeTree(made.root, { 'docs/RED': 'x\n' });
    await commitAll(made.root, 'documents');

    reads(9, 180);
    const withAverage = await cli(made, 'gate', '--json');
    expect(withAverage.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(json(withAverage)).toMatchObject({
      basis: 'documents',
      entries: [{ id: 'check', status: 'fail', load: { cpus: 4, callMs: 180, limitMs: 75 } }],
    });

    sampling.loadAverage = false;
    try {
      reads(9, 180);
      const without = await cli(made, 'gate', '--json');
      const entry = (json(without)['entries'] as Record<string, unknown>[])[0];
      expect(entry).toMatchObject({
        id: 'check',
        status: 'fail',
        load: { callMs: 180, limitMs: 75 },
      });
      expect(entry?.['load']).not.toHaveProperty('cpus');
      reads(9, 180);
      const human = await cli(made, 'gate');
      expect(human.stdout).toMatch(
        /^check +fail .*host slow: a git call takes 180 ms \(limit 75\)/m
      );
    } finally {
      sampling.loadAverage = true;
    }
  }, 240_000);
});
