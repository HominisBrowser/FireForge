// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` through the CLI over the stand-in mach, for what the proof of a
 * control stands on in the directory of its test: another test it does not
 * name leaves it standing, and what reaches the test is named where it makes
 * the control owed. And for which controls a landing gate carries, and which
 * recorded results answer a gate asked for every control.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { type HostPaths, hostPaths } from '../project/project.js';
import { cliJson as json, type CliResult, runCli } from '../testing/cli.js';
import { makeSourceProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import { type MachScript, readMachLog } from '../testing/firefox.js';
import { commitAll, git } from '../testing/git.js';
import { harnessScript, scratchMutation, TEST_ENGINE_FILES } from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';

const dir = useTempDir();
useMachSandbox();

/** A test directory of the project's own: upstream has none of its files. */
const DIR = 'browser/base/content/test/own';
const A = `${DIR}/browser_a.js`;
const B = `${DIR}/browser_b.js`;
const C = `${DIR}/browser_c.js`;
const SCRIPT = '.mach-state/script-mochitest.json';
const JS = '/* SPDX-License-Identifier: EUPL-1.2 */\n';
const TOML = [
  '# SPDX-License-Identifier: EUPL-1.2',
  '[DEFAULT]',
  'support-files = ["head.js"]',
  '',
  '["browser_a.js"]',
  '',
  '["browser_b.js"]',
  'support-files = ["head_b.js"]',
  '',
].join('\n');

const host = (): HostPaths => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });

const cli = (project: { root: string }, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: host().root } });

const verdict = (result: CliResult): string => result.stdout.trimEnd().split('\n').at(-1) ?? '';

/** Takes the commit off the verified ref, so a gate of it looks at the result recorded for it. */
const unverify = (project: { root: string }): Promise<string> =>
  git(project.root, ['update-ref', '-d', 'refs/fireforge/verified']);

type Entry = Record<string, unknown> & { id: string };
const entry = (result: CliResult, id: string): Entry | undefined =>
  (json(result)['entries'] as Entry[]).find((candidate) => candidate.id === id);

/** Each test file passes unless `reds` names the assertion it fails at. */
const harness = (reds: Readonly<Record<string, string>> = {}): MachScript => ({
  byArg: { [A]: harnessScript([A], reds), [B]: harnessScript([B], reds) },
});

/** A control's diff: the harness reddens `file` at `label`, and a front-end file changes, so the mutation needs a build. */
const controlDiff = (file: string, label: string): Promise<string> =>
  scratchMutation(
    join(dir(), `scratch-${label.replaceAll(' ', '-')}`),
    harness(),
    harness({ [file]: label }),
    label
  );

const ONE = { id: 'one', diff: 'tools/one.diff', test: A, assertions: ['one holds'] };
const TWO = { id: 'two', diff: 'tools/two.diff', test: B, assertions: ['two holds'] };

/** The mochitest files the stand-in ran, in order. */
const tests = async (engine: string): Promise<string[]> =>
  (await readMachLog(engine)).flatMap((call) =>
    (call.args[0] === 'mochitest' ? [A, B] : []).filter((file) => call.args.includes(file))
  );

type Owed = { id: string; reason: string; detail: string; inputs?: unknown; inputCount?: number };

describe('fireforge gate and what a control stands on in the directory of its test', () => {
  /** A built source-mode project whose two controls test two files of one directory, with its manifest and helper scripts. */
  async function sourceProject(
    gate: Record<string, unknown> = { controls: [ONE, TWO] }
  ): Promise<{ root: string; engine: string }> {
    await seedPristine(host(), { ...TEST_ENGINE_FILES, [SCRIPT]: JSON.stringify(harness()) });
    const project = await makeSourceProject(dir(), {
      files: {
        'tools/one.diff': await controlDiff(A, 'one holds'),
        'tools/two.diff': await controlDiff(B, 'two holds'),
        [`src/${DIR}/browser.toml`]: TOML,
        [`src/${A}`]: `${JS}add_task(async function a() { ok(true, "one holds"); });\n`,
        [`src/${B}`]:
          `${JS}Services.scriptloader.loadSubScript(dir + "head_b.js", this);\n` +
          'Services.scriptloader.loadSubScript(dir + "browser_c.js", this);\n',
        [`src/${C}`]: `${JS}// a test that b loads\n`,
        [`src/${DIR}/head.js`]: `${JS}// the head of the directory\n`,
        [`src/${DIR}/head_b.js`]: `${JS}// what b loads\n`,
        [`src/${DIR}/head_lonely.js`]: `${JS}// what nothing loads\n`,
      },
      config: { test: { mochitestPorts: 'auto' }, gate },
    });
    expect((await cli(project, 'build')).exitCode).toBe(ExitCode.SUCCESS);
    return { root: project.root, engine: join(host().workspaces, 'w1', 'engine') };
  }

  const owed = async (project: { root: string }): Promise<Owed[]> =>
    json(await cli(project, 'gate', 'status', '--json'))['controls'] as Owed[];

  it('carries a control over what its test does not reach, and runs it again, with the input named, for what it does', async () => {
    const project = await sourceProject();
    const first = await cli(project, 'gate', '--json');
    expect(first.exitCode).toBe(ExitCode.SUCCESS);
    expect(entry(first, 'control:one')).toMatchObject({ control: 'caught' });
    expect(entry(first, 'control:two')).toMatchObject({ control: 'caught' });
    expect(await owed(project)).toEqual([]);

    // A test that b loads and one that no one names change: a's proof stands, b's does not.
    const unnamed = `src/${DIR}/browser_d.js`;
    await writeTree(project.root, {
      [`src/${C}`]: `${JS}// a test that b loads, edited\n`,
      [unnamed]: `${JS}add_task(async function d() {});\n`,
    });
    await commitAll(project.root, 'a test b loads, and a test no one names');
    expect(await owed(project)).toEqual([
      {
        id: 'two',
        reason: 'tree-changed',
        detail: `its inputs changed since it was last seen caught: src/${C}`,
        inputs: [{ path: `src/${C}` }],
        inputCount: 1,
        deferred: true,
      },
    ]);
    const human = await cli(project, 'gate', 'status');
    expect(human.stdout).toContain(
      '1 more control(s) are owed a run for a change that does not affect them directly'
    );
    expect(human.stdout).not.toContain('control:one');

    const ranBefore = (await tests(project.engine)).length;
    const second = await cli(project, 'gate', '--json');
    expect(second.exitCode).toBe(ExitCode.SUCCESS);
    // The change touches neither the diff, the test nor the patched file of b's control: it is left to the deep run.
    expect(json(second)).toMatchObject({
      outcome: 'verified',
      basis: 'run',
      owed: [{ id: 'two', deferred: true }],
      notRun: [{ id: 'control:two', state: 'deferred' }],
    });
    expect(entry(second, 'control:one')).toMatchObject({
      status: 'pass',
      control: 'caught',
      carried: { source: 'shared' },
    });
    expect(entry(second, 'control:two')).toBeUndefined();
    expect((await tests(project.engine)).slice(ranBefore)).not.toContain(B);
    // What a landing gate runs is all "control:owed" selects; --deep adds the rest.
    const none = await cli(project, 'gate', '--lane', 'control:owed');
    expect(none.exitCode).toBe(ExitCode.SUCCESS);
    expect(none.stderr).toContain('Skipping 1 owed control(s)');
    const everything = await cli(project, 'gate', '--lane', 'control:owed', '--deep', '--json');
    expect(everything.exitCode).toBe(ExitCode.SUCCESS);
    expect(entry(everything, 'control:two')).toMatchObject({ status: 'pass', control: 'caught' });
    // Only the file of the control that ran was run.
    expect((await tests(project.engine)).slice(ranBefore)).not.toContain(A);
    expect((await tests(project.engine)).slice(ranBefore)).toContain(B);
    expect(await owed(project)).toEqual([]);

    // The head of the directory counts for every control of it; another test added to the manifest, and a head
    // no test loads, count for none.
    const manifest = `src/${DIR}/browser.toml`;
    await writeTree(project.root, {
      [manifest]: `${TOML}\n["browser_d.js"]\nskip-if = ["debug"]\n`,
      [`src/${DIR}/head.js`]: `${JS}// the head, edited\n`,
      [`src/${DIR}/head_lonely.js`]: `${JS}// edited\n`,
    });
    await commitAll(project.root, 'another test in the manifest and two helper scripts');
    const status = await cli(project, 'gate', 'status', '--json');
    const inputs = [`src/${DIR}/head.js`];
    const detail = `its inputs changed since it was last seen caught: ${inputs.join(', ')}`;
    expect(json(status)['controls']).toEqual(
      ['one', 'two'].map((id) => ({
        id,
        reason: 'tree-changed',
        detail,
        inputs: inputs.map((path) => ({ path })),
        inputCount: 1,
        deferred: true,
      }))
    );
    const third = await cli(project, 'gate');
    expect(third.exitCode).toBe(ExitCode.SUCCESS);
    expect(verdict(third)).not.toContain('carried=');
    expect(verdict(third)).toContain('controls-deferred=2');
    // A person who wants every control gets every one.
    const every = await cli(project, 'gate', '--fresh', '--all-controls');
    expect(every.stdout).toContain('already at');
  }, 400_000);

  it('counts the controls it carries against the controls it would run, the deep ones left to the deep run', async () => {
    // Two controls of the landing tier and two deep ones, all caught on one tree.
    const project = await sourceProject({
      controls: [
        ONE,
        TWO,
        { ...ONE, id: 'deep-one', deep: true },
        { ...TWO, id: 'deep-two', deep: true },
      ],
    });
    const deep = await cli(project, 'gate', '--deep', '--json');
    expect(deep.exitCode).toBe(ExitCode.SUCCESS);
    for (const id of ['one', 'two', 'deep-one', 'deep-two']) {
      expect(entry(deep, `control:${id}`)).toMatchObject({ control: 'caught' });
    }

    // A file no control reads: every proof of the four stands for the new commit.
    await writeTree(project.root, { 'src/unrelated.txt': 'unrelated\n' });
    const commit = await commitAll(project.root, 'a file no control reads');
    expect(await owed(project)).toEqual([]);

    const landing = await cli(project, 'gate');
    expect(landing.exitCode).toBe(ExitCode.SUCCESS);
    // The line, the summary and the verdict count the same two controls.
    expect(landing.stderr).toContain(
      '2 of 2 declared control(s) stand as caught, their inputs unchanged, and are not run again'
    );
    expect(landing.stdout).toContain('2 control(s) not run');
    expect(verdict(landing)).toMatch(/ carried=2( |$)/);
    // The deep controls are not in the result as passes this gate carried.
    const recorded = JSON.parse(
      await readFile(join(project.root, '.fireforge', 'gate', commit, 'result.json'), 'utf8')
    ) as { entries: Entry[]; notRun: { id: string; state: string }[] };
    expect(
      recorded.entries.map((candidate) => candidate.id).filter((id) => id.startsWith('control:'))
    ).toEqual(['control:one', 'control:two']);
    expect(recorded.notRun).toMatchObject([
      { id: 'control:deep-one', state: 'deep' },
      { id: 'control:deep-two', state: 'deep' },
    ]);

    // A landing result that lists a deep control as carried is not taken as it stands: the gate runs.
    const file = join(project.root, '.fireforge', 'gate', commit, 'result.json');
    const written = JSON.parse(await readFile(file, 'utf8')) as { entries: Entry[] };
    const one = written.entries.find((candidate) => candidate.id === 'control:one');
    await writeFile(
      file,
      JSON.stringify({
        ...written,
        entries: [...written.entries, { ...one, id: 'control:deep-one' }],
      })
    );
    await unverify(project);
    const again = await cli(project, 'gate', '--json');
    expect(again.stderr).toContain(
      'does not answer this gate: it lists control:deep-one as carried, and a landing gate leaves that deep control to the deep run'
    );
    expect(json(again)).toMatchObject({ outcome: 'verified', basis: 'run' });
    expect(entry(again, 'control:deep-one')).toBeUndefined();
    expect(entry(again, 'control:one')).toHaveProperty('carried');

    // Every control of a landing gate's scope: the landing controls run, and the deep ones are not in it.
    await unverify(project);
    const all = await cli(project, 'gate', '--all-controls', '--json');
    expect(all.stderr).toContain('does not answer this gate: not every control ran in it');
    expect(all.exitCode).toBe(ExitCode.SUCCESS);
    for (const id of ['one', 'two']) {
      expect(entry(all, `control:${id}`)).toMatchObject({ status: 'pass', control: 'caught' });
      expect(entry(all, `control:${id}`)).not.toHaveProperty('carried');
    }
    expect(entry(all, 'control:deep-one')).toBeUndefined();
    expect(json(all)['notRun']).toMatchObject([
      { id: 'control:deep-one', state: 'deep' },
      { id: 'control:deep-two', state: 'deep' },
    ]);
    // That result holds every landing control as one that ran: it answers the same question.
    await unverify(project);
    const answered = await cli(project, 'gate', '--all-controls', '--json');
    expect(answered.stderr).not.toContain('does not answer this gate');
    expect(json(answered)).toMatchObject({ outcome: 'verified', basis: 'recorded' });

    // With --deep the scope is every declared control, which that result does not hold.
    await unverify(project);
    const everything = await cli(project, 'gate', '--all-controls', '--deep', '--json');
    expect(everything.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(everything)).toMatchObject({ basis: 'run' });
    for (const id of ['one', 'two', 'deep-one', 'deep-two']) {
      expect(entry(everything, `control:${id}`)).toMatchObject({
        status: 'pass',
        control: 'caught',
      });
      expect(entry(everything, `control:${id}`)).not.toHaveProperty('carried');
    }
  }, 600_000);
});
