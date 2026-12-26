// SPDX-License-Identifier: EUPL-1.2
/**
 * The commands that cross or move the storage, through the CLI: `rebase` in
 * each mode onto a second seeded pin, and `setup` in each mode.
 */
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { pinKey } from '../engine/pin.js';
import { ExitCode } from '../kernel/errors.js';
import { type HostPaths, hostPaths } from '../project/project.js';
import { cliJson as json, type CliResult, runCli } from '../testing/cli.js';
import { TEST_PIN } from '../testing/config.js';
import {
  makeSourceProject,
  seedPristine,
  storePristine,
  useMachSandbox,
} from '../testing/engine.js';
import { commitAll, git, initRepo } from '../testing/git.js';
import { createPatchProject } from '../testing/patch-project.js';
import { leaveHalfDone } from '../testing/source.js';
import { useTempDir, writeTree } from '../testing/temp.js';

const dir = useTempDir();
useMachSandbox();

const MULTI = 'browser/base/content/multi.js';
const LINES = 'one\ntwo\nthree\nfour\nfive\n';
const NEXT_PIN = { version: '140.10.0esr', product: 'firefox-esr' } as const;

const host = (): HostPaths => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });

const cli = (project: { root: string }, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: host().root } });

const config = async (root: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(join(root, 'fireforge.json'), 'utf8')) as Record<string, unknown>;

describe('fireforge rebase', () => {
  it('merges a source-mode project onto the new pin and writes the pin', async () => {
    await seedPristine(host(), { [MULTI]: LINES });
    const next = await seedPristine(host(), { [MULTI]: LINES.replace('one', 'ONE') }, NEXT_PIN);
    const project = await makeSourceProject(dir(), {
      files: { 'src/browser/base/content/panel.mjs': 'export {};\n' },
    });
    expect((await cli(project, 'override', MULTI)).exitCode).toBe(ExitCode.SUCCESS);
    await writeTree(project.root, { [`src/${MULTI}`]: LINES.replace('five', 'FIVE') });
    await commitAll(project.root, 'own multi.js');

    expect((await cli(project, 'rebase', '--continue')).exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    const same = await cli(project, 'rebase', '--to', TEST_PIN.version);
    expect(same.exitCode).toBe(ExitCode.INVALID_ARGUMENT);

    const rebased = await cli(project, 'rebase', '--to', NEXT_PIN.version, '--json');
    expect(rebased.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(rebased)).toMatchObject({
      status: 'complete',
      pin: NEXT_PIN,
      conflicts: [],
      entries: expect.arrayContaining([{ subject: MULTI, outcome: 'merged' }]) as unknown,
    });
    expect(await config(project.root)).toMatchObject({
      firefox: NEXT_PIN,
      source: { pristineCommit: next },
    });
    expect(await readFile(join(project.root, 'src', MULTI), 'utf8')).toBe(
      'ONE\ntwo\nthree\nfour\nFIVE\n'
    );
    expect((await cli(project, 'status', '--check')).exitCode).toBe(ExitCode.SUCCESS);
  });

  it('names each conflict once, with why, and says what to do about one without markers', async () => {
    const panel = 'browser/base/content/panel.mjs';
    await seedPristine(host(), { [MULTI]: LINES });
    const upstream = { [MULTI]: LINES.replace('one', 'ONE'), [panel]: 'export const a = 1;\n' };
    await seedPristine(host(), upstream, NEXT_PIN);
    const project = await makeSourceProject(dir(), {
      files: { [`src/${panel}`]: 'export {};\n' },
    });
    expect((await cli(project, 'override', MULTI)).exitCode).toBe(ExitCode.SUCCESS);
    await writeTree(project.root, { [`src/${MULTI}`]: LINES.replace('one', 'eins') });
    await commitAll(project.root, 'own both');
    const rebased = await cli(project, 'rebase', '--to', NEXT_PIN.version);
    expect(rebased.exitCode).toBe(ExitCode.RESOLUTION_ERROR);
    expect(rebased.stdout.split('\n').filter((line) => line.startsWith('conflict'))).toEqual([
      `conflict (content)  ${MULTI}`,
      `conflict (upstream-collision)  ${panel}`,
    ]);
    expect(rebased.stderr).toContain('any other conflict keeps your version');
  });

  it('moves from candidate to candidate and on to the release', async () => {
    const digest = '0'.repeat(64);
    const build1 = { ...TEST_PIN, candidate: 'build1' };
    const build2 = { ...TEST_PIN, candidate: 'build2' };
    const first = await seedPristine(host(), { [MULTI]: LINES }, build1);
    const second = await seedPristine(host(), { [MULTI]: LINES.replace('one', 'ONE') }, build2);
    await storePristine(host(), TEST_PIN, join(host().pristine, pinKey(build2)), second);
    const project = await makeSourceProject(dir(), {
      config: {
        firefox: build1,
        source: { root: 'src', metadataRoot: 'upstream', pristineCommit: first },
      },
    });
    expect((await cli(project, 'override', MULTI)).exitCode).toBe(ExitCode.SUCCESS);
    await writeTree(project.root, { [`src/${MULTI}`]: LINES.replace('five', 'FIVE') });
    await commitAll(project.root, 'own multi.js');
    const rebase = (...args: string[]): Promise<CliResult> =>
      cli(project, 'rebase', '--to', TEST_PIN.version, ...args);

    expect((await rebase('--candidate', 'build1')).exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    const next = await rebase('--candidate', 'build2', '--sha256', digest);
    expect(next.stderr).toBe('');
    expect(next.exitCode).toBe(ExitCode.SUCCESS);
    expect(await config(project.root)).toMatchObject({
      firefox: { ...build2, sha256: digest },
      source: { pristineCommit: second },
    });
    expect(await readFile(join(project.root, 'src', MULTI), 'utf8')).toBe(
      'ONE\ntwo\nthree\nfour\nFIVE\n'
    );
    await commitAll(project.root, 'build2');

    // The release is the same source: the pin moves alone, and keeps the digest it was checked by.
    const released = await rebase();
    expect(released.exitCode).toBe(ExitCode.SUCCESS);
    expect((await config(project.root))['firefox']).toEqual({ ...TEST_PIN, sha256: digest });
    expect(await git(project.root, ['diff', '--name-only'])).toBe('fireforge.json\n');
    await commitAll(project.root, 'release');

    // The same version again, with nothing that names another archive, would only lose the digest.
    for (const args of [[], ['--sha256', digest], ['--product', TEST_PIN.product]]) {
      expect((await rebase(...args)).exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    }
    expect((await cli(project, 'status', '--check')).exitCode).toBe(ExitCode.SUCCESS);
  });

  it('undoes a rebase that was killed after it had written the pin, instead of calling it done', async () => {
    await seedPristine(host(), { [MULTI]: LINES });
    const next = await seedPristine(host(), { [MULTI]: LINES.replace('one', 'ONE') }, NEXT_PIN);
    const project = await makeSourceProject(dir());
    const before = await config(project.root);
    const source = { ...(before['source'] as object), pristineCommit: next };
    await leaveHalfDone(project, {
      'fireforge.json': JSON.stringify({ ...before, firefox: NEXT_PIN, source }),
    });
    const rebase = (): Promise<CliResult> => cli(project, 'rebase', '--to', NEXT_PIN.version);
    const undone = await rebase();
    expect(undone.exitCode).toBe(ExitCode.CONFIG_ERROR);
    expect(undone.stderr).toContain('Run the command again.');
    expect(await config(project.root)).toEqual(before);
    expect((await rebase()).exitCode).toBe(ExitCode.SUCCESS);
    expect(await config(project.root)).toMatchObject({ firefox: NEXT_PIN, source });
  });

  it('refuses patch-mode projects and points to source mode', async () => {
    const fixture = await createPatchProject(join(dir(), 'project'));
    const refused = await cli(fixture, 'rebase', '--to', NEXT_PIN.version);
    expect(refused.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(refused.stderr).toContain('source-mode-required');
  });
});

describe('fireforge setup', () => {
  const answers = ['--name', 'My Browser', '--vendor', 'Acme', '--firefox-version'];

  it('can be run again after it was cut short', async () => {
    const project = { root: dir() };
    const setup = (): Promise<CliResult> =>
      cli(project, 'setup', ...answers, '140.9.0esr', '--mode', 'patches', '--json');
    // A file where the directory of the templates belongs stops it halfway.
    await writeTree(dir(), { configs: 'in the way\n' });
    expect((await setup()).exitCode).not.toBe(ExitCode.SUCCESS);
    await rm(join(dir(), 'configs'));
    const again = await setup();
    expect(again.stderr).toBe('');
    expect(json(again)).toMatchObject({
      files: expect.arrayContaining(['fireforge.json', 'configs/common.mozconfig']) as unknown,
    });
    expect((await config(dir()))['name']).toBe('My Browser');
  });

  it('creates a patch-mode project from options alone, and refuses to guess or overwrite', async () => {
    const project = { root: dir() };
    const invalid = await cli(project, 'setup', ...answers, 'nonsense');
    expect(invalid.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(invalid.stderr).toContain('firefox.version');
    const missing = await cli(project, 'setup', '--name', 'My Browser');
    expect(missing.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(missing.stderr).toContain('--vendor is required');

    const created = await cli(
      project,
      'setup',
      ...answers,
      '140.9.0esr',
      '--mode',
      'patches',
      '--json'
    );
    expect(created.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(created)).toMatchObject({
      mode: 'patches',
      appId: 'org.mybrowser.browser',
      binaryName: 'mybrowser',
      product: 'firefox-esr',
      license: 'EUPL-1.2',
      files: expect.arrayContaining([
        'fireforge.json',
        'configs/common.mozconfig',
        'LICENSE',
      ]) as unknown,
    });
    expect(await config(dir())).toEqual({
      name: 'My Browser',
      vendor: 'Acme',
      appId: 'org.mybrowser.browser',
      binaryName: 'mybrowser',
      license: 'EUPL-1.2',
      firefox: { version: '140.9.0esr', product: 'firefox-esr' },
    });
    expect(await readFile(join(dir(), '.gitignore'), 'utf8')).toBe(
      'node_modules/\nengine/\n.fireforge/\n'
    );
    expect((await cli(project, 'config', 'get', 'firefox.version')).stdout).toBe('140.9.0esr\n');
    // What setup writes without --license is the license an absent key means.
    expect(json(await cli(project, 'config', 'get', 'license', '--json'))).toMatchObject({
      value: 'EUPL-1.2',
      default: 'EUPL-1.2',
    });

    // The mode is not a key to set: the refusal names the command that changes it.
    const mode = await cli(project, 'config', 'set', 'mode', 'source');
    expect(mode.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(mode.stderr).toMatch(/^error\[config-mode-switch\]: "mode" cannot be set to "source"/);
    expect(mode.stderr).toMatch(/^hint: Create a source-mode project/m);
    expect(await config(dir())).not.toHaveProperty('mode');

    // An existing project is never replaced, whatever the flags.
    const again = await cli(project, 'setup', ...answers, '140.9.0esr');
    expect(again.exitCode).toBe(ExitCode.CONFIG_ERROR);
    expect(again.stderr).toContain('fireforge config set');
    expect((await cli(project, 'setup', ...answers, '140.9.0esr', '--force')).exitCode).toBe(
      ExitCode.INVALID_ARGUMENT
    );
    expect((await cli(project, 'config', 'get', 'firefox.version')).stdout).toBe('140.9.0esr\n');
  });

  it('creates a source-mode project pinned to the pristine commit of its Firefox', async () => {
    const commit = await seedPristine(host());
    const project = { root: join(dir(), 'project') };
    await initRepo(project.root, { 'README.md': 'mine\n', '.gitignore': 'node_modules\n' });
    const created = await cli(project, 'setup', ...answers, TEST_PIN.version, '--license', '0BSD');
    expect(created.exitCode).toBe(ExitCode.SUCCESS);
    // It has downloaded the Firefox it pins.
    expect(created.stdout).toContain('Next: fireforge bootstrap, ');
    expect(await readFile(join(project.root, '.gitignore'), 'utf8')).toBe(
      'node_modules\n.fireforge/\n'
    );
    expect(await config(project.root)).toMatchObject({
      mode: 'source',
      source: { root: 'src', metadataRoot: '.fireforge-sources', pristineCommit: commit },
    });
    expect(await readFile(join(project.root, 'LICENSE'), 'utf8')).toContain('Acme');
    expect(await readFile(join(project.root, 'src/.gitattributes'), 'utf8')).toContain(
      'merge=fireforge'
    );
    expect((await cli(project, 'status', '--check')).stdout).toBe(
      '0 owned path(s) in 0 group(s)\nNothing is unaccounted for.\n'
    );
  });
});
