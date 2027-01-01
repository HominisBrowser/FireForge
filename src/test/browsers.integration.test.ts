// SPDX-License-Identifier: EUPL-1.2
/**
 * Several browsers in one workspace. The stand-in `mach` plays a harness
 * that keeps its test list, its profile and its upload census in files the
 * way the real ones do, holds every harness of the run at work until all of
 * them have written theirs, and fails a test file when another harness wrote
 * over one of them: what the runner must keep apart is what goes red.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { Workspace } from '../engine/workspace.js';
import { exists } from '../kernel/fs.js';
import { readLockStatus } from '../kernel/lock.js';
import { useMachSandbox } from '../testing/engine.js';
import { type MachScript, readMachLog, scriptMach } from '../testing/firefox.js';
import { harnessScript, makeTestWorkspace, runRequest, TEST_PATHS } from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { markRunLive, portIsFree } from './host.js';
import { planTests } from './plan.js';
import { lastFailure, runTests, type TestRunResult } from './run.js';
import { openRunDirectory, planKey } from './runDirectory.js';
import { runReport } from './verdict.js';

const dir = useTempDir();
const logged = useMachSandbox();

const { browserDir: FORK, browserA: A, browserB: B, xpcshellX: X, xpcshellY: Y } = TEST_PATHS;

/** A workspace whose stand-in records the temporary folder each harness was given. */
async function workspace(config: Readonly<Record<string, unknown>> = {}): Promise<Workspace> {
  const ws = await makeTestWorkspace(dir(), config);
  await writeTree(ws.engineDir, {
    '.mach-state/record-env': 'FIREFORGE_TEST_RUN TMPDIR TMP TEMP\n',
  });
  return ws;
}

/** A temporary folder every harness of a run shares unless the runner gives each its own. */
function sharedTemp(): Record<string, string> {
  const shared = join(dir(), 'shared-temp');
  return { TMPDIR: shared, TMP: shared, TEMP: shared };
}

const harnessCalls = async (
  ws: Workspace
): Promise<{ args: string[]; env: Record<string, string> }[]> =>
  (await readMachLog(ws.engineDir)).filter((call) => call.args[0] === 'mochitest');

const argument = (args: readonly string[], name: string): string | undefined =>
  args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);

describe('a run split over browsers', () => {
  it('gives each browser a temporary folder, test list, upload folder, port and run marker of its own', async () => {
    const ws = await workspace();
    await scriptMach(ws.engineDir, 'mochitest', { harness: { together: 2 } });
    const upload = join(dir(), 'upload');
    const env = sharedTemp();
    const result = await runRequest(ws, {
      paths: [FORK],
      browsers: 2,
      env,
      uploadDir: upload,
    });
    // Both harnesses were at work at once, and neither met the other's files.
    expect(
      result.dispatches.flatMap((entry) => entry.files.flatMap((file) => file.failures))
    ).toEqual([]);
    expect(result).toMatchObject({ pass: true, chunks: [{ index: 1, pass: true }, { index: 2 }] });
    const [first, second] = await harnessCalls(ws);
    if (first === undefined || second === undefined) throw new Error('two harnesses ran');
    const temps = [first.env['TMPDIR'], second.env['TMPDIR']];
    expect(new Set(temps).size).toBe(2);
    expect(temps).not.toContain(env['TMPDIR']);
    for (const call of [first, second]) {
      expect(call.env['TMP']).toBe(call.env['TMPDIR']);
      expect(call.env['TEMP']).toBe(call.env['TMPDIR']);
    }
    const lists = [first, second].map((call) => argument(call.args, '--testrun-manifest-file'));
    expect(
      lists.every((name) => name !== undefined && /^fireforge-tests-.+\.json$/.test(name))
    ).toBe(true);
    expect(new Set(lists).size).toBe(2);
    const ports = [first, second].map((call) => argument(call.args, '--marionette'));
    expect(ports.every((port) => port !== undefined)).toBe(true);
    expect(new Set(ports).size).toBe(2);
    expect([first.env['MOZ_UPLOAD_DIR'], second.env['MOZ_UPLOAD_DIR']].sort()).toEqual([
      join(upload, 'chunk-1'),
      join(upload, 'chunk-2'),
    ]);
    const markers = [first.env['FIREFORGE_TEST_RUN'], second.env['FIREFORGE_TEST_RUN']].sort();
    expect(markers[0]).toMatch(/-c1$/);
    expect(markers[1]).toMatch(/-c2$/);
    // Nothing of the run is left: no folder, no list, no port.
    for (const temp of temps) expect(await exists(temp ?? '')).toBe(false);
    expect(
      (await readdir(join(ws.objDir, '_tests/testing/mochitest'))).filter((name) =>
        name.startsWith('fireforge-tests-')
      )
    ).toEqual([]);
    for (const port of ports) {
      const number = Number(port?.split(':')[1]);
      expect((await readLockStatus(join(ws.project.host.locks, `port-${number}`))).holders).toEqual(
        []
      );
    }
  });

  it('reports the red of one chunk as the run`s red, with the chunk and its own log', async () => {
    const ws = await workspace();
    await scriptMach(ws.engineDir, 'mochitest', {
      harness: { together: 2, reds: { [B]: 'the tile keeps its size' } },
    });
    const result = await runRequest(ws, { paths: [FORK], browsers: 2 });
    expect(result).toMatchObject({ pass: false, reason: 'test-failures' });
    expect(result.dispatches.map((entry) => [entry.index, entry.chunk, entry.paths])).toEqual([
      [1, 1, [A]],
      [2, 2, [B]],
    ]);
    expect(result.chunks).toEqual([
      { index: 1, pass: true, tests: 1, log: join(result.log, '..', 'chunk-1.log') },
      {
        index: 2,
        pass: false,
        reason: 'test-failures',
        tests: 1,
        log: join(result.log, '..', 'chunk-2.log'),
      },
    ]);
    expect(lastFailure(result)?.what).toBe(B);
    const red = await readFile(result.chunks?.[1]?.log ?? '', 'utf8');
    expect(red).toContain(`TEST-UNEXPECTED-FAIL | ${B} | the tile keeps its size`);
    expect(red).not.toContain(A);
    const green = await readFile(result.chunks?.[0]?.log ?? '', 'utf8');
    expect(green).toContain(`TEST_START: ${A}`);
    expect(green).not.toContain(B);
    const whole = await readFile(result.log, 'utf8');
    expect(whole).toContain(`[chunk 1]  0:01.00 TEST_START: ${A}`);
    expect(whole).toContain(`[chunk 2]  0:01.50 TEST-UNEXPECTED-FAIL | ${B}`);
    const report = runReport(result);
    expect(report.fields).toMatchObject({
      reason: 'test-failures',
      shards: '1/2',
      browsers: 2,
      chunk: '2',
      'chunk-log': result.chunks?.[1]?.log,
      log: result.log,
    });
    const lines = report.lines.join('\n');
    expect(lines).toContain(`chunk 1, ${A}`);
    expect(lines).toContain(`chunk 2, ${B}`);
    expect(lines).toContain(
      `Chunk 2 did not pass (reason=test-failures); its output alone is ${result.chunks?.[1]?.log ?? ''}`
    );
    expect(report.document['chunks']).toMatchObject([{ index: 1, pass: true }, { index: 2 }]);
    expect(report.document['dispatches']).toMatchObject([{ chunk: 1 }, { chunk: 2 }]);
  });

  it('runs each chunk`s own validator on what that chunk produced, and names the chunk it rejects', async () => {
    const ws = await workspace();
    await scriptMach(ws.engineDir, 'mochitest', { harness: {} });
    const plan = await planTests(ws.engineDir, { paths: [FORK], browsers: 2 });
    const seen = join(dir(), 'validated');
    // The validator accepts the chunk whose environment names A's folder only.
    const validate = {
      command: [
        process.execPath,
        '-e',
        'require("fs").appendFileSync(process.argv[1], process.env.CHUNK_DIR + "\\n"); process.exit(process.env.CHUNK_DIR.endsWith("2") ? 3 : 0)',
        seen,
      ],
      cwd: dir(),
    };
    const result = await runTests(ws, {
      ...plan,
      chunks: (plan.chunks ?? []).map((chunk) => ({
        ...chunk,
        env: { CHUNK_DIR: `out-${chunk.index}` },
        validate,
      })),
    });
    expect((await readFile(seen, 'utf8')).trim().split('\n')).toEqual(['out-1', 'out-2']);
    expect(result).toMatchObject({
      pass: false,
      reason: 'validate',
      validateExit: 3,
      chunks: [
        { index: 1, pass: true, validateExit: 0 },
        { index: 2, pass: false, reason: 'validate', validateExit: 3 },
      ],
    });
    const report = runReport(result);
    expect(report.fields).toMatchObject({ reason: 'validate', chunk: '2' });
    expect(report.lines.join('\n')).toContain(
      'Chunk 2 did not pass (its validator rejected what its harness produced (exit 3))'
    );
  });

  it('passes beside a chunk whose files were all skipped, which its validator does not judge, and is no-tests without another', async () => {
    const ws = await workspace();
    /** What the mochitest harness leaves of a file its manifest skips: exit 1, since nothing passed. */
    const skipping = (file: string): MachScript => {
      const script = harnessScript([file]);
      return {
        ...script,
        stdout: ['\tPassed: 0', '\tFailed: 0', '\tTodo: 0', ' 0:03.00 SUITE_END'],
        exit: 1,
        rawLog: (script.rawLog ?? []).map((entry) => {
          const record = entry as Record<string, unknown>;
          return record['action'] === 'test_end' ? { ...record, status: 'SKIP' } : record;
        }),
      };
    };
    const plan = await planTests(ws.engineDir, { paths: [FORK], browsers: 2 });
    const seen = join(dir(), 'validated');
    const validate = {
      command: [
        process.execPath,
        '-e',
        'require("fs").appendFileSync(process.argv[1], process.env.CHUNK_DIR); process.exit(process.env.CHUNK_DIR === "2" ? 3 : 0)',
        seen,
      ],
      cwd: dir(),
    };
    const run = (): Promise<TestRunResult> =>
      runTests(ws, {
        ...plan,
        chunks: (plan.chunks ?? []).map((chunk) => ({
          ...chunk,
          env: { CHUNK_DIR: String(chunk.index) },
          validate,
        })),
      });
    await scriptMach(ws.engineDir, 'mochitest', {
      byArg: { [A]: harnessScript([A]), [B]: skipping(B) },
    });
    const some = await run();
    expect(some).toMatchObject({ pass: true, chunks: [{ pass: true }, { pass: true }] });
    expect(runReport(some).fields).toMatchObject({ skipped: 1 });
    expect(await readFile(seen, 'utf8')).toBe('1');

    await scriptMach(ws.engineDir, 'mochitest', {
      byArg: { [A]: skipping(A), [B]: skipping(B) },
    });
    expect(await run()).toMatchObject({ pass: false, reason: 'no-tests' });
  });

  it('runs the chunks one after another where the harness ports cannot move', async () => {
    const ws = await workspace({ test: { mochitestPorts: 'fixed' } });
    const times = join(dir(), 'times.jsonl');
    await scriptMach(ws.engineDir, 'mochitest', { harness: {}, timesLog: times });
    const result = await runRequest(
      ws,
      { paths: [FORK], browsers: 2 },
      { harnessPorts: await freePorts() }
    );
    expect(result).toMatchObject({ pass: true, chunks: [{ pass: true }, { pass: true }] });
    const [first, second] = (await readFile(times, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { started: number; ended: number });
    expect(second?.started).toBeGreaterThanOrEqual(first?.ended ?? Number.POSITIVE_INFINITY);
  });
});

/** Ports of this test's own for a harness that binds what it is given. */
async function freePorts(): Promise<{ marionette: number; servers: number[] }> {
  for (;;) {
    const first = 20_000 + Math.floor(Math.random() * 8_000);
    const ports = [first, first + 1, first + 2, first + 3];
    if ((await Promise.all(ports.map(portIsFree))).every(Boolean)) {
      return { marionette: first, servers: ports.slice(1) };
    }
  }
}

describe('a run that is not split', () => {
  it('starts its harness as before: no test list name, no temporary folder of its own, no chunk', async () => {
    const ws = await workspace();
    await scriptMach(ws.engineDir, 'mochitest', { harness: {} });
    const env = sharedTemp();
    const result = await runRequest(ws, { paths: [A], env });
    expect(result.pass).toBe(true);
    expect(result.chunks).toBeUndefined();
    expect(result.dispatches[0]?.chunk).toBeUndefined();
    const [call] = await harnessCalls(ws);
    expect(argument(call?.args ?? [], '--testrun-manifest-file')).toBeUndefined();
    expect(call?.env['TMPDIR']).toBe(env['TMPDIR']);
    expect(call?.env['FIREFORGE_TEST_RUN']).not.toMatch(/-c\d+$/);
    const fields = runReport(result).fields;
    expect(fields['browsers']).toBeUndefined();
    expect(fields['chunk']).toBeUndefined();
    // One browser asked for is the same plan, and a split one is another.
    const one = await planTests(ws.engineDir, { paths: [FORK] });
    expect(planKey(await planTests(ws.engineDir, { paths: [FORK], browsers: 1 }))).toBe(
      planKey(one)
    );
    const split = await planTests(ws.engineDir, { paths: [FORK], browsers: 2 });
    expect(planKey(split)).not.toBe(planKey(one));
    // More browsers than chunks is one for each; fewer is another run of the same chunks.
    const chunks = split.chunks?.length ?? 0;
    expect(planKey({ ...split, browsers: chunks + 1 })).toBe(
      planKey({ ...split, browsers: chunks })
    );
    expect(planKey({ ...split, browsers: chunks - 1 })).not.toBe(
      planKey({ ...split, browsers: chunks })
    );
  });

  it('gets a temporary folder and a test list of its own when it runs beside another run of the workspace', async () => {
    const ws = await workspace();
    await scriptMach(ws.engineDir, 'mochitest', { harness: { together: 2 } });
    const env = sharedTemp();
    // The second run starts once the first one's harness is at work: it must not take it for a leftover.
    const first = runRequest(ws, { paths: [A], env }, { beside: true });
    await vi.waitFor(
      async () => {
        expect(await readdir(join(ws.objDir, '.harness-ready'))).toHaveLength(1);
      },
      { timeout: 30_000 }
    );
    const second = await runRequest(ws, { paths: [B], env }, { beside: true });
    const ended = await first;
    expect(ended.dispatches[0]?.files[0]?.failures).toEqual([]);
    expect(second.dispatches[0]?.files[0]?.failures).toEqual([]);
    expect([ended.pass, second.pass, ended.reaped, second.reaped]).toEqual([true, true, 0, 0]);
    expect(ended.log).not.toBe(second.log);
    const calls = await harnessCalls(ws);
    expect(new Set(calls.map((call) => call.env['TMPDIR'])).size).toBe(2);
    expect(new Set(calls.map((call) => argument(call.args, '--testrun-manifest-file'))).size).toBe(
      2
    );
  });

  it('generates a test backend for a run beside another only once that one`s harness has ended', async () => {
    const ws = await workspace();
    const times = join(dir(), 'times.jsonl');
    await scriptMach(ws.engineDir, 'mochitest', {
      ...harnessScript([A]),
      waitFor: '.mach-state/go',
      timesLog: times,
    });
    await scriptMach(ws.engineDir, 'xpcshell-test', harnessScript([X, Y], {}, 'xpcshell'));
    await scriptMach(ws.engineDir, 'build-backend', { timesLog: times });
    // The object directory installs A and X, and not yet Y.
    const entry = (path: string): string =>
      ['1', `tests/./${path}`, join(ws.engineDir, path)].join('\x1f');
    await writeTree(ws.objDir, {
      '_build_manifests/install/_test_files': `5\n${entry(A)}\n${entry(X)}\n`,
    });
    const first = runRequest(ws, { paths: [A] }, { beside: true });
    await vi.waitFor(
      async () => {
        expect(await harnessCalls(ws)).toHaveLength(1);
      },
      { timeout: 30_000 }
    );
    const second = runRequest(ws, { paths: [X, Y] }, { beside: true });
    const backend = async (): Promise<number> =>
      (await readMachLog(ws.engineDir)).filter((call) => call.args[0] === 'build-backend').length;
    // The second run is at the backend: waiting for the harness, or, wrongly, generating it.
    await vi.waitFor(
      async () => {
        expect(
          logged().includes('a new test backend changes what they read') || (await backend()) > 0
        ).toBe(true);
      },
      { timeout: 30_000 }
    );
    expect(await backend()).toBe(0);
    await writeTree(ws.engineDir, { '.mach-state/go': '' });
    expect([(await first).pass, (await second).pass]).toEqual([true, true]);
    const [harness, generated] = (await readFile(times, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { args: string[]; started: number; ended: number });
    expect([harness?.args[0], generated?.args[0]]).toEqual(['mochitest', 'build-backend']);
    expect(generated?.started).toBeGreaterThanOrEqual(harness?.ended ?? Number.POSITIVE_INFINITY);
  });

  it('keeps the directory of a run that is still at work when later runs prune the old ones', async () => {
    const ws = await workspace();
    // The count alone decides here: by age, a run of the last day would stay either way.
    await writeTree(ws.project.host.root, {
      'host.json': JSON.stringify({ keepTestRuns: 10, keepRunsHours: 0 }),
    });
    // Two runs older than any that follows: one of them still at work.
    const root = join(ws.stateDir, 'test-runs');
    const live = '20000101T000000-aaaaaaaa';
    const ended = '20000101T000001-bbbbbbbb';
    await writeTree(root, { [`${live}/output.log`]: '', [`${ended}/output.log`]: '' });
    const done = markRunLive(live);
    try {
      for (let later = 0; later < 12; later += 1) await openRunDirectory(ws);
      expect(await exists(join(root, live))).toBe(true);
      expect(await exists(join(root, ended))).toBe(false);
    } finally {
      done();
    }
  });
});
