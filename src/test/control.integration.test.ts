// SPDX-License-Identifier: EUPL-1.2
/**
 * Several controls on one workspace through a session: the build of the
 * restored engine happens once, after the last control, and the unmutated
 * runs happen before the first mutation.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readHostLocks } from '../engine/hostLocks.js';
import type { Workspace } from '../engine/workspace.js';
import { diskReader } from '../kernel/disk.js';
import { acquireLock } from '../kernel/lock.js';
import { useMachSandbox } from '../testing/engine.js';
import { readMachLog, scriptMach } from '../testing/firefox.js';
import {
  harnessScript,
  makeTestWorkspace,
  TEST_PATHS,
  writeScriptMutation,
} from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { controlSession, proveBaselines, runControl, settleControls } from './control.js';
import { planTests } from './plan.js';
import { runTests } from './run.js';
import { controlReport } from './verdict.js';

const dir = useTempDir();
const logged = useMachSandbox();

const { browserA: A, browserB: B } = TEST_PATHS;
const BROWSER_JS = 'browser/base/content/browser.js';

const uiDiff = (to: string): string =>
  [
    `diff --git a/${BROWSER_JS} b/${BROWSER_JS}`,
    `--- a/${BROWSER_JS}`,
    `+++ b/${BROWSER_JS}`,
    '@@ -1 +1 @@',
    '-export const browserTitle = "baseline";',
    `+export const browserTitle = "${to}";`,
    '',
  ].join('\n');

const SCRIPT = '.mach-state/script-mochitest.json';

const count = async (ws: Workspace, command: string): Promise<number> =>
  (await readMachLog(ws.engineDir)).filter((call) => call.args[0] === command).length;

describe('the unmutated tests run before the first mutation', () => {
  it('keep only a green run, so a control whose tests were red runs them itself', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', {
      byArg: { [A]: harnessScript([A], { [A]: 'boom' }), [B]: harnessScript([B]) },
    });
    const diff = join(dir(), 'first.diff');
    await writeFile(diff, uiDiff('first'));
    const planA = await planTests(ws.engineDir, { paths: [A] });
    const planB = await planTests(ws.engineDir, { paths: [B] });
    const runs = await count(ws, 'mochitest');

    const session = controlSession();
    await proveBaselines(ws, [planA, planB], session, {}, () =>
      Promise.resolve('a gate is at work')
    );
    expect(await count(ws, 'mochitest')).toBe(runs);
    await proveBaselines(ws, [planA, planB], session);
    expect(await count(ws, 'mochitest')).toBe(runs + 2);
    expect([...session.green.values()]).toMatchObject([{ from: 'run', result: { pass: true } }]);

    const red = await runControl(ws, planA, { diff, expect: ['x'] }, {}, session);
    expect(red.outcome).toBe('baseline-red');
    // The control ran its tests without the mutation again, instead of repeating the red it was handed.
    expect(await count(ws, 'mochitest')).toBe(runs + 3);
  });
});

describe('controls through a session', () => {
  it('builds the restored engine once for all of them, and runs each baseline before any mutation', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A, B]));
    const first = join(dir(), 'first.diff');
    const second = join(dir(), 'second.diff');
    await writeFile(first, uiDiff('first'));
    await writeFile(second, uiDiff('second'));
    const planA = await planTests(ws.engineDir, { paths: [A] });
    const planB = await planTests(ws.engineDir, { paths: [B] });
    const builds = await count(ws, 'build');
    const runs = await count(ws, 'mochitest');

    const session = controlSession();
    await proveBaselines(ws, [planA, planB, planA], session);
    expect(await count(ws, 'mochitest')).toBe(runs + 2);

    const one = await runControl(ws, planA, { diff: first, expect: ['x'] }, {}, session);
    expect(one).toMatchObject({ outcome: 'missed', restoreBuild: 'deferred' });
    expect(one.baseline?.pass).toBe(true);
    expect(session.restoreOwed).toBe(true);
    const two = await runControl(ws, planB, { diff: second, expect: ['x'] }, {}, session);
    expect(two).toMatchObject({ outcome: 'missed', restoreBuild: 'deferred' });
    // Each mutation built; the restored engine is not built between them.
    expect(await count(ws, 'build')).toBe(builds + 2);
    expect(await count(ws, 'mochitest')).toBe(runs + 4);

    expect(await settleControls(ws, session)).toBe('done');
    expect(await count(ws, 'build')).toBe(builds + 3);
    expect(await settleControls(ws, session)).toBeUndefined();
    expect(await readFile(join(ws.engineDir, BROWSER_JS), 'utf8')).toBe(
      'export const browserTitle = "baseline";\n'
    );
    // The build matches the restored engine: tests run without building first.
    expect((await runTests(ws, planA)).pass).toBe(true);
  });

  it('says of a green the workspace had recorded that it was recorded, each time it stands in', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const diff = join(dir(), 'control.diff');
    await writeScriptMutation(ws.engineDir, 'mochitest', harnessScript([A], { [A]: 'x' }), diff);
    const plan = await planTests(ws.engineDir, { paths: [A] });
    await runTests(ws, plan);
    const session = controlSession();
    for (const time of [1, 2]) {
      const result = await runControl(ws, plan, { diff, expect: ['x'] }, {}, session);
      expect(result).toMatchObject({ outcome: 'caught', baselineFrom: 'recorded' });
      expect(logged().match(/recorded green on this engine state/g)).toHaveLength(time);
    }
  });

  it('builds the restored engine itself when the next control needs a baseline it does not have', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A, B]));
    const first = join(dir(), 'first.diff');
    await writeFile(first, uiDiff('first'));
    const session = controlSession();
    await runControl(
      ws,
      await planTests(ws.engineDir, { paths: [A] }),
      { diff: first, expect: ['x'] },
      {},
      session
    );
    const builds = await count(ws, 'build');
    const other = await runControl(
      ws,
      await planTests(ws.engineDir, { paths: [B] }),
      { diff: first, expect: ['x'] },
      {},
      session
    );
    expect(other.baseline?.built).toBe('ui');
    expect(await count(ws, 'build')).toBe(builds + 2);
  });

  it('keeps the restored build owed when the next control applies the same mutation', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const first = join(dir(), 'first.diff');
    await writeFile(first, uiDiff('first'));
    const plan = await planTests(ws.engineDir, { paths: [A] });
    const session = controlSession();
    await runControl(ws, plan, { diff: first, expect: ['x'] }, {}, session);
    const builds = await count(ws, 'build');
    const again = await runControl(ws, plan, { diff: first, expect: ['y'] }, {}, session);
    // The build already holds this mutation: the second control builds nothing.
    expect(again.mutated?.built).toBeUndefined();
    expect(await count(ws, 'build')).toBe(builds);
    expect(session.restoreOwed).toBe(true);
    expect(await settleControls(ws, session)).toBe('done');
    expect(await count(ws, 'build')).toBe(builds + 1);
  });

  it('owes no build once a run finds the build fresh after a control that ended before its build', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', {
      byArg: { [A]: harnessScript([A]), [B]: harnessScript([B], { [B]: 'boom' }) },
    });
    const added = join(dir(), 'added.diff');
    await writeFile(
      added,
      ['--- /dev/null', '+++ b/dom/base/Thing.cpp', '@@ -0,0 +1 @@', '+int thing;', ''].join('\n')
    );
    const planA = await planTests(ws.engineDir, { paths: [A] });
    const planB = await planTests(ws.engineDir, { paths: [B] });
    const session = controlSession();
    // The mutation needs a compile, which waits for the quiet lock another command holds.
    const quiet = await acquireLock(join(ws.project.host.locks, 'quiet'));
    await expect(
      runControl(ws, planA, { diff: added, expect: ['x'] }, { waitMs: 50 }, session)
    ).rejects.toMatchObject({ code: 'lock-timeout' });
    await quiet.release();
    expect(session.restoreOwed).toBe(true);

    const next = await runControl(ws, planB, { diff: added, expect: ['x'] }, {}, session);
    expect(next.outcome).toBe('baseline-red');
    expect(next.baseline?.built).toBeUndefined();
    expect(session.restoreOwed).toBe(false);
  });
});

describe('a control diff in the forms tools write it', () => {
  it('applies every section for one file, without a git header and with swapped prefixes', async () => {
    const ws = await makeTestWorkspace(dir());
    const lines = (script: unknown): string[] => JSON.stringify(script, null, 1).split('\n');
    const before = lines(harnessScript([A]));
    const after = lines(harnessScript([A], { [A]: 'the guard holds' }));
    await writeFile(join(ws.engineDir, SCRIPT), `${before.join('\n')}\n`);
    // Two sections for the one file: the lines before the raw log, then the raw log.
    const [cutBefore, cutAfter] = [before, after].map((text) => text.indexOf(' "rawLog": ['));
    if (cutBefore === undefined || cutAfter === undefined) throw new Error('no raw log');
    const part = (from: string[], to: string[], oldStart: number, newStart: number): string[] => [
      `--- b/${SCRIPT}`,
      `+++ a/${SCRIPT}`,
      `@@ -${oldStart},${from.length} +${newStart},${to.length} @@`,
      ...from.map((line) => `-${line}`),
      ...to.map((line) => `+${line}`),
    ];
    const diff = join(dir(), 'control.diff');
    await writeFile(
      diff,
      [
        ...part(before.slice(0, cutBefore), after.slice(0, cutAfter), 1, 1),
        ...part(before.slice(cutBefore), after.slice(cutAfter), cutBefore + 1, cutAfter + 1),
        '',
      ].join('\n')
    );
    const plan = await planTests(ws.engineDir, { paths: [A] });
    const control = await runControl(ws, plan, { diff, expect: ['the guard holds'] });
    expect(control).toMatchObject({ outcome: 'caught', targets: [SCRIPT] });
    expect(await readFile(join(ws.engineDir, SCRIPT), 'utf8')).toBe(`${before.join('\n')}\n`);
  });

  it('refuses a diff that names no file, saying what it read', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const diff = join(dir(), 'control.diff');
    await writeFile(diff, 'not a diff\n');
    const plan = await planTests(ws.engineDir, { paths: [A] });
    await expect(runControl(ws, plan, { diff, expect: ['x'] })).rejects.toMatchObject({
      code: 'negative-control',
      message: expect.stringContaining('names no file to change') as string,
      hint: expect.stringContaining('engine-relative') as string,
    });
  });
});

describe('an engine edited while the build of the unmutated run waits', () => {
  it('is what the mutation is made from: a diff that no longer fits it is refused, and the edit stays', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const diff = join(dir(), 'control.diff');
    await writeFile(diff, uiDiff('mutated'));
    const plan = await planTests(ws.engineDir, { paths: [A] });
    // A compile, which waits for the quiet lock another command holds.
    await writeTree(ws.engineDir, { 'dom/base/Thing.cpp': 'int thing;\n' });
    const quiet = await acquireLock(join(ws.project.host.locks, 'quiet'));
    const control = runControl(ws, plan, { diff, expect: ['x'] }, { build: true, waitMs: 30_000 });
    const edited = 'export const browserTitle = "edited";\n';
    try {
      await waitUntil(
        async () => (await readHostLocks(ws.project.host)).quiet.waiting === 1,
        'the build to wait for the quiet lock'
      );
      await writeTree(ws.engineDir, { [BROWSER_JS]: edited });
    } finally {
      await quiet.release();
    }
    await expect(control).rejects.toMatchObject({
      code: 'negative-control',
      message: expect.stringContaining(`does not apply to ${BROWSER_JS}`) as string,
    });
    // The tests ran on the edited engine, and never with the mutation.
    expect(await count(ws, 'mochitest')).toBe(1);
    expect(await readFile(join(ws.engineDir, BROWSER_JS), 'utf8')).toBe(edited);
  });
});

describe('what a control reports and when it holds back', () => {
  it('lists the reds a wrong-red run produced, in the result and on the verdict line', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const diff = join(dir(), 'control.diff');
    await writeScriptMutation(
      ws.engineDir,
      'mochitest',
      harnessScript([A], { [A]: 'the guard holds' }),
      diff
    );
    const plan = await planTests(ws.engineDir, { paths: [A] });
    const wrong = await runControl(ws, plan, { diff, expect: ['something else'] });
    expect(wrong).toMatchObject({
      outcome: 'wrong-red',
      seen: [{ test: A, name: 'the guard holds' }],
    });
    const report = controlReport(wrong);
    expect(report.fields['control-red']).toBe('the guard holds');
    expect(report.document['seen']).toEqual([{ test: A, name: 'the guard holds' }]);
    expect(controlReport({ ...wrong, outcome: 'caught' }).fields['control-red']).toBeUndefined();
  });

  it('is caught with a red nobody named, which it reports, and leaves an allowed one out of the report', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A, B]));
    const diff = join(dir(), 'control.diff');
    await writeScriptMutation(
      ws.engineDir,
      'mochitest',
      harnessScript([A, B], { [A]: 'the guard holds', [B]: 'a later red' }),
      diff
    );
    const plan = await planTests(ws.engineDir, { paths: [A, B], dispatch: 'one-browser' });
    const alone = await runControl(ws, plan, { diff, expect: ['the guard holds'] });
    expect(alone).toMatchObject({ outcome: 'caught', unexpected: ['a later red'] });
    expect(controlReport(alone).lines).toContain('Also red with the mutation: a later red.');

    const allowed = await runControl(ws, plan, {
      diff,
      expect: ['the guard holds'],
      allow: ['a later red', 'one that never goes red'],
    });
    expect(allowed).toMatchObject({ outcome: 'caught', unexpected: [] });
    expect(allowed.red).toEqual(['the guard holds', 'a later red']);

    // Allowing the red does not stand in for the expected one.
    const missing = await runControl(ws, plan, {
      diff,
      expect: ['something else'],
      allow: ['the guard holds', 'a later red'],
    });
    expect(missing.outcome).toBe('wrong-red');
    expect(missing.why).toContain(
      'expected "something else" (allowed besides: "the guard holds", "a later red")'
    );

    await expect(
      runControl(ws, plan, { diff, expect: ['the guard holds'], allow: ['the guard holds'] })
    ).rejects.toThrow(/either expected or allowed, not both: "the guard holds"/);
  });

  it('cannot judge a mutated run of which a part never started, whatever else is red', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', {
      byArg: { [A]: harnessScript([A]), [B]: harnessScript([B]) },
    });
    const plan = await planTests(ws.engineDir, { paths: [A, B] });
    const server = 'RuntimeError: could not start server on port 8888';
    const addOn = 'Could not install Add-on: ERROR_FILE_ACCESS: undefined';
    const red = harnessScript([A], { [A]: 'the guard holds' });
    // The harness starts a server for each manifest, so one can fail behind the red.
    const behind = { ...red, stdout: [...(red.stdout ?? []), server] };
    for (const [line, first, second] of [
      [server, red, { stdout: [server], exit: 1 }],
      [addOn, red, { stdout: [addOn], exit: 1 }],
      [server, behind, harnessScript([B])],
    ] as const) {
      const diff = join(dir(), 'control.diff');
      const after = { byArg: { [A]: first, [B]: second } };
      await writeScriptMutation(ws.engineDir, 'mochitest', after, diff);
      const result = await runControl(ws, plan, { diff, expect: ['the guard holds'] });
      expect(result.mutated?.reason).toBe('test-failures');
      expect(result.outcome).toBe('inconclusive');
      expect(result.why).toContain(line);
      expect(controlReport(result).failure).toMatchObject({ exitCode: 14 });
    }
  });

  it('applies no mutation while the volume is below the floor, and ends inconclusive', async () => {
    const ws = await makeTestWorkspace(dir());
    await scriptMach(ws.engineDir, 'mochitest', harnessScript([A]));
    const diff = join(dir(), 'control.diff');
    await writeScriptMutation(
      ws.engineDir,
      'mochitest',
      harnessScript([A], { [A]: 'the guard holds' }),
      diff
    );
    const plan = await planTests(ws.engineDir, { paths: [A] });
    const runs = await count(ws, 'mochitest');
    diskReader.free = () => Promise.resolve(1024 ** 3);
    const held = await runControl(ws, plan, { diff, expect: ['the guard holds'] });
    expect(held).toMatchObject({
      outcome: 'inconclusive',
      why: expect.stringContaining('"minFreeGb" in host.json') as string,
      targets: [SCRIPT],
    });
    expect(await count(ws, 'mochitest')).toBe(runs);
    expect(controlReport(held).failure).toMatchObject({ exitCode: 14 });
    // A volume whose free space cannot be read is not held against the control.
    diskReader.free = () => Promise.resolve(undefined);
    expect((await runControl(ws, plan, { diff, expect: ['the guard holds'] })).outcome).toBe(
      'caught'
    );
  });
});
