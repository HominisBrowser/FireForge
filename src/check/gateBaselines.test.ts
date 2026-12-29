// SPDX-License-Identifier: EUPL-1.2
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ensureDir } from '../kernel/fs.js';
import type { Project } from '../project/project.js';
import type { GreenRun } from '../test/control.js';
import { useTempDir } from '../testing/temp.js';
import { earlierGreens, readGreens, recordGreens } from './gateBaselines.js';
import type { GateEntry } from './record.js';

const dir = useTempDir();

const green: GreenRun = {
  from: 'lane:a',
  engineDir: '/engine',
  tree: 'tree',
  headed: true,
  build: '2026-01-01T00:00:00.000Z',
  dispatches: [{ suite: 'mochitest', paths: ['a.js'], restart: false }],
};

const passed: GateEntry = {
  id: 'lane:a',
  status: 'pass',
  detail: '',
  durationMs: 1,
  artifacts: 'lane-a',
};

/** Makes a lane's record one of another kind of login session, as when a remote session follows a desktop one. */
async function fromAnotherSession(file: string): Promise<void> {
  const kept = JSON.parse(await readFile(file, 'utf8')) as { session: string }[];
  await writeFile(file, JSON.stringify(kept.map((each) => ({ ...each, session: 'elsewhere' }))));
}

describe('what a lane keeps for the controls', () => {
  it('keeps the window and the build the lane tested, and reads them back with currentRun', async () => {
    await ensureDir(join(dir(), 'lane-a'));
    await recordGreens(join(dir(), 'lane-a'), [green]);
    expect(await readGreens(dir(), [passed])).toEqual([{ ...green, currentRun: true }]);
    // A reused entry from an earlier gate run is marked currentRun: false.
    expect(await readGreens(dir(), [passed], { reused: new Set(['lane:a']) })).toEqual([
      { ...green, currentRun: false },
    ]);
    // An interrupted or unbuilt build identity is also not eligible as currentRun.
    for (const build of ['interrupted', 'unbuilt']) {
      await recordGreens(join(dir(), 'lane-a'), [{ ...green, build }]);
      expect(await readGreens(dir(), [passed])).toEqual([{ ...green, build, currentRun: false }]);
    }
  });

  it('takes no record that does not say which build it tested or whether it had a window', async () => {
    await ensureDir(join(dir(), 'lane-a'));
    const kept = join(dir(), 'lane-a', 'green.json');
    await writeFile(kept, JSON.stringify([{ ...green, build: undefined }]));
    expect(await readGreens(dir(), [passed])).toEqual([]);
    await writeFile(kept, JSON.stringify([{ ...green, headed: undefined }]));
    expect(await readGreens(dir(), [passed])).toEqual([]);
  });

  it('takes what a reused lane passed only in the kind of login session it ran in', async () => {
    await ensureDir(join(dir(), 'lane-a'));
    await recordGreens(join(dir(), 'lane-a'), [green]);
    await fromAnotherSession(join(dir(), 'lane-a', 'green.json'));
    expect(await readGreens(dir(), [passed], { reused: new Set(['lane:a']) })).toEqual([]);
    // A lane of the gate itself ran in this very process, whatever its session is called.
    expect(await readGreens(dir(), [passed])).toEqual([{ ...green, currentRun: true }]);
    await writeFile(
      join(dir(), 'lane-a', 'green.json'),
      JSON.stringify([{ ...green, session: undefined }])
    );
    expect(await readGreens(dir(), [passed], { reused: new Set(['lane:a']) })).toEqual([]);
  });

  it('gives a later run of the commit what its lanes passed, and nothing of another commit, entry or session', async () => {
    const project = { paths: { stateDir: dir() } } as unknown as Project;
    const lane = join(dir(), 'gate', 'c1', 'lane-a');
    await ensureDir(lane);
    await recordGreens(lane, [green]);
    const asked = ['lane:a', 'lane:b', 'control:c', 'gtest:d'];
    expect(await earlierGreens(project, 'c1', asked)).toEqual([{ ...green, currentRun: false }]);
    expect(await earlierGreens(project, 'c2', asked)).toEqual([]);
    expect(await earlierGreens(project, 'c1', ['lane:b'])).toEqual([]);
    await fromAnotherSession(join(lane, 'green.json'));
    expect(await earlierGreens(project, 'c1', asked)).toEqual([]);
  });
});
