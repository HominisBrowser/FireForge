// SPDX-License-Identifier: EUPL-1.2
import { mkdir, readdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { exists } from '../kernel/fs.js';
import { useMachSandbox } from '../testing/engine.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { appPathArguments, repairStaleInstallLink, TEMP_ENV, withRunTempDir } from './xpcshell.js';

const dir = useTempDir();
useMachSandbox();
const TEST = 'browser/modules/test/unit/test_x.js';

/** An engine whose object directory says the build's appname, with the given layouts. */
async function engine(options: {
  appname?: string;
  manifest?: string;
  layouts?: ('bin' | 'bundle')[];
}): Promise<{ engineDir: string; objDir: string }> {
  const engineDir = join(dir(), 'engine');
  const objDir = join(engineDir, 'obj-fireforge');
  await writeTree(engineDir, {
    'browser/modules/test/unit/xpcshell.toml':
      options.manifest ?? '[DEFAULT]\nfirefox-appdir = "browser"\n\n["test_x.js"]\n',
    [TEST]: '',
    ...(options.appname === undefined
      ? {}
      : { 'obj-fireforge/mozinfo.json': JSON.stringify({ appname: options.appname }) }),
  });
  for (const layout of options.layouts ?? []) {
    await mkdir(
      layout === 'bin'
        ? join(objDir, 'dist/bin/browser')
        : join(objDir, 'dist/Fork.app/Contents/Resources/browser'),
      { recursive: true }
    );
  }
  return { engineDir, objDir };
}

describe('appPathArguments', () => {
  it('passes --app-path when a rebranded build meets a firefox-appdir manifest', async () => {
    const { engineDir, objDir } = await engine({ appname: 'fork', layouts: ['bin'] });
    expect(await appPathArguments(engineDir, objDir, [TEST], [])).toEqual([
      `--app-path=${join(objDir, 'dist/bin/browser')}`,
    ]);
  });

  it('reads the manifest that lists the test, whatever its name and whatever lies beside it', async () => {
    const { engineDir, objDir } = await engine({
      appname: 'fork',
      manifest: '["test_other.js"]\n',
      layouts: ['bin'],
    });
    await writeTree(engineDir, {
      'browser/modules/test/unit/xpcshell-remote.toml':
        '[DEFAULT]\nfirefox-appdir = "browser"\n\n["test_x.js"]\n',
    });
    expect(await appPathArguments(engineDir, objDir, [TEST], [])).toEqual([
      `--app-path=${join(objDir, 'dist/bin/browser')}`,
    ]);
  });

  it('prefers the layout of the platform when both exist', async () => {
    const { engineDir, objDir } = await engine({ appname: 'fork', layouts: ['bin', 'bundle'] });
    const expected =
      process.platform === 'darwin'
        ? 'dist/Fork.app/Contents/Resources/browser'
        : 'dist/bin/browser';
    expect(await appPathArguments(engineDir, objDir, [TEST], [])).toEqual([
      `--app-path=${join(objDir, expected)}`,
    ]);
  });

  it.each([
    ['a Firefox build', { appname: 'firefox', layouts: ['bin' as const] }],
    ['no mozinfo.json', { layouts: ['bin' as const] }],
    [
      'a manifest using the build key',
      {
        appname: 'fork',
        manifest: '[DEFAULT]\nfork-appdir = "browser"\nfirefox-appdir = "browser"\n["test_x.js"]\n',
        layouts: ['bin' as const],
      },
    ],
    ['no appdir key', { appname: 'fork', manifest: '["test_x.js"]\n', layouts: ['bin' as const] }],
    [
      'an appdir only inside a test section',
      {
        appname: 'fork',
        manifest: '["test_x.js"]\nfirefox-appdir = "browser"\n',
        layouts: ['bin' as const],
      },
    ],
    ['an appdir the build lacks', { appname: 'fork', layouts: [] }],
  ])('passes nothing for %s', async (_name, options) => {
    const { engineDir, objDir } = await engine(options);
    expect(await appPathArguments(engineDir, objDir, [TEST], [])).toEqual([]);
  });

  it('reads an unquoted value, and steps aside for a caller-given --app-path', async () => {
    const { engineDir, objDir } = await engine({
      appname: 'fork',
      manifest: '# comment\nfirefox-appdir = browser # trailing\n["test_x.js"]\n',
      layouts: ['bin'],
    });
    expect(await appPathArguments(engineDir, objDir, [TEST], [])).toHaveLength(1);
    expect(await appPathArguments(engineDir, objDir, [TEST], ['--app-path=/elsewhere'])).toEqual(
      []
    );
  });
});

describe('withRunTempDir', () => {
  it('gives each invocation a temporary directory of its own under every name the harness reads, and removes it', async () => {
    let seen = '';
    await withRunTempDir({ KEPT: 'yes' }, async (env) => {
      seen = env['TMPDIR'] ?? '';
      expect(TEMP_ENV.map((name) => env[name])).toEqual([seen, seen, seen]);
      expect(env['KEPT']).toBe('yes');
      expect(seen.startsWith(tmpdir())).toBe(true);
      expect(await exists(seen)).toBe(true);
    });
    expect(await exists(seen)).toBe(false);
  });

  it('gives invocations that overlap different directories', async () => {
    const seen: string[] = [];
    let release = (): void => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runs = [0, 1].map(() =>
      withRunTempDir({}, async (env) => {
        seen.push(env['TMPDIR'] ?? '');
        await hold;
      })
    );
    await waitUntil(() => seen.length === 2, 'both invocations to be at work');
    expect(new Set(seen).size).toBe(2);
    release();
    await Promise.all(runs);
  });

  it.each(TEMP_ENV)(
    'uses the directory the caller set in %s as it is, and leaves it',
    async (name) => {
      const kept = join(dir(), 'kept');
      await mkdir(kept);
      await withRunTempDir({ [name]: kept }, (env) => {
        expect(env).toEqual({ [name]: kept });
        return Promise.resolve();
      });
      expect(await exists(kept)).toBe(true);
    }
  );
});

describe('repairStaleInstallLink', () => {
  it('removes only a symlink inside the object directory _tests that the error names', async () => {
    const objDir = join(dir(), 'obj');
    const link = join(objDir, '_tests/xpcshell/browser/modules/test/unit/head.js');
    await mkdir(join(link, '..'), { recursive: true });
    await symlink('/nowhere', link);
    const outside = join(dir(), 'outside-link');
    await symlink('/nowhere', outside);
    const error = (path: string): string =>
      `FileExistsError: [Errno 17] File exists: '/src/head.js' -> '${path}'`;
    expect(await repairStaleInstallLink(objDir, 'no such error')).toBe(false);
    expect(await repairStaleInstallLink(objDir, error(outside))).toBe(false);
    // A relative path names no place in _tests: it would be looked up in the working directory.
    const before = process.cwd();
    process.chdir(dir());
    try {
      expect(await repairStaleInstallLink(objDir, error('outside-link'))).toBe(false);
    } finally {
      process.chdir(before);
    }
    expect(await repairStaleInstallLink(objDir, error(link))).toBe(true);
    expect(await readdir(join(link, '..'))).toEqual([]);
    expect(await exists(outside)).toBe(true);
  });
});
