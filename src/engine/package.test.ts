// SPDX-License-Identifier: EUPL-1.2
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cliVersion } from '../cli/version.js';
import { ExitCode } from '../kernel/errors.js';
import { hash } from '../kernel/hash.js';
import { acquireLock } from '../kernel/lock.js';
import { loadProject } from '../project/project.js';
import { TEST_PIN } from '../testing/config.js';
import { makeEngineProject, makeProjectEngine, useMachSandbox } from '../testing/engine.js';
import { readMachLog } from '../testing/firefox.js';
import { git, initRepo } from '../testing/git.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { build } from './build.js';
import {
  composeReleaseMozconfig,
  matchReleaseOutput,
  type MaterializedLink,
  packageBrowser,
  settleLinks,
} from './package.js';
import type { Workspace } from './workspace.js';

const dir = useTempDir();
const logged = useMachSandbox();
const OVERLAY = 'ac_add_options --disable-tests\n';

/** A patch-mode project over a synthetic engine, with the given `build` section. */
async function workspaceWith(
  buildSection?: unknown,
  firefox: Record<string, unknown> = {}
): Promise<Workspace> {
  const project = await makeEngineProject(dir(), {
    config: {
      firefox: { ...TEST_PIN, ...firefox },
      ...(buildSection === undefined ? {} : { build: buildSection }),
    },
    files: { 'configs/release.mozconfig': OVERLAY },
  });
  return makeProjectEngine(project, { '.mach-state/record-env': 'RELEASE_KEYS\n' });
}

describe('the release recipe', () => {
  it('puts the overlay after the generated options and the object directory last', () => {
    expect(composeReleaseMozconfig('generated\n\n', 'overlay\n', '/ws/obj')).toBe(
      'generated\n\n# Release overlay\noverlay\n\nmk_add_options MOZ_OBJDIR="/ws/obj"\n'
    );
  });

  it('matches a declared output exactly, or by a * in its last segment', async () => {
    const objDir = join(dir(), 'obj');
    await writeTree(objDir, {
      'dist/a.dmg': '',
      'dist/b.dmg': '',
      'dist/notes.txt': '',
      'dist/host/bin/mar': '',
      'config.status': '',
    });
    expect(await matchReleaseOutput(objDir, 'dist/*.dmg')).toEqual(['dist/a.dmg', 'dist/b.dmg']);
    expect(await matchReleaseOutput(objDir, 'dist/host/bin/mar')).toEqual(['dist/host/bin/mar']);
    expect(await matchReleaseOutput(objDir, 'config.*')).toEqual(['config.status']);
    expect(await matchReleaseOutput(objDir, 'dist/*.zip')).toEqual([]);
    expect(await matchReleaseOutput(objDir, 'absent/*.zip')).toEqual([]);
  });
});

describe('packageBrowser', () => {
  it('packages the development build and refuses a missing one', async () => {
    const workspace = await workspaceWith();
    await expect(packageBrowser(workspace)).rejects.toMatchObject({ code: 'build-missing' });
    await build(workspace, {});
    const result = await packageBrowser(workspace);
    expect(result).toEqual({
      objDir: workspace.objDir,
      outputs: [join(workspace.objDir, 'dist', 'testbrowser.package')],
    });
  });

  it('refuses a release the project or the host has not set up', async () => {
    await expect(packageBrowser(await workspaceWith(), { release: true })).rejects.toMatchObject({
      code: 'release-not-configured',
      exitCode: ExitCode.CONFIG_ERROR,
    });
    await expect(
      packageBrowser(await workspaceWith({ release: { overlay: 'configs/absent.mozconfig' } }), {
        release: true,
      })
    ).rejects.toMatchObject({ code: 'release-overlay-missing' });
    const secret = await workspaceWith({
      release: {
        overlay: 'configs/release.mozconfig',
        secrets: { variable: 'RELEASE_KEYS', files: ['api.key'] },
      },
    });
    await expect(packageBrowser(secret, { release: true })).rejects.toMatchObject({
      code: 'release-secrets-missing',
    });
    const secrets = join(dir(), 'secrets');
    await mkdir(secret.project.host.root, { recursive: true });
    await writeFile(
      join(secret.project.host.root, 'host.json'),
      JSON.stringify({ releaseSecrets: secrets })
    );
    await expect(packageBrowser(secret, { release: true })).rejects.toThrow(/api\.key is not in/);
    expect(await readMachLog(secret.engineDir)).toEqual([]);
  });

  it('builds a release from clean in its own object directory and collects the outputs', async () => {
    const workspace = await workspaceWith({
      jobs: 3,
      release: {
        overlay: 'configs/release.mozconfig',
        secrets: { variable: 'RELEASE_KEYS', files: ['api.key'] },
        outputs: ['dist/*.package', 'config.status'],
      },
    });
    const secrets = join(dir(), 'secrets');
    await writeTree(secrets, { 'api.key': 'secret-value\n' });
    await writeTree(workspace.project.host.root, {
      'host.json': JSON.stringify({ releaseSecrets: secrets }),
    });
    await writeTree(workspace.releaseObjDir, { 'dist/stale.package': 'left over\n' });
    const outputDir = join(dir(), 'out');

    const result = await packageBrowser(workspace, { release: true, outputDir });

    expect(result).toEqual({
      objDir: workspace.releaseObjDir,
      outputDir,
      outputs: [join(outputDir, 'dist/testbrowser.package'), join(outputDir, 'config.status')],
      materialized: [],
    });
    const mozconfig = join(workspace.stateDir, 'release', 'mozconfig');
    const composed = await readFile(mozconfig, 'utf8');
    expect(composed).toContain('--enable-application=browser');
    expect(
      composed.endsWith(`${OVERLAY}\nmk_add_options MOZ_OBJDIR="${workspace.releaseObjDir}"\n`)
    ).toBe(true);
    const calls = await readMachLog(workspace.engineDir);
    expect(calls.map((call) => call.args)).toEqual([['build', '-j3'], ['package']]);
    expect(calls[0]?.env).toMatchObject({ MOZCONFIG: mozconfig, RELEASE_KEYS: secrets });
    expect(calls[0]?.env['MOZ_BUILD_DATE']).toMatch(/^\d{14}$/);
    expect(calls[1]?.env['MOZ_BUILD_DATE']).toBe(calls[0]?.env['MOZ_BUILD_DATE']);
    // The development object directory is untouched.
    await expect(readFile(join(workspace.objDir, 'mozinfo.json'))).rejects.toThrow(/ENOENT/);

    const record = await readFile(join(outputDir, 'release.json'), 'utf8');
    expect(record).not.toContain('secret-value');
    // The project is no git repository, so no commit is named.
    expect(JSON.parse(record)).toEqual({
      fireforge: await cliVersion(),
      pin: { product: 'firefox-esr', version: '140.9.0esr' },
      overlay: { path: 'configs/release.mozconfig', sha256: hash(OVERLAY) },
      buildDate: calls[0]?.env['MOZ_BUILD_DATE'],
      secrets: ['api.key'],
      outputs: ['dist/testbrowser.package', 'config.status'],
      materialized: [],
    });
  });

  it('names the commit it was built from, and warns when the checkout is not clean', async () => {
    const release = { overlay: 'configs/release.mozconfig', outputs: ['config.status'] };
    const built = await workspaceWith({ release });
    const { root } = built.project;
    await writeTree(root, { '.gitignore': 'engine/\n.fireforge/\n', 'notes.txt': 'one\n' });
    const commit = await initRepo(root);
    // Loaded again, now that it is a repository.
    const project = await loadProject(root, { FIREFORGE_HOME: join(dir(), 'home') });
    const outputDir = join(dir(), 'out');
    const recorded = async (): Promise<unknown> => {
      await packageBrowser({ ...built, project }, { release: true, outputDir });
      return JSON.parse(await readFile(join(outputDir, 'release.json'), 'utf8'));
    };
    expect(await recorded()).toMatchObject({ commit, clean: true });
    expect(logged()).not.toContain('not clean');
    await writeTree(root, { 'notes.txt': 'two\n' });
    expect(await recorded()).toMatchObject({ commit, clean: false });
    expect(logged()).toContain('1 path(s) differ from commit');
    expect(logged()).toContain('notes.txt');
    await git(root, ['update-index', '--assume-unchanged', 'notes.txt']);
    expect(await git(root, ['status', '--porcelain'])).toBe('');
    expect(await recorded()).toMatchObject({ commit, clean: false });
  });

  it('does not compile a release beside an entry that holds the host quiet', async () => {
    const workspace = await workspaceWith({
      release: { overlay: 'configs/release.mozconfig', outputs: ['config.status'] },
    });
    const outputDir = join(dir(), 'out');
    const quiet = await acquireLock(join(workspace.project.host.locks, 'quiet'), {
      info: { command: 'gate', entry: 'lane:tiles' },
    });
    try {
      await expect(
        packageBrowser(workspace, { release: true, outputDir, waitMs: 0 })
      ).rejects.toMatchObject({ code: 'lock-timeout', exitCode: ExitCode.LOCK_TIMEOUT });
      expect(await readMachLog(workspace.engineDir)).toEqual([]);
    } finally {
      await quiet.release();
    }
    await packageBrowser(workspace, { release: true, outputDir, waitMs: 0 });
    expect((await readMachLog(workspace.engineDir)).map((call) => call.args[0])).toEqual([
      'build',
      'package',
    ]);
  });

  it('fails a release whose declared output the build did not produce', async () => {
    const workspace = await workspaceWith({
      release: { overlay: 'configs/release.mozconfig', outputs: ['dist/*.dmg'] },
    });
    await expect(
      packageBrowser(workspace, { release: true, outputDir: join(dir(), 'out') })
    ).rejects.toMatchObject({ code: 'release-output-missing', exitCode: ExitCode.BUILD_ERROR });
  });

  it('touches nothing in the output directory when a later declared output is missing', async () => {
    const workspace = await workspaceWith({
      release: {
        overlay: 'configs/release.mozconfig',
        outputs: ['dist/*.package', 'dist/absent.dmg'],
      },
    });
    const outputDir = join(dir(), 'out');
    await writeTree(outputDir, {
      'release.json': '{"old":true}\n',
      'dist/testbrowser.package': 'old package\n',
    });
    await expect(packageBrowser(workspace, { release: true, outputDir })).rejects.toMatchObject({
      code: 'release-output-missing',
    });
    expect(await readFile(join(outputDir, 'release.json'), 'utf8')).toBe('{"old":true}\n');
    expect(await readFile(join(outputDir, 'dist/testbrowser.package'), 'utf8')).toBe(
      'old package\n'
    );
    expect((await readdir(dir())).filter((name) => name.includes('fireforge-tmp'))).toEqual([]);
  });

  it('puts the previous outputs and release.json back when they cannot all be replaced', async () => {
    const workspace = await workspaceWith({
      release: {
        overlay: 'configs/release.mozconfig',
        outputs: ['config.status', 'dist/*.package'],
      },
    });
    const outputDir = join(dir(), 'out');
    // A file where the second output needs a directory: its placement fails after the first one's.
    await writeTree(outputDir, {
      'release.json': '{"old":true}\n',
      'config.status': 'old status\n',
      dist: 'not a directory\n',
    });
    await expect(packageBrowser(workspace, { release: true, outputDir })).rejects.toThrow();
    expect(await readFile(join(outputDir, 'release.json'), 'utf8')).toBe('{"old":true}\n');
    expect(await readFile(join(outputDir, 'config.status'), 'utf8')).toBe('old status\n');
    expect(await readFile(join(outputDir, 'dist'), 'utf8')).toBe('not a directory\n');
    expect((await readdir(outputDir)).sort()).toEqual(['config.status', 'dist', 'release.json']);
    expect((await readdir(dir())).filter((name) => name.includes('fireforge-tmp'))).toEqual([]);
  });

  it('refuses an output directory that overlaps the object directory before building', async () => {
    const workspace = await workspaceWith({
      release: { overlay: 'configs/release.mozconfig', outputs: ['config.status'] },
    });
    await writeTree(workspace.releaseObjDir, { 'config.status': 'built\n' });
    const alias = join(dir(), 'alias');
    await symlink(workspace.releaseObjDir, alias);
    for (const outputDir of [
      workspace.releaseObjDir,
      join(workspace.releaseObjDir, 'dist'),
      join(workspace.releaseObjDir, '..'),
      // A directory that does not exist yet, below another name of the build.
      join(alias, 'new', 'output'),
    ]) {
      await expect(packageBrowser(workspace, { release: true, outputDir })).rejects.toMatchObject({
        code: 'release-output-overlaps-build',
        exitCode: ExitCode.INVALID_ARGUMENT,
      });
    }
    expect(await readFile(join(workspace.releaseObjDir, 'config.status'), 'utf8')).toBe('built\n');
    expect(await readMachLog(workspace.engineDir)).toEqual([]);
  });

  it('records the pin of a release candidate in release.json', async () => {
    const workspace = await workspaceWith(
      { release: { overlay: 'configs/release.mozconfig', outputs: ['config.status'] } },
      { candidate: 'build2' }
    );
    const outputDir = join(dir(), 'out');
    await packageBrowser(workspace, { release: true, outputDir });
    expect(JSON.parse(await readFile(join(outputDir, 'release.json'), 'utf8'))).toMatchObject({
      pin: { product: 'firefox-esr', version: '140.9.0esr', candidate: 'build2' },
    });
  });
});

describe('links among release outputs', () => {
  /** An object directory, a host toolchain beside it, and a staged copy of `dist`. */
  async function staged(): Promise<{ objDir: string; toolchain: string; copy: string }> {
    const objDir = join(dir(), 'obj');
    const toolchain = join(dir(), 'toolchain');
    await writeTree(toolchain, {
      'libonnx.dylib': 'library bytes\n',
      'Helper.framework/Versions/A/Helper': 'framework bytes\n',
    });
    await chmod(join(toolchain, 'libonnx.dylib'), 0o755);
    await symlink('A', join(toolchain, 'Helper.framework/Versions/Current'));
    await symlink('../outside.txt', join(toolchain, 'Helper.framework/escape'));
    await writeTree(dir(), { 'toolchain/outside.txt': 'beside the framework\n' });
    await writeTree(objDir, {
      'dist/bin/real': 'a real file\n',
      'elsewhere/built.txt': 'built outside dist\n',
    });
    await symlink(join(toolchain, 'libonnx.dylib'), join(objDir, 'dist/bin/libonnx.dylib'));
    await symlink('real', join(objDir, 'dist/bin/alias'));
    await symlink('../../elsewhere/built.txt', join(objDir, 'dist/bin/leaving'));
    await symlink(join(toolchain, 'Helper.framework'), join(objDir, 'dist/Helper.framework'));
    const copy = join(dir(), 'staging', 'dist');
    await mkdir(join(dir(), 'staging'));
    // The staged copy holds the links as they are, the way a clone of the tree does.
    await mkdir(join(copy, 'bin'), { recursive: true });
    await writeFile(join(copy, 'bin/real'), 'a real file\n');
    for (const name of ['bin/libonnx.dylib', 'bin/alias', 'bin/leaving', 'Helper.framework']) {
      await symlink(await readlink(join(objDir, 'dist', name)), join(copy, name));
    }
    return { objDir, toolchain, copy };
  }

  const settle = async (objDir: string, copy: string): Promise<MaterializedLink[]> => {
    const materialized: MaterializedLink[] = [];
    const root = join(objDir, 'dist');
    await settleLinks(
      copy,
      root,
      {
        stagedAt: (target) => {
          const inside = relative(root, target);
          return inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)
            ? undefined
            : join(copy, inside);
        },
        path: 'dist',
      },
      materialized
    );
    return materialized;
  };

  it('replaces a link that leaves the outputs by its target and keeps one that stays', async () => {
    const { objDir, toolchain, copy } = await staged();
    const materialized = await settle(objDir, copy);
    expect(materialized).toEqual([
      {
        path: 'dist/Helper.framework',
        target: await realpath(join(toolchain, 'Helper.framework')),
      },
      {
        path: 'dist/Helper.framework/escape',
        target: await realpath(join(toolchain, 'outside.txt')),
      },
      { path: 'dist/bin/leaving', target: await realpath(join(objDir, 'elsewhere/built.txt')) },
      { path: 'dist/bin/libonnx.dylib', target: await realpath(join(toolchain, 'libonnx.dylib')) },
    ]);
    const library = await lstat(join(copy, 'bin/libonnx.dylib'));
    expect(library.isFile()).toBe(true);
    // Windows keeps no permission bits.
    if (process.platform !== 'win32') expect(library.mode & 0o777).toBe(0o755);
    expect(await readFile(join(copy, 'bin/libonnx.dylib'), 'utf8')).toBe('library bytes\n');
    expect(await readFile(join(copy, 'bin/leaving'), 'utf8')).toBe('built outside dist\n');
    // A relative link to something exported with it stays a link.
    expect(await readlink(join(copy, 'bin/alias'))).toBe('real');
    // A linked directory is copied whole; a link inside it that stays inside is kept.
    expect((await lstat(join(copy, 'Helper.framework'))).isDirectory()).toBe(true);
    expect(await readlink(join(copy, 'Helper.framework/Versions/Current'))).toBe('A');
    expect(await readFile(join(copy, 'Helper.framework/Versions/Current/Helper'), 'utf8')).toBe(
      'framework bytes\n'
    );
    expect(await readFile(join(copy, 'Helper.framework/escape'), 'utf8')).toBe(
      'beside the framework\n'
    );
  });

  it('replaces a link inside a copied directory that reaches its own directory by its old name', async () => {
    // The output "bundle" links to a directory named "pkg" outside what is exported.
    const external = join(dir(), 'external');
    await writeTree(external, { 'pkg/data': 'the data\n', 'pkg/other': 'other\n' });
    // Inside "pkg": one link by way of the directory's own name, one that needs no name.
    await symlink('../pkg/data', join(external, 'pkg/by-name'));
    await symlink('other', join(external, 'pkg/plain'));
    const objDir = join(dir(), 'obj');
    await writeTree(objDir, { 'dist/keep': '' });
    await symlink(join(external, 'pkg'), join(objDir, 'dist/bundle'));
    const copy = join(dir(), 'staging', 'dist');
    await mkdir(copy, { recursive: true });
    await writeFile(join(copy, 'keep'), '');
    await symlink(join(external, 'pkg'), join(copy, 'bundle'));

    const materialized = await settle(objDir, copy);

    // In the export the directory is "bundle": "../pkg/data" would name nothing there.
    expect((await lstat(join(copy, 'bundle/by-name'))).isFile()).toBe(true);
    expect(await readFile(join(copy, 'bundle/by-name'), 'utf8')).toBe('the data\n');
    expect(await readlink(join(copy, 'bundle/plain'))).toBe('other');
    expect(materialized).toEqual([
      { path: 'dist/bundle', target: await realpath(join(external, 'pkg')) },
      { path: 'dist/bundle/by-name', target: await realpath(join(external, 'pkg/data')) },
    ]);
  });

  it('refuses a link whose target does not exist', async () => {
    const { objDir, copy } = await staged();
    await symlink('/nonexistent/fireforge-test/lib.dylib', join(copy, 'bin/dangling'));
    await expect(settle(objDir, copy)).rejects.toMatchObject({
      code: 'release-output-dangling-link',
      exitCode: ExitCode.BUILD_ERROR,
      message: expect.stringContaining('dist/bin/dangling') as unknown,
    });
  });

  it('refuses links that lead to each other as a loop', async () => {
    const { objDir, copy } = await staged();
    for (const [from, to] of [
      ['one', 'two'],
      ['two', 'one'],
    ] as const) {
      await symlink(to, join(objDir, 'dist/bin', from));
      await symlink(to, join(copy, 'bin', from));
    }
    await expect(settle(objDir, copy)).rejects.toMatchObject({
      code: 'release-output-link-loop',
      exitCode: ExitCode.BUILD_ERROR,
    });
  });
});
