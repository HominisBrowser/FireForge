// SPDX-License-Identifier: EUPL-1.2
/** A gate that runs lanes from a copy of its build: over the CLI, with a stand-in for the harness's Python. */
import { chmod, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { cliJson as json, runCli, startCli } from '../testing/cli.js';
import { makeSourceProject, seedPristine } from '../testing/engine.js';
import { readMachLog } from '../testing/firefox.js';
import { entry, head, refAt, useGateHost, verdict } from '../testing/gate.js';
import { git } from '../testing/git.js';
import {
  DIRECT_ENGINE_FILES,
  directScript,
  harnessScript,
  layDirectHarness,
  TEST_ENGINE_FILES,
  TEST_PATHS,
} from '../testing/harness.js';
import { waitUntil } from '../testing/wait.js';

const { dir, host, cli } = useGateHost();
const { xpcshellX: X } = TEST_PATHS;
const COPIES = '/home/copies/1/';

const at = (name: string): string => join(dir(), name);
/** Where each harness ran, in the order they started. */
const places = async (): Promise<string[]> =>
  (await readFile(at('places'), 'utf8').catch(() => '')).split('\n').filter((line) => line !== '');
const copiesLeft = (): Promise<string[]> => readdir(host().copies).catch(() => []);

/** What the first harness started from a copy does: a red run, an end before any test, or a stay of a minute. */
type First = 'red' | 'early' | 'stays';

/**
 * A project with lane `a`, which can run from a copy, and lane `b`, whose
 * validator reads the engine. Its harness waits in each place that `waits`
 * holds until the file `go` exists.
 */
async function builtProject(
  waits: string,
  { first = 'red', b = {} }: { first?: First; b?: object } = {}
): Promise<{ root: string }> {
  await seedPristine(host(), { ...TEST_ENGINE_FILES, ...DIRECT_ENGINE_FILES });
  const project = await makeSourceProject(dir(), {
    config: {
      gate: {
        lanes: [
          { id: 'a', files: [X] },
          {
            id: 'b',
            files: [X],
            validate: { command: ['node', 'tools/judge.mjs', '{artifacts}'] },
            ...b,
          },
        ],
      },
    },
    files: {
      'tools/judge.mjs':
        "import { writeFileSync } from 'node:fs';\nwriteFileSync('.fireforge/judged', process.env.FIREFORGE_ENGINE);\n",
    },
  });
  expect((await cli(project, 'build')).exitCode).toBe(ExitCode.SUCCESS);
  const plays = (reds: Record<string, string>): string =>
    directScript(harnessScript([X], reds, 'xpcshell'), { says: at('says') });
  await writeFile(at('green.sh'), plays({}));
  await writeFile(at('red.sh'), plays({ [X]: 'the count is kept' }));
  await writeFile(at('early.sh'), 'echo "ImportError: No module named mozinfo"\nexit 1\n');
  // Not by the shell itself: macOS shows nobody the environment of its own programs.
  const stay = `exec "${process.execPath}" -e "setTimeout(() => {}, 60_000)"\n`;
  await writeFile(at('stays.sh'), stay);
  const python = [
    '#!/bin/sh',
    `pwd >> "${at('places')}"`,
    `case "$PWD" in *${waits}*) while [ ! -e "${at('go')}" ] && [ -e "$0" ]; do sleep 0.05; done;; esac`,
    `case "$PWD" in *${COPIES}*) mkdir "${at('was-first')}" 2>/dev/null && exec sh "${at(`${first}.sh`)}" "$@";; esac`,
    `exec sh "${at('green.sh')}" "$@"`,
    '',
  ].join('\n');
  const environment = await layDirectHarness(join(host().workspaces, 'w1/engine'), python);
  await chmod(join(environment, 'bin/python3'), 0o755);
  return project;
}

describe.skipIf(process.platform !== 'darwin')('fireforge gate with lanes from a copy', () => {
  it('verifies the commit, gives its workspace back meanwhile, and runs a red file again from the same copy', async () => {
    const project = await builtProject(COPIES);
    const engine = join(host().workspaces, 'w1/engine');
    // The lane that keeps the workspace held gets the one browser first.
    await writeFile(join(host().root, 'host.json'), JSON.stringify({ browserSlots: 1 }));
    let said = '';
    const gate = runCli(['gate'], {
      cwd: project.root,
      env: { FIREFORGE_HOME: host().root },
      onStderr: (text) => (said += text),
    });
    try {
      await waitUntil(() => said.includes('Gate: workspace "w1" is free again.'), 'the workspace');
      // The lane whose validator reads the engine ran where the gate built.
      expect(await readFile(join(project.root, '.fireforge/judged'), 'utf8')).toBe(engine);
      await waitUntil(
        async () => (await places()).some((place) => place.includes(COPIES)),
        'the lane in the copy'
      );
      expect((await cli(project, 'build', '--wait-lock', '0')).exitCode).toBe(ExitCode.SUCCESS);
      const { running, copies } = {
        ...json(await cli(project, 'gate', 'status', '--json')),
        ...json(await cli(project, 'workspace', 'list', '--json')),
      } as Record<string, unknown>;
      expect(running).toMatchObject([{ entries: [{ id: 'lane:a', workspace: 'w1 (copy)' }] }]);
      expect(copies).toMatchObject([{ name: 'w1 (copy)', leases: [{ command: 'gate' }] }]);
    } finally {
      await writeFile(at('go'), '');
    }
    const ended = await gate;
    expect(ended.exitCode, ended.stderr).toBe(ExitCode.SUCCESS);
    expect(await refAt(project)).toBe(await head(project));
    expect(ended.stderr).toContain('Gate: from a copy of the build run lane:a.');
    expect(verdict(ended)).toContain('flaky=');
    // The red run and the three of its file alone.
    const ran = await places();
    expect(ran.filter((place) => place.includes(COPIES))).toHaveLength(4);
    expect(new Set(ran.filter((place) => place.includes(COPIES))).size).toBe(1);
    expect(ran.filter((place) => place.includes('/workspaces/w1/'))).toHaveLength(1);
    expect((await readMachLog(engine)).map((call) => call.args[0])).not.toContain('xpcshell-test');
    expect(await copiesLeft()).toEqual([]);
  }, 180_000);

  it('says nothing about the commit when the harness ends before any test of the copy', async () => {
    const project = await builtProject('nowhere', { first: 'early' });
    const ended = await cli(project, 'gate', '--json');
    expect(ended.exitCode, ended.stderr).toBe(ExitCode.INCONCLUSIVE);
    expect(entry(ended, 'lane:a')).toMatchObject({
      status: 'fail',
      blocked: 'inconclusive',
      detail: expect.stringContaining('the harness ended before any test started') as string,
    });
    expect(entry(ended, 'lane:b')).toMatchObject({ status: 'pass' });
    expect(await git(project.root, ['for-each-ref', 'refs/fireforge/reds'])).toBe('');
  }, 180_000);

  it('is killed, and the next run of tests ends what is left of its copy and has the workspace', async () => {
    // The gate still holds the workspace: its quiet lane waits for the one in the copy.
    const project = await builtProject('nowhere', { first: 'stays', b: { quiet: true } });
    const gate = startCli(['gate'], {
      cwd: project.root,
      env: { FIREFORGE_HOME: host().root },
    });
    await waitUntil(() => exists(at('was-first')), 'the lane in the copy');
    gate.kill('SIGKILL');
    await gate.result;
    expect(await copiesLeft()).toEqual(['1']);
    const next = await cli(project, 'test', X, '--wait-lock', '0');
    expect(next.exitCode, next.stderr).toBe(ExitCode.SUCCESS);
    expect(next.stderr).toContain('which a killed command left behind');
    expect(await copiesLeft()).toEqual([]);
  }, 180_000);

  it('ends its lanes in both places on an interrupt, and leaves neither the copy nor the lease', async () => {
    const project = await builtProject('/home/');
    const gate = startCli(['gate'], {
      cwd: project.root,
      env: { FIREFORGE_HOME: host().root },
    });
    try {
      await waitUntil(async () => (await places()).length === 2, 'a lane in each place');
      expect(await copiesLeft()).toHaveLength(1);
      gate.kill('SIGINT');
      expect((await gate.result).exitCode).toBe(ExitCode.USER_CANCELLED);
      expect(await copiesLeft()).toEqual([]);
      const { workspaces } = json(await cli(project, 'workspace', 'list', '--json'));
      expect(workspaces).toMatchObject([{ name: 'w1', leased: false }]);
      expect(await exists(at('was-first'))).toBe(false);
      expect(await refAt(project)).toBe('');
    } finally {
      await writeFile(at('go'), '');
    }
  }, 180_000);
});
