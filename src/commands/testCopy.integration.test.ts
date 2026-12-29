// SPDX-License-Identifier: EUPL-1.2
/** A long `fireforge test` gives its workspace back, and what others see of it while it runs from its copy. */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { waitForRunningTests } from '../check/hostBackpressure.js';
import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { hostPaths } from '../project/project.js';
import { cliJson as json, type CliResult, runCli, startCli } from '../testing/cli.js';
import { makeSourceProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import { readMachLog } from '../testing/firefox.js';
import { verdict } from '../testing/gate.js';
import {
  DIRECT_ENGINE_FILES,
  directScript,
  harnessScript,
  layDirectHarness,
  TEST_ENGINE_FILES,
  TEST_PATHS,
} from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';

const dir = useTempDir();
const printed = useMachSandbox();
const { xpcshellX: X } = TEST_PATHS;

describe.skipIf(process.platform !== 'darwin')('fireforge test from a copy', () => {
  it('gives its workspace to the next command and is seen as a running test until it ends', async () => {
    const env = { FIREFORGE_HOME: join(dir(), 'home') };
    const host = hostPaths(env);
    await seedPristine(host, { ...TEST_ENGINE_FILES, ...DIRECT_ENGINE_FILES });
    await writeTree(host.root, { 'host.json': '{ "yieldToGate": true }' });
    const project = await makeSourceProject(dir());
    const cli = (...args: string[]): Promise<CliResult> => runCli(args, { cwd: project.root, env });
    expect((await cli('build')).exitCode).toBe(ExitCode.SUCCESS);
    const engine = join(host.workspaces, 'w1', 'engine');
    const [says, go] = [join(dir(), 'says'), join(dir(), 'go')];
    await layDirectHarness(engine, directScript(harnessScript([X], {}, 'xpcshell'), { says, go }));
    // A file of nobody is told of the engine the tests came from, not of the one another command has.
    await writeTree(engine, { 'browser/notes.md': 'words\n' });

    const child = startCli(['test', X, '--repeat', '10'], { cwd: project.root, env });
    try {
      await waitUntil(() => exists(says), 'the harness to start');
      const [copy] = json(await cli('workspace', 'list', '--json'))['copies'] as [
        { name: string; path: string },
      ];
      expect(copy).toMatchObject({
        name: 'w1 (copy)',
        path: expect.stringContaining(host.copies) as string,
        leased: true,
        leases: [{ pid: child.pid, command: 'test', checkout: project.root }],
      });
      const listed = (await cli('workspace', 'list')).stdout;
      expect(listed).toMatch(/^w1 .* free /m);
      expect(listed).toContain(`w1 (copy)  PID ${child.pid}  test  ${project.root}  since `);

      // Another command has the workspace at once, and builds in it.
      const build = await cli('build', '--wait-lock', '0');
      expect(build.exitCode).toBe(ExitCode.SUCCESS);
      expect(await exists(copy.path)).toBe(true);
      // A gate waits for the run as for one that holds a workspace.
      await waitForRunningTests(project, { waitMs: 30, pollMs: 10 });
      expect(printed()).toContain(`test from ${project.root} in w1 (copy) (PID ${child.pid})`);
    } finally {
      await writeFile(go, '');
      await child.result;
    }
    const run = await child.result;
    expect(run.exitCode, run.stderr).toBe(ExitCode.SUCCESS);
    expect(run.stderr).toContain(
      'The tests run from a copy of the build; workspace "w1" is free again.'
    );
    const line = verdict(run);
    expect(line).toMatch(/^FIREFORGE-VERDICT: PASS .*\bcopy=yes\b/);
    expect(line).toContain('foreign-files=1');
    const log = /\blog=(\S+)/.exec(line)?.[1] ?? '';
    expect(log).toContain(join(project.root, '.fireforge/test-runs'));
    expect(await readFile(log, 'utf8')).toContain(`TEST_START: ${X}`);
    expect((await readMachLog(engine)).map((call) => call.args[0])).not.toContain('xpcshell-test');
    expect(json(await cli('workspace', 'list', '--json'))['copies']).toEqual([]);
  }, 120_000);
});
