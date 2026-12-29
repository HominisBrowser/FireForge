// SPDX-License-Identifier: EUPL-1.2
import { readFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { exists } from '../kernel/fs.js';
import type { Project } from '../project/project.js';
import type { TestRunResult } from '../test/run.js';
import { paintPng } from '../testing/png.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { filesAt, type Recheck, recheckScenes } from './gateRecheck.js';
import { compareLaneScenes, laneScenesDocument, type ScenesLane } from './gateScenes.js';

const dir = useTempDir();

/** When the first test file of a run started. */
const START = 1_700_000_000_000;
const plain = (): Buffer => paintPng(20, 20, () => [255, 255, 255, 255]);
const dotted = (at = 3): Buffer =>
  paintPng(20, 20, (x, y) => (x === at && y === at ? [255, 0, 0, 255] : [255, 255, 255, 255]));

const file = (
  test: string,
  from: number,
  to: number
): { test: string; durationMs: number; endedAt: number } => ({
  test,
  durationMs: to - from,
  endedAt: START + to,
});

describe('filesAt', () => {
  const files = [
    file('a.js', 0, 10_000),
    file('b.js', 20_000, 30_000),
    file('c.js', 5_000, 25_000),
  ];

  it('names every file that ran when a picture was written, those side by side too', () => {
    expect(filesAt(files, [START + 2_000])).toEqual(['a.js']);
    expect(filesAt(files, [START + 28_000, START + 2_000])).toEqual(['a.js', 'b.js']);
    expect(filesAt(files, [START + 22_000])).toEqual(['b.js', 'c.js']);
  });

  it('gives a second to clocks that are not the same', () => {
    expect(filesAt([file('a.js', 0, 10)], [START + 900])).toEqual(['a.js']);
    expect(filesAt([file('a.js', 0, 10)], [START - 900])).toEqual(['a.js']);
  });

  it('knows no file for a picture nothing ran for, or when the harness logged no times', () => {
    expect(filesAt(files, [START + 2_000, START + 60_000])).toBeUndefined();
    expect(filesAt([{ test: 'a.js' }], [START])).toBeUndefined();
  });
});

describe('recheckScenes', () => {
  const project = (): Project => ({ root: dir(), host: {}, checkout: {} }) as unknown as Project;
  const lane = (settings: Partial<ScenesLane['scenes']> = {}): ScenesLane => ({
    id: 'captures',
    scenes: {
      dir: '{artifacts}/captures',
      tolerance: { channel: 0, ratio: 0 },
      recheckChanged: true,
      ...settings,
    },
  });
  const artifacts = (): string => join(dir(), 'lane');

  /** Judges a lane whose first run wrote `first` over a baseline, with what the second run writes. */
  async function judge(
    first: Record<string, Buffer>,
    second: Record<string, Buffer>,
    options: { lane?: ScenesLane; pass?: boolean; wroteAt?: number } = {}
  ): Promise<{ recheck: Recheck; ran: (readonly string[])[] }> {
    const ran: (readonly string[])[] = [];
    await writeTree(join(dir(), 'before'), {
      'home.png': plain(),
      'menu.png': plain(),
      'page.png': plain(),
    });
    await writeTree(join(artifacts(), 'captures'), first);
    for (const [index, name] of ['home', 'menu', 'page'].entries()) {
      const at = new Date(options.wroteAt ?? START + index * 10_000 + 5_000);
      await utimes(join(artifacts(), 'captures', `${name}.png`), at, at).catch(() => undefined);
    }
    const which = options.lane ?? lane();
    const against = { head: undefined, baseline: join(dir(), 'before') };
    const scenes = await compareLaneScenes(
      project(),
      which,
      artifacts(),
      undefined,
      against.baseline
    );
    const files = ['home.js', 'menu.js', 'page.js'].map((test, index) =>
      file(test, index * 10_000, index * 10_000 + 9_000)
    );
    const result = { pass: true, dispatches: [{ files }] } as unknown as TestRunResult;
    const recheck = await recheckScenes(
      project(),
      which,
      { artifacts: artifacts(), result, scenes },
      against,
      async (paths, output) => {
        ran.push(paths);
        await writeTree(join(output, 'captures'), second);
        return { pass: options.pass ?? true, dispatches: [] } as unknown as TestRunResult;
      }
    );
    return { recheck, ran };
  }
  const captured = (name: string, folder = 'captures'): Promise<Buffer> =>
    readFile(join(artifacts(), folder, `${name}.png`));

  it('runs only the files that wrote the changed scenes, and clears a scene that matches again', async () => {
    const { recheck, ran } = await judge(
      { 'home.png': plain(), 'menu.png': dotted(), 'page.png': dotted() },
      { 'menu.png': plain(), 'page.png': dotted(4) }
    );
    expect(ran).toEqual([['menu.js', 'page.js']]);
    expect(recheck.red).toBeUndefined();
    expect(recheck.scenes).toMatchObject({ differing: 1, counts: { after: 3, changed: 1 } });
    expect(recheck.note).toBe(', scenes-unsteady=1 (menu: changed once, then as in the baseline)');
    // The document a decision is made on is the one of the set as it is now.
    expect((await laneScenesDocument(artifacts()))?.changed.map(({ name }) => name)).toEqual([
      'page',
    ]);
    expect(await captured('menu')).toEqual(plain());
    expect(await captured('menu', 'recheck-first')).toEqual(dotted());
    // A scene that still differs keeps the picture the lane's validator judged.
    expect(await captured('page')).toEqual(dotted());
  });

  it('lets a change stand that comes again, or that the second run did not take', async () => {
    const { recheck, ran } = await judge(
      { 'home.png': dotted(), 'menu.png': dotted(), 'page.png': plain() },
      { 'home.png': dotted() }
    );
    expect(ran).toEqual([['home.js', 'menu.js']]);
    expect(recheck).toMatchObject({ scenes: { differing: 2 }, note: '' });
    expect(await exists(join(artifacts(), 'recheck-first'))).toBe(false);
  });

  it('hands out a second run that was red, and changes no picture then', async () => {
    const { recheck } = await judge(
      { 'home.png': dotted(), 'menu.png': plain(), 'page.png': plain() },
      { 'home.png': plain() },
      { pass: false }
    );
    expect(recheck.red).toMatchObject({ pass: false });
    expect(recheck.note).toContain('taken again');
    expect(await captured('home')).toEqual(dotted());
  });

  it('runs nothing when no file is known to have written the scene', async () => {
    const { recheck, ran } = await judge(
      { 'home.png': dotted(), 'menu.png': plain(), 'page.png': plain() },
      { 'home.png': plain() },
      { wroteAt: START + 900_000 }
    );
    expect(ran).toEqual([]);
    expect(recheck).toMatchObject({ scenes: { differing: 1 }, note: '' });
  });

  it('runs nothing for more changed scenes than allowed, for one that is new, or without the setting', async () => {
    const three = { 'home.png': dotted(), 'menu.png': dotted(), 'page.png': dotted() };
    expect((await judge(three, {}, { lane: lane({ recheckChangedMax: 2 }) })).ran).toEqual([]);
    expect((await judge(three, {}, { lane: lane({ recheckChangedMax: 0 }) })).ran).toHaveLength(1);
    expect((await judge(three, {}, { lane: lane({ recheckChanged: false }) })).ran).toEqual([]);
    expect((await judge({ ...three, 'new.png': plain() }, {})).ran).toEqual([]);
  });
});
