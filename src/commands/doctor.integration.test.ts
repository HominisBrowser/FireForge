// SPDX-License-Identifier: EUPL-1.2
/** `doctor` through the CLI: a healthy project in each mode, and broken ones with their fixes. */
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { engineLockPath } from '../engine/workspace.js';
import { scannerCache } from '../git/scan.js';
import { speedReader } from '../git/speed.js';
import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { acquireLock } from '../kernel/lock.js';
import { JOURNALS, LOCKS } from '../project/project.js';
import { gitPassesAncestorLabel } from '../source/merge.js';
import type { CliResult } from '../testing/cli.js';
import { TEST_PIN_KEY } from '../testing/config.js';
import { makeEngineProject, makeSourceProject, seedPristine } from '../testing/engine.js';
import { makeFurnaceFixture } from '../testing/furnace.js';
import { useGateHost } from '../testing/gate.js';
import { commitAll, git } from '../testing/git.js';
import { REPO_ROOT } from '../testing/script.js';
import { leaveHalfDone } from '../testing/source.js';
import { writeTree } from '../testing/temp.js';

const { dir, host, cli } = useGateHost();

const PASSES_ANCESTOR_LABEL = await gitPassesAncestorLabel(REPO_ROOT);

interface Check {
  id: string;
  status: string;
  detail: string;
  fix: string | null;
}

const checks = (result: CliResult): Record<string, Check> => {
  const document = JSON.parse(result.stdout) as { checks: Check[] };
  return Object.fromEntries(document.checks.map((check) => [check.id, check]));
};

describe('fireforge doctor', () => {
  it('finds a downloaded patch-mode project healthy, and names what a broken one needs', async () => {
    await seedPristine(host());
    const project = await makeEngineProject(dir());

    const before = await cli(project, 'doctor', '--json');
    expect(before.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(checks(before)).toMatchObject({
      config: { status: 'ok' },
      git: { status: 'ok' },
      pristine: { status: 'ok', detail: expect.stringContaining(TEST_PIN_KEY) as unknown },
      engine: { status: 'fail', fix: 'Run "fireforge download".' },
    });
    expect(checks(before)).not.toHaveProperty('storage');

    expect((await cli(project, 'download')).exitCode).toBe(ExitCode.SUCCESS);
    const healthy = await cli(project, 'doctor');
    expect(healthy.exitCode).toBe(ExitCode.SUCCESS);
    expect(healthy.stdout).toMatch(
      /^ok +Engine +engine\/ is a checkout of firefox-esr-140\.9\.0esr$/m
    );
    expect(healthy.stdout).toMatch(/^ok +Patch queue +Sound$/m);
    expect(healthy.stdout).toMatch(/\d+ ok, \d+ warning\(s\), 0 failed\.\n$/);

    // A run killed mid-transaction leaves its journal; doctor says so and undoes it on request.
    const journal = join(project.root, '.fireforge', 'engine.journal');
    await mkdir(join(project.root, '.fireforge'), { recursive: true });
    await writeFile(
      journal,
      `${JSON.stringify({ journal: 1, label: 'the patch queue import', pid: 999_999_99, startedAt: '2026-01-01T00:00:00.000Z' })}\n`
    );
    const interrupted = await cli(project, 'doctor', '--json');
    expect(interrupted.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(checks(interrupted)['journals']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('the patch queue import') as unknown,
      fix: expect.stringContaining('fireforge doctor --recover') as unknown,
    });
    const recovered = await cli(project, 'doctor', '--recover', '--json');
    expect(recovered.exitCode).toBe(ExitCode.SUCCESS);
    expect(checks(recovered)['journals']).toMatchObject({ detail: 'Undid 1 interrupted run(s)' });
    expect(await exists(journal)).toBe(false);

    // Recovery waits for the lock its owner would hold: a held engine lock, or no known lock, leaves the journal.
    const dead = `${JSON.stringify({ journal: 1, label: 'the patch queue import', pid: 999_999_99, startedAt: '2026-01-01T00:00:00.000Z' })}\n`;
    await writeFile(journal, dead);
    const held = await acquireLock(engineLockPath(project));
    try {
      const blocked = await cli(project, 'doctor', '--recover', '--json');
      expect(blocked.exitCode).toBe(ExitCode.GENERAL_ERROR);
      expect(checks(blocked)['journals']).toMatchObject({
        status: 'fail',
        detail: expect.stringContaining('is held by PID') as unknown,
      });
      expect(await exists(journal)).toBe(true);
    } finally {
      await held.release();
    }
    const unguarded = join(project.root, '.fireforge', 'unknown.journal');
    await writeFile(unguarded, dead);
    const partly = await cli(project, 'doctor', '--recover', '--json');
    expect(checks(partly)['journals']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('no known lock') as unknown,
    });
    expect(await exists(journal)).toBe(false);
    expect(await exists(unguarded)).toBe(true);
    await rm(unguarded);

    // A deployment's journal waits for those who read the engine, and for another deployment.
    const furnaceJournal = join(project.root, '.fireforge', 'furnace-deployment.journal');
    const furnaceLock = join(project.root, '.fireforge', 'furnace.lock');
    await writeFile(furnaceJournal, dead);
    const reader = await acquireLock(engineLockPath(project), { mode: 'shared' });
    try {
      const blockedByReader = await cli(project, 'doctor', '--recover', '--json');
      expect(checks(blockedByReader)['journals']).toMatchObject({
        status: 'fail',
        detail: expect.stringContaining(`${engineLockPath(project)} is held by PID`) as unknown,
      });
      expect(await exists(furnaceJournal)).toBe(true);
    } finally {
      await reader.release();
    }
    const heldFurnace = await acquireLock(furnaceLock);
    try {
      const blockedFurnace = await cli(project, 'doctor', '--recover', '--json');
      expect(blockedFurnace.exitCode).toBe(ExitCode.GENERAL_ERROR);
      expect(checks(blockedFurnace)['journals']).toMatchObject({
        status: 'fail',
        detail: expect.stringContaining('furnace.lock is held') as unknown,
      });
      expect(await exists(furnaceJournal)).toBe(true);
    } finally {
      await heldFurnace.release();
    }
    const recoveredFurnace = await cli(project, 'doctor', '--recover', '--json');
    expect(recoveredFurnace.exitCode).toBe(ExitCode.SUCCESS);
    expect(await exists(furnaceJournal)).toBe(false);

    // A journal that cannot be read does not keep the others from being undone; nothing but doctor undoes this one.
    const other = join(project.root, '.fireforge', JOURNALS.furnaceEdit);
    await writeFile(join(project.root, '.fireforge', 'a-broken.journal'), 'not a\njournal\n');
    await writeFile(other, dead);
    const rest = await cli(project, 'doctor', '--recover', '--json');
    expect(checks(rest)['journals']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('a-broken.journal is damaged at line 1') as unknown,
    });
    expect(await exists(other)).toBe(false);
    await rm(join(project.root, '.fireforge', 'a-broken.journal'));

    await git(join(project.root, 'engine'), ['commit', '--quiet', '--allow-empty', '-m', 'moved']);
    const moved = await cli(project, 'doctor', '--json');
    expect(checks(moved)['engine']).toMatchObject({
      status: 'fail',
      fix: 'Run "fireforge download --force" to replace engine/ with the pin.',
    });
  });

  it('calls components deployed only while the engine registers them as a deployment would', async () => {
    await seedPristine(host());
    const project = await makeEngineProject(dir());
    await cli(project, 'download');
    const component = {
      description: '',
      targetPath: 'toolkit/content/widgets/moz-acme-x',
      register: true,
      localized: false,
    };
    await writeTree(project.root, {
      'furnace.json': JSON.stringify({ version: 1, custom: { 'moz-acme-x': component } }),
      'components/custom/moz-acme-x/moz-acme-x.mjs': 'export {};\n',
      'components/custom/moz-acme-x/moz-acme-x.css': ':host {}\n',
    });
    const components = async (): Promise<Check | undefined> =>
      checks(await cli(project, 'doctor', '--json'))['components'];
    expect((await cli(project, 'furnace', 'apply')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await components()).toMatchObject({ status: 'ok' });

    // Every line is there, and a deployment would still move one.
    const jar = join(project.root, 'engine/toolkit/content/jar.mn');
    const rows = (await readFile(jar, 'utf8')).split('\n');
    const css = rows.findIndex((row) => row.includes('moz-acme-x.css'));
    const [moved = ''] = rows.splice(css, 1);
    rows.splice(rows.findIndex((row) => row.includes('moz-acme-x.mjs')) + 1, 0, moved);
    await writeFile(jar, rows.join('\n'));
    expect(await components()).toMatchObject({
      status: 'warn',
      detail: 'The engine does not register the components as a deployment would',
    });
  });

  it.each([JOURNALS.engine, JOURNALS.furnaceEdit])(
    'undoes a change of a patch-mode engine recorded in %s only while nobody uses engine/',
    async (name) => {
      const f = await makeFurnaceFixture(dir());
      await leaveHalfDone(f.project, { 'engine/tags.d.ts': 'text\n' }, name);
      const recover = async (): Promise<Check | undefined> =>
        checks(await cli(f, 'doctor', '--recover', '--json'))['journals'];
      const reader = await acquireLock(engineLockPath(f.project), { mode: 'shared' });
      try {
        expect((await recover())?.detail).toContain('locks/engine is held');
      } finally {
        await reader.release();
      }
      expect(await recover()).toMatchObject({ detail: 'Undid 1 interrupted run(s)' });
      expect(await exists(join(f.engineDir, 'tags.d.ts'))).toBe(false);
    }
  );

  it.each([JOURNALS.sourceEdit, JOURNALS.furnaceEdit])(
    'undoes a change of owned files recorded in %s, as their only writer',
    async (name) => {
      await seedPristine(host());
      const project = await makeSourceProject(dir());
      const owned = join(project.paths.source, 'browser/new.txt');
      await leaveHalfDone(project, { 'src/browser/new.txt': 'text\n' }, name);
      const recover = async (): Promise<Check | undefined> =>
        checks(await cli(project, 'doctor', '--recover', '--json'))['journals'];
      const writer = await acquireLock(join(project.paths.stateDir, LOCKS.sourceEdit));
      try {
        expect((await recover())?.detail).toContain('source.lock is held');
        expect(await exists(owned)).toBe(true);
      } finally {
        await writer.release();
      }
      expect(await recover()).toMatchObject({ detail: 'Undid 1 interrupted run(s)' });
      expect(await exists(owned)).toBe(false);
    }
  );

  it('reports a configuration that does not load and still checks the host', async () => {
    await writeTree(dir(), { 'fireforge.json': '{ "name": 1 }' });
    const result = await cli({ root: dir() }, 'doctor', '--json');
    expect(result.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(checks(result)).toMatchObject({
      config: { status: 'fail' },
      python: { status: 'ok' },
      journals: { status: 'ok' },
      locks: {
        status: 'ok',
        detail: expect.stringMatching(/^No engine or host lock held /) as unknown,
      },
    });
    expect(checks(result)).not.toHaveProperty('pristine');
  });

  it.each(['display', 'build', 'quiet', 'browsers'])(
    'names who holds the %s lock',
    async (name) => {
      await writeTree(dir(), { 'fireforge.json': '{ "name": 1 }' });
      const path = join(host().locks, name);
      const held = await acquireLock(path, { info: { command: 'gate' } });
      try {
        expect(checks(await cli({ root: dir() }, 'doctor', '--json'))['locks']).toMatchObject({
          status: 'ok',
          detail: expect.stringContaining(`Held: ${path} by PID ${process.pid} (gate)`) as unknown,
        });
      } finally {
        await held.release();
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    "asks for the Python the engine's own mach accepts",
    async () => {
      // No host has a Python 3.30, so only the stand-in below can answer for it.
      const range = 'MIN_PYTHON_VERSION = (3, 30)\nMAX_PYTHON_VERSION_TO_CONSIDER = (3, 31)\n';
      const project = await makeSourceProject(dir());
      await seedPristine(host());
      expect((await cli(project, 'workspace', 'add', 'w1')).exitCode).toBe(ExitCode.SUCCESS);
      await writeFile(join(host().workspaces, 'w1/engine/mach'), range);
      expect(checks(await cli(project, 'doctor', '--json'))['python']).toMatchObject({
        status: 'fail',
        detail: 'mach needs Python 3.30 to 3.31, and none is on PATH',
        fix: expect.stringContaining('Install Python 3.31') as unknown,
      });

      const bin = join(dir(), 'bin');
      await writeTree(bin, { 'python3.30': '#!/bin/sh\necho 3.30\n' });
      await chmod(join(bin, 'python3.30'), 0o755);
      vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
      expect(checks(await cli(project, 'doctor', '--json'))['python']).toMatchObject({
        status: 'ok',
        detail: join(bin, 'python3.30'),
      });
    }
  );

  it('shows how long a git call takes against the limit, as a warning above it, and nothing when the check is off', async () => {
    await writeTree(dir(), { 'fireforge.json': '{ "name": 1 }' });
    const fast = await cli({ root: dir() }, 'doctor', '--json');
    expect(checks(fast)['speed']).toMatchObject({
      status: 'ok',
      detail: 'A git call takes 9 ms (limit 75 ms, usual about 10 ms)',
    });
    speedReader.callMs = () => Promise.resolve(180);
    const slow = await cli({ root: dir() }, 'doctor', '--json');
    expect(checks(slow)['speed']).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('A git call takes 180 ms (limit 75 ms') as unknown,
      fix: expect.stringContaining('"slowCallMs" in host.json') as unknown,
    });
    await writeTree(join(dir(), 'home'), { 'host.json': '{"slowCallMs":0}' });
    expect(checks(await cli({ root: dir() }, 'doctor', '--json'))).not.toHaveProperty('speed');
    await writeTree(join(dir(), 'home'), { 'host.json': '{"slowCallMs":200}' });
    expect(checks(await cli({ root: dir() }, 'doctor', '--json'))['speed']).toMatchObject({
      status: 'ok',
    });
  });

  it.runIf(process.platform === 'darwin')(
    'says whether the engine scanner is compiled, and only warns when it cannot be',
    async () => {
      await writeTree(dir(), {
        'fireforge.json': '{ "name": 1 }',
        'home/host.json': '{}',
        'bin/cc': '#!/bin/sh\necho "the license is not accepted" >&2\nexit 69\n',
      });
      expect(checks(await cli({ root: dir() }, 'doctor', '--json'))['scanner']).toMatchObject({
        status: 'ok',
      });
      await chmod(join(dir(), 'bin/cc'), 0o755);
      vi.stubEnv('PATH', `${join(dir(), 'bin')}:${process.env['PATH'] ?? ''}`);
      scannerCache.directory = () => join(dir(), 'home/cache');
      expect(checks(await cli({ root: dir() }, 'doctor', '--json'))['scanner']).toMatchObject({
        status: 'warn',
        detail: expect.stringContaining('the license is not accepted') as unknown,
        fix: expect.stringContaining('xcode-select --install') as unknown,
      });
    }
  );

  it.skipIf(process.platform === 'win32')(
    'probes each declared tool by path, by xcrun and on PATH, failing only for a required one',
    async () => {
      const bin = join(dir(), 'bin');
      await writeTree(bin, {
        xcrun:
          '#!/bin/sh\n[ "$1" = -find ] && [ "$2" = actool ] && echo /sdk/usr/bin/actool && exit 0\nexit 72\n',
        packer: '#!/bin/sh\n',
      });
      await chmod(join(bin, 'xcrun'), 0o755);
      await chmod(join(bin, 'packer'), 0o755);
      vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
      await seedPristine(host());
      const tools = [
        { name: 'packer' },
        { name: 'actool', xcrun: true },
        { name: 'signer', path: 'tools/signer' },
        { name: 'iconutil-absent', xcrun: true, required: false },
        { name: 'no-such-fireforge-tool', required: false },
      ];
      const project = await makeEngineProject(dir(), {
        config: { externalToolchains: [{ name: 'branding', tools }] },
        files: { 'tools/signer': '#!/bin/sh\n' },
      });
      expect((await cli(project, 'download')).exitCode).toBe(ExitCode.SUCCESS);

      const optional = await cli(project, 'doctor', '--json');
      expect(optional.exitCode).toBe(ExitCode.SUCCESS);
      expect(checks(optional)).toMatchObject({
        'toolchain:branding/packer': { status: 'ok', detail: join(bin, 'packer') },
        'toolchain:branding/actool': { status: 'ok', detail: '/sdk/usr/bin/actool' },
        'toolchain:branding/signer': {
          status: 'ok',
          detail: join(project.root, 'tools/signer'),
        },
        'toolchain:branding/iconutil-absent': {
          status: 'warn',
          detail:
            'iconutil-absent, which toolchain "branding" uses, was not found by "xcrun -find iconutil-absent"',
        },
        'toolchain:branding/no-such-fireforge-tool': {
          status: 'warn',
          detail: expect.stringContaining('was not found on PATH') as unknown,
          fix: expect.stringContaining('"branding" entry of externalToolchains') as unknown,
        },
      });

      await writeFile(
        join(project.root, 'fireforge.json'),
        JSON.stringify({
          ...(JSON.parse(await readFile(join(project.root, 'fireforge.json'), 'utf8')) as object),
          externalToolchains: [
            { name: 'release', tools: [{ name: 'notary', path: 'tools/notary' }] },
          ],
        })
      );
      const required = await cli(project, 'doctor');
      expect(required.exitCode).toBe(ExitCode.GENERAL_ERROR);
      expect(required.stdout).toMatch(
        /^fail +Toolchain release: notary +notary, which toolchain "release" requires, was not found at tools\/notary$/m
      );
      expect(required.stderr).toContain('1 check(s) failed: toolchain:release/notary.');

      // A tool that cannot be looked for is a row of the report, not the end of it.
      await rm(join(project.root, 'tools'), { recursive: true });
      await symlink('tools', join(project.root, 'tools'));
      const unreadable = await cli(project, 'doctor', '--json');
      expect(checks(unreadable)['toolchain:release/notary']).toMatchObject({
        status: 'fail',
        detail: expect.stringContaining('ELOOP') as unknown,
      });
    }
  );

  // A git without the ancestor label is itself a finding, so no project is healthy on it.
  it.skipIf(!PASSES_ANCESTOR_LABEL)(
    'checks a source-mode project: the pin, the merge driver, the pool and the records',
    async () => {
      const project = await makeSourceProject(dir(), {
        files: { 'src/browser/base/content/panel.mjs': 'export {};\n' },
      });
      const missing = await cli(project, 'doctor', '--json');
      expect(missing.exitCode).toBe(ExitCode.GENERAL_ERROR);
      expect(checks(missing)).toMatchObject({
        'merge-driver': { status: 'fail', fix: 'Run "fireforge merge-driver install".' },
        workspaces: { status: 'ok', detail: expect.stringContaining('None on') as unknown },
        storage: { status: 'ok' },
      });

      expect((await cli(project, 'merge-driver', 'install')).exitCode).toBe(ExitCode.SUCCESS);

      // Git would run whatever stands there, so another command is not "configured".
      const gone = '/nonexistent/removed-worktree/node_modules/.bin/fireforge merge-driver run %A';
      await git(project.root, ['config', 'merge.fireforge.driver', gone]);
      expect(checks(await cli(project, 'doctor', '--json'))['merge-driver']).toEqual({
        id: 'merge-driver',
        title: 'Merge driver',
        status: 'fail',
        detail: `merge.fireforge.driver is not the command this FireForge configures: ${gone}`,
        fix: 'Run "fireforge merge-driver install".',
      });
      const repaired = await cli(project, 'merge-driver', 'install', '--json');
      expect(JSON.parse(repaired.stdout)).toMatchObject({ changed: true });
      expect(checks(await cli(project, 'doctor', '--json'))['merge-driver']).toMatchObject({
        status: 'ok',
      });

      expect((await cli(project, 'build')).exitCode).toBe(ExitCode.SUCCESS);
      const healthy = await cli(project, 'doctor', '--json');
      expect(healthy.exitCode).toBe(ExitCode.SUCCESS);
      expect(checks(healthy)['workspaces']).toMatchObject({ detail: 'w1 (built, free)' });

      // An upstream file edited without a record is what verify refuses.
      await writeTree(project.root, {
        'src/browser/base/content/browser.js': 'export const browserTitle = "mine";\n',
      });
      await commitAll(project.root, 'undeclared');
      const broken = await cli(project, 'doctor', '--json');
      expect(broken.exitCode).toBe(ExitCode.GENERAL_ERROR);
      expect(checks(broken)['storage']).toMatchObject({ status: 'fail' });
      expect(broken.stderr).toContain('1 check(s) failed: storage.');
    }
  );
});
