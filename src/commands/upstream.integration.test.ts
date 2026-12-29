// SPDX-License-Identifier: EUPL-1.2
/** `upstream` through the CLI: an upstream file and a directory of the pin, read without a workspace. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { hostPaths } from '../project/project.js';
import { runCli } from '../testing/cli.js';
import { makeEngineProject, seedPristine } from '../testing/engine.js';
import { createSourceFixture } from '../testing/source.js';
import { useTempDir } from '../testing/temp.js';

const dir = useTempDir();
const MANIFEST = 'browser/manifest.txt';

describe('upstream', () => {
  it("prints upstream's file whether or not the project overrides it, and lists a directory", async () => {
    const value = await createSourceFixture(dir());
    const options = { cwd: value.root, env: await value.hostEnv() };
    expect((await runCli(['override', MANIFEST], options)).exitCode).toBe(0);
    await value.write({ [`src/${MANIFEST}`]: 'edited\n' });

    const file = await runCli(['upstream', MANIFEST], options);
    expect(file.exitCode).toBe(ExitCode.SUCCESS);
    expect(file.stdout).toBe('first\nsecond\nthird\nfourth\nfifth\n');
    const described = await runCli(['upstream', './browser/../browser/run.sh', '--json'], options);
    expect(JSON.parse(described.stdout)).toEqual({
      schemaVersion: 1,
      path: 'browser/run.sh',
      commit: value.pristine.commit,
      blob: expect.stringMatching(/^[0-9a-f]{40,64}$/) as string,
      mode: '100755',
    });

    // A binary file comes out byte for byte through --out, which --list does not take.
    const copy = join(dir(), 'blob.copy');
    const written = await runCli(['upstream', 'browser/blob.dat', '--out', copy], options);
    expect(written.stdout).toBe('');
    expect([...(await readFile(copy))]).toEqual([0, 1, 2, 3]);
    expect((await runCli(['upstream', '--list', 'browser', '--out', copy], options)).exitCode).toBe(
      ExitCode.INVALID_ARGUMENT
    );

    const names = ['base/', 'blob.dat', 'manifest.txt', 'run.sh'];
    const listed = await runCli(['upstream', '--list', 'browser/'], options);
    expect(listed.stdout).toBe(`${names.join('\n')}\n`);
    expect((await runCli(['upstream', '--list', '.'], options)).stdout).toBe(
      'browser/\ntoolkit/\n'
    );
    const entries = await runCli(['upstream', '--list', 'browser', '--json'], options);
    expect(JSON.parse(entries.stdout)).toMatchObject({ path: 'browser', entries: names });
  });

  it('refuses a path the pinned tree does not hold, and a pin that was never downloaded', async () => {
    const value = await createSourceFixture(dir());
    const options = { cwd: value.root, env: await value.hostEnv() };
    for (const args of [
      ['browser/nothing.txt'],
      ['browser'],
      ['.'],
      ['..'],
      ['--list', '../x'],
      ['--list', MANIFEST],
    ]) {
      const refused = await runCli(['upstream', ...args], options);
      expect(refused.exitCode, args.join(' ')).toBe(ExitCode.INVALID_ARGUMENT);
      expect(refused.stderr, args.join(' ')).toContain('source-not-upstream');
      expect(refused.stdout).toBe('');
    }
    for (const directory of ['browser', '.']) {
      expect((await runCli(['upstream', directory], options)).stderr).toContain('--list');
    }

    const elsewhere = { cwd: value.root, env: { FIREFORGE_HOME: join(dir(), 'empty') } };
    const missing = await runCli(['upstream', MANIFEST], elsewhere);
    expect(missing.exitCode).toBe(ExitCode.DOWNLOAD_ERROR);
    expect(missing.stderr).toContain('fireforge download');
  });

  it('reads the pin of a patch-mode project the same way', async () => {
    const project = await makeEngineProject(dir());
    const env = { FIREFORGE_HOME: join(dir(), 'home') };
    await seedPristine(hostPaths(env), { AUTHORS: 'us\n', 'browser/notes.txt': 'upstream\n' });
    const file = await runCli(['upstream', 'browser/notes.txt'], { cwd: project.root, env });
    expect(file.stdout).toBe('upstream\n');
    // A file at the top sorts before every directory.
    const top = await runCli(['upstream', '.'], { cwd: project.root, env });
    expect(top.stderr).toContain('--list');
  });
});
