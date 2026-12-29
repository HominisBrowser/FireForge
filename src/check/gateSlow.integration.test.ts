// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` through the CLI on a host that runs short processes slowly: a gate
 * that stops before it starts work, one that has nothing to run, and the
 * reading a red entry carries.
 */
import { describe, expect, it } from 'vitest';

import { speedReader } from '../git/speed.js';
import { ExitCode } from '../kernel/errors.js';
import { cliJson as json } from '../testing/cli.js';
import { readMachLog } from '../testing/firefox.js';
import { harness, useGateHost, verdict } from '../testing/gate.js';
import { commitAll } from '../testing/git.js';
import { TEST_PATHS } from '../testing/harness.js';
import { writeTree } from '../testing/temp.js';
import { loadReader } from './hostLoad.js';

const { cli, patchProject } = useGateHost();

const { browserA: A } = TEST_PATHS;
const LANES = { lanes: [{ id: 'a', files: [A] }] };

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

describe('fireforge gate on a host that is slow', () => {
  it('stops before any work on two slow readings, with the exit code of a full disk', async () => {
    const made = await patchProject(LANES);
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
  });

  it('takes no reading for a commit that is already verified', async () => {
    const made = await patchProject(LANES);
    expect((await cli(made, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    const seen = reads(180, 310);
    expect((await cli(made, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    expect((await cli(made, 'gate', 'status')).exitCode).toBe(ExitCode.SUCCESS);
    expect(seen.taken()).toBe(0);
  });

  it('notes the reading on a red entry, in the line and the JSON, and judges nothing by it', async () => {
    const made = await patchProject(LANES, { script: harness({ [A]: 'boom' }) });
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
    const made = await patchProject(
      { ...LANES, documents: ['docs/**'] },
      {
        config: {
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
        },
      }
    );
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

    loadReader.sample = () => undefined;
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
    expect(human.stdout).toMatch(/^check +fail .*host slow: a git call takes 180 ms \(limit 75\)/m);
  }, 240_000);
});
