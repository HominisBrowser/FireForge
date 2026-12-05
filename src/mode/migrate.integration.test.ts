// SPDX-License-Identifier: EUPL-1.2
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { hostPaths } from '../project/index.js';
import { runCli } from '../testing/cli.js';
import { seedPristine, useMachSandbox } from '../testing/engine.js';
import { SYNTHETIC_FIREFOX_PATHS } from '../testing/firefox.js';
import { initRepo } from '../testing/git.js';
import { createPatchProject } from '../testing/patch-project.js';
import { useTempDir, writeTree } from '../testing/temp.js';

const dir = useTempDir();
useMachSandbox();

const BROWSER = SYNTHETIC_FIREFOX_PATHS.browserScript;
const IGNORED = '.gitignore';

/** A committed patch-mode project, with the files `ignored` names untracked beside it. */
async function project(
  ignored: Record<string, string>,
  configured: unknown[] = []
): Promise<{ root: string; patches: string; migrate: () => ReturnType<typeof runCli> }> {
  const home = hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });
  await seedPristine(home);
  const fixture = await createPatchProject(join(dir(), 'project'));
  await fixture.addPatch(
    'ui-title',
    { [BROWSER]: 'export const browserTitle = "mine";\n' },
    { lintIgnore: ['jsdoc'] }
  );
  const configPath = join(fixture.root, 'fireforge.json');
  const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
  await writeFile(configPath, JSON.stringify({ ...config, patchLint: { waivers: configured } }));
  await initRepo(fixture.root, {
    [IGNORED]: `engine/\n.fireforge/\n*.bak\n${Object.keys(ignored).includes('src') ? 'src\n' : ''}`,
  });
  await writeTree(fixture.root, ignored);
  return {
    root: fixture.root,
    patches: fixture.patches,
    migrate: () =>
      runCli(['migrate', '--to-source', '--json'], {
        cwd: fixture.root,
        env: { FIREFORGE_HOME: home.root },
      }),
  };
}

describe('migrate --to-source over files git does not hold', () => {
  it('refuses an existing source root that is not an empty directory, and keeps it', async () => {
    const { root, patches, migrate } = await project({ src: 'mine\n' });
    const result = await migrate();
    expect(result.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(result.stderr).toContain('migrate-destination-occupied');
    expect(await readFile(join(root, 'src'), 'utf8')).toBe('mine\n');
    expect(await exists(patches)).toBe(true);
    expect(await readFile(join(root, 'fireforge.json'), 'utf8')).not.toContain('"mode"');
  }, 60_000);

  it('refuses a patches directory that holds more than the queue, and keeps it', async () => {
    const { root, patches, migrate } = await project({ 'patches/work.patch.bak': 'mine\n' });
    const result = await migrate();
    expect(result.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(result.stderr).toContain('work.patch.bak');
    expect(await readFile(join(patches, 'work.patch.bak'), 'utf8')).toBe('mine\n');
    expect(await exists(join(root, 'src'))).toBe(false);
  }, 60_000);
});

describe('migrate --to-source with configured waivers', () => {
  it('keeps them beside the waivers the manifest carried', async () => {
    const configured = { group: 'other', rule: 'jsdoc', reason: 'reviewed' };
    const { root, migrate } = await project({}, [configured]);
    const done = await migrate();
    expect(done.stderr).toBe('');
    expect(done.exitCode).toBe(ExitCode.SUCCESS);
    const config = JSON.parse(await readFile(join(root, 'fireforge.json'), 'utf8')) as {
      patchLint: { waivers: unknown[] };
    };
    expect(config.patchLint.waivers).toEqual([
      configured,
      expect.objectContaining({ group: 'ui-title', rule: 'jsdoc' }),
    ]);
  }, 60_000);
});
