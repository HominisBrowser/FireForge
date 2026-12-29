// SPDX-License-Identifier: EUPL-1.2
import { mkdir, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { exists } from '../kernel/fs.js';
import { sleep } from '../kernel/time.js';
import type { Project } from '../project/project.js';
import { makeEngineProject } from '../testing/engine.js';
import { damageObject, initRepo } from '../testing/git.js';
import { useTempDir } from '../testing/temp.js';
import { inputsHash } from './gateInputs.js';
import {
  type Acceptance,
  ACCEPTED_REF_PREFIX,
  forgetDetached,
  gateDir,
  type GateEntry,
  openFeedbackRecord,
  openRunRecord,
  prepareGateDir,
  readAcceptances,
  readEndedRun,
  readFeedbackEnds,
  readResult,
  readResumable,
  readRunningGates,
  recordAcceptance,
  recordedDurations,
  withFeedbackDir,
  withGateRun,
  writeResult,
} from './record.js';

const dir = useTempDir();

const commit = (prefix: string): string => prefix.padEnd(40, '0');

describe('what a running gate keeps', () => {
  it('makes a second gate of the checkout wait instead of erasing the logs of the first', async () => {
    const project = await makeEngineProject(dir());
    const sha = commit('ab');
    await withGateRun(project, sha, 0, async () => {
      const mine = await prepareGateDir(project, sha);
      await mkdir(mine, { recursive: true });
      await writeFile(join(mine, 'output.log'), 'still running\n');
      // The checkout is at one commit at a time, so a gate of another one waits as well.
      for (const second of [sha, commit('cd')]) {
        await expect(
          withGateRun(project, second, 0, () => Promise.resolve('ran'))
        ).rejects.toMatchObject({ code: 'lock-timeout' });
      }
      expect(await exists(join(mine, 'output.log'))).toBe(true);
    });
    expect(await withGateRun(project, sha, 0, () => Promise.resolve('ran'))).toBe('ran');
  });

  it('drops the oldest runs past the number a checkout keeps', async () => {
    const project = await makeEngineProject(dir());
    const root = join(project.paths.stateDir, 'gate');
    const names = ['01', '02', '03', '04', '05', '06'].map(commit);
    for (const [index, name] of names.entries()) {
      await mkdir(join(root, name), { recursive: true });
      // Older than the day the host keeps every run for, so only the count decides.
      const at = new Date(Date.now() - 30 * 3_600_000 - (names.length - index) * 60_000);
      await utimes(join(root, name), at, at);
    }
    const kept = async (): Promise<string[]> =>
      (await readdir(root)).filter((name) => /^[0-9a-f]{40}$/.test(name)).sort();
    const fresh = commit('ff');
    await withGateRun(project, fresh, 0, async () => {
      await prepareGateDir(project, fresh);
    });
    // The newest four others stay beside the one about to start.
    expect(await kept()).toEqual(names.slice(2));
    expect(await exists(gateDir(project, fresh))).toBe(false);
  });

  it('keeps every run of the last day beyond the count, and the count of older ones', async () => {
    const project = await makeEngineProject(dir());
    await mkdir(project.host.root, { recursive: true });
    await writeFile(
      join(project.host.root, 'host.json'),
      JSON.stringify({ keepGateRuns: 2, keepRunsHours: 24 })
    );
    const root = join(project.paths.stateDir, 'gate');
    // Oldest first: three runs past a day, then six inside it (more than the five a checkout kept).
    const hours = [90, 80, 70, 8, 6, 4, 3, 2, 1];
    const names = hours.map((_, index) => commit(String(index + 1).padStart(2, '0')));
    for (const [index, name] of names.entries()) {
      await mkdir(join(root, name), { recursive: true });
      const at = new Date(Date.now() - (hours[index] ?? 0) * 3_600_000);
      await utimes(join(root, name), at, at);
    }
    const fresh = commit('ff');
    await withGateRun(project, fresh, 0, async () => {
      await prepareGateDir(project, fresh);
    });
    const left = (await readdir(root)).filter((name) => /^[0-9a-f]{40}$/.test(name)).sort();
    expect(left).toEqual(names.slice(3));
  });

  it('gives a feedback run that finds the directory in use another one, and leaves what the directory holds', async () => {
    const project = await makeEngineProject(dir());
    const root = join(project.paths.stateDir, 'gate');
    await withFeedbackDir(project, 0, async (first) => {
      expect(first).toBe(join(root, 'feedback'));
      await mkdir(first, { recursive: true });
      await writeFile(join(first, 'output.log'), 'first run\n');
      await withFeedbackDir(project, 0, async (second) => {
        expect(second).toBe(join(root, 'feedback-1'));
        await mkdir(second, { recursive: true });
      });
      expect(await exists(join(first, 'output.log'))).toBe(true);
    });
    // The next run replaces only the directories of the entries it runs: what another entry wrote stays.
    await withFeedbackDir(project, 0, async (again) => {
      expect(again).toBe(join(root, 'feedback'));
      expect(await exists(join(again, 'output.log'))).toBe(true);
    });
  });
});

describe('the name of a detached gate', () => {
  it('goes once that gate holds its run slot, and another one stays named', async () => {
    const project = await makeEngineProject(dir());
    const file = join(project.paths.stateDir, 'gate', 'detached.pid');
    const name = async (text: string): Promise<void> => {
      await mkdir(join(project.paths.stateDir, 'gate'), { recursive: true });
      await writeFile(file, text);
    };
    await name(`${process.pid} some start\n`);
    await withGateRun(project, commit('aa'), 0, async () => {
      expect(await exists(file)).toBe(false);
    });
    await name(`${process.pid} some start\n`);
    await withFeedbackDir(project, 0, async () => {
      expect(await exists(file)).toBe(false);
    });
    await name(`${process.pid} full some start\n123456 feedback another start\n`);
    await withGateRun(project, commit('aa'), 0, () => Promise.resolve());
    await forgetDetached(project, process.pid);
    expect(await readFile(file, 'utf8')).toBe('123456 feedback another start\n');
  });
});

const passed = (id: string): GateEntry => ({ id, status: 'pass', detail: 'ok', durationMs: 1 });

describe('the reds of a running gate', () => {
  it('are the entries that failed and were not blocked', async () => {
    const project = await makeEngineProject(dir());
    const sha = commit('cd');
    const red = (id: string): GateEntry => ({ ...passed(id), status: 'fail' });
    await withGateRun(project, sha, 0, async () => {
      const recorder = await openRunRecord(project, {
        commit: sha,
        tree: commit('ee'),
        declaration: 'd',
        full: true,
        order: ['check', 'lane:a', 'lane:b'],
        carried: [],
      });
      await recorder.complete({ ...red('lane:b'), blocked: 'host' });
      expect((await readRunningGates(project))[0]?.reds).toEqual([]);
      await recorder.complete(red('lane:a'));
      expect((await readRunningGates(project))[0]?.reds).toMatchObject([{ id: 'lane:a' }]);
      await recorder.close();
    });
  });
});

describe('a gate that outlives its caller', () => {
  it('makes a second gate on the commit wait for the first and read what it recorded', async () => {
    const project = await makeEngineProject(dir());
    const sha = commit('cd');
    const tree = commit('ee');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const first = withGateRun(project, sha, undefined, async () => {
      started();
      await held;
      await writeResult(project, { commit: sha, tree, pass: true, entries: [passed('check')] });
    });
    await running;
    let read: unknown = 'not yet';
    const second = withGateRun(project, sha, 30_000, async () => {
      read = await readResumable(project, sha, tree, 'any');
      return 'second';
    });
    await sleep(100);
    expect(read).toBe('not yet');
    release();
    await first;
    expect(await second).toBe('second');
    // The second gate saw the first one's result, not an empty directory.
    expect(read).toMatchObject({ why: expect.stringContaining('declaration') as string });
  });

  it('does not take a lock whose record cannot be read for no gate', async () => {
    const project = await makeEngineProject(dir());
    const lock = join(project.paths.stateDir, 'gate', '.lock-run');
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, 'gate.1'), '{');
    await expect(readRunningGates(project)).rejects.toMatchObject({ code: 'gate-lock-unreadable' });
  });

  it('still names the readable gates to whoever takes the error of a damaged record', async () => {
    const project = await makeEngineProject(dir());
    const lock = join(project.paths.stateDir, 'gate', '.lock-feedback-2');
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, 'gate.1'), '');
    const sha = commit('ab');
    await withGateRun(project, sha, 0, async () => {
      const errors: string[] = [];
      const gates = await readRunningGates(project, (error) => errors.push(error.message));
      expect(gates).toMatchObject([{ kind: 'full', commit: sha }]);
      expect(errors).toEqual([expect.stringContaining(lock)]);
    });
  });

  it('shows the holder and the entry it is on, and no one once it is done', async () => {
    const project = await makeEngineProject(dir());
    const sha = commit('ab');
    expect(await readRunningGates(project)).toEqual([]);
    await withGateRun(project, sha, 0, async () => {
      const recorder = await openRunRecord(project, {
        commit: sha,
        tree: commit('ee'),
        declaration: 'd',
        full: true,
        order: ['check', 'build', 'lane:a'],
        carried: [],
      });
      expect(recorder.saved).toBe(true);
      expect(await readRunningGates(project)).toMatchObject([
        { pid: process.pid, kind: 'full', commit: sha },
      ]);
      expect((await readRunningGates(project))[0]?.entry).toBeUndefined();
      await recorder.begin('build', 'w1');
      expect((await readRunningGates(project))[0]?.entries).toMatchObject([
        { id: 'build', position: 2, total: 3, workspace: 'w1' },
      ]);
      // Two entries at once: the run is on the one that started first, and names both where they run.
      await recorder.begin('lane:a', 'w2');
      const [gate] = await readRunningGates(project);
      expect(gate?.entry).toMatchObject({ id: 'build', position: 2, total: 3 });
      expect(gate?.entry).not.toHaveProperty('workspace');
      expect(gate?.entries).toMatchObject([
        { id: 'build', position: 2, total: 3, workspace: 'w1' },
        { id: 'lane:a', position: 3, total: 3, workspace: 'w2' },
      ]);
      await recorder.complete(passed('build'));
      expect((await readRunningGates(project))[0]?.entries).toMatchObject([
        { id: 'lane:a', workspace: 'w2' },
      ]);
      expect((await readRunningGates(project))[0]?.reds).toEqual([]);
      await recorder.complete(passed('lane:a'));
      expect((await readRunningGates(project))[0]?.entries).toEqual([]);
      // A record that another process wrote is not this holder's progress.
      await recorder.begin('lane:a', 'w2');
      const progress = join(gateDir(project, sha), 'progress.json');
      const written = JSON.parse(await readFile(progress, 'utf8')) as object;
      await writeFile(progress, JSON.stringify({ ...written, pid: process.pid + 1 }));
      expect((await readRunningGates(project))[0]?.entries).toEqual([]);
      await recorder.close();
    });
    expect(await readRunningGates(project)).toEqual([]);
    await withFeedbackDir(project, 0, async (feedback) => {
      expect(await readRunningGates(project)).toMatchObject([
        { pid: process.pid, kind: 'feedback', entries: [] },
      ]);
      // A feedback run names the entries at work from its own directory, and is over only once it says so.
      const recorder = await openFeedbackRecord(project, feedback, ['build', 'lane:a', 'lane:b']);
      await recorder.begin('lane:a', 'w1');
      await recorder.begin('lane:b', 'w2');
      await recorder.complete(passed('lane:a'));
      const [gate] = await readRunningGates(project);
      expect(gate).toMatchObject({
        kind: 'feedback',
        entry: { id: 'lane:b', position: 3, total: 3 },
      });
      expect(gate?.entries).toMatchObject([{ id: 'lane:b', workspace: 'w2' }]);
      expect(gate).not.toHaveProperty('commit');
      expect(await readFeedbackEnds(project)).toEqual([]);
      await recorder.complete(passed('lane:b'));
      await recorder.close();
      expect((await readRunningGates(project))[0]?.entries).toEqual([]);
      // Its record stays as how the run ended: here without an end of its build, so not as a pass.
      const ended = { dir: feedback, pid: process.pid, total: 3 };
      const lanes = [{ id: 'lane:a' }, { id: 'lane:b' }];
      expect(await readFeedbackEnds(project)).toMatchObject([
        { ...ended, endedAt: expect.any(String) as string, pass: false, entries: lanes },
      ]);
      const again = await openFeedbackRecord(project, feedback, ['lane:a']);
      await again.complete(passed('lane:a'));
      await again.close();
      expect(await readFeedbackEnds(project)).toMatchObject([{ pass: true, total: 1 }]);
      // A record without an end whose process is gone: the run ended without a verdict.
      const record = join(feedback, 'progress.json');
      const { endedAt, ...left } = JSON.parse(await readFile(record, 'utf8')) as {
        endedAt: string;
      };
      expect(endedAt).toEqual(expect.any(String));
      await writeFile(record, JSON.stringify({ ...left, pid: 2 ** 22 - 1 }));
      expect(await readFeedbackEnds(project)).toMatchObject([
        { pid: 2 ** 22 - 1, endedAt: null, pass: false },
      ]);
    });
    // Nothing of it is a run of the commit.
    expect(await readEndedRun(project, sha)).toBeUndefined();
    expect(await readResumable(project, 'feedback', 'feedback', '')).toMatchObject({
      why: expect.any(String) as string,
    });
  });

  it('leaves a record of each entry that ended for a gate that was killed, under the same declaration only', async () => {
    const project = await makeEngineProject(dir());
    const sha = commit('ab');
    const tree = commit('ee');
    const declaration = 'declared';
    const killed = await openRunRecord(project, {
      commit: sha,
      tree,
      declaration,
      full: true,
      order: ['check', 'build', 'lane:a', 'lane:b'],
      carried: [],
    });
    await killed.complete(passed('check'));
    await killed.complete(passed('lane:a'));
    // The process dies here: nothing closes the record.
    expect(await readResumable(project, sha, tree, declaration)).toMatchObject({
      how: 'interrupted',
      entries: [{ id: 'check' }, { id: 'lane:a' }],
    });
    expect(await readResumable(project, sha, tree, 'declared otherwise')).toEqual({
      why: 'the gate declaration changed since the recorded run',
    });
    expect(await readResumable(project, sha, commit('ff'), declaration)).toEqual({
      why: 'the recorded run is for another tree',
    });
    expect(await readResumable(project, commit('cd'), tree, declaration)).toEqual({
      why: 'no full run of this commit is recorded in this checkout',
    });
    const text = await readFile(join(gateDir(project, sha), 'progress.json'), 'utf8');
    // The record names this process, which lives: nothing ended. Once it names one that is gone, the run did.
    await killed.begin('lane:b', 'w1');
    expect(await readEndedRun(project, sha)).toBeUndefined();
    const record = JSON.parse(
      await readFile(join(gateDir(project, sha), 'progress.json'), 'utf8')
    ) as Record<string, unknown>;
    const gone = { ...record, pid: 2 ** 22 - 1 };
    await writeFile(join(gateDir(project, sha), 'progress.json'), JSON.stringify(gone));
    expect(await readEndedRun(project, sha)).toEqual({
      pid: 2 ** 22 - 1,
      startedAt: record['startedAt'],
      entries: ['lane:b'],
      ended: 2,
      total: 4,
    });
    expect(await readEndedRun(project, commit('cd'))).toBeUndefined();
    await writeFile(
      join(gateDir(project, sha), 'progress.json'),
      text.replace('"full": true', '"full": false')
    );
    expect(await readResumable(project, sha, tree, declaration)).toMatchObject({
      why: expect.any(String) as string,
    });
  });

  it('hashes a declaration by content, not by the order of its keys', async () => {
    const of = (gate: object): Promise<string> =>
      inputsHash({ root: dir(), config: { gate } } as unknown as Project);
    expect(await of({ lanes: [{ id: 'a', files: ['x'] }], build: 'ui' })).toBe(
      await of({ build: 'ui', lanes: [{ files: ['x'], id: 'a' }] })
    );
    expect(await of({ lanes: [{ id: 'a' }] })).not.toBe(await of({ lanes: [{ id: 'b' }] }));
  });

  it('keeps the entries that run beside an interrupted one in the record, and the note of the first interrupt', async () => {
    const project = await makeEngineProject(dir());
    const sha = commit('ab');
    const recorder = await openRunRecord(project, {
      commit: sha,
      tree: commit('ee'),
      declaration: 'd',
      full: true,
      order: ['check', 'lane:a', 'lane:b', 'lane:c'],
      carried: [],
    });
    const progress = async (): Promise<{
      running?: { id: string }[];
      interrupted?: { id: string };
    }> =>
      JSON.parse(await readFile(join(gateDir(project, sha), 'progress.json'), 'utf8')) as {
        running?: { id: string }[];
        interrupted?: { id: string };
      };
    await recorder.begin('lane:a', 'w1');
    await recorder.begin('lane:b', 'w2');
    await recorder.begin('lane:c', 'w3');
    await recorder.interrupted('lane:b', undefined);
    // The ended entry leaves the running ones; the others are still named.
    expect((await progress()).running?.map((each) => each.id)).toEqual(['lane:a', 'lane:c']);
    expect((await progress()).interrupted?.id).toBe('lane:b');
    await recorder.interrupted('lane:a', undefined);
    expect((await progress()).running?.map((each) => each.id)).toEqual(['lane:c']);
    expect((await progress()).interrupted?.id).toBe('lane:b');
    await recorder.interrupted('lane:c', undefined);
    expect((await progress()).running).toBeUndefined();
    expect((await progress()).interrupted?.id).toBe('lane:b');
    await recorder.close();
  });

  it('never lets a record that cannot be written fail the run', async () => {
    const project = await makeEngineProject(dir());
    const sha = commit('ab');
    // A file where the run's directory belongs makes every write fail.
    await mkdir(join(project.paths.stateDir, 'gate'), { recursive: true });
    await writeFile(gateDir(project, sha), 'not a directory');
    const recorder = await openRunRecord(project, {
      commit: sha,
      tree: commit('ee'),
      declaration: 'd',
      full: true,
      order: ['check'],
      carried: [],
    });
    expect(recorder.saved).toBe(false);
    await recorder.begin('check');
    await recorder.complete(passed('check'));
    await recorder.interrupted('check', undefined);
    await recorder.close();
  });
});

describe('what a result keeps of an entry that could not judge', () => {
  it('reads back a disk-blocked entry and the other commands that ran beside a red one', async () => {
    const project = await makeEngineProject(dir());
    const sha = commit('cd');
    const entries: GateEntry[] = [
      { id: 'check', status: 'pass', detail: '7 step(s)', durationMs: 5 },
      {
        id: 'lane:a',
        status: 'fail',
        detail: 'reason=crash',
        durationMs: 9,
        load: {
          cpus: 8,
          start: 2,
          end: 3,
          others: [
            { pid: 4711, command: 'gate', checkout: '/work/other', workspace: 'w2', build: true },
          ],
        },
      },
      {
        id: 'lane:b',
        status: 'fail',
        detail: 'Only 1.0 GB are free',
        durationMs: 0,
        blocked: 'disk',
        hint: 'Free disk space.',
      },
    ];
    await writeResult(project, {
      commit: sha,
      tree: 't'.repeat(40),
      pass: false,
      entries,
      declaration: 'd',
    });
    expect((await readResult(project, sha, 't'.repeat(40)))?.entries).toEqual(entries);
  });

  it('reads how long each entry took from the newest result in which it ran to a judgement', async () => {
    const project = await makeEngineProject(dir());
    const ran = (id: string, durationMs: number, more: Partial<GateEntry> = {}): GateEntry => ({
      id,
      status: 'pass',
      detail: '',
      durationMs,
      ...more,
    });
    const record = (sha: string, entries: GateEntry[]): Promise<unknown> =>
      writeResult(project, { commit: sha, tree: 't'.repeat(40), pass: true, entries });
    expect(await recordedDurations(project)).toEqual(new Map());
    await record(commit('a1'), [ran('lane:a', 100), ran('lane:b', 200), ran('lane:c', 300)]);
    await sleep(5);
    // The newer result decides, except where the entry ran to no judgement in it.
    await record(commit('b2'), [
      ran('lane:a', 900),
      ran('lane:b', 0, { status: 'skipped' }),
      ran('lane:c', 1, { status: 'fail', blocked: 'lock-timeout' }),
    ]);
    expect(await recordedDurations(project)).toEqual(
      new Map([
        ['lane:a', 900],
        ['lane:b', 200],
        ['lane:c', 300],
      ])
    );
  });

  it('takes a result and a resumable run only for the commit they name', async () => {
    const project = await makeEngineProject(dir());
    const [sha, other, tree] = [commit('cd'), commit('ef'), 't'.repeat(40)];
    const entries: GateEntry[] = [{ id: 'check', status: 'pass', detail: 'ok', durationMs: 1 }];
    await writeResult(project, { commit: sha, tree, pass: true, entries, declaration: 'd' });
    // The same tree under another commit, with the first commit's result copied into its directory.
    await mkdir(gateDir(project, other), { recursive: true });
    await writeFile(
      join(gateDir(project, other), 'result.json'),
      await readFile(join(gateDir(project, sha), 'result.json'))
    );
    expect(await readResult(project, sha, tree)).toMatchObject({ pass: true });
    expect(await readResult(project, other, tree)).toBeUndefined();
    expect(await readResumable(project, other, tree, 'd')).toEqual({
      why: 'the recorded run is of another commit',
    });
  });
});

describe('the acceptances of a tree', () => {
  it('survive a decision made while git cannot read them', async () => {
    await initRepo(dir());
    const tree = commit('ac');
    const decision = (note: string): Acceptance => ({
      by: 'A Person',
      at: '2026-01-01T00:00:00.000Z',
      note,
      commit: commit('ab'),
    });
    await recordAcceptance(dir(), tree, 'look', decision('looks right'));
    const repair = await damageObject(dir(), `${ACCEPTED_REF_PREFIX}${tree}`);
    const refused = { code: 'git-object-unreadable' };
    await expect(readAcceptances(dir(), tree)).rejects.toMatchObject(refused);
    await expect(
      recordAcceptance(dir(), tree, 'sound', decision('sounds right'))
    ).rejects.toMatchObject(refused);
    await repair();
    await recordAcceptance(dir(), tree, 'sound', decision('sounds right'));
    expect(Object.keys(await readAcceptances(dir(), tree)).sort()).toEqual(['look', 'sound']);
  });
});
