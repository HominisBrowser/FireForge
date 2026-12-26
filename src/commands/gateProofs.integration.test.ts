// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` through the CLI over the stand-in mach, for what the proof of a
 * control stands on in the directory of its test: another test it does not
 * name leaves it standing, and what reaches the test is named where it makes
 * the control owed. And for which controls a deep run carries, and which
 * recorded results answer a gate asked for every control.
 */
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { cliJson as json } from '../testing/cli.js';
import { makeSourceProject, seedPristine } from '../testing/engine.js';
import { type MachScript, readMachLog } from '../testing/firefox.js';
import { type Entry, entry, useGateHost, verdict } from '../testing/gate.js';
import { commitAll, git } from '../testing/git.js';
import { harnessScript, scratchMutation, TEST_ENGINE_FILES } from '../testing/harness.js';
import { writeTree } from '../testing/temp.js';

const { dir, host, cli } = useGateHost();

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

/** Takes the commit off the verified ref, so a gate of it looks at the result recorded for it. */
const unverify = (project: { root: string }): Promise<string> =>
  git(project.root, ['update-ref', '-d', 'refs/fireforge/verified']);

/** Each test file passes unless `reds` names the assertion it fails at. */
const harness = (reds: Readonly<Record<string, string>> = {}): MachScript => ({
  byArg: { [A]: harnessScript([A], reds), [B]: harnessScript([B], reds) },
});

/** The mochitest files the stand-in ran, in order. */
const tests = async (engine: string): Promise<string[]> =>
  (await readMachLog(engine)).flatMap((call) =>
    (call.args[0] === 'mochitest' ? [A, B] : []).filter((file) => call.args.includes(file))
  );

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
    const first = await cli(project, 'gate', '--deep', '--json');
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
      },
    ]);
    const human = await cli(project, 'gate', 'status');
    expect(human.stdout).toContain('1 negative control(s) are owed a run');

    const ranBefore = (await tests(project.engine)).length;
    const second = await cli(project, 'gate', '--json');
    expect(second.exitCode).toBe(ExitCode.SUCCESS);
    // A landing gate runs no control, and says which are owed a run.
    expect(json(second)).toMatchObject({
      outcome: 'verified',
      basis: 'run',
      owed: [{ id: 'two' }],
      notRun: [],
    });
    expect((json(second)['entries'] as Entry[]).map(({ id }) => id)).toEqual(['check', 'build']);
    expect((await tests(project.engine)).slice(ranBefore)).toEqual([]);
    const refused = await cli(project, 'gate', '--lane', 'control:owed', '--deep');
    expect(refused.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    const caughtUp = await cli(project, 'gate', '--lane', 'control:owed', '--json');
    expect(caughtUp.exitCode).toBe(ExitCode.SUCCESS);
    expect(entry(caughtUp, 'control:two')).toMatchObject({ status: 'pass', control: 'caught' });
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
      }))
    );
    const third = await cli(project, 'gate');
    expect(third.exitCode).toBe(ExitCode.SUCCESS);
    expect(verdict(third)).not.toContain('carried=');
    expect(verdict(third)).toContain('controls-owed=one,two');
    // A person who wants every control gets every one, at a verified commit as well.
    const every = await cli(project, 'gate', '--all-controls', '--json');
    expect(json(every)).toMatchObject({ outcome: 'verified', basis: 'run', owed: [] });
    expect(entry(every, 'control:one')).toMatchObject({ control: 'caught' });
    expect(entry(every, 'control:two')).toMatchObject({ control: 'caught' });
  }, 400_000);

  it('carries in a deep run the controls that stand, and runs every one with --all-controls', async () => {
    const project = await sourceProject();
    const deep = await cli(project, 'gate', '--deep', '--json');
    expect(deep.exitCode).toBe(ExitCode.SUCCESS);

    // A file no control reads: both proofs stand for the new commit.
    await writeTree(project.root, { 'src/unrelated.txt': 'unrelated\n' });
    await commitAll(project.root, 'a file no control reads');
    expect(await owed(project)).toEqual([]);
    const second = await cli(project, 'gate', '--deep');
    expect(second.exitCode).toBe(ExitCode.SUCCESS);
    // The line, the summary and the verdict count the same two controls.
    expect(second.stderr).toContain(
      '2 of 2 declared control(s) stand as caught, their inputs unchanged, and are not run again'
    );
    expect(second.stdout).toContain('2 control(s) not run');
    expect(verdict(second)).toMatch(/ carried=2 /);

    // A gate asked for every control does not take a result that carried them, with or without --deep.
    for (const asked of [[], ['--deep']]) {
      const all = await cli(project, 'gate', '--all-controls', ...asked, '--fresh', '--json');
      expect(all.exitCode).toBe(ExitCode.SUCCESS);
      expect(json(all)).toMatchObject({ outcome: 'verified', notRun: [] });
      for (const id of ['one', 'two']) {
        expect(entry(all, `control:${id}`)).toMatchObject({ status: 'pass', control: 'caught' });
        expect(entry(all, `control:${id}`)).not.toHaveProperty('carried');
      }
      if (asked.length === 0) {
        expect(all.stderr).toContain('does not answer this gate: not every control ran in it');
      }
    }
    // Its result holds every control as one that ran: it answers the same question.
    await unverify(project);
    const answered = await cli(project, 'gate', '--all-controls', '--json');
    expect(answered.stderr).not.toContain('does not answer this gate');
    expect(json(answered)).toMatchObject({ outcome: 'verified', basis: 'recorded' });
  }, 600_000);
});
