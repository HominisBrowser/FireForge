// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` through the CLI over the stand-in mach, for a gate whose workspace
 * runs several browsers at once (`gate.browsers`): lanes spread over chunks
 * and lanes beside each other in the one workspace the gate holds. The
 * stand-in plays a harness that fails a test when another harness wrote
 * over its test list, its profile or its upload census, and that holds every
 * harness at work until as many as the test says are at work at once.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { listWorkspaces } from '../engine/pool.js';
import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { type HostPaths, hostPaths } from '../project/project.js';
import { cliJson as json, type CliResult, runCli } from '../testing/cli.js';
import { makeSourceProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import type { MachScript } from '../testing/firefox.js';
import { TEST_ENGINE_FILES, TEST_PATHS } from '../testing/harness.js';
import { useTempDir } from '../testing/temp.js';

const dir = useTempDir();
useMachSandbox();

const { browserDir: FORK, browserA: A, browserB: B } = TEST_PATHS;
const SCRIPT = '.mach-state/script-mochitest.json';

const host = (): HostPaths => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });
const cli = (project: { root: string }, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: host().root } });

type Entry = Record<string, unknown> & { id: string };
const entry = (result: CliResult, id: string): Entry | undefined =>
  (json(result)['entries'] as Entry[]).find((candidate) => candidate.id === id);

/** A committed source-mode project with the scripted harness, built in its one workspace. */
async function sourceProject(
  gate: Record<string, unknown>,
  script: MachScript,
  files: Record<string, string> = {}
): Promise<{ root: string }> {
  await seedPristine(host(), { ...TEST_ENGINE_FILES, [SCRIPT]: JSON.stringify(script) });
  const project = await makeSourceProject(dir(), {
    files,
    config: { test: { mochitestPorts: 'auto' }, gate },
  });
  expect((await cli(project, 'build')).exitCode).toBe(ExitCode.SUCCESS);
  return project;
}

const laneDir = (project: { root: string }, ran: CliResult, lane: string): string =>
  join(project.root, '.fireforge', 'gate', String(json(ran)['commit']), lane);

const results = async (directory: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(join(directory, 'results.json'), 'utf8')) as Record<string, unknown>;

describe('fireforge gate with several browsers in a workspace', () => {
  it('spreads a lane over browsers with a directory, a census and a validator run per chunk, and runs other lanes beside it', async () => {
    const project = await sourceProject(
      {
        browsers: 4,
        lanes: [
          {
            id: 'both',
            files: [FORK],
            browsers: 2,
            uploadDir: true,
            env: { OWN: '{artifacts}/own', SHARED: '{lane}/shared' },
            validate: { command: ['node', 'tools/validate.mjs', '{artifacts}', '{lane}'] },
          },
          { id: 'single', files: [A] },
          { id: 'other', files: [B] },
          { id: 'whole', files: [FORK], browsers: 1 },
          {
            id: 'judged',
            files: [FORK],
            env: { OWN: '{artifacts}/own', SHARED: '{lane}/shared' },
            validate: { command: ['node', 'tools/validate.mjs', '{artifacts}', '{lane}'] },
          },
        ],
      },
      // Four harnesses must be at work at once before any goes on: both chunks and the two lanes beside them.
      { harness: { together: 4 } },
      {
        // Records what it was given, and what the harness of its chunk left for it.
        'tools/validate.mjs':
          'import { appendFileSync, existsSync } from "node:fs";\n' +
          'import { join, relative } from "node:path";\n' +
          'const [own, lane] = process.argv.slice(2);\n' +
          'const census = existsSync(join(own, "upload", "modifiedPrefs.json"));\n' +
          'appendFileSync(".fireforge/validated.log", `${relative(lane, own) || "."} census=${census} OWN=${relative(lane, process.env.OWN)} SHARED=${relative(lane, process.env.SHARED)}\\n`);\n',
      }
    );
    const ran = await cli(project, 'gate', '--json');
    expect(
      (json(ran)['entries'] as Entry[])
        .filter((each) => each.id.startsWith('lane:'))
        .map((each) => `${each.id} ${String(each['status'])}: ${String(each['detail'])}`)
    ).toEqual([
      'lane:both pass: 2 test file(s) in 2 browsers',
      'lane:single pass: 1 test file(s)',
      'lane:other pass: 1 test file(s)',
      // One browser asked for: the lane is not cut. A judged lane that asks for none is not either.
      'lane:whole pass: 2 test file(s)',
      'lane:judged pass: 2 test file(s)',
    ]);
    expect(ran.exitCode).toBe(ExitCode.SUCCESS);
    // The validator of the split lane judged each chunk's own directory; the other lane's judged the lane's.
    const validated = (await readFile(join(project.root, '.fireforge', 'validated.log'), 'utf8'))
      .trim()
      .split('\n');
    expect(validated).toEqual([
      'chunk-1 census=true OWN=chunk-1/own SHARED=shared',
      'chunk-2 census=true OWN=chunk-2/own SHARED=shared',
      '. census=false OWN=own SHARED=shared',
    ]);
    const both = laneDir(project, ran, 'lane-both');
    for (const chunk of ['chunk-1', 'chunk-2']) {
      expect(await readFile(join(both, chunk, 'output.log'), 'utf8')).toContain('TEST_START');
    }
    expect(await readFile(join(both, 'chunk-1', 'output.log'), 'utf8')).not.toContain(B);
    expect(await readFile(join(both, 'output.log'), 'utf8')).toContain(
      `[chunk 2]  0:01.00 TEST_START: ${B}`
    );
    expect(await exists(join(both, 'upload'))).toBe(false);
    expect(await results(both)).toMatchObject({
      pass: true,
      chunks: [
        { index: 1, pass: true, validateExit: 0 },
        { index: 2, pass: true, validateExit: 0 },
      ],
    });
    expect((await results(laneDir(project, ran, 'lane-whole')))['chunks']).toBeUndefined();
    expect((await results(laneDir(project, ran, 'lane-judged')))['chunks']).toBeUndefined();
    for (const workspace of await listWorkspaces(host())) expect(workspace.holders).toEqual([]);
  }, 400_000);

  it('splits a lane by the gate`s number alone, and names the red chunk and its log in the lane`s red', async () => {
    const project = await sourceProject(
      { browsers: 2, lanes: [{ id: 'both', files: [FORK] }] },
      { harness: { together: 2, reds: { [B]: 'the tile keeps its size' } } }
    );
    const ran = await cli(project, 'gate', '--json');
    expect(ran.exitCode).toBe(ExitCode.BUILD_ERROR);
    const both = laneDir(project, ran, 'lane-both');
    const log = join(both, 'chunk-2', 'output.log');
    expect(entry(ran, 'lane:both')).toMatchObject({
      status: 'fail',
      detail: `2 test file(s) in 2 browsers, reason=test-failures, red in chunk 2 (${log})`,
    });
    expect(await readFile(log, 'utf8')).toContain(
      `TEST-UNEXPECTED-FAIL | ${B} | the tile keeps its size`
    );
    expect(await results(both)).toMatchObject({
      pass: false,
      reason: 'test-failures',
      chunks: [
        { index: 1, pass: true },
        { index: 2, pass: false, reason: 'test-failures' },
      ],
    });
  }, 400_000);
});
