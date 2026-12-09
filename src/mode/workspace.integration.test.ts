// SPDX-License-Identifier: EUPL-1.2
/**
 * Pool workspaces as checkouts of one source-mode project lease them: what
 * the engine holds when a workspace passes between checkouts, is repaired,
 * cloned, or deployed into.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { addWorkspace, listWorkspaces, repairWorkspace } from '../engine/pool.js';
import { readPoolWaiters } from '../engine/poolQueue.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { sleep } from '../kernel/time.js';
import type { SourceProject } from '../project/project.js';
import { override } from '../source/edit.js';
import {
  makeEngineProject,
  makeProjectEngine,
  makeSourceProject,
  useMachSandbox,
} from '../testing/engine.js';
import { SYNTHETIC_FIREFOX_PATHS as PATHS } from '../testing/firefox.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { pinnedPristine } from './pristine.js';
import { deployComponents, withSpareWorkspace, withWorkspace } from './workspace.js';

const dir = useTempDir();
useMachSandbox();

const lease = (project: SourceProject, workspace?: string): Promise<string> =>
  withWorkspace(project, { command: 'build', workspace }, (leased) =>
    Promise.resolve(leased.engineDir)
  );

const failure = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => 'none',
    (error: unknown) => (error as { code: string }).code
  );

describe('a pool workspace', () => {
  it('is usable again after the repair the drift refusal names', async () => {
    const project = await makeSourceProject(dir(), { files: { 'src/browser/new.js': 'A\n' } });
    const engine = await lease(project);
    await writeFile(join(engine, 'browser/new.js'), 'edited in the engine\n');
    const refused = await withWorkspace(project, { command: 'build' }, () =>
      Promise.resolve()
    ).catch((error: unknown) => error as { code: string; hint: string });
    expect(refused).toMatchObject({
      code: 'materialize-drift',
      hint: expect.stringContaining('fireforge workspace repair w1') as string,
    });
    await repairWorkspace(project.host, 'w1');
    expect(await lease(project)).toBe(engine);
    expect(await readFile(join(engine, 'browser/new.js'), 'utf8')).toBe('A\n');
  });

  it('is created once when two commands find the pool empty at the same time', async () => {
    const project = await makeSourceProject(dir(), { files: { 'src/browser/new.js': 'A\n' } });
    const results = await Promise.all(
      [1, 2].map(() =>
        withWorkspace(project, { command: 'build' }, async (workspace) => {
          await sleep(100);
          return workspace.name;
        })
      )
    );
    expect(results).toEqual(['w1', 'w1']);
    expect((await listWorkspaces(project.host)).map((workspace) => workspace.name)).toEqual(['w1']);
  });

  it('cloned, holds what any checkout leasing it next needs', async (test) => {
    const first = await makeSourceProject(
      dir(),
      { files: { 'src/browser/a-only.js': 'A\n', 'src/browser/shared.js': 'A version\n' } },
      'first'
    );
    await lease(first);
    try {
      await addWorkspace(first.host, 'copy', { pin: first.config.firefox, from: 'w1' });
      await addWorkspace(first.host, 'copy2', { pin: first.config.firefox, from: 'w1' });
    } catch (error: unknown) {
      // The temporary directory's filesystem cannot clone copy-on-write.
      if ((error as { code?: string }).code === 'clone-unsupported') test.skip();
      throw error;
    }
    const second = await makeSourceProject(
      dir(),
      { files: { 'src/browser/shared.js': 'B version\n' } },
      'second'
    );
    const third = await makeSourceProject(dir(), { files: { 'src/browser/c.js': 'C\n' } }, 'third');
    const copy = await lease(second, 'copy');
    expect(await readFile(join(copy, 'browser/shared.js'), 'utf8')).toBe('B version\n');
    expect(await exists(join(copy, 'browser/a-only.js'))).toBe(false);
    const other = await lease(third, 'copy2');
    expect(await exists(join(other, 'browser/a-only.js'))).toBe(false);
    expect(await exists(join(other, 'browser/shared.js'))).toBe(false);
    expect(await readFile(join(other, 'browser/c.js'), 'utf8')).toBe('C\n');
  });

  it('takes components registered in a manifest the checkout overrides, lease after lease', async () => {
    const project = await makeSourceProject(dir(), {
      files: {
        'furnace.json': JSON.stringify({
          version: 1,
          componentPrefix: 'moz-',
          custom: {
            'moz-test-chip': {
              description: 'A chip',
              targetPath: 'toolkit/content/widgets/moz-test-chip',
              register: true,
              localized: false,
            },
          },
        }),
        'components/custom/moz-test-chip/moz-test-chip.mjs':
          'export default class MozTestChip extends HTMLElement {}\n' +
          'customElements.define("moz-test-chip", MozTestChip);\n',
      },
    });
    await override(project, await pinnedPristine(project), PATHS.widgetsJar);
    const owned = join(project.root, 'src', PATHS.widgetsJar);
    await writeTree(project.root, {
      [`src/${PATHS.widgetsJar}`]: `${await readFile(owned, 'utf8')}# owned by the checkout\n`,
    });
    for (let round = 0; round < 3; round++) {
      const engine = await withWorkspace(project, { command: 'build' }, async (workspace) => {
        await deployComponents(workspace);
        return workspace.engineDir;
      });
      const jar = await readFile(join(engine, PATHS.widgetsJar), 'utf8');
      expect(jar).toContain('# owned by the checkout');
      expect(jar).toContain('moz-test-chip.mjs');
    }
    // A new owned version still reaches the engine, and the components register in it again.
    await writeTree(project.root, {
      [`src/${PATHS.widgetsJar}`]: `${await readFile(owned, 'utf8')}# second version\n`,
    });
    expect(
      await failure(
        withWorkspace(project, { command: 'build' }, async (workspace) => {
          await deployComponents(workspace);
          const jar = await readFile(join(workspace.engineDir, PATHS.widgetsJar), 'utf8');
          expect(jar).toContain('# second version');
          expect(jar).toContain('moz-test-chip.mjs');
        })
      )
    ).toBe('none');
  });

  it('lets two deployments of one process into one workspace follow each other, neither waiting for a lock', async () => {
    const project = await makeSourceProject(dir(), {
      files: {
        'furnace.json': JSON.stringify({
          version: 1,
          componentPrefix: 'moz-',
          custom: {
            'moz-test-chip': {
              description: 'A chip',
              targetPath: 'toolkit/content/widgets/moz-test-chip',
              register: true,
              localized: false,
            },
          },
        }),
        'components/custom/moz-test-chip/moz-test-chip.mjs':
          'export default class MozTestChip extends HTMLElement {}\n' +
          'customElements.define("moz-test-chip", MozTestChip);\n',
      },
    });
    // A gate's check and its build each begin with a deployment, at the same
    // moment and with no time to wait for the other's lock.
    const [first, second] = await withWorkspace(
      project,
      { command: 'build' },
      async (workspace) => {
        // The lease deployed the component; a new version is owed again.
        await writeTree(project.root, {
          'components/custom/moz-test-chip/moz-test-chip.mjs':
            'export default class MozTestChip extends HTMLElement {}\n' +
            'customElements.define("moz-test-chip", MozTestChip);\n// second version\n',
        });
        return Promise.all([
          deployComponents(workspace, { waitMs: 0 }),
          deployComponents(workspace, { waitMs: 0 }),
        ]);
      }
    );
    expect(first.changed).toBe(true);
    expect(second.changed).toBe(false);
    expect(second.components.map((component) => component.status)).toEqual(['current']);
  });

  it('takes away what an earlier checkout deployed when the next has no furnace.json', async () => {
    const withComponent = await makeSourceProject(
      dir(),
      {
        files: {
          'furnace.json': JSON.stringify({
            version: 1,
            componentPrefix: 'moz-',
            custom: {
              'moz-test-chip': {
                description: 'A chip',
                targetPath: 'toolkit/content/widgets/moz-test-chip',
                register: true,
                localized: false,
              },
            },
          }),
          'components/custom/moz-test-chip/moz-test-chip.mjs':
            'export default class MozTestChip extends HTMLElement {}\n' +
            'customElements.define("moz-test-chip", MozTestChip);\n',
        },
      },
      'configured'
    );
    const bare = await makeSourceProject(dir(), { files: {} }, 'bare');
    const chip = 'toolkit/content/widgets/moz-test-chip/moz-test-chip.mjs';
    const engine = await withWorkspace(withComponent, { command: 'build' }, async (workspace) => {
      await deployComponents(workspace);
      return workspace.engineDir;
    });
    expect(await exists(join(engine, chip))).toBe(true);
    await withWorkspace(bare, { command: 'build' }, async (workspace) => {
      expect(workspace.engineDir).toBe(engine);
      await deployComponents(workspace);
    });
    expect(await exists(join(engine, chip))).toBe(false);
    expect(await readFile(join(engine, PATHS.widgetsJar), 'utf8')).not.toContain('moz-test-chip');
  });
});

/** A setup step that copies an engine file into `node_modules/` and counts its runs there. */
const installStep = {
  name: 'engine-tools',
  command: [
    process.execPath,
    '-e',
    "const fs = require('node:fs'); fs.mkdirSync('node_modules', { recursive: true }); " +
      "fs.copyFileSync('browser/new.js', 'node_modules/seen.js'); fs.appendFileSync('node_modules/runs', 'x');",
  ],
  inputs: ['browser/new.js'],
};

describe('the check a command makes right before its workspace is prepared', () => {
  it('runs after the lease and before the engine is brought to the checkout, and ends a command that throws', async () => {
    const project = await makeSourceProject(dir(), { files: { 'src/browser/new.js': 'A\n' } });
    const seen: string[] = [];
    const engineHad = (name: string): Promise<boolean> =>
      exists(join(project.host.workspaces, name, 'engine', 'browser/new.js'));
    await withWorkspace(
      project,
      {
        command: 'gate',
        before: async () => {
          seen.push(`before, engine holds the file: ${await engineHad('w1')}`);
        },
      },
      (workspace) => {
        seen.push(`body in ${workspace.name}`);
        return Promise.resolve();
      }
    );
    expect(seen).toEqual(['before, engine holds the file: false', 'body in w1']);

    // On a later lease the engine holds the file already, and a refusal stops the command with the lease released.
    await writeFile(join(project.root, 'src/browser/new.js'), 'B\n');
    let worked = false;
    const refused = await withWorkspace(
      project,
      {
        command: 'gate',
        before: () => Promise.reject(new FireForgeError('gate-tree-moved', 'It moved.')),
      },
      () => {
        worked = true;
        return Promise.resolve();
      }
    ).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'gate-tree-moved' });
    expect(worked).toBe(false);
    expect(
      await readFile(join(project.host.workspaces, 'w1', 'engine', 'browser/new.js'), 'utf8')
    ).toBe('A\n');
    expect((await listWorkspaces(project.host))[0]?.holders).toEqual([]);
  });

  it('keeps a spare workspace out of use when it throws, before or after the preparation', async () => {
    const project = await makeSourceProject(dir(), { files: { 'src/browser/new.js': 'A\n' } });
    const engine = await lease(project);
    await writeTree(engine, { 'obj-fireforge/config.status': '' });
    const worked: string[] = [];
    const spare = (guard: {
      before?: () => Promise<void>;
      prepared?: () => Promise<void>;
    }): ReturnType<typeof withSpareWorkspace<string>> =>
      withSpareWorkspace(project, { command: 'gate', except: [], ...guard }, (workspace) => {
        worked.push(workspace.name);
        return Promise.resolve('done');
      });
    const stop = (): Promise<void> =>
      Promise.reject(new FireForgeError('gate-tree-moved', 'It moved.'));

    expect(await spare({ before: stop })).toMatchObject({
      taken: false,
      name: 'w1',
      why: 'It moved.',
    });
    expect(await spare({ prepared: stop })).toMatchObject({
      taken: false,
      name: 'w1',
      why: 'It moved.',
    });
    expect(worked).toEqual([]);
    expect(await spare({})).toEqual({ taken: true, result: 'done' });
    expect(worked).toEqual(['w1']);
  });

  it('takes a spare only when one is free, or waits in the line for one when given a wait', async () => {
    const project = await makeSourceProject(dir(), { files: { 'src/browser/new.js': 'A\n' } });
    await writeTree(await lease(project), { 'obj-fireforge/config.status': '' });
    const spare = (
      options: { except?: string[]; waitMs?: number } = {}
    ): ReturnType<typeof withSpareWorkspace<string>> =>
      withSpareWorkspace(project, { command: 'gate', except: [], ...options }, (workspace) =>
        Promise.resolve(workspace.name)
      );
    let entered = (): void => undefined;
    let leave = (): void => undefined;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const holder = withWorkspace(project, { command: 'build' }, () => {
      entered();
      return new Promise<void>((resolve) => (leave = resolve));
    });
    await inside;
    // Without a wait the spare is refused at once, and says who holds the workspace.
    expect(await spare()).toMatchObject({
      taken: false,
      why: expect.stringContaining('"w1"') as string,
    });
    const waiting = spare({ waitMs: 60_000 });
    await sleep(200);
    leave();
    await holder;
    expect(await waiting).toEqual({ taken: true, result: 'w1' });
    // A pool that holds no workspace the spare may be is not waited for.
    const asked = Date.now();
    expect(await spare({ except: ['w1'], waitMs: 60_000 })).toMatchObject({
      taken: false,
      why: expect.stringContaining('the pool holds none') as string,
    });
    expect(Date.now() - asked).toBeLessThan(30_000);
  });

  it('leaves a free unbuilt workspace to a later command while a spare waits in the line for a built one', async () => {
    const project = await makeSourceProject(dir(), { files: { 'src/browser/new.js': 'A\n' } });
    await writeTree(await lease(project), { 'obj-fireforge/config.status': '' });
    await addWorkspace(project.host, 'unbuilt', { pin: project.config.firefox });
    let entered = (): void => undefined;
    let leave = (): void => undefined;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const holder = withWorkspace(project, { command: 'build', workspace: 'w1' }, () => {
      entered();
      return new Promise<void>((resolve) => (leave = resolve));
    });
    await inside;
    const spare = withSpareWorkspace(
      project,
      { command: 'gate', except: [], waitMs: 60_000 },
      (workspace) => Promise.resolve(workspace.name)
    );
    await waitUntil(
      async () => (await readPoolWaiters(project.host)).length === 1,
      'the spare to stand in the line'
    );
    // The later command does not wait: the spare ahead of it would not take the unbuilt workspace.
    const later = withWorkspace(
      project,
      { command: 'check', needs: 'source', waitMs: 0 },
      (workspace) => Promise.resolve(workspace.name)
    );
    expect(await later).toBe('unbuilt');
    leave();
    await holder;
    expect(await spare).toEqual({ taken: true, result: 'w1' });
  });
});

describe('a spare that rules workspaces out', () => {
  it('says so in the line, so a later command takes a free one of them while the spare waits', async () => {
    const project = await makeSourceProject(dir(), { files: { 'src/browser/new.js': 'A\n' } });
    await writeTree(await lease(project, undefined), { 'obj-fireforge/config.status': '' });
    await addWorkspace(project.host, 'w2', { pin: project.config.firefox });
    await writeTree(await lease(project, 'w2'), { 'obj-fireforge/config.status': '' });
    let entered = (): void => undefined;
    let leave = (): void => undefined;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const holder = withWorkspace(project, { command: 'build', workspace: 'w1' }, () => {
      entered();
      return new Promise<void>((resolve) => (leave = resolve));
    });
    await inside;
    const spare = withSpareWorkspace(
      project,
      { command: 'gate', except: ['w2'], waitMs: 60_000 },
      (workspace) => Promise.resolve(workspace.name)
    );
    await waitUntil(
      async () => (await readPoolWaiters(project.host)).length === 1,
      'the spare to stand in the line'
    );
    // The spare ahead of it would not take w2, so the later command does not wait behind it.
    expect(
      await withWorkspace(project, { command: 'test', waitMs: 0 }, (workspace) =>
        Promise.resolve(workspace.name)
      )
    ).toBe('w2');
    leave();
    await holder;
    expect(await spare).toEqual({ taken: true, result: 'w1' });
  });
});

describe('the setup steps a project declares for its workspaces', () => {
  it('run after the checkout is materialized, once per workspace, and again after a repair', async () => {
    const project = await makeSourceProject(dir(), {
      files: { 'src/browser/new.js': 'A\n' },
      config: { workspace: { setup: [installStep] } },
    });
    const seen = (engine: string): Promise<string> =>
      readFile(join(engine, 'node_modules/seen.js'), 'utf8');
    const runs = async (engine: string): Promise<number> =>
      (await readFile(join(engine, 'node_modules/runs'), 'utf8')).length;
    const engine = await withWorkspace(project, { command: 'check', needs: 'source' }, (leased) =>
      // The step ran before the command's work, on the owned file the lease brought in.
      seen(leased.engineDir).then(() => leased.engineDir)
    );
    expect(await seen(engine)).toBe('A\n');
    // What the step wrote is not taken for a change made behind FireForge's back.
    expect(await lease(project)).toBe(engine);
    expect(await runs(engine)).toBe(1);
    // A changed input runs it again, on the new content.
    await writeFile(join(project.root, 'src/browser/new.js'), 'B\n');
    await lease(project);
    expect(await seen(engine)).toBe('B\n');
    expect(await runs(engine)).toBe(2);
    // A repair takes away what was added to this engine and forgets the step, so it runs afresh.
    await repairWorkspace(project.host, 'w1');
    expect(await exists(join(engine, 'node_modules'))).toBe(false);
    await lease(project);
    expect(await runs(engine)).toBe(1);
  });

  it('stop the command before its work when one fails, and leave the workspace free', async () => {
    const project = await makeSourceProject(dir(), {
      files: { 'src/browser/new.js': 'A\n' },
      config: {
        workspace: {
          setup: [{ name: 'broken', command: [process.execPath, '-e', 'process.exit(1)'] }],
        },
      },
    });
    let worked = false;
    const refused = await withWorkspace(project, { command: 'test' }, () => {
      worked = true;
      return Promise.resolve();
    }).catch((error: unknown) => error);
    expect(refused).toMatchObject({
      code: 'workspace-setup-failed',
      exitCode: ExitCode.INCONCLUSIVE,
      message: expect.stringContaining('Setup step "broken" of workspace "w1" exited 1') as string,
    });
    expect(worked).toBe(false);
    expect((await listWorkspaces(project.host))[0]?.holders).toEqual([]);
  });

  it("run in a patch-mode project's own engine", async () => {
    const project = await makeEngineProject(dir(), {
      config: {
        workspace: {
          setup: [
            {
              name: 'mark',
              command: [
                process.execPath,
                '-e',
                "require('node:fs').writeFileSync('setup-ran', process.env.FIREFORGE_PROJECT_ROOT)",
              ],
            },
          ],
        },
      },
    });
    const workspace = await makeProjectEngine(project);
    await withWorkspace(project, { command: 'check', write: false }, async (leased) => {
      expect(await readFile(join(leased.engineDir, 'setup-ran'), 'utf8')).toBe(project.root);
    });
    expect(workspace.engineDir).toBe(join(project.root, 'engine'));
  });
});
