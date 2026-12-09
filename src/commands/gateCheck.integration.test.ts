// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` through the CLI over the stand-in mach, for the check that runs
 * beside the build and the lanes. What is at work at one moment is settled
 * by a handshake between a step of the check and the harness of a lane,
 * never by elapsed time.
 */
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { type HostPaths, hostPaths } from '../project/project.js';
import { cliJson as json, type CliResult, runCli } from '../testing/cli.js';
import { makeEngineProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import { type MachScript, SYNTHETIC_FIREFOX_PATHS } from '../testing/firefox.js';
import { git, initRepo } from '../testing/git.js';
import { harnessScript, TEST_ENGINE_FILES, TEST_PATHS } from '../testing/harness.js';
import { useTempDir } from '../testing/temp.js';

const dir = useTempDir();
useMachSandbox();

const { browserA: A, browserB: B } = TEST_PATHS;
const REF = 'refs/fireforge/verified';

const host = (): HostPaths => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });

const cli = (project: { root: string }, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: host().root } });

const verdict = (result: CliResult): string => result.stdout.trimEnd().split('\n').at(-1) ?? '';

type Entry = Record<string, unknown> & { id: string };
const entries = (result: CliResult): Entry[] => json(result)['entries'] as Entry[];

const refAt = async (project: { root: string }): Promise<string> =>
  (await git(project.root, ['rev-parse', '--verify', '--quiet', REF]).catch(() => '')).trim();

/**
 * A step of the check that passes once the engine's mach was asked for a
 * mochitest, and then lets that harness go: it fails when no lane starts
 * while the check is at work.
 */
const SEES_A_LANE = [
  'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
  'const [log, go, seconds] = process.argv.slice(2);',
  'const lane = () =>',
  '  existsSync(log) &&',
  '  readFileSync(log, "utf8").split("\\n").some((line) => line.includes(\'"args": ["mochitest"\'));',
  'const until = Date.now() + Number(seconds) * 1000;',
  'while (!lane()) {',
  '  if (Date.now() > until) {',
  '    console.error("no lane started while the check was at work");',
  '    process.exit(1);',
  '  }',
  '  await new Promise((resolve) => setTimeout(resolve, 50));',
  '}',
  'writeFileSync(go, "");',
  '',
].join('\n');

/** A committed patch-mode project on a pin whose harness plays `script`. */
async function project(
  gate: Record<string, unknown>,
  check: Record<string, unknown>,
  script: MachScript,
  files: Record<string, string> = {}
): Promise<{ root: string; engine: string }> {
  await seedPristine(host(), {
    ...TEST_ENGINE_FILES,
    '.mach-state/script-mochitest.json': JSON.stringify(script),
  });
  const made = await makeEngineProject(dir(), {
    config: { test: { mochitestPorts: 'auto' }, gate, check },
    files: { '.gitignore': 'engine/\n.fireforge/\n', ...files },
  });
  expect((await cli(made, 'download')).exitCode).toBe(ExitCode.SUCCESS);
  await initRepo(made.root);
  return { root: made.root, engine: join(made.root, 'engine') };
}

describe('fireforge gate and its check', () => {
  it('has the check and a lane at work at the same time', async () => {
    const go = join(dir(), 'the-check-saw-the-lane');
    const log = join(dir(), 'project', 'engine', SYNTHETIC_FIREFOX_PATHS.machLog);
    const made = await project(
      { lanes: [{ id: 'a', files: [A] }] },
      {
        extraSteps: [
          {
            name: 'sees-a-lane',
            command: [process.execPath, 'tools/sees-a-lane.mjs', log, go, '60'],
          },
        ],
      },
      // The lane's harness stays at work until the step of the check has seen it.
      { ...harnessScript([A]), waitFor: go },
      { 'tools/sees-a-lane.mjs': SEES_A_LANE }
    );
    expect(log).toBe(join(made.engine, SYNTHETIC_FIREFOX_PATHS.machLog));

    const ran = await cli(made, 'gate', '--json');
    expect(ran.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(ran)).toMatchObject({ outcome: 'verified' });
    // The check is reported first, whenever it ended.
    expect(entries(ran).map((entry) => [entry.id, entry['status']])).toEqual([
      ['check', 'pass'],
      ['build', 'pass'],
      ['lane:a', 'pass'],
    ]);
    expect(await exists(go)).toBe(true);
    // The check's lines are written as one block when it ends, apart from
    // those of the build and the lane that began while it was at work.
    const lines = ran.stderr.split('\n');
    expect(lines.indexOf('> Gate: lane:a')).toBeGreaterThanOrEqual(0);
    expect(lines.indexOf('> Gate: check')).toBeGreaterThan(lines.indexOf('> Gate: lane:a'));
    expect(await refAt(made)).not.toBe('');
  }, 400_000);

  it('reports a red check as the gate`s red and verifies nothing, with the lanes run and green', async () => {
    const made = await project(
      {
        lanes: [
          { id: 'a', files: [A] },
          { id: 'b', files: [B] },
        ],
      },
      { extraSteps: [{ name: 'policy', command: [process.execPath, '-e', 'process.exit(1)'] }] },
      { byArg: { [A]: harnessScript([A]), [B]: harnessScript([B]) } }
    );
    const ran = await cli(made, 'gate');
    expect(ran.exitCode).toBe(ExitCode.GENERAL_ERROR);
    // The exit code and the error are those of a gate whose check alone is red.
    expect(ran.stderr).toContain('gate-check-failed');
    expect(verdict(ran)).toMatch(
      /^FIREFORGE-VERDICT: FAIL result=failed reason=gate-failed failed=check commit=/
    );
    // The check's row comes first, before the build's and the lanes'.
    const rows = ran.stdout.split('\n');
    const row = (pattern: RegExp): number => rows.findIndex((line) => pattern.test(line));
    expect(row(/^check +fail /)).toBeGreaterThanOrEqual(0);
    expect(row(/^check +fail /)).toBeLessThan(row(/^build +pass /));
    expect(row(/^build +pass /)).toBeLessThan(row(/^lane:a +pass /));
    expect(row(/^lane:a +pass /)).toBeLessThan(row(/^lane:b +pass /));
    expect(await refAt(made)).toBe('');
    expect(json(await cli(made, 'gate', 'status', '--json'))).toMatchObject({
      relation: 'unverified',
      result: { pass: false },
    });
  }, 400_000);
});
