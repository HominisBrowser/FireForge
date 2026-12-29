// SPDX-License-Identifier: EUPL-1.2
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { makeEngineProject, makeProjectEngine, useMachSandbox } from '../testing/engine.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { setUpWorkspace } from './setup.js';
import type { Workspace } from './workspace.js';

const dir = useTempDir();
const logged = useMachSandbox();

/** A step that appends its name, working directory and environment to `setup.log` in the project. */
const noting = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  name,
  command: [
    process.execPath,
    '-e',
    `require('node:fs').appendFileSync(require('node:path').join(process.env.FIREFORGE_PROJECT_ROOT, 'setup.log'), ` +
      `[${JSON.stringify(name)}, process.cwd(), process.env.FIREFORGE_ENGINE].join(' ') + '\\n')`,
  ],
  ...extra,
});

async function workspaceWith(setup: unknown[]): Promise<Workspace> {
  const project = await makeEngineProject(dir(), { config: { workspace: { setup } } });
  return makeProjectEngine(project);
}

const ran = async (workspace: Workspace): Promise<string[]> =>
  (await readFile(join(workspace.project.root, 'setup.log'), 'utf8').catch(() => ''))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => line.split(' ')[0] ?? '');

describe('workspace setup', () => {
  it('does nothing for a project that declares no step', async () => {
    const workspace = await makeProjectEngine(await makeEngineProject(dir()));
    expect(await setUpWorkspace(workspace)).toEqual([]);
  });

  it('runs each step once, in order, in the engine directory, and names the engine and the project', async () => {
    const workspace = await workspaceWith([noting('tools'), noting('more')]);
    expect(await setUpWorkspace(workspace)).toEqual(['tools', 'more']);
    const [first] = (await readFile(join(workspace.project.root, 'setup.log'), 'utf8')).split('\n');
    const [name, cwd, engine] = (first ?? '').split(' ');
    expect(name).toBe('tools');
    expect(cwd?.endsWith(join('project', 'engine'))).toBe(true);
    expect(engine).toBe(workspace.engineDir);
    expect(logged()).toContain('running setup step "tools"');
    // A workspace that is set up is left alone.
    expect(await setUpWorkspace(workspace)).toEqual([]);
    expect(await ran(workspace)).toEqual(['tools', 'more']);
  });

  it('runs a step again when one of its inputs changes, appears or goes', async () => {
    const workspace = await workspaceWith([
      noting('tools', { inputs: ['package-lock.json', 'missing.json'] }),
      noting('other'),
    ]);
    await writeFile(join(workspace.engineDir, 'package-lock.json'), '{"a":1}\n');
    expect(await setUpWorkspace(workspace)).toEqual(['tools', 'other']);
    expect(await setUpWorkspace(workspace)).toEqual([]);
    await writeFile(join(workspace.engineDir, 'package-lock.json'), '{"a":2}\n');
    expect(await setUpWorkspace(workspace)).toEqual(['tools']);
    await writeFile(join(workspace.engineDir, 'missing.json'), '{}\n');
    expect(await setUpWorkspace(workspace)).toEqual(['tools']);
    await rm(join(workspace.engineDir, 'missing.json'));
    expect(await setUpWorkspace(workspace)).toEqual(['tools']);
    expect(await setUpWorkspace(workspace)).toEqual([]);
  });

  it('runs a later step in the same lease when an earlier step rewrote one of its inputs', async () => {
    // "lock" derives a file from its own input; "install" reads what "lock" derived.
    const derive = {
      name: 'lock',
      command: [
        process.execPath,
        '-e',
        "const fs = require('node:fs'); fs.writeFileSync('derived.lock', fs.readFileSync('source.json'))",
      ],
      inputs: ['source.json'],
    };
    const workspace = await workspaceWith([
      derive,
      noting('install', { inputs: ['derived.lock'] }),
    ]);
    await writeFile(join(workspace.engineDir, 'source.json'), '{"a":1}\n');
    expect(await setUpWorkspace(workspace)).toEqual(['lock', 'install']);
    expect(await setUpWorkspace(workspace)).toEqual([]);
    // Only "lock" is owed as the engine stands; what it writes makes "install" owed.
    await writeFile(join(workspace.engineDir, 'source.json'), '{"a":2}\n');
    expect(await setUpWorkspace(workspace)).toEqual(['lock', 'install']);
    expect(await setUpWorkspace(workspace)).toEqual([]);
  });

  it('runs a step again when its command changes', async () => {
    const workspace = await workspaceWith([noting('tools')]);
    expect(await setUpWorkspace(workspace)).toEqual(['tools']);
    const step = noting('tools');
    const changed = { ...step, command: [...(step['command'] as string[]), 'another-argument'] };
    // The same project directory and engine, declared anew.
    const project = await makeEngineProject(dir(), { config: { workspace: { setup: [changed] } } });
    expect(await setUpWorkspace({ ...workspace, project })).toEqual(['tools']);
    expect(await setUpWorkspace({ ...workspace, project })).toEqual([]);
  });

  it('stops with the end of the output of a step that fails, and runs it again next time', async () => {
    const workspace = await workspaceWith([
      noting('first'),
      {
        name: 'broken',
        command: [
          process.execPath,
          '-e',
          'console.log("line one"); console.error("npm ERR! boom"); process.exit(3)',
        ],
      },
      noting('never'),
    ]);
    const failure = await setUpWorkspace(workspace).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 'workspace-setup-failed',
      exitCode: ExitCode.INCONCLUSIVE,
      message: expect.stringMatching(
        /^Setup step "broken" of workspace "engine" exited 3:\n {2}line one\n {2}npm ERR! boom$/
      ) as string,
      hint: expect.stringContaining('workspace.setup') as string,
    });
    expect(await ran(workspace)).toEqual(['first']);
    // What succeeded is kept; the failed step and the ones after it are still owed.
    await expect(setUpWorkspace(workspace)).rejects.toMatchObject({
      code: 'workspace-setup-failed',
    });
    expect(await ran(workspace)).toEqual(['first']);
  });

  it('fails a step that runs past its timeout, and one whose program does not exist', async () => {
    const slow = await workspaceWith([
      {
        name: 'slow',
        command: [process.execPath, '-e', 'setTimeout(() => {}, 60000)'],
        timeout: 1,
      },
    ]);
    await expect(setUpWorkspace(slow)).rejects.toMatchObject({
      code: 'workspace-setup-failed',
      message: expect.stringContaining('did not finish within 1s') as string,
    });
    await writeTree(join(dir(), 'second'), {});
    const project = await makeEngineProject(join(dir(), 'second'), {
      config: {
        workspace: { setup: [{ name: 'absent', command: ['fireforge-no-such-program'] }] },
      },
    });
    await expect(setUpWorkspace(await makeProjectEngine(project))).rejects.toMatchObject({
      code: 'workspace-setup-failed',
      exitCode: ExitCode.INCONCLUSIVE,
    });
  });
});
