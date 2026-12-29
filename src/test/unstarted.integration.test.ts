// SPDX-License-Identifier: EUPL-1.2
/** A browser that ends before its last file: what runs in a second one, and what stays red. */
import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { useMachSandbox } from '../testing/engine.js';
import { type MachScript, readMachLog, scriptMach } from '../testing/firefox.js';
import { harnessScript, hungScript, makeTestWorkspace, TEST_PATHS } from '../testing/harness.js';
import { useTempDir } from '../testing/temp.js';
import { planTests } from './plan.js';
import { runTests, type TestRunResult } from './run.js';
import { runReport } from './verdict.js';

const dir = useTempDir();
useMachSandbox();

const { browserA: A, browserB: B, browserDir } = TEST_PATHS;
const C = `${browserDir}/browser_c.js`;

/** Runs A, B and C in one browser, the script of a browser being that of its first file. */
async function run(
  byArg: Readonly<Record<string, MachScript>>
): Promise<{ result: TestRunResult; browsers: string[][] }> {
  const ws = await makeTestWorkspace(
    dir(),
    {},
    {
      [`${browserDir}/browser.toml`]: '["browser_a.js"]\n["browser_b.js"]\n["browser_c.js"]\n',
      [C]: '',
    }
  );
  await scriptMach(ws.engineDir, 'mochitest', { byArg });
  const plan = await planTests(ws.engineDir, { paths: [browserDir], dispatch: 'one-browser' });
  const result = await runTests(ws, plan, { toTheLastFile: true });
  const browsers = (await readMachLog(ws.engineDir))
    .filter(({ args }) => args[0] === 'mochitest')
    .map(({ args }) => args.filter((arg) => arg.endsWith('.js')));
  return { result, browsers };
}

describe('a browser that ends before its last file', () => {
  it('has the files it never started run once in a new one, and only the file that hung is red', async () => {
    const { result, browsers } = await run({
      [A]: hungScript([A, B, C], A),
      [B]: harnessScript([B, C]),
    });
    expect(browsers).toEqual([
      [A, B, C],
      [B, C],
    ]);
    expect(result).toMatchObject({ pass: false, reason: 'test-failures' });
    expect(result.unstartedFile).toBeUndefined();
    const files = result.dispatches.flatMap((dispatch) => dispatch.files);
    expect(files.map(({ test, started, unexpected }) => ({ test, started, unexpected }))).toEqual([
      { test: A, started: true, unexpected: true },
      { test: B, started: true, unexpected: false },
      { test: C, started: true, unexpected: false },
    ]);
    const report = runReport(result);
    expect(report.fields).toMatchObject({ reason: 'test-failures', continued: 2 });
    expect(report.fields['first-unstarted']).toBeUndefined();
    expect(report.document).toMatchObject({
      dispatches: [
        { index: 1, paths: [A, B, C] },
        { index: 1, rest: true, paths: [B, C] },
      ],
      summary: { files: 3, passed: 2, failed: 1, neverStarted: 0 },
    });
  });

  it('continues once: what the second browser does not start either stays unstarted', async () => {
    const { result, browsers } = await run({
      [A]: hungScript([A, B, C], A),
      [B]: hungScript([B, C], B),
    });
    expect(browsers).toEqual([
      [A, B, C],
      [B, C],
    ]);
    expect(result.dispatches.map((dispatch) => dispatch.verdict.incomplete?.unstarted)).toEqual([
      [C],
      [C],
    ]);
    const report = runReport(result);
    expect(report.fields).toMatchObject({ started: '2/3', 'first-unstarted': C });
    expect(report.document).toMatchObject({ summary: { files: 3, failed: 2, neverStarted: 1 } });
    expect(await readFile(result.unstartedFile ?? '', 'utf8')).toBe(`${C}\n`);
  });

  it('stays red when no file of the browser that ended is red and the rest is green', async () => {
    const closed = harnessScript([A]);
    const { result, browsers } = await run({
      [A]: {
        ...closed,
        rawLog: [
          { action: 'suite_start', tests: { default: [A, B, C] } },
          ...(closed.rawLog ?? []).slice(1),
        ],
      },
      [B]: harnessScript([B, C]),
    });
    expect(browsers).toHaveLength(2);
    expect(result).toMatchObject({ pass: false, reason: 'test-failures' });
    expect(result.dispatches.map((dispatch) => dispatch.verdict.kind)).toEqual([
      'test-failures',
      'pass',
    ]);
    // No file is red, so the report has to say what is.
    expect(runReport(result).lines).toContain(
      `(the browser ended before 2 of its 3 planned test files started, the first ${B})`
    );
  });

  it('is not continued when it started nothing', async () => {
    const { browsers } = await run({ [A]: { stdout: ['no test ran'], exit: 1 } });
    expect(browsers).toEqual([[A, B, C]]);
  });
});
