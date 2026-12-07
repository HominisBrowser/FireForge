// SPDX-License-Identifier: EUPL-1.2
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, symlink } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { makeEngineProject, makeProjectEngine, useMachSandbox } from '../testing/engine.js';
import { HOST_PYTHON, readMachLog, scriptMach } from '../testing/firefox.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { findWatchman, watch } from './watch.js';
import type { Workspace } from './workspace.js';

const run = promisify(execFile);
const dir = useTempDir();
useMachSandbox();

/** A directory holding a `watchman` that answers `--version` as scripted. */
async function fakeWatchman(script: string): Promise<string> {
  const bin = join(dir(), 'watchman-bin');
  await writeTree(bin, { watchman: `#!/bin/sh\n${script}\n` });
  await chmod(join(bin, 'watchman'), 0o755);
  return bin;
}

async function builtWorkspace(): Promise<Workspace> {
  const workspace = await makeProjectEngine(await makeEngineProject(dir()), {
    '.mach-state/record-env': 'PATH\n',
  });
  await run(HOST_PYTHON, ['mach', 'build'], { cwd: workspace.engineDir });
  return workspace;
}

describe.skipIf(process.platform === 'win32')('watch', () => {
  it('finds watchman on the given PATH and refuses one that does not answer', async () => {
    const good = await fakeWatchman('echo 2026.01.01.00');
    expect(await findWatchman({ PATH: good })).toBe(join(good, 'watchman'));
    const broken = await fakeWatchman('exit 1');
    await expect(findWatchman({ PATH: broken })).rejects.toMatchObject({
      code: 'watchman-unusable',
      exitCode: ExitCode.MISSING_DEPENDENCY,
    });
  });

  it('runs mach watch with the watchman directory first on PATH', async () => {
    const workspace = await builtWorkspace();
    const bin = await fakeWatchman('echo 2026.01.01.00');
    // The stand-in comes last, behind the host's own directories, so the
    // test shows it moved to the front. A directory in which the host
    // itself has a watchman is left out: that one would be found first,
    // and how fast it answers is the host's business. The interpreters mach
    // runs under may live in such a directory, so they are linked beside.
    const host = (process.env['PATH'] ?? '').split(delimiter).filter(Boolean);
    const withWatchman = host.filter((entry) => existsSync(join(entry, 'watchman')));
    const tools = join(dir(), 'host-tools');
    await mkdir(tools);
    for (const entry of withWatchman) {
      for (const name of await readdir(entry)) {
        if (/^python[0-9.]*$/.test(name) && !existsSync(join(tools, name))) {
          await symlink(join(entry, name), join(tools, name));
        }
      }
    }
    const base = [tools, ...host.filter((entry) => !withWatchman.includes(entry))];
    const env = { PATH: [...base, bin].join(delimiter) };
    await watch(workspace, { env });
    const call = (await readMachLog(workspace.engineDir)).at(-1);
    expect(call?.args).toEqual(['watch']);
    const path = call?.env['PATH']?.split(delimiter) ?? [];
    expect(dirname(await findWatchman(env))).toBe(bin);
    expect(path[0]).toBe(bin);
    expect(path.filter((entry) => entry === path[0])).toHaveLength(1);
  });

  it('explains a watch that fails because configure never saw watchman', async () => {
    const workspace = await builtWorkspace();
    const bin = await fakeWatchman('echo 2026.01.01.00');
    await scriptMach(workspace.engineDir, 'watch', {
      stderr: ['watchman was not found at configure time'],
      exit: 1,
    });
    const base = (process.env['PATH'] ?? '').split(delimiter).filter(Boolean);
    await expect(
      watch(workspace, { env: { PATH: [bin, ...base].join(delimiter) } })
    ).rejects.toMatchObject({
      code: 'mach-failed',
      hint: expect.stringMatching(/configured before watchman/) as unknown,
    });
  });
});
