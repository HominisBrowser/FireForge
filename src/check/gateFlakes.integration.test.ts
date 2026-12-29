// SPDX-License-Identifier: EUPL-1.2
/**
 * Lanes of a full gate that end red, over a stand-in harness: which reds are
 * run again and excused, which stand without a further run, and what is
 * recorded. What the harness prints and logs is shaped like recorded runs.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { holdCompileLocks, readHostLocks } from '../engine/hostLocks.js';
import type { Workspace } from '../engine/workspace.js';
import { writeBlobs } from '../git/objects.js';
import { updateRef } from '../git/refs.js';
import { readRefBlob } from '../git/refStore.js';
import { inTurns } from '../kernel/turns.js';
import { loadProject } from '../project/project.js';
import { planTests } from '../test/plan.js';
import { isRecordedGreen } from '../test/runDirectory.js';
import { useMachSandbox } from '../testing/engine.js';
import { type MachScript, readMachLog, scriptMach } from '../testing/firefox.js';
import { git, initRepo } from '../testing/git.js';
import { hungScript, makeTestWorkspace, TEST_PATHS } from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { declaredEntries, type Judged } from './gateEntries.js';
import { type RerunBudget, rerunBudget } from './gateFlakes.js';

const dir = useTempDir();
useMachSandbox();

const { browserA: A, browserB: B, browserDir, xpcshellX: X } = TEST_PATHS;
/** The last file of the folder, which its manifest says judges the files before it. */
const GUARD = `${browserDir}/browser_zz_guard.js`;
const FOLDER = [A, B, GUARD];
const COMMIT = 'c'.repeat(40);
const FLAKES_REF = 'refs/fireforge/flakes';
/** One file more than a lane may run again. */
const MANY = Array.from({ length: 6 }, (_, index) => `${browserDir}/many/browser_${index}.js`);

/** A folder outside that of the other lanes, with a test a headless run cannot make. */
const WINDOWED = 'browser/base/content/test/windowed';

const LANES = [
  { id: 'folder', files: [browserDir], exclude: [`${browserDir}/many`], dispatch: 'one-browser' },
  { id: 'many', files: [`${browserDir}/many`], dispatch: 'one-browser' },
  { id: 'unit', files: [X] },
  { id: 'apart', files: [A, B] },
  { id: 'windowed', files: [WINDOWED] },
  { id: 'quiet', files: [A, B], dispatch: 'one-browser', quiet: true },
  { id: 'pictures', files: [A, B], dispatch: 'one-browser', scenes: { dir: '{artifacts}' } },
  {
    id: 'judged',
    files: [A, B],
    dispatch: 'one-browser',
    validate: { command: ['node', 'tools/judge.mjs'] },
  },
  {
    id: 'census',
    files: [browserDir],
    exclude: [`${browserDir}/many`],
    dispatch: 'one-browser',
    uploadDir: true,
    validate: { command: ['node', 'tools/census.mjs', '{artifacts}', '{lane}'] },
  },
];

/** A validator that rejects a run whose files left a pref changed, and notes what it was asked to judge. */
const CENSUS = `import { appendFileSync, existsSync } from 'node:fs';
const [output, lane] = process.argv.slice(2);
const rerun = process.env.FIREFORGE_RERUN;
appendFileSync('judged.jsonl', JSON.stringify({ output, lane, rerun }) + '\\n');
if (existsSync(output + '/upload/modifiedPrefs.json')) {
  console.log('red: a pref was left changed');
  process.exitCode = 1;
}
`;

/** A workspace of a project at the top of its repository, or below `repository`. */
const makeWorkspace = async (repository?: string): Promise<Workspace> => {
  const ws = await makeTestWorkspace(
    dir(),
    {
      gate: {
        lanes: LANES,
        stress: [{ id: 'twice', files: [B], repeat: 2 }],
      },
    },
    {
      [`${browserDir}/browser.toml`]:
        '["browser_a.js"]\n\n["browser_b.js"]\n\n["browser_zz_guard.js"]\ntags = "slow judges-folder"\n',
      [GUARD]: '',
      [`${browserDir}/many/browser.toml`]: MANY.map((_, n) => `["browser_${n}.js"]\n`).join(''),
      ...Object.fromEntries(MANY.map((file) => [file, ''])),
      [`${WINDOWED}/browser.toml`]:
        '["browser_a.js"]\n\n["browser_native.js"]\nskip-if = ["headless"]\n',
      [`${WINDOWED}/browser_a.js`]: '',
      [`${WINDOWED}/browser_native.js`]: '',
    }
  );
  const { root, host } = ws.project;
  await writeTree(root, {
    'tools/judge.mjs': 'process.exitCode = 3;\n',
    'tools/census.mjs': CENSUS,
  });
  await initRepo(repository ?? root);
  return { ...ws, project: await loadProject(root, { FIREFORGE_HOME: host.root }) };
};

/** What a run is besides its files' reds. */
interface Beside {
  /** Records behind those of the tests. */
  records?: readonly object[];
  exitcode?: number;
  /** Unexpected results the harness counts that no file accounts for. */
  unaccounted?: number;
  stdout?: readonly string[];
}

/** A browser that runs `files`: a red file counts its failed check and its own end. */
const ran = (
  files: readonly string[],
  reds: readonly string[] = [],
  beside: Beside = {}
): MachScript => ({
  stdout: [
    ...files.map((file) => ` 0:01.00 TEST_START: ${file}`),
    ...reds.map((file) => ` 0:01.50 TEST-UNEXPECTED-FAIL | ${file} | the tile is drawn`),
    ...(beside.stdout ?? []),
    ' 0:03.00 SUITE_END',
    `Ran ${files.length * 3} checks (${files.length * 2} subtests, ${files.length} tests)`,
    `Unexpected results: ${reds.length * 2 + (beside.unaccounted ?? 0)}`,
    reds.length === 0 ? 'OK' : 'FAILED',
  ],
  exit: reds.length === 0 ? 0 : 1,
  rawLog: [
    { action: 'suite_start', source: 'mochitest', tests: { 'browser.toml': files } },
    { action: 'process_start', process: 'GECKO(1)', command: 'firefox' },
    ...files.flatMap((test) => [
      { action: 'test_start', test, time: 1000 },
      ...(reds.includes(test)
        ? [
            {
              action: 'test_status',
              test,
              subtest: 'test_draws',
              status: 'FAIL',
              expected: 'PASS',
              message: 'the tile is drawn - timed out after 50 tries.',
            },
            {
              action: 'test_end',
              test,
              status: 'FAIL',
              expected: 'PASS',
              message: 'finished in 9ms',
            },
          ]
        : [{ action: 'test_end', test, status: 'PASS', time: 2000 }]),
    ]),
    { action: 'process_exit', process: 'GECKO(1)', exitcode: beside.exitcode ?? 0 },
    ...(beside.records ?? []),
    { action: 'suite_end', source: 'mochitest' },
  ],
});

/** An xpcshell run of one file whose task threw: the harness counts the file's end and nothing else. */
const threw: MachScript = {
  stdout: [
    ` 0:01.00 TEST_START: ${X}`,
    ` 0:05.92 TEST_END: Test FAIL, expected PASS. Subtests passed 67/67. Unexpected 0 - xpcshell return code: 0`,
    ' 0:05.92 SUITE_END',
    'Ran 68 checks (67 subtests, 1 tests)',
    'Unexpected results: 1',
    '  test: 1 (1 fail)',
  ],
  exit: 1,
  rawLog: [
    { action: 'suite_start', source: 'XPCShellTests', tests: { 'xpcshell.toml': [X] } },
    { action: 'test_start', test: X, time: 1000 },
    {
      action: 'log',
      source: 'xpcshell/head.js',
      level: 'INFO',
      message: `${X} | Starting test_replaces_the_wildcard`,
    },
    {
      action: 'log',
      source: 'xpcshell/head.js',
      level: 'ERROR',
      message:
        'Unexpected exception Error: the provider builder is not reachable at /engine/test_x.js:848',
    },
    {
      action: 'test_end',
      test: X,
      status: 'FAIL',
      expected: 'PASS',
      message: 'xpcshell return code: 0',
    },
    { action: 'suite_end', source: 'XPCShellTests' },
  ],
};

/** Has the harness play one script after the other, a call each. */
const inOrder = (
  ws: Workspace,
  scripts: readonly MachScript[],
  command = 'mochitest'
): Promise<void> => {
  const path = join(ws.engineDir, '.mach-state', `script-${command}.json`);
  const first = scripts.reduceRight<MachScript | undefined>(
    (next, script) =>
      next === undefined
        ? script
        : { ...script, writes: { ...script.writes, [path]: JSON.stringify(next) } },
    undefined
  );
  return scriptMach(ws.engineDir, command, first ?? {});
};

/** The test files each harness call since `after` was given. */
const calls = async (ws: Workspace, after = 0): Promise<string[][]> =>
  (await readMachLog(ws.engineDir))
    .filter(({ args }) => args[0] === 'mochitest' || args[0] === 'xpcshell-test')
    .map(({ args }) => args.filter((arg) => arg.endsWith('.js')))
    .slice(after);

/** Runs an entry the way a full gate does. */
async function gateRuns(
  ws: Workspace,
  id: string,
  more: { source?: 'gate' | 'feedback'; reruns?: RerunBudget } = {}
): Promise<Judged> {
  const entry = declaredEntries(ws.project).find((declared) => declared.id === id);
  if (entry === undefined) throw new Error(`no entry ${id}`);
  return entry.run(
    {
      workspace: ws,
      waitMs: undefined,
      session: undefined,
      source: more.source ?? 'gate',
      head: { commit: COMMIT, tree: 't'.repeat(40) },
      turns: {
        validator: inTurns(),
        ports: inTurns(),
        reruns: more.reruns ?? rerunBudget(),
      },
      peakLoad: () => ({ load: 27.8, at: 10 }),
    },
    artifacts(id)
  );
}
const artifacts = (id: string): string => join(dir(), 'gate', id.replace(':', '-'));

/** The recorded excuses, by file. */
const recorded = async (
  ws: Workspace,
  repository = ws.project.root
): Promise<Record<string, unknown[]>> => {
  const blob = await readRefBlob(repository, FLAKES_REF);
  if (blob === undefined) return {};
  return (JSON.parse(blob.content.toString('utf8')) as { flakes: Record<string, unknown[]> })
    .flakes;
};

/** Writes the record of excuses as it stands. */
const record = async (ws: Workspace, document: object): Promise<void> => {
  const [blob = ''] = await writeBlobs(ws.project.root, [Buffer.from(JSON.stringify(document))]);
  await updateRef(ws.project.root, FLAKES_REF, blob);
};

describe('a red lane of a full gate', () => {
  it('passes when its red file is green three times by itself, and names and records the file', async () => {
    const ws = await makeWorkspace();
    await inOrder(ws, [ran(FOLDER, [B]), ran([B])]);
    const judged = await gateRuns(ws, 'lane:folder');
    expect(judged).toMatchObject({ pass: true, flaky: [B] });
    expect(judged.detail).toBe(
      `3 test file(s), flaky: ${B} (red once at load 27.8, then green 3 times by itself)`
    );
    expect(await calls(ws)).toEqual([FOLDER, [B], [B], [B]]);
    expect(await recorded(ws)).toEqual({
      [B]: [
        expect.objectContaining({
          commit: COMMIT,
          lane: 'lane:folder',
          check: 'test_draws: the tile is drawn - timed out after 50 tries.',
          passes: [expect.any(Number), expect.any(Number), expect.any(Number)],
          log: join(artifacts('lane:folder'), 'output.log'),
        }),
      ],
    });
  });

  it('stays red at one more red, and records nothing', async () => {
    const ws = await makeWorkspace();
    await inOrder(ws, [ran(FOLDER, [B]), ran([B]), ran([B]), ran([B], [B])]);
    const judged = await gateRuns(ws, 'lane:folder');
    expect(judged.pass).toBe(false);
    expect(judged.flaky).toBeUndefined();
    expect(judged.detail).toContain(`the red stands: ${B} was red when it ran again`);
    expect(await calls(ws)).toEqual([FOLDER, [B], [B], [B]]);
    expect(await recorded(ws)).toEqual({});
  });

  it('is run again for a unit test whose task threw, which the harness counts once', async () => {
    const ws = await makeWorkspace();
    const green = ran([X]);
    await inOrder(ws, [threw, green], 'xpcshell-test');
    expect(await gateRuns(ws, 'lane:unit')).toMatchObject({ pass: true, flaky: [X] });
    expect(await calls(ws)).toEqual([[X], [X], [X], [X]]);
    expect(await recorded(ws)).toMatchObject({
      [X]: [{ check: 'test_replaces_the_wildcard: the provider builder is not reachable' }],
    });
    // The passes excuse the red: they are no baseline of a control.
    expect(await isRecordedGreen(ws, await planTests(ws.engineDir, { paths: [X] }))).toBe(false);
  });

  it('is never run again when anything but named files is red', async () => {
    const ws = await makeWorkspace();
    const red = ran(FOLDER, [B]);
    const cases: Record<string, MachScript> = {
      'a leak at shutdown': ran(FOLDER, [B], {
        records: [{ action: 'mozleak_total', process: 'default', bytes: 4096, threshold: 0 }],
      }),
      'an error of the harness': ran(FOLDER, [B], {
        records: [
          { action: 'log', source: 'mochitest', level: 'ERROR', message: 'runtests.py failed' },
        ],
      }),
      'a browser that ended with an error': ran(FOLDER, [B], { exitcode: 1 }),
      'a count no file accounts for': ran(FOLDER, [B], { unaccounted: 1 }),
      'a crash': ran(FOLDER, [B], {
        stdout: ['PROCESS-CRASH | browser_b.js | application crashed'],
      }),
      'a file nobody planned': ran([...FOLDER, 'automation.py'], ['automation.py']),
      'a cut log': { ...red, rawLog: (red.rawLog ?? []).slice(0, -1) },
      'a browser whose end nothing tells': {
        ...red,
        rawLog: (red.rawLog ?? []).filter(
          (entry) => !JSON.stringify(entry).includes('process_exit')
        ),
      },
      'a suite whose reds the count leaves out': {
        ...red,
        rawLog: [
          { action: 'suite_start', source: 'mochitest', tests: {} },
          { action: 'suite_end', source: 'mochitest' },
          ...(red.rawLog ?? []),
        ],
      },
    };
    const saysWhy: string[] = [];
    for (const [name, script] of Object.entries(cases)) {
      const before = (await calls(ws)).length;
      await scriptMach(ws.engineDir, 'mochitest', script);
      const judged = await gateRuns(ws, 'lane:folder');
      expect(judged.pass, name).toBe(false);
      expect(await calls(ws, before), name).toEqual([FOLDER]);
      if (judged.detail.includes('no file runs again')) saysWhy.push(name);
    }
    expect(await recorded(ws)).toEqual({});
    // The line of a run without a whole log gives that as its reason.
    expect(saysWhy).toEqual(Object.keys(cases).filter((name) => name !== 'a cut log'));
  });

  it('is not run again while a file of it never ran', async () => {
    const ws = await makeWorkspace();
    await inOrder(ws, [hungScript(FOLDER, A), hungScript([B, GUARD], B), ran([A])]);
    const judged = await gateRuns(ws, 'lane:folder');
    expect(judged.pass).toBe(false);
    expect(await calls(ws)).toEqual([FOLDER, [B, GUARD]]);
  });

  it('stands beside a test server that did not start, in the same start of the harness or another', async () => {
    const ws = await makeWorkspace();
    const server =
      ' 1:30.00 ERROR TEST-UNEXPECTED-FAIL | runtests.py | Timed out while waiting for server startup.';
    const { rawLog = [] } = ran([A], [A]);
    const cut: MachScript = {
      stdout: [` 0:01.00 TEST_START: ${A}`, ' 0:01.50 FAIL test_draws - the tile is drawn', server],
      exit: 1,
      rawLog: rawLog.slice(0, -1),
    };
    const detail = expect.stringContaining('reason=test-failures') as string;
    const standing = { pass: false, detail };
    await inOrder(ws, [cut, ran([B, GUARD])]);
    const together = await gateRuns(ws, 'lane:folder');
    expect(together).toMatchObject(standing);
    expect(together.blocked).toBeUndefined();
    expect(await calls(ws)).toEqual([FOLDER, [B, GUARD]]);
    await scriptMach(ws.engineDir, 'mochitest', {
      byArg: { [A]: { stdout: [server], exit: 1 }, [B]: ran([B], [B]) },
    });
    const apart = await gateRuns(ws, 'lane:apart');
    expect(apart).toMatchObject(standing);
    expect(apart.blocked).toBeUndefined();
    expect(await calls(ws, 2)).toEqual([[A], [A], [A], [B]]);
  });

  it('is not run again for a red validator, with scenes, in a stress run or in a feedback run', async () => {
    const ws = await makeWorkspace();
    await scriptMach(ws.engineDir, 'mochitest', ran([A, B], [B]));
    const judged = await gateRuns(ws, 'lane:judged');
    expect(judged.detail).toContain('its validator exited 3');
    expect(await calls(ws)).toEqual([[A, B]]);
    await scriptMach(ws.engineDir, 'mochitest', ran([B], [B]));
    expect((await gateRuns(ws, 'stress:twice')).pass).toBe(false);
    expect(await calls(ws, 1)).toEqual([[B], [B]]);
    await scriptMach(ws.engineDir, 'mochitest', ran(FOLDER, [B]));
    expect((await gateRuns(ws, 'lane:folder', { source: 'feedback' })).pass).toBe(false);
    expect(await calls(ws, 3)).toEqual([FOLDER]);
    await scriptMach(ws.engineDir, 'mochitest', ran([A, B], [B]));
    expect((await gateRuns(ws, 'lane:pictures')).pass).toBe(false);
    expect(await calls(ws, 4)).toEqual([[A, B]]);
  });

  it('is not run again above five files in the lane or eight in the gate', async () => {
    const ws = await makeWorkspace();
    await scriptMach(ws.engineDir, 'mochitest', ran(MANY, MANY));
    expect((await gateRuns(ws, 'lane:many')).detail).toContain(
      '6 red files, of which at most 5 may run again'
    );
    expect(await calls(ws)).toEqual([MANY]);
    // Seven files were excused before, in this gate and in the run of the commit it continues.
    const reruns = rerunBudget([{ flaky: ['one', 'two', 'three'] }, {}, { flaky: ['four'] }]);
    reruns.left -= 3;
    await scriptMach(ws.engineDir, 'mochitest', ran(FOLDER, [A, B]));
    expect((await gateRuns(ws, 'lane:folder', { reruns })).detail).toContain('at most 1 may run');
    expect(await calls(ws, 1)).toEqual([FOLDER]);
  });
});

describe('the files a gate may still run again', () => {
  it('leave out a green file that only judges its folder, in the count of the lane too', async () => {
    const ws = await makeWorkspace();
    const green = ran(FOLDER);
    await inOrder(ws, [
      hungScript(FOLDER, A),
      ran([B, GUARD]),
      ran([A]),
      ran([A]),
      ran([A]),
      green,
    ]);
    const reruns: RerunBudget = { left: 1 };
    expect(await gateRuns(ws, 'lane:folder', { reruns })).toMatchObject({ pass: true, flaky: [A] });
    expect(reruns.left).toBe(0);
  });

  it('are looked at once more when the lane has its turn on the host', async () => {
    const ws = await makeWorkspace();
    const { host } = ws.project;
    const go = join(dir(), 'go');
    await inOrder(ws, [{ ...ran([A, B], [B]), waitFor: go }, ran([B])]);
    const reruns: RerunBudget = { left: 1 };
    const judging = gateRuns(ws, 'lane:quiet', { reruns });
    await waitUntil(async () => (await calls(ws)).length === 1, 'the run of the lane');
    const asked = holdCompileLocks(host, {});
    const line = async (): Promise<number> => (await readHostLocks(host)).quiet.waiting;
    await waitUntil(async () => (await line()) === 1, 'the compile in line behind the lane');
    await writeFile(go, '');
    const compile = await asked;
    const lane = async (): Promise<boolean> =>
      (await line()) === 1 ||
      (await readHostLocks(host)).quiet.holders.some(({ mode }) => mode === 'exclusive');
    await waitUntil(lane, 'the lane in line behind the compile');
    reruns.left = 0;
    await compile.release();
    const judged = await judging;
    expect(judged.pass).toBe(false);
    expect(judged.detail).toContain('the red stands: 1 red files, of which at most 0 may run');
    expect(reruns.left).toBe(0);
    expect(await calls(ws)).toEqual([[A, B]]);
  });
});

describe('the validator of a lane whose red file runs again', () => {
  /** What the validator judged, in turn. */
  const judgedRuns = async (ws: Workspace): Promise<unknown[]> =>
    (await readFile(join(ws.project.root, 'judged.jsonl'), 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown);
  it('judges each run of the file in its own directory, and is told which file it is', async () => {
    const ws = await makeWorkspace();
    const lane = artifacts('lane:census');
    vi.stubEnv('FIREFORGE_RERUN', 'left over');
    await inOrder(ws, [ran(FOLDER, [B]), ran([B])]);
    expect(await gateRuns(ws, 'lane:census')).toMatchObject({ pass: true, flaky: [B] });
    const runs = [1, 2, 3].map((run) => join(lane, 'reruns', `1-${basename(B)}`, String(run)));
    expect(await judgedRuns(ws)).toEqual([
      { output: lane, lane },
      ...runs.map((output) => ({ output, lane: output, rerun: B })),
    ]);
  });

  it('keeps the file red when it rejects a run, also of a file that runs with its folder', async () => {
    const ws = await makeWorkspace();
    const second = join(artifacts('lane:census'), 'reruns', `1-${basename(GUARD)}`, '2');
    const leaks = { ...ran(FOLDER), writes: { [`${second}/upload/modifiedPrefs.json`]: '{}' } };
    await inOrder(ws, [ran(FOLDER, [GUARD]), ran(FOLDER), leaks, ran(FOLDER)]);
    const judged = await gateRuns(ws, 'lane:census');
    expect(judged.pass).toBe(false);
    expect(judged.detail).toContain(
      `the red stands: ${GUARD} was rejected by the validator when it ran again`
    );
    expect(judged.findings).toEqual(['red: a pref was left changed']);
    expect(await calls(ws)).toEqual([FOLDER, FOLDER, FOLDER]);
    expect((await judgedRuns(ws)).at(-1)).toEqual({ output: second, lane: second, rerun: GUARD });
    expect(await recorded(ws)).toEqual({});
  });
});

describe('a lane with a file that needs a window', () => {
  it('names the file it left out of its headless run in the line of the lane and in its results', async () => {
    const ws = await makeWorkspace();
    const [kept, left] = [`${WINDOWED}/browser_a.js`, `${WINDOWED}/browser_native.js`];
    await scriptMach(ws.engineDir, 'mochitest', ran([kept]));
    expect(await gateRuns(ws, 'lane:windowed')).toMatchObject({
      pass: true,
      detail: `2 test file(s), 1 skipped: ${left}`,
    });
    expect(await calls(ws)).toEqual([[kept]]);
    const results = join(artifacts('lane:windowed'), 'results.json');
    expect(JSON.parse(await readFile(results, 'utf8'))).toMatchObject({
      leftOut: [left],
      summary: { files: 2, passed: 1, skipped: 1 },
    });
  });
});

describe('a file that judges the files before it', () => {
  it('is run again with its whole folder, and its red stands when it is red there', async () => {
    const ws = await makeWorkspace();
    await inOrder(ws, [ran(FOLDER, [GUARD]), ran(FOLDER), ran(FOLDER, [GUARD])]);
    const judged = await gateRuns(ws, 'lane:folder');
    expect(judged.pass).toBe(false);
    expect(await calls(ws)).toEqual([FOLDER, FOLDER, FOLDER]);
  });

  it('keeps its red when its folder passes without it', async () => {
    const ws = await makeWorkspace();
    const passes = ran(FOLDER);
    const isGuard = (entry: unknown): boolean =>
      JSON.stringify(entry).includes(`"test":"${GUARD}"`);
    await inOrder(ws, [
      ran(FOLDER, [GUARD]),
      {
        ...passes,
        rawLog: [
          ...(passes.rawLog ?? []).slice(0, -1).filter((entry) => !isGuard(entry)),
          { action: 'test_end', test: GUARD, status: 'SKIP' },
          ...(passes.rawLog ?? []).slice(-1),
        ],
      },
    ]);
    const judged = await gateRuns(ws, 'lane:folder');
    expect(judged.pass).toBe(false);
    expect(judged.detail).toContain(`the red stands: ${GUARD} was skipped when it ran again`);
    expect(await calls(ws)).toEqual([FOLDER, FOLDER]);
    expect(await recorded(ws)).toEqual({});
  });

  it('judges the whole folder before a red is excused in a lane whose browser it did not share', async () => {
    const ws = await makeWorkspace();
    await inOrder(ws, [
      hungScript(FOLDER, A),
      ran([B, GUARD]),
      ran([A]),
      ran([A]),
      ran([A]),
      ran(FOLDER),
    ]);
    const judged = await gateRuns(ws, 'lane:folder');
    expect(await calls(ws)).toEqual([FOLDER, [B, GUARD], [A], [A], [A], FOLDER, FOLDER, FOLDER]);
    // The guard was red nowhere: it had only not seen what A left.
    expect(judged).toMatchObject({ pass: true, flaky: [A] });
    expect(Object.keys(await recorded(ws))).toEqual([A]);
  });
});

describe('the record of excused files', () => {
  const excuse = (daysAgo: number): object => ({
    at: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
    commit: COMMIT,
    lane: 'lane:other',
    check: 'x',
    passes: [1, 1, 1],
    log: '/log',
  });

  it('ends the excuses of a file at the third in two weeks, for every worktree', async () => {
    const ws = await makeWorkspace();
    const other = join(dir(), 'other');
    await git(ws.project.root, ['worktree', 'add', '--quiet', '--detach', other]);
    const elsewhere = { ...ws, project: { ...ws.project, root: other } };
    await record(elsewhere, {
      version: 1,
      // One that does not say when it was made may be of these days.
      flakes: { [B]: [excuse(1), { ...excuse(13), passes: 'three' }, excuse(15)] },
    });
    await inOrder(ws, [ran(FOLDER, [B]), ran([B])]);
    expect((await gateRuns(ws, 'lane:folder')).pass).toBe(true);
    const before = (await calls(ws)).length;
    await inOrder(ws, [ran(FOLDER, [B]), ran([B])]);
    const reruns = rerunBudget();
    const judged = await gateRuns(ws, 'lane:folder', { reruns });
    expect(judged.pass).toBe(false);
    expect(judged.detail).toContain(`the red stands: ${B} was excused 3 times in 14 days`);
    expect(await calls(ws, before)).toEqual([FOLDER]);
    // Nothing ran, so the other lanes of the gate may run as many files as before.
    expect(reruns).toEqual(rerunBudget());
  });

  it('is that of the repository when the project lies below its top', async () => {
    const ws = await makeWorkspace(dir());
    await inOrder(ws, [ran(FOLDER, [B]), ran([B])]);
    expect(await gateRuns(ws, 'lane:folder')).toMatchObject({ pass: true, flaky: [B] });
    expect(Object.keys(await recorded(ws, dir()))).toEqual([B]);
  });

  it('leaves a red standing when another lane took the last excuse while its file ran again', async () => {
    const ws = await makeWorkspace();
    await record(ws, { version: 1, flakes: { [B]: [excuse(1), excuse(2)] } });
    const go = join(dir(), 'go');
    await inOrder(ws, [ran(FOLDER, [B]), ran([B]), ran([B]), { ...ran([B]), waitFor: go }]);
    const judging = gateRuns(ws, 'lane:folder');
    await waitUntil(async () => (await calls(ws)).length === 4, 'the last run of the file');
    await record(ws, { version: 1, flakes: { [B]: [excuse(0), excuse(1), excuse(2)] } });
    await writeFile(go, '');
    const judged = await judging;
    expect(judged.pass).toBe(false);
    expect(judged.detail).toContain(`the red stands: ${B} was excused 3 times in 14 days`);
  });

  it.each([
    ['is of a newer version', { version: 99, flakes: {} }],
    ['holds no record', { version: 1, flakes: 'none' }],
  ])('excuses nothing while it %s', async (_why, held) => {
    const ws = await makeWorkspace();
    await record(ws, held);
    await inOrder(ws, [ran(FOLDER, [B]), ran([B])]);
    const judged = await gateRuns(ws, 'lane:folder');
    expect(judged.pass).toBe(false);
    expect(judged.detail).toContain('the red stands: its red files could not be run again');
    expect(await calls(ws)).toEqual([FOLDER]);
  });
});
