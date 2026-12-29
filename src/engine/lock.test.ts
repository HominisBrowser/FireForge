// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { sleep } from '../kernel/time.js';
import type { PatchProject } from '../project/project.js';
import { makeEngineProject, useMachSandbox } from '../testing/engine.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { withEngineLock, withProjectWorkspace } from './workspace.js';

const dir = useTempDir();
useMachSandbox();

describe('withEngineLock', () => {
  it('lets readers overlap and keeps a writer out while they hold it', async () => {
    const project = { paths: { stateDir: dir() } };
    const order: string[] = [];
    await withEngineLock(project, { command: 'status', mode: 'shared' }, async () => {
      await withEngineLock(project, { command: 'verify', mode: 'shared' }, async () => {
        order.push('two readers');
        await Promise.resolve();
      });
      await expect(
        withEngineLock(project, { command: 'import', waitMs: 1000 }, async () => {
          await Promise.resolve();
        })
      ).rejects.toMatchObject({
        code: 'lock-timeout',
        message: expect.stringContaining('command=status') as string,
      });
    });
    await withEngineLock(project, { command: 'import' }, async () => {
      order.push('writer');
      await Promise.resolve();
    });
    expect(order).toEqual(['two readers', 'writer']);
  });
});

describe('withProjectWorkspace', () => {
  it('waits for a download that is putting the engine in place, and refuses without an engine', async () => {
    const project = (await makeEngineProject(dir())) as PatchProject;
    const enter = (): Promise<string> =>
      withProjectWorkspace(project, { command: 'build' }, (workspace) =>
        Promise.resolve(workspace.name)
      );
    await expect(enter()).rejects.toMatchObject({ code: 'engine-missing' });
    let waiting: Promise<string> | undefined;
    await withEngineLock(project, { command: 'download' }, async () => {
      waiting = enter();
      waiting.catch(() => undefined);
      await sleep(200);
      await writeTree(project.paths.engine, { mach: '' });
    });
    expect(await waiting).toBe('engine');
  });
});
