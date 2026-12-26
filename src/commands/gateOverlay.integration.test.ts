// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` and `test --control` through the CLI over the stand-in mach, for
 * controls laid over a clone of the built application: which controls travel
 * that way under `gate.controlOverlay`, and where the record says so.
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { cliJson as json } from '../testing/cli.js';
import { makeEngineProject, seedPristine } from '../testing/engine.js';
import { installFile, type MachScript, readMachLog } from '../testing/firefox.js';
import { entry, useGateHost } from '../testing/gate.js';
import { git, initRepo } from '../testing/git.js';
import { TEST_ENGINE_FILES, TEST_PATHS } from '../testing/harness.js';

const { dir, host, cli } = useGateHost();

const { browserA: A, browserB: B } = TEST_PATHS;
const SCRIPT = '.mach-state/script-mochitest.json';
const BROWSER_JS = 'browser/base/content/browser.js';
const SERVICE = 'toolkit/components/example/service.sys.mjs';
const PANEL = 'browser/base/content/panel.inc.xhtml';
const FIRST = 'browser/base/first.ini';
const SECOND = 'browser/base/second.ini';

/** The stand-in harness reddens a test unless the application it was pointed at holds the text. */
const HARNESS: MachScript = {
  harness: {
    reads: [
      { file: 'chrome/browser.js', holds: '"baseline"', test: A, red: 'the title holds' },
      { file: 'modules/service.sys.mjs', holds: 'version = 1', test: B, red: 'the version holds' },
      { file: 'chrome/panel.xhtml', holds: '"baseline"', test: B, red: 'the panel holds' },
      { file: 'chrome/first.ini', holds: 'first=1', test: A, red: 'the first holds' },
      { file: 'chrome/second.ini', holds: 'second=1', test: B, red: 'the second holds' },
    ],
  },
};

const ENGINE = {
  ...TEST_ENGINE_FILES,
  [PANEL]: '<panel title="baseline"/>\n',
  [FIRST]: 'first=1\n',
  [SECOND]: 'second=1\n',
  [SCRIPT]: JSON.stringify(HARNESS),
  ...installFile({
    links: { 'chrome/browser.js': BROWSER_JS, 'modules/service.sys.mjs': SERVICE },
    copies: { 'chrome/panel.xhtml': PANEL, 'chrome/first.ini': FIRST, 'chrome/second.ini': SECOND },
  }),
};

const lineDiff = (path: string, before: string, after: string): string =>
  [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1 +1 @@',
    `-${before}`,
    `+${after}`,
    '',
  ].join('\n');

const DIFFS = {
  'tools/title.diff': lineDiff(
    BROWSER_JS,
    'export const browserTitle = "baseline";',
    'export const browserTitle = "mutated";'
  ),
  'tools/version.diff': lineDiff(SERVICE, 'export const version = 1;', 'export const version = 2;'),
  'tools/panel.diff': lineDiff(PANEL, '<panel title="baseline"/>', '<panel title="mutated"/>'),
  'tools/first.diff': lineDiff(FIRST, 'first=1', 'first=2'),
  'tools/second.diff': lineDiff(SECOND, 'second=1', 'second=2'),
};

const CONTROLS = [
  { id: 'title', diff: 'tools/title.diff', test: A, assertions: ['the title holds'] },
  { id: 'version', diff: 'tools/version.diff', test: B, assertions: ['the version holds'] },
  { id: 'panel', diff: 'tools/panel.diff', test: B, assertions: ['the panel holds'] },
];

/** A committed patch-mode project with the diffs of its controls, and its engine. */
async function project(gate: Record<string, unknown>): Promise<{ root: string; engine: string }> {
  await seedPristine(host(), ENGINE);
  const made = await makeEngineProject(dir(), {
    config: { test: { mochitestPorts: 'auto' }, gate },
    files: { '.gitignore': 'engine/\n.fireforge/\n', ...DIFFS },
  });
  expect((await cli(made, 'download')).exitCode).toBe(ExitCode.SUCCESS);
  await initRepo(made.root);
  return { root: made.root, engine: join(made.root, 'engine') };
}

/** The applications the harnesses were pointed at: one per run over a clone. */
const pointedAt = async (engine: string): Promise<string[]> =>
  (await readMachLog(engine)).flatMap((call) =>
    call.args.filter((arg) => arg.startsWith('--appname='))
  );

const engineStatus = (engine: string): Promise<string> => git(engine, ['status', '--porcelain']);

describe.skipIf(process.platform !== 'darwin')('fireforge gate with gate.controlOverlay', () => {
  it('on: lays the controls the build allows over clones, runs the others in the engine, and says which on every record', async () => {
    const made = await project({
      lanes: [{ id: 'a', files: [A] }],
      controls: CONTROLS,
      controlOverlay: 'on',
      browsers: 2,
    });
    const full = await cli(made, 'gate', '--deep', '--json');
    expect(full.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(full)).toMatchObject({ outcome: 'verified' });
    expect(entry(full, 'control:title')).toMatchObject({ control: 'caught', via: 'overlay' });
    expect(entry(full, 'control:version')).toMatchObject({ control: 'caught', via: 'overlay' });
    expect(entry(full, 'control:panel')).toMatchObject({ control: 'caught', via: 'engine' });
    // Both overlay controls ran over pooled CoW clones (reusing or borrowing concurrently), and none is left after close.
    const apps = await pointedAt(made.engine);
    expect(apps).toHaveLength(2);
    expect(apps.every((arg) => arg.includes('/.fireforge/overlays/'))).toBe(true);
    expect(await exists(join(made.root, '.fireforge', 'overlays'))).toBe(true);
    expect(await readdir(join(made.root, '.fireforge', 'overlays'))).toEqual([]);
    expect(await engineStatus(made.engine)).toBe('');
    expect(await readFile(join(made.engine, PANEL), 'utf8')).toBe('<panel title="baseline"/>\n');

    const run = join(made.root, '.fireforge', 'gate', String(json(full)['commit']));
    const results = async (id: string): Promise<Record<string, unknown>> =>
      JSON.parse(await readFile(join(run, `control-${id}`, 'results.json'), 'utf8')) as Record<
        string,
        unknown
      >;
    expect(await results('title')).toMatchObject({ control: 'caught', via: 'overlay' });
    expect(await results('title')).not.toHaveProperty('overlay');
    expect(await results('panel')).toMatchObject({
      control: 'caught',
      via: 'engine',
      overlay: expect.stringContaining(`the build copies or preprocesses ${PANEL}`) as string,
    });
    const record = (
      JSON.parse(
        await readFile(join(made.root, '.fireforge', 'gate', 'controls.json'), 'utf8')
      ) as { runs: Record<string, unknown>[] }
    ).runs;
    expect(record).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'title', outcome: 'caught', via: 'overlay' }),
        expect.objectContaining({ id: 'version', outcome: 'caught', via: 'overlay' }),
        expect.objectContaining({ id: 'panel', outcome: 'caught', via: 'engine' }),
      ])
    );
  }, 400_000);

  it('on: runs the unmutated tests of all controls that take the engine before the first mutation, so n of them cost n builds plus one', async () => {
    const made = await project({
      controls: [
        { id: 'first', diff: 'tools/first.diff', test: A, assertions: ['the first holds'] },
        { id: 'second', diff: 'tools/second.diff', test: B, assertions: ['the second holds'] },
      ],
      controlOverlay: 'on',
      browsers: 2,
    });
    expect((await cli(made, 'build')).exitCode).toBe(ExitCode.SUCCESS);
    const builds = async (): Promise<number> =>
      (await readMachLog(made.engine)).filter((call) => call.args[0] === 'build').length;
    const before = await builds();
    const run = await cli(made, 'gate', '--lane', 'control:*', '--json');
    expect(run.exitCode).toBe(ExitCode.SUCCESS);
    for (const id of ['first', 'second']) {
      expect(entry(run, `control:${id}`)).toMatchObject({ control: 'caught', via: 'engine' });
    }
    expect((await builds()) - before).toBe(3);
  }, 400_000);

  it('off, the default: every control mutates the engine, and no record names a way', async () => {
    const made = await project({ lanes: [{ id: 'a', files: [A] }], controls: CONTROLS });
    const full = await cli(made, 'gate', '--deep', '--json');
    expect(full.exitCode).toBe(ExitCode.SUCCESS);
    for (const id of ['title', 'version', 'panel']) {
      expect(entry(full, `control:${id}`)).toMatchObject({ control: 'caught' });
      expect(entry(full, `control:${id}`)).not.toHaveProperty('via');
    }
    expect(await pointedAt(made.engine)).toEqual([]);
    expect(await exists(join(made.root, '.fireforge', 'overlays'))).toBe(false);
  }, 400_000);
});

describe.skipIf(process.platform !== 'darwin')('fireforge test --control --overlay', () => {
  const verdictLine = (stdout: string): string => stdout.trimEnd().split('\n').at(-1) ?? '';

  it('takes the way from the flag, else from gate.controlOverlay, and names it on the verdict line and in the results document', async () => {
    const made = await project({ controlOverlay: 'on' });
    expect((await cli(made, 'build')).exitCode).toBe(ExitCode.SUCCESS);
    const diff = join(dir(), 'title.diff');
    await writeFile(diff, DIFFS['tools/title.diff']);
    const control = ['test', A, '--control', diff, '--expect', 'the title holds'];
    const results = join(dir(), 'results.json');

    const configured = await cli(made, ...control, '--results', results);
    expect(configured.exitCode).toBe(ExitCode.SUCCESS);
    expect(verdictLine(configured.stdout)).toMatch(
      /^FIREFORGE-VERDICT: PASS .*control=caught via=overlay$/
    );
    expect(configured.stdout).toContain('With the mutation, over a clone of the application:');
    expect(JSON.parse(await readFile(results, 'utf8'))).toMatchObject({
      control: 'caught',
      via: 'overlay',
    });
    expect(await pointedAt(made.engine)).toHaveLength(1);

    const off = await cli(made, ...control, '--overlay', 'off');
    expect(off.exitCode).toBe(ExitCode.SUCCESS);
    expect(verdictLine(off.stdout)).toMatch(/control=caught$/);
    expect(verdictLine(off.stdout)).not.toContain('via=');
    expect(await pointedAt(made.engine)).toHaveLength(1);

    // A mutation that cannot travel over a clone says so, and why.
    const panel = join(dir(), 'panel.diff');
    await writeFile(panel, DIFFS['tools/panel.diff']);
    const engine = await cli(made, 'test', B, '--control', panel, '--expect', 'the panel holds');
    expect(engine.exitCode).toBe(ExitCode.SUCCESS);
    expect(verdictLine(engine.stdout)).toMatch(/control=caught via=engine( |$)/);
    expect(engine.stdout).toContain(
      `The control ran in the engine: not laid over a clone of the application: the build copies or preprocesses ${PANEL}`
    );
    expect(await pointedAt(made.engine)).toHaveLength(1);
    expect(await engineStatus(made.engine)).toBe('');
  }, 400_000);

  it('refuses --overlay without --control, and with --expect-green', async () => {
    const made = await project({});
    const diff = join(dir(), 'title.diff');
    await writeFile(diff, DIFFS['tools/title.diff']);
    for (const args of [
      ['--overlay', 'on'],
      ['--control', diff, '--expect-green', '--overlay', 'on'],
      ['--control', diff, '--expect', 'the title holds', '--overlay', 'sometimes'],
    ]) {
      expect((await cli(made, 'test', A, ...args)).exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    }
    expect(await pointedAt(made.engine)).toEqual([]);
  });
});
