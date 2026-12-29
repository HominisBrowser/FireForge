// SPDX-License-Identifier: EUPL-1.2
/**
 * A change a command that died left applied in a workspace's engine (a
 * negative control's mutation, an import or a component deployment cut short)
 * is taken back by the next command that takes the workspace, before anything
 * judges or builds the engine.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { exists } from '../kernel/fs.js';
import {
  makeEngineProject,
  makeProjectEngine,
  makeSourceProject,
  useMachSandbox,
} from '../testing/engine.js';
import { CONTROL_JOURNAL, leaveMutation } from '../testing/source.js';
import { useTempDir } from '../testing/temp.js';
import { withWorkspace } from './workspace.js';

const dir = useTempDir();
const logged = useMachSandbox();

/** The journals of an import and a component deployment in a workspace's state directory. */
const IMPORT = { file: 'engine.journal', label: 'the patch queue import' };
const DEPLOYMENT = { file: 'furnace-deployment.journal', label: 'the component deployment' };

describe('a mutation left applied in a workspace', () => {
  it('is put back by the next lease of a pool workspace instead of reading as drift', async () => {
    const project = await makeSourceProject(dir(), { files: { 'src/browser/new.js': 'A\n' } });
    const engine = await withWorkspace(project, { command: 'test' }, async (workspace) => {
      await leaveMutation(workspace, 'browser/new.js', 'mutated\n');
      return workspace.engineDir;
    });
    expect(await readFile(join(engine, 'browser/new.js'), 'utf8')).toBe('mutated\n');
    await withWorkspace(project, { command: 'build' }, async (workspace) => {
      expect(await readFile(join(workspace.engineDir, 'browser/new.js'), 'utf8')).toBe('A\n');
    });
  });

  it.each([CONTROL_JOURNAL, IMPORT])(
    'is put back before a command works in a patch-mode engine: $label',
    async (kind) => {
      const project = await makeEngineProject(dir());
      const made = await makeProjectEngine(project, { 'browser/extra.js': 'original\n' });
      await leaveMutation(made, 'browser/extra.js', 'mutated\n', kind);
      await withWorkspace(project, { command: 'build' }, async (workspace) => {
        expect(await readFile(join(workspace.engineDir, 'browser/extra.js'), 'utf8')).toBe(
          'original\n'
        );
      });
    }
  );
});

describe('a component deployment cut short in a pool workspace', () => {
  const JAR = 'toolkit/content/jar.mn';

  /** Leases the project's workspace and leaves a deployment that had rewritten jar.mn when it died. */
  async function leaveDeployment(
    project: Awaited<ReturnType<typeof makeSourceProject>>
  ): Promise<{ file: string; before: string; journal: string }> {
    return withWorkspace(project, { command: 'check' }, async (workspace) => {
      const file = join(workspace.engineDir, JAR);
      const before = await readFile(file, 'utf8');
      await leaveMutation(workspace, JAR, 'half deployed\n', DEPLOYMENT);
      return { file, before, journal: join(workspace.stateDir, DEPLOYMENT.file) };
    });
  }

  it('is undone by the next lease before the checkout is materialized, and the command runs', async () => {
    // The checkout owns the registration file, so the half-made change would read as drift.
    const project = await makeSourceProject(dir(), {
      files: { [`src/${JAR}`]: 'owned\n', 'src/browser/new.js': 'A\n' },
    });
    const left = await leaveDeployment(project);
    expect(left.before).toBe('owned\n');
    expect(await readFile(left.file, 'utf8')).toBe('half deployed\n');
    await withWorkspace(project, { command: 'check' }, async (workspace) => {
      expect(await readFile(join(workspace.engineDir, JAR), 'utf8')).toBe(left.before);
      expect(await readFile(join(workspace.engineDir, 'browser/new.js'), 'utf8')).toBe('A\n');
    });
    expect(await exists(left.journal)).toBe(false);
    expect(logged()).toContain('Undid an interrupted run of the component deployment');
  });

  it('keeps the journal and names "doctor --recover" when a file it wrote was edited since', async () => {
    const project = await makeSourceProject(dir());
    const left = await leaveDeployment(project);
    await writeFile(left.file, 'edited since\n');
    await expect(
      withWorkspace(project, { command: 'check' }, () => Promise.resolve())
    ).rejects.toMatchObject({
      code: 'journal-conflict',
      hint: expect.stringMatching(
        /furnace-deployment\.journal.*"fireforge doctor --recover".*"fireforge workspace repair \w+"/s
      ) as string,
    });
    expect(await exists(left.journal)).toBe(true);
    expect(await readFile(left.file, 'utf8')).toBe('edited since\n');
  });
});
