// SPDX-License-Identifier: EUPL-1.2
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { speedReader } from '../git/speed.js';
import { ExitCode } from '../kernel/errors.js';
import { type HostPaths, hostPaths } from '../project/project.js';
import { useTempDir } from '../testing/temp.js';
import { readCallMs, SLOW_RECHECK_MS, slowHost } from './hostSpeed.js';

const dir = useTempDir();
const host = (): HostPaths => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });

/** Makes the host read `readings` in turn, noting where each was taken and every pause. */
function reads(...readings: (number | undefined)[]): { taken: string[]; paused: number[] } {
  const taken: string[] = [];
  const paused: number[] = [];
  speedReader.callMs = (where) => {
    taken.push(where);
    return Promise.resolve(readings.shift());
  };
  speedReader.pause = (ms) => {
    paused.push(ms);
    return Promise.resolve();
  };
  return { taken, paused };
}

const limit = (slowCallMs: number): Promise<void> =>
  mkdir(host().root, { recursive: true }).then(() =>
    writeFile(join(host().root, 'host.json'), JSON.stringify({ slowCallMs }))
  );

describe('slowHost', () => {
  it('lets a host through whose first reading is within the default limit of 75 ms, with no second reading', async () => {
    const seen = reads(75, 900);
    expect(await slowHost(host())).toBeUndefined();
    expect(seen.taken).toHaveLength(1);
    expect(seen.paused).toEqual([]);
  });

  it('reads a slow host once more after three seconds and lets it through when the second reading is within the limit', async () => {
    const seen = reads(180, 40);
    expect(await slowHost(host())).toBeUndefined();
    expect(seen.paused).toEqual([SLOW_RECHECK_MS]);
    expect(SLOW_RECHECK_MS).toBe(3_000);
    expect(seen.taken).toHaveLength(2);
  });

  it('stops on two slow readings with host-slow, naming both, the limit and the usual value', async () => {
    reads(180, 310);
    const error = await slowHost(host());
    expect(error).toMatchObject({ code: 'host-slow', exitCode: ExitCode.INCONCLUSIVE });
    expect(error?.message).toBe(
      'This host is slow: a git call took 180 ms and 310 ms three seconds later (limit 75 ms, usual about 10 ms); the gate starts no work on it.'
    );
    expect(error?.hint).toContain('Restart the host or close what loads it');
    expect(error?.hint).toContain('"slowCallMs" in host.json');
    expect(error?.hint).toContain('0 turns the check off');
  });

  it('takes the limit from host.json, and 0 turns the check off with no reading taken', async () => {
    await limit(200);
    const seen = reads(180, 310);
    expect(await slowHost(host())).toBeUndefined();
    expect(seen.taken).toHaveLength(1);
    await limit(100);
    reads(180, 310);
    expect(await slowHost(host())).toMatchObject({ code: 'host-slow' });
    await limit(0);
    const off = reads(5_000, 5_000);
    expect(await slowHost(host())).toBeUndefined();
    expect(off.taken).toEqual([]);
  });

  it('holds no missing reading against the run, first or second', async () => {
    reads(undefined);
    expect(await slowHost(host())).toBeUndefined();
    const seen = reads(500, undefined);
    expect(await slowHost(host())).toBeUndefined();
    expect(seen.paused).toEqual([SLOW_RECHECK_MS]);
    speedReader.callMs = () => Promise.reject(new Error('no git'));
    expect(await slowHost(host())).toBeUndefined();
  });
});

describe('readCallMs', () => {
  it('measures on the volume of the workspace pool, or the system temporary directory before it exists', async () => {
    const seen = reads(12, 13);
    expect(await readCallMs(host())).toBe(12);
    expect(seen.taken).toEqual([tmpdir()]);
    await mkdir(host().workspaces, { recursive: true });
    expect(await readCallMs(host())).toBe(13);
    expect(seen.taken).toEqual([tmpdir(), host().workspaces]);
  });
});
