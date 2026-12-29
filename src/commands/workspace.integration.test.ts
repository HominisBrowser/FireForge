// SPDX-License-Identifier: EUPL-1.2
/** `workspace` and `bootstrap` through the CLI, over a seeded pristine repository and the stand-in mach. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { holdBrowserSlot } from '../engine/hostLocks.js';
import { workspaceLockPath } from '../engine/pool.js';
import { engineLockPath } from '../engine/workspace.js';
import { ExitCode } from '../kernel/errors.js';
import { acquireLock } from '../kernel/lock.js';
import { hostPaths, type Project } from '../project/project.js';
import { cliJson as json, type CliResult, runCli, startCli } from '../testing/cli.js';
import { TEST_PIN_KEY } from '../testing/config.js';
import {
  makeEngineProject,
  makeProjectEngine,
  makeSourceProject,
  seedPristine,
  useMachSandbox,
} from '../testing/engine.js';
import { readMachLog } from '../testing/firefox.js';
import { useTempDir } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';

const dir = useTempDir();
useMachSandbox();

const cli = (project: Project, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: project.host.root } });

describe('fireforge workspace', () => {
  it('adds, lists, repairs and removes pool workspaces', async () => {
    const project = await makeEngineProject(dir(), { source: true });
    const commit = await seedPristine(project.host);
    expect((await cli(project, 'workspace', 'list')).stdout).toBe('The pool is empty.\n');

    const added = await cli(project, 'workspace', 'add', 'alpha', '--json');
    expect(added.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(added)).toMatchObject({
      name: 'alpha',
      path: join(project.host.workspaces, 'alpha'),
      pin: TEST_PIN_KEY,
    });
    const listed = await cli(project, 'workspace', 'list', '--json');
    expect(json(listed)).toMatchObject({
      engine: null,
      workspaces: [{ name: 'alpha', pin: TEST_PIN_KEY, commit, built: false, holders: [] }],
    });
    expect((await cli(project, 'workspace', 'list')).stdout).toBe(
      `alpha  ${TEST_PIN_KEY}  not built  free  never leased\n`
    );

    expect((await cli(project, 'workspace', 'repair', 'alpha')).stdout).toContain(
      'Reset workspace'
    );
    expect((await cli(project, 'workspace', 'remove', 'alpha')).exitCode).toBe(ExitCode.SUCCESS);
    const gone = await cli(project, 'workspace', 'remove', 'alpha', '--json');
    expect(gone.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(json(gone)).toMatchObject({ code: 'workspace-not-found' });
  });

  it('clones a workspace without its build, and says the clone needs a full build', async (test) => {
    await seedPristine(hostPaths({ FIREFORGE_HOME: join(dir(), 'home') }));
    const project = await makeSourceProject(dir());
    expect((await cli(project, 'build')).exitCode).toBe(ExitCode.SUCCESS);
    expect((await cli(project, 'workspace', 'add', 'fresh')).stdout).toContain(
      'It needs a full build before it is useful.'
    );
    const cloned = await cli(project, 'workspace', 'add', 'copy', '--from', 'w1');
    if (cloned.stderr.includes('clone-unsupported')) test.skip();
    expect(cloned.exitCode).toBe(ExitCode.SUCCESS);
    expect(cloned.stdout).toContain(
      'The builds of "w1" were not copied (a build cannot be moved to another path): it needs a full build.'
    );
    const listed = json(await cli(project, 'workspace', 'list', '--json'));
    expect(listed['workspaces']).toMatchObject([
      { name: 'copy', built: false, clonedFrom: 'w1' },
      { name: 'fresh', built: false },
      { name: 'w1', built: true },
    ]);
    const again = await cli(project, 'workspace', 'add', 'other', '--from', 'w1', '--json');
    expect(json(again)).toMatchObject({ name: 'other', built: false });
  });

  it('waits for the workspace it clones, and refuses a name that is taken before that', async (test) => {
    await seedPristine(hostPaths({ FIREFORGE_HOME: join(dir(), 'home') }));
    const project = await makeSourceProject(dir());
    expect((await cli(project, 'build')).exitCode).toBe(ExitCode.SUCCESS);
    const lesseeOfSource = async (): Promise<unknown> =>
      (
        json(await cli(project, 'workspace', 'list', '--json'))['workspaces'] as {
          name: string;
          lessee: unknown;
        }[]
      ).find(({ name }) => name === 'w1')?.lessee;
    const lessee = await lesseeOfSource();
    expect(lessee).toMatchObject({ root: project.root });
    const lease = await acquireLock(workspaceLockPath(project.host, 'w1'));
    const taken = await cli(project, 'workspace', 'add', 'w1', '--from', 'w1');
    expect(taken.exitCode).not.toBe(ExitCode.LOCK_TIMEOUT);
    expect(taken.stderr).not.toContain('Waiting');
    const late = await cli(
      project,
      ...['workspace', 'add', 'copy', '--from', 'w1', '--wait-lock', '0']
    );
    expect(late.exitCode).toBe(ExitCode.LOCK_TIMEOUT);

    const waiting = startCli(['workspace', 'add', 'copy', '--from', 'w1'], {
      cwd: project.root,
      env: { FIREFORGE_HOME: project.host.root },
    });
    try {
      await waitUntil(async () => {
        const listed = json(await cli(project, 'workspace', 'list', '--json'));
        return (listed['waiters'] as unknown[]).length > 0;
      }, 'the clone to wait');
      // The pool stays usable meanwhile: the wait holds no lock of it.
      expect((await cli(project, 'workspace', 'add', 'beside')).exitCode).toBe(ExitCode.SUCCESS);
    } finally {
      await lease.release();
    }
    const cloned = await waiting.result;
    if (cloned.stderr.includes('clone-unsupported')) test.skip();
    expect(cloned.exitCode, cloned.stderr).toBe(ExitCode.SUCCESS);
    // The source was only read: whose it is, and since when, stays.
    expect(await lesseeOfSource()).toEqual(lessee);
  });

  it('refuses a bad name with the usage exit code', async () => {
    const project = await makeEngineProject(dir(), { source: true });
    await seedPristine(project.host);
    const result = await cli(project, 'workspace', 'add', 'Not A Name');
    expect(result.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(result.stderr).toContain('is not a workspace name');
  });

  it("lists a patch-mode project's own engine", async () => {
    const project = await makeEngineProject(dir());
    const workspace = await makeProjectEngine(project);
    const listed = await cli(project, 'workspace', 'list', '--json');
    expect(json(listed)).toEqual({
      schemaVersion: 1,
      engine: {
        path: workspace.engineDir,
        holders: [],
        leased: false,
        leases: [],
        unidentifiedHolders: 0,
        waiting: 0,
      },
      host: {
        display: { leased: false, leases: [], unidentifiedHolders: 0, waiting: 0 },
        build: {
          slots: 1,
          inUse: 0,
          leased: false,
          leases: [],
          unidentifiedHolders: 0,
          waiting: 0,
        },
        quiet: { leased: false, leases: [], unidentifiedHolders: 0, waiting: 0 },
        browsers: {
          slots: null,
          inUse: 0,
          leased: false,
          leases: [],
          unidentifiedHolders: 0,
          waiting: 0,
        },
      },
      workspaces: [],
      unreadable: [],
      copies: [],
      waiters: [],
    });
    expect((await cli(project, 'workspace', 'list')).stdout).toBe(
      `engine  ${workspace.engineDir}  free\n`
    );
  });
});

describe('the test copies in fireforge workspace list', () => {
  it('says of one a killed command left behind that the next run of tests removes it', async () => {
    const project = await makeEngineProject(dir(), { source: true });
    const copy = join(project.host.copies, '1');
    await mkdir(copy, { recursive: true });
    expect((await cli(project, 'workspace', 'list')).stdout).toContain(
      `test copy 1  ${copy}  left by a killed command; the next run of tests removes it\n`
    );
    expect(json(await cli(project, 'workspace', 'list', '--json'))['copies']).toEqual([
      { name: '1', path: copy, leased: false, leases: [], unidentifiedHolders: 0 },
    ]);
  });
});

describe('fireforge workspace add and remove, static workspaces, labels and limits', () => {
  it('creates a static workspace, shows it, and refuses to build in it', async () => {
    const project = await makeSourceProject(dir());
    const added = await cli(project, 'workspace', 'add', 'still', '--static', '--json');
    expect(json(added)).toMatchObject({ name: 'still', built: false, static: true, for: null });
    expect((await cli(project, 'workspace', 'add', 'quiet', '--static')).stdout).toContain(
      'It is static: commands that only read the source work in it, and it is never built.'
    );
    expect((await cli(project, 'workspace', 'list')).stdout).toContain(
      `still  ${TEST_PIN_KEY}  static  free  never leased\n`
    );
    const refused = await cli(project, 'build', '--workspace', 'still', '--json');
    expect(refused.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(json(refused)).toMatchObject({ code: 'workspace-static' });
    const both = await cli(project, 'workspace', 'add', 'x', '--static', '--build');
    expect(both.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
  });

  it('builds a new workspace in the same command, and reports what it was built from', async () => {
    const project = await makeSourceProject(dir());
    const added = await cli(project, 'workspace', 'add', 'alpha', '--build', '--for', 'round-7');
    expect(added.exitCode).toBe(ExitCode.SUCCESS);
    expect(added.stdout).toMatch(/Created workspace "alpha" at .*\nBuilt it in /);
    const engine = join(project.host.workspaces, 'alpha', 'engine');
    expect((await readMachLog(engine)).map((call) => call.args[0])).toContain('build');
    const listed = json(await cli(project, 'workspace', 'list', '--json'));
    expect(listed['workspaces']).toMatchObject([
      {
        name: 'alpha',
        built: true,
        static: false,
        for: 'round-7',
        build: {
          kind: 'full',
          checkout: project.root,
          tree: expect.stringMatching(/^[0-9a-f]{40}$/) as string,
          builtAt: expect.any(String) as string,
        },
      },
    ]);
    expect(listed['waiters']).toEqual([]);
    expect((await cli(project, 'workspace', 'list')).stdout).toContain('  for round-7\n');
  });

  it('refuses --build before creating anything when the host limits do not allow it', async () => {
    const project = await makeSourceProject(dir());
    await writeFile(join(project.host.root, 'host.json'), '{"minFreeGb":1000000000}');
    const low = await cli(project, 'workspace', 'add', 'alpha', '--build', '--json');
    expect(low.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(json(low)).toMatchObject({ code: 'disk-low' });
    await writeFile(join(project.host.root, 'host.json'), '{"maxWorkspaces":1}');
    expect((await cli(project, 'workspace', 'add', 'alpha')).exitCode).toBe(ExitCode.SUCCESS);
    const full = await cli(project, 'workspace', 'add', 'beta', '--json');
    expect(json(full)).toMatchObject({ code: 'workspace-limit' });
    expect(
      (json(await cli(project, 'workspace', 'list', '--json'))['workspaces'] as unknown[]).length
    ).toBe(1);
  });

  it('removes the workspaces added for a label, and wants a name or a label', async () => {
    const project = await makeSourceProject(dir());
    await cli(project, 'workspace', 'add', 'alpha', '--for', 'round-7');
    await cli(project, 'workspace', 'add', 'beta', '--for', 'round-7');
    await cli(project, 'workspace', 'add', 'gamma');
    const lease = await acquireLock(workspaceLockPath(project.host, 'beta'), {});
    try {
      const removed = await cli(project, 'workspace', 'remove', '--for', 'round-7', '--json');
      expect(removed.exitCode).toBe(ExitCode.SUCCESS);
      expect(json(removed)).toMatchObject({ for: 'round-7', removed: ['alpha'], leased: ['beta'] });
    } finally {
      await lease.release();
    }
    expect((await cli(project, 'workspace', 'remove', '--for', 'round-7')).stdout).toBe(
      'Removed workspace "beta"\n'
    );
    expect((await cli(project, 'workspace', 'remove', '--for', 'round-7')).stdout).toBe(
      'No workspace was added for "round-7".\n'
    );
    expect((await cli(project, 'workspace', 'remove')).exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect((await cli(project, 'workspace', 'remove', 'gamma', '--for', 'x')).exitCode).toBe(
      ExitCode.INVALID_ARGUMENT
    );
  });
});

describe('fireforge workspace list --json, lease state', () => {
  it('reports who leases each workspace and who holds the display and the build slots, without taking them', async () => {
    const project = await makeEngineProject(dir(), { source: true });
    await seedPristine(project.host);
    await cli(project, 'workspace', 'add', 'alpha');
    await cli(project, 'workspace', 'add', 'beta');
    await writeFile(join(project.host.root, 'host.json'), '{"buildSlots":2,"browserSlots":3}');
    const state = async (): Promise<Record<string, unknown>> =>
      json(await cli(project, 'workspace', 'list', '--json'));

    const idle = await state();
    expect(idle['workspaces']).toMatchObject([
      { name: 'alpha', leased: false, leases: [], holders: [] },
      { name: 'beta', leased: false, leases: [], holders: [] },
    ]);

    const lease = await acquireLock(workspaceLockPath(project.host, 'beta'), {
      info: { checkout: '/work/sidebar', command: 'build' },
    });
    const display = await acquireLock(join(project.host.locks, 'display'), {});
    const slot = await acquireLock(join(project.host.locks, 'build'), {
      mode: 'shared',
      limit: 2,
      info: { command: 'build' },
    });
    const browser = await holdBrowserSlot(project.host, { info: { command: 'test' } });
    try {
      const busy = await state();
      const beta = (busy['workspaces'] as Record<string, unknown>[])[1];
      expect(beta).toMatchObject({
        name: 'beta',
        pin: TEST_PIN_KEY,
        built: false,
        leased: true,
        holders: [process.pid],
        unidentifiedHolders: 0,
        leases: [
          { pid: process.pid, mode: 'exclusive', checkout: '/work/sidebar', command: 'build' },
        ],
      });
      const [held] = beta?.['leases'] as { since: string }[];
      expect(new Date(held?.since ?? '').toISOString()).toBe(held?.since);
      expect((busy['workspaces'] as Record<string, unknown>[])[0]).toMatchObject({
        name: 'alpha',
        leased: false,
      });
      expect(busy['host']).toEqual({
        display: {
          leased: true,
          leases: [
            {
              pid: process.pid,
              mode: 'exclusive',
              since: expect.any(String) as string,
              checkout: null,
              command: null,
            },
          ],
          unidentifiedHolders: 0,
          waiting: 0,
        },
        build: {
          slots: 2,
          inUse: 1,
          leased: true,
          leases: [
            {
              pid: process.pid,
              mode: 'shared',
              since: expect.any(String) as string,
              checkout: null,
              command: 'build',
            },
          ],
          unidentifiedHolders: 0,
          waiting: 0,
        },
        quiet: { leased: false, leases: [], unidentifiedHolders: 0, waiting: 0 },
        browsers: {
          slots: 3,
          inUse: 1,
          leased: true,
          leases: [
            {
              pid: process.pid,
              mode: 'shared',
              since: expect.any(String) as string,
              checkout: null,
              command: 'test',
            },
          ],
          unidentifiedHolders: 0,
          waiting: 0,
        },
      });
      // Reading changed nothing: the same holders show again, and nobody lost a lock.
      expect(await state()).toEqual(busy);
    } finally {
      await browser.release();
      await slot.release();
      await display.release();
      await lease.release();
    }
    expect(await state()).toEqual(idle);
  });

  it("reports a patch-mode engine's holder", async () => {
    const project = await makeEngineProject(dir());
    await makeProjectEngine(project);
    const lock = await acquireLock(engineLockPath(project), { info: { command: 'build' } });
    try {
      const listed = json(await cli(project, 'workspace', 'list', '--json'));
      expect(listed['engine']).toMatchObject({
        leased: true,
        holders: [process.pid],
        leases: [{ pid: process.pid, mode: 'exclusive', command: 'build', checkout: null }],
      });
    } finally {
      await lock.release();
    }
  });
  it('shows a holder it cannot identify as in use, in the text and in the document', async () => {
    const project = await makeEngineProject(dir());
    const workspace = await makeProjectEngine(project);
    await mkdir(engineLockPath(project), { recursive: true });
    await writeFile(join(engineLockPath(project), 'gate.1'), '{"pid": ');
    expect((await cli(project, 'workspace', 'list')).stdout).toBe(
      `engine  ${workspace.engineDir}  in use by 1 unidentified\n`
    );
    expect(json(await cli(project, 'workspace', 'list', '--json'))['engine']).toMatchObject({
      holders: [],
      leased: true,
      unidentifiedHolders: 1,
    });
  });
});

describe('fireforge bootstrap', () => {
  it("runs mach bootstrap in a patch-mode project's engine", async () => {
    const project = await makeEngineProject(dir());
    const workspace = await makeProjectEngine(project);
    const result = await cli(project, 'bootstrap');
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(result.stdout).toBe('Build dependencies are installed.\n');
    expect((await readMachLog(workspace.engineDir)).map((call) => call.args)).toEqual([
      ['bootstrap', '--application-choice', 'browser'],
    ]);
  });

  it('runs it in a pool workspace for a source-mode project, and fails with the build exit code', async () => {
    await seedPristine(hostPaths({ FIREFORGE_HOME: join(dir(), 'home') }), {
      '.mach-state/fail-bootstrap': '',
    });
    const project = await makeSourceProject(dir());
    const result = await cli(project, 'bootstrap');
    expect(result.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(result.stderr).toContain('mach bootstrap exited 1');
    const engine = join(project.host.workspaces, 'w1', 'engine');
    expect((await readMachLog(engine)).map((call) => call.args[0])).toEqual(['bootstrap']);
  });

  it('refuses a patch-mode project that has no engine yet', async () => {
    const project = await makeEngineProject(dir());
    const result = await cli(project, 'bootstrap');
    expect(result.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(result.stderr).toContain('fireforge download');
  });
});

describe('fireforge with a workspace another FireForge version wrote', () => {
  it('lists it as unreadable, passes it over with one warning, and refuses only a command that names it', async () => {
    const project = await makeSourceProject(dir());
    await cli(project, 'workspace', 'add', 'alpha');
    await cli(project, 'workspace', 'add', 'beta');
    const record = join(project.host.workspaces, 'alpha', 'workspace.json');
    const document = JSON.parse(await readFile(record, 'utf8')) as {
      workspace: Record<string, unknown>;
    };
    await writeFile(
      record,
      JSON.stringify({ ...document, workspace: { ...document.workspace, sandboxed: true } })
    );

    const listed = await cli(project, 'workspace', 'list', '--json');
    expect(listed.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(listed)).toMatchObject({
      workspaces: [{ name: 'beta' }],
      unreadable: [
        {
          name: 'alpha',
          path: join(project.host.workspaces, 'alpha'),
          reason: expect.stringContaining('"workspace.sandboxed" is not a known key') as string,
        },
      ],
    });
    const text = await cli(project, 'workspace', 'list');
    expect(text.stdout).toContain('alpha  unreadable  this FireForge cannot read its record');
    expect(text.stdout).toContain('every checkout on this host should use the same version');

    const built = await cli(project, 'build', '--ui');
    expect(built.exitCode).toBe(ExitCode.SUCCESS);
    expect(built.stderr.match(/Workspace "alpha" is passed over/g)).toHaveLength(1);
    expect(json(await cli(project, 'workspace', 'list', '--json'))).toMatchObject({
      workspaces: [{ name: 'beta', built: true }],
    });

    const named = await cli(project, 'build', '--workspace', 'alpha', '--json');
    expect(named.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(json(named)).toMatchObject({ code: 'workspace-unreadable' });
    expect((await cli(project, 'doctor')).stdout).toContain(
      'this FireForge cannot read the record of "alpha"'
    );

    const repaired = await cli(project, 'workspace', 'repair', 'alpha', '--json');
    expect(json(repaired)).toMatchObject({ code: 'workspace-unreadable' });
    expect(json(await cli(project, 'workspace', 'repair', 'beta', '--json'))).toEqual({
      schemaVersion: 1,
      name: 'beta',
      repaired: true,
    });
  });
});
