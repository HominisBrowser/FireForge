// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import type { GateReport } from './gate.js';
import type { DeepStatus } from './gateDeep.js';
import {
  gateFailure,
  gateVerdict,
  owedJson,
  renderDeep,
  renderGate,
  renderLanes,
} from './gateReport.js';
import type { GateEntry } from './record.js';

const entry = (id: string, extra: Partial<GateEntry> = {}): GateEntry => ({
  id,
  status: 'pass',
  detail: 'ok',
  durationMs: 1,
  ...extra,
});

const report = (...entries: GateEntry[]): GateReport => ({
  outcome: 'failed',
  basis: 'run',
  pass: entries.every((each) => each.status === 'pass'),
  commit: 'a'.repeat(40),
  tree: 'b'.repeat(40),
  entries,
  pending: [],
  notOwed: [],
  owed: [],
  notRun: [],
  deep: { ran: false },
});

describe('a red gate that a moved ref also ended', () => {
  it('names the move after its red, on the verdict line and in the closing lines', () => {
    const moved: GateReport = {
      ...report(
        entry('check'),
        entry('lane:a', { status: 'fail', detail: 'red' }),
        entry('lane:b', { status: 'skipped', detail: 'not started: the ref moved' })
      ),
      refMoved: {
        ref: 'refs/fireforge/verified',
        now: 'c'.repeat(40),
        why: 'refs/fireforge/verified moved to cccccccccccc while this gate ran, and aaaaaaaaaaaa does not descend from it',
      },
    };
    expect(gateFailure(moved)).toMatchObject({ code: 'gate-failed' });
    expect(gateVerdict(moved, gateFailure(moved))).toMatchObject({
      result: 'failed',
      reason: 'gate-failed',
      failed: 'lane:a',
      'ref-moved': 'refs/fireforge/verified',
    });
    expect(renderGate(moved)).toContain(
      'It ended early: refs/fireforge/verified moved to cccccccccccc while this gate ran, and aaaaaaaaaaaa does not descend from it. The entries it did not start are recorded as skipped.'
    );
    expect(
      gateVerdict(report(entry('lane:a', { status: 'fail' })), undefined)['ref-moved']
    ).toBeUndefined();
  });
});

describe('gateFailure', () => {
  it('keeps the exit codes of a product red', () => {
    expect(gateFailure(report(entry('check'), entry('build')))).toBeUndefined();
    expect(gateFailure(report(entry('check', { status: 'fail' })))).toMatchObject({
      code: 'gate-check-failed',
      exitCode: ExitCode.GENERAL_ERROR,
    });
    expect(gateFailure(report(entry('check'), entry('lane:a', { status: 'fail' })))).toMatchObject({
      code: 'gate-failed',
      exitCode: ExitCode.BUILD_ERROR,
    });
  });

  it('ends with the code of the failure when every red entry could not run', () => {
    const lock = entry('lane:a', {
      status: 'fail',
      detail: 'The display is held',
      blocked: 'lock-timeout',
      hint: 'Wait longer.',
    });
    expect(gateFailure(report(entry('check'), lock))).toMatchObject({
      code: 'lock-timeout',
      exitCode: ExitCode.LOCK_TIMEOUT,
      hint: 'Wait longer.',
    });
    const moved = entry('control:x', {
      status: 'fail',
      detail: 'inconclusive: the engine changed while the tests ran',
      blocked: 'inconclusive',
    });
    expect(gateFailure(report(moved))).toMatchObject({
      code: 'gate-inconclusive',
      exitCode: ExitCode.INCONCLUSIVE,
    });
  });

  it('ends inconclusive, not as a bad commit, when the host kept every red entry from judging', () => {
    const disturbed = entry('lane:a', {
      status: 'fail',
      detail: '1 test file(s), reason=failed',
      blocked: 'host',
      hint: 'Run it again on a host that stays awake and online.',
      disturbed: [{ kind: 'network-lost', after: 1500 }],
    });
    expect(gateFailure(report(entry('check'), disturbed))).toMatchObject({
      code: 'gate-host-disturbed',
      exitCode: ExitCode.INCONCLUSIVE,
      hint: 'Run the gate again on a host that stays awake and online; what passed is not run again.',
    });
    expect(gateFailure(report(disturbed, entry('lane:b', { status: 'fail' })))).toMatchObject({
      code: 'gate-failed',
      exitCode: ExitCode.BUILD_ERROR,
    });
  });

  it('reads a product red beside a blocked entry as red', () => {
    const blocked = entry('lane:a', { status: 'fail', blocked: 'inconclusive' });
    const red = entry('lane:b', { status: 'fail' });
    expect(gateFailure(report(blocked, red))).toMatchObject({
      code: 'gate-failed',
      exitCode: ExitCode.BUILD_ERROR,
      message: 'The gate did not pass: lane:b.',
    });
  });
});

describe('gateVerdict', () => {
  it('gives the reason the command ends with: a red check alone is not a red lane', () => {
    const alone = report(
      entry('check', { status: 'fail' }),
      entry('lane:a', { status: 'fail', blocked: 'inconclusive' })
    );
    expect(gateVerdict(alone, gateFailure(alone))).toMatchObject({
      reason: 'gate-check-failed',
      failed: 'check,lane:a',
      blocked: 'lane:a',
    });
  });
});

describe('renderGate', () => {
  it('names the gate that takes a pending pass on: a deep run ends with a deep run', () => {
    const pending = {
      ...report(entry('check')),
      outcome: 'pending' as const,
      pending: ['visual'],
    };
    const [plain, deep] = [false, true].map((ran) =>
      renderGate({ ...pending, deep: { ran } }).join('\n')
    );
    expect(plain).toContain('Then run "fireforge gate" again');
    expect(deep).toContain('Then run "fireforge gate --deep" again');
  });

  it('shows a blocked entry as blocked, with its hint, and the controls owed', () => {
    const lines = renderGate({
      ...report(
        entry('lane:a', {
          status: 'fail',
          detail: 'busy',
          blocked: 'lock-timeout',
          hint: 'Wait longer.',
        })
      ),
      owed: [{ id: 'guard', reason: 'missed', detail: 'the last run stayed green' }],
    });
    expect(lines.join('\n')).toMatch(/^lane:a +blocked +\S+ +busy$/m);
    expect(lines).toContain('lane:a: Wait longer.');
    expect(lines.some((line) => line.startsWith('Gate could not judge '))).toBe(true);
    expect(lines).toContain('  control:guard  missed: the last run stayed green');
  });

  it('counts the owed controls and names those whose last run did not catch the mutation', () => {
    const owed = [
      { id: 'own', reason: 'never-run' as const, detail: 'no run on record' },
      { id: 'far', reason: 'tree-changed' as const, detail: 'head.js' },
      { id: 'green', reason: 'missed' as const, detail: 'stayed green' },
      { id: 'other', reason: 'wrong-red' as const, detail: 'red elsewhere' },
    ];
    const verified = { ...report(entry('check')), outcome: 'verified' as const, owed };
    const text = renderGate(verified).join('\n');
    expect(text).toContain('4 negative control(s) are owed a run: "fireforge gate --deep"');
    expect(text).not.toMatch(/control:(?:own|far) /);
    expect(text).toContain(
      'The last run of 2 of them did not catch the mutation:\n  control:green  missed: stayed green\n  control:other  wrong-red'
    );
    expect(gateVerdict(verified, undefined)).toMatchObject({ 'controls-owed': 'own,far,green,+1' });
    expect(owedJson(owed)).toContainEqual({ id: 'far', reason: 'tree-changed', detail: 'head.js' });
    expect(renderGate({ ...verified, owed: [] }).join('\n')).not.toContain('owed a run');
  });
});

describe('renderGate and an entry that waited for a lock', () => {
  it('shows the time the entry ran, and beside it a wait of more than a few seconds', () => {
    const lines = renderGate(
      report(
        entry('lane:a', { durationMs: 68_000, waitedMs: 960_000 }),
        entry('lane:b', { durationMs: 68_000, waitedMs: 3_000 })
      )
    ).join('\n');
    expect(lines).toMatch(/^lane:a +pass +1m 8s \(waited 16m 0s\) +ok$/m);
    expect(lines).toMatch(/^lane:b +pass +1m 8s +ok$/m);
  });
});

describe('renderGate and a disturbed host', () => {
  it('says that an entry ran twice, why, and where the first output is', () => {
    const lines = renderGate({
      ...report(
        entry('lane:a', {
          rerun: {
            detail: '1 test file(s), reason=failed',
            disturbed: [{ kind: 'network-lost', after: 1500, seconds: 40 }],
            artifacts: 'disturbed/lane-a',
          },
        })
      ),
      outcome: 'verified',
    });
    expect(lines.join('\n')).toMatch(
      /^lane:a +pass +\S+ +ok \[ran twice: the first run was red \(1 test file\(s\), reason=failed\) while the network went away 25m 0s in for 40s; its output is in disturbed\/lane-a\]$/m
    );
  });

  it('says why a red on a disturbed host was not run again', () => {
    const lines = renderGate(
      report(
        entry('lane:a', {
          status: 'fail',
          detail: 'reason=failed',
          notExcused:
            'the host was disturbed only after the failing tests had ended: browser_a.js ended 56s in, and the network went away 5m 42s in for 32s',
        })
      )
    );
    expect(lines.join('\n')).toMatch(
      /^lane:a +fail +\S+ +reason=failed \[not run again: the host was disturbed only after the failing tests had ended: browser_a\.js ended 56s in, and the network went away 5m 42s in for 32s\]$/m
    );
  });

  it('shows an entry the host kept from judging as blocked, with what the host did', () => {
    const lines = renderGate(
      report(
        entry('lane:a', {
          status: 'fail',
          detail: 'reason=failed',
          blocked: 'host',
          hint: 'Run it again on a host that stays awake and online.',
          disturbed: [{ kind: 'suspended', after: 60, seconds: 600 }],
        })
      )
    );
    expect(lines.join('\n')).toMatch(
      /^lane:a +blocked +\S+ +reason=failed \[the host did not run for 10m 0s, 1m 0s in\]$/m
    );
    expect(lines).toContain('lane:a: Run it again on a host that stays awake and online.');
    expect(lines.some((line) => line.startsWith('Gate could not judge '))).toBe(true);
  });
});

describe('renderGate beside a blocked entry', () => {
  it('says the gate failed when another entry is red, as the exit code does', () => {
    const lines = renderGate(
      report(
        entry('lane:a', { status: 'fail', blocked: 'host' }),
        entry('lane:b', { status: 'fail', detail: 'reason=failed' })
      )
    );
    expect(lines.some((line) => line.startsWith('Gate failed for '))).toBe(true);
    expect(lines.some((line) => line.startsWith('Gate could not judge '))).toBe(false);
  });
});

describe('renderGate with reuse and load', () => {
  it('marks a reused entry with when it ran, and says the rest ran', () => {
    const lines = renderGate({
      ...report(
        entry('check'),
        entry('lane:a', { reused: true, ranAt: '2026-01-02T03:04:05.000Z' }),
        entry('lane:b')
      ),
      outcome: 'verified',
    });
    expect(lines.join('\n')).toMatch(
      /^lane:a +pass +\S+ +ok \[reused: it ran 2026-01-02T03:04:05\.000Z\]$/m
    );
    expect(lines.join('\n')).toMatch(/^lane:b +pass +\S+ +ok$/m);
    expect(lines).toContain(
      '1 entry reused from an earlier run of this commit, not run again: lane:a.'
    );
  });

  it('says why a resume ran everything', () => {
    const lines = renderGate({
      ...report(entry('check')),
      outcome: 'verified',
      resume: { reused: [], why: 'the gate declaration changed since the recorded run' },
    });
    expect(lines).toContain(
      'Not resumed: the gate declaration changed since the recorded run; every entry ran.'
    );
  });

  it('shows the host load on the line of a red entry', () => {
    const lines = renderGate(
      report(
        entry('lane:a', {
          status: 'fail',
          detail: 'reason=crash',
          load: { cpus: 10, start: 45, end: 40, busiest: { pid: 4242, name: 'clang', cpu: 310 } },
        })
      )
    );
    expect(lines.join('\n')).toMatch(
      /^lane:a +fail +\S+ +reason=crash \[host load 45 at the start, 40 at the end, on 10 CPUs \(above the CPU count\); busiest process outside this command: clang \(PID 4242, 310% CPU\)\]$/m
    );
  });
});

describe('gateFailure and a disk with too little free space', () => {
  it('ends inconclusive with the disk code, and says to free space', () => {
    const low = entry('lane:b', {
      status: 'fail',
      detail: 'Only 1.0 GB are free',
      blocked: 'disk',
      hint: 'Free disk space, then run "fireforge gate" again; what passed is not run again.',
    });
    expect(gateFailure(report(entry('check'), low))).toMatchObject({
      code: 'disk-low',
      exitCode: ExitCode.INCONCLUSIVE,
      hint: 'Free disk space, then run the gate again; what passed is not run again.',
    });
    expect(renderGate(report(low)).join('\n')).toMatch(/^lane:b +blocked /m);
  });
});

describe('renderGate for a gate that ran nothing itself', () => {
  it('says whose result it shows, and how to run what did not pass', () => {
    const lines = renderGate({
      ...report(entry('check'), entry('lane:a', { status: 'fail', detail: 'reason=failed' })),
      basis: 'recorded',
      recordedAt: '2026-01-02T03:04:05.000Z',
      waited: true,
    });
    expect(lines).toContain(
      'This is what the gate of this commit recorded at 2026-01-02T03:04:05.000Z while this one waited for it; this invocation ran nothing. ' +
        '"fireforge gate --resume" runs what did not pass, "fireforge gate --fresh" everything.'
    );
    const passed = renderGate({
      ...report(entry('check')),
      outcome: 'verified',
      basis: 'recorded',
      recordedAt: '2026-01-02T03:04:05.000Z',
      waited: true,
    });
    expect(passed.some((line) => line.endsWith('this invocation ran nothing.'))).toBe(true);
  });

  it('lists an acceptance the change does not owe, and the other commands at work beside a red entry', () => {
    const lines = renderGate({
      ...report(
        entry('lane:a', {
          status: 'fail',
          detail: 'reason=crash',
          load: {
            cpus: 10,
            start: 2,
            end: 3,
            others: [
              { pid: 4711, command: 'gate', checkout: '/work/other', workspace: 'w2', build: true },
              { pid: 4800, display: true },
            ],
          },
        })
      ),
      notOwed: [
        {
          id: 'visual',
          why: 'no path changed since the verified commit matches its paths (ui/**)',
        },
      ],
    });
    expect(lines.join('\n')).toMatch(
      /^lane:a +fail +\S+ +reason=crash \[host load 2 at the start, 3 at the end, on 10 CPUs; other FireForge commands at work: gate from \/work\/other in w2 \(PID 4711, compiling\), a command \(PID 4800, holding the display\)\]$/m
    );
    expect(lines).toContain(
      'Acceptance "visual" is not owed: no path changed since the verified commit matches its paths (ui/**).'
    );
  });
});

describe('what a gate left out', () => {
  const commit = 'a'.repeat(40);
  const left = {
    ...report(entry('check'), entry('build'), entry('lane:b')),
    outcome: 'verified' as const,
    notRun: [
      { id: 'lane:tiles', state: 'not-owed' as const, why: 'no path changed' },
      { id: 'stress:soak', state: 'deep' as const, why: 'a landing gate leaves it out' },
      { id: 'control:guard', state: 'deep' as const, why: 'a landing gate leaves it out' },
    ],
  };

  it('gives the controls it did not start one line together, and their number on the verdict line', () => {
    const skipped = (id: string): GateEntry => ({
      ...entry(id),
      status: 'skipped',
      detail: 'not started: lane:a is red',
    });
    const red = report(
      { ...entry('lane:a'), status: 'fail' },
      skipped('control:x'),
      skipped('control:y')
    );
    const lines = renderGate(red);
    expect(lines).toContain('2 control(s) skipped: not started: lane:a is red');
    expect(lines.join('\n')).not.toContain('control:x');
    expect(gateVerdict(red, undefined)).toMatchObject({ failed: 'lane:a', 'controls-skipped': 2 });
  });

  it('lists each entry with its state and why, after the entries that ran', () => {
    const lines = renderGate(left);
    expect(lines.slice(3, 6)).toEqual([
      'lane:tiles     not-owed  no path changed',
      'stress:soak    deep      a landing gate leaves it out',
      'control:guard  deep      a landing gate leaves it out',
    ]);
    expect(lines.join('\n')).not.toContain('deep run');
  });

  it('names the lanes that were not owed and counts the deep entries on the verdict line', () => {
    expect(gateVerdict(left, undefined)).toEqual({
      result: 'verified',
      commit,
      reused: undefined,
      carried: undefined,
      rerun: undefined,
      accept: undefined,
      'not-owed': 'lane:tiles',
      'deep-left': 2,
      'controls-owed': undefined,
    });
  });

  it('counts the scenes that only took another name, and the small differences, apart from the ones that differ', () => {
    const counts = {
      before: 3,
      after: 3,
      same: 0,
      changed: 1,
      resized: 0,
      added: 0,
      removed: 0,
      renamed: 2,
      small: 0,
      volatile: 0,
    };
    const compared = (renamed: number, small = 0): ReturnType<typeof report> =>
      report(
        entry('lane:b', {
          scenes: { baseline: commit, differing: 1, counts: { ...counts, renamed, small } },
        })
      );
    expect(gateVerdict(compared(2), undefined)).toMatchObject({
      'scenes-changed': 1,
      'scenes-renamed': 2,
    });
    expect(gateVerdict(compared(0), undefined)).not.toHaveProperty('scenes-renamed');
    expect(gateVerdict(compared(0), undefined)).not.toHaveProperty('scenes-small');
    expect(gateVerdict(compared(0, 3), undefined)).toMatchObject({
      'scenes-changed': 1,
      'scenes-small': 3,
    });
  });

  it('names a directory the scenes were compared with in full, and a commit by its start', () => {
    const counts = { before: 1, after: 1, same: 1, changed: 0, resized: 0, added: 0, removed: 0 };
    const none = { ...counts, renamed: 0, small: 0, volatile: 0 };
    const said = (baseline: string): string =>
      renderGate(
        report(entry('lane:b', { scenes: { baseline, differing: 0, counts: none } }))
      ).join('\n');
    expect(said('/Users/someone/captures')).toContain('0 of 1 differ from /Users/someone/captures');
    expect(said('c'.repeat(40))).toMatch(/differ from c{12}$/m);
  });

  it('names the first three IDs of a list that grows with the declaration, then counts the rest', () => {
    const lanes = ['a', 'b', 'c', 'd'].map((id) => `lane:${id}`);
    const long = {
      ...report(
        ...lanes.map((id) => entry(id, { reused: true, rerun: { detail: 'red', disturbed: [] } }))
      ),
      pending: lanes,
      notRun: lanes.map((id) => ({ id, state: 'not-owed' as const, why: 'no path changed' })),
      owed: ['one', 'two', 'three', 'four', 'five'].map((id) => ({
        id,
        reason: 'never-run' as const,
        detail: 'no run is recorded',
      })),
    };
    expect(gateVerdict(long, undefined)).toMatchObject({
      reused: 'lane:a,lane:b,lane:c,+1',
      rerun: 'lane:a,lane:b,lane:c,+1',
      'not-owed': 'lane:a,lane:b,lane:c,+1',
      'controls-owed': 'one,two,three,+2',
      // What a person has to act on is named whole.
      accept: lanes.join(','),
    });
    const red = report(...lanes.map((id) => entry(id, { status: 'fail', blocked: 'host' })));
    expect(gateVerdict(red, undefined)).toMatchObject({
      failed: lanes.join(','),
      blocked: lanes.join(','),
    });
    const three = { ...long, owed: long.owed.slice(0, 3) };
    expect(gateVerdict(three, undefined)['controls-owed']).toBe('one,two,three');
  });

  it('says that a gate was a deep run, and where the deep ref is', () => {
    const asked = { ...left, notRun: [], deep: { ran: true, commit } };
    expect(renderGate(asked)).toEqual(
      expect.arrayContaining([
        'This was a deep run: the deep entries are among the entries above.',
        `refs/fireforge/deep is now at ${commit.slice(0, 12)}.`,
      ])
    );
    expect(gateVerdict(asked, undefined)).toMatchObject({ deep: 'ran' });
    expect(renderGate({ ...asked, deep: { ran: true } })).toContain(
      'refs/fireforge/deep was not moved.'
    );
    // A deep run that is not verified says nothing about a ref it did not try to move.
    const red = { ...asked, outcome: 'failed' as const };
    expect(renderGate(red).join('\n')).not.toContain('refs/fireforge/deep');
  });

  it('keeps the keys of a red verdict line and says where a baseline came from', () => {
    const failed = report(
      entry('check'),
      entry('lane:a', { status: 'fail', blocked: 'lock-timeout' }),
      entry('control:x', { status: 'fail', control: 'missed', baseline: 'lane:b' }),
      entry('control:y', { carried: { tree: 't', at: 'now', source: 'shared' } })
    );
    expect(gateVerdict(failed, gateFailure(failed))).toMatchObject({
      result: 'failed',
      reason: 'gate-failed',
      failed: 'lane:a,control:x',
      blocked: 'lane:a',
      carried: 1,
    });
    expect(renderGate(failed).join('\n')).toMatch(
      /^control:x +fail +\S+ +ok \[baseline=lane:b\]$/m
    );
  });

  it('says on a control`s line how its mutation reached the browser, when the gate lays controls over clones', () => {
    const ran = report(
      entry('check'),
      entry('control:x', { control: 'caught', baseline: 'lane:b', via: 'overlay' }),
      entry('control:y', { control: 'caught', via: 'engine' }),
      entry('control:z', { control: 'caught' })
    );
    const lines = renderGate(ran).join('\n');
    expect(lines).toMatch(/^control:x +pass +\S+ +ok \[baseline=lane:b; via=overlay\]$/m);
    expect(lines).toMatch(/^control:y +pass +\S+ +ok \[via=engine\]$/m);
    expect(lines).toMatch(/^control:z +pass +\S+ +ok$/m);
  });
});

describe('the time of a gate against its budget', () => {
  const took = (durationMs: number): GateReport => ({
    ...report(
      entry('check', { durationMs: 20_000 }),
      entry('build', { durationMs: 300_000 }),
      entry('lane:a', { durationMs: 900_000 }),
      entry('lane:b', { durationMs: 60_000 }),
      // It ran in an earlier run: its time is none of this gate's.
      entry('lane:c', { durationMs: 5_000_000, reused: true })
    ),
    outcome: 'verified',
    durationMs,
  });
  const note = (lines: string[]): string[] => lines.filter((line) => line.includes('budget'));

  it('names no entry that ran nothing among the longest', () => {
    const carried = {
      tree: 'b'.repeat(40),
      at: '2026-01-01T00:00:00.000Z',
      source: 'local' as const,
    };
    const long: GateReport = {
      ...report(
        entry('build', { durationMs: 1_300_000 }),
        entry('lane:a', { status: 'skipped', durationMs: 0 }),
        entry('control:x', { carried, durationMs: 0 })
      ),
      durationMs: 1_300_000,
    };
    expect(note(renderGate(long, 20))[0]).toContain('the longest entries: build (21m 40s).');
  });

  it('carries the total on the verdict line of a project with a budget, and says when a full run took longer', () => {
    expect(gateVerdict(took(1_300_000), undefined, 20)).toMatchObject({ 'duration-ms': 1_300_000 });
    expect(gateVerdict(took(1_300_000), undefined)['duration-ms']).toBeUndefined();
    expect(note(renderGate(took(1_300_000), 20))).toEqual([
      'The gate took 21m 40s, more than the 20 minute(s) of gate.budgetMinutes; the longest entries: lane:a (15m 0s), build (5m 0s), lane:b (1m 0s).',
    ]);
    // Inside the budget, without one, and for a result that was only read: no note, and the same verdict.
    expect(note(renderGate(took(1_300_000), 22))).toEqual([]);
    expect(note(renderGate(took(1_300_000)))).toEqual([]);
    expect(note(renderGate({ ...took(1_300_000), basis: 'recorded' }, 20))).toEqual([]);
    expect(renderGate(took(1_300_000), 20).at(-1)).toBe(renderGate(took(1_300_000)).at(-1));
  });
});

describe('renderLanes and renderDeep', () => {
  const deep: DeepStatus = {
    scheduled: true,
    entries: ['stress:soak'],
    commit: 'c'.repeat(40),
    ahead: 4,
    passedAt: '2026-01-01T00:00:00.000Z',
    ageDays: 2.26,
    owed: true,
    reasons: [
      { reason: 'commits', detail: 'HEAD is 4 commit(s) ahead of the last deep pass, more than 3' },
    ],
  };

  it('says which lanes a gate of HEAD runs and why it leaves the others out', () => {
    const lanes = [
      { id: 'lane:a', state: 'owed' as const, why: 'it declares no paths' },
      { id: 'lane:tiles', state: 'not-owed' as const, why: 'no path changed' },
      { id: 'stress:soak', state: 'deep' as const, why: 'left to a deep run' },
    ];
    expect(renderLanes(lanes, 'ahead')).toEqual([
      'A gate of HEAD runs 1 of 3 lane(s): lane:a.',
      'not-owed  lane:tiles: no path changed',
      'deep      stress:soak: left to a deep run',
    ]);
    expect(renderLanes(lanes.slice(1), 'ahead')[0]).toBe('A gate of HEAD runs 0 of 2 lane(s).');
    // At the verified commit only a lane that was red since is owed.
    expect(renderLanes(lanes, 'verified')[0]).toBe('A gate of HEAD runs 1 of 3 lane(s): lane:a.');
    expect(renderLanes(lanes.slice(1), 'verified')).toEqual([]);
    expect(renderLanes([], 'ahead')).toEqual([]);
  });

  it('says where the deep run stands, and why one is owed', () => {
    expect(renderDeep(deep)).toEqual([
      'HEAD is 4 commit(s) ahead of refs/fireforge/deep (cccccccccccc, 2.3 day(s) ago).',
      'A deep run is owed:',
      '  commits: HEAD is 4 commit(s) ahead of the last deep pass, more than 3',
      'Run it with: fireforge gate --deep',
    ]);
    expect(renderDeep({ ...deep, ahead: 0, owed: false, reasons: [] })).toEqual([
      'refs/fireforge/deep is at HEAD (cccccccccccc, 2.3 day(s) ago).',
    ]);
    expect(renderDeep({ ...deep, ahead: null })[0]).toBe(
      'The last deep pass (cccccccccccc, 2.3 day(s) ago) is not an ancestor of HEAD.'
    );
    const none = { ...deep, commit: null, ahead: null, ageDays: null, passedAt: null };
    expect(renderDeep(none)[0]).toBe('No deep run has passed yet.');
    // A project that declares nothing deep and never ran one has nothing to read here.
    expect(
      renderDeep({
        ...none,
        scheduled: false,
        entries: [],
        owed: false,
        reasons: [],
      })
    ).toEqual([]);
  });
});
