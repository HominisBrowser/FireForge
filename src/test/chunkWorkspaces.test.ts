// SPDX-License-Identifier: EUPL-1.2
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { Workspace } from '../engine/workspace.js';
import { git } from '../testing/git.js';
import { useTempDir } from '../testing/temp.js';
import {
  type ChunkWorkspacePool,
  createHelperWorkspaces,
  detectAllEngineMoves,
  withChunkWorkspace,
} from './chunkWorkspaces.js';

const dir = useTempDir();

async function makeEngineWorkspace(name: string, content: string): Promise<Workspace> {
  const engineDir = join(dir(), name, 'engine');
  await mkdir(engineDir, { recursive: true });
  await git(engineDir, ['init', '-q']);
  await git(engineDir, ['config', 'user.email', 'test@example.com']);
  await git(engineDir, ['config', 'user.name', 'Test']);
  await writeFile(join(engineDir, 'a.js'), content);
  await git(engineDir, ['add', 'a.js']);
  await git(engineDir, ['commit', '-qm', 'init']);
  return { name, engineDir } as unknown as Workspace;
}

describe('chunkWorkspaces', () => {
  it('runs directly on primary when no chunk pool is supplied', async () => {
    const primary = await makeEngineWorkspace('w1', 'const a = 1;\n');
    const seen = await withChunkWorkspace(primary, undefined, undefined, (ws) =>
      Promise.resolve(ws.name)
    );
    expect(seen).toBe('w1');
  });

  it('prepares helpers per chunk, ends each harness immediately, and checks post-run drift across helpers', async () => {
    const primary = await makeEngineWorkspace('w1', 'const a = 1;\n');
    const helper = await makeEngineWorkspace('w2', 'const a = 1;\n');
    const primaryTree = (await git(primary.engineDir, ['rev-parse', 'HEAD^{tree}'])).trim();
    const buildFlags: boolean[] = [];
    let endedCount = 0;
    const helpers = createHelperWorkspaces(
      primaryTree,
      (_ws, { buildVerified }) => {
        buildFlags.push(buildVerified);
        return Promise.resolve({
          ended: () => {
            endedCount += 1;
          },
        });
      },
      { skipLeftovers: true }
    );
    let released = 0;
    const pool: ChunkWorkspacePool = {
      maxWorkspaces: 2,
      acquire: () =>
        Promise.resolve({
          workspace: helper,
          release: () => {
            released += 1;
          },
        }),
    };
    const first = await withChunkWorkspace(primary, pool, helpers, (ws) => {
      // Harness is active while the chunk runs, not yet ended.
      expect(endedCount).toBe(0);
      return Promise.resolve(ws.name);
    });
    expect(first).toBe('w2');
    expect(endedCount).toBe(1);
    expect(released).toBe(1);

    // Second chunk reuses verified tree and skips redundant build staleness checks, ending again on finish.
    await withChunkWorkspace(primary, pool, helpers, (ws) => Promise.resolve(ws.name));
    expect(buildFlags).toEqual([false, true]);
    expect(endedCount).toBe(2);
    expect(helpers.used().map((entry) => entry.workspace.name)).toEqual(['w2']);

    expect(await detectAllEngineMoves(primary, primaryTree, helpers.used(), false)).toBeUndefined();
    // Mutating the helper engine after execution is detected as post-run drift.
    await writeFile(join(helper.engineDir, 'a.js'), 'const a = 2;\n');
    expect(await detectAllEngineMoves(primary, primaryTree, helpers.used(), false)).toEqual([
      'a.js',
    ]);
    expect(await detectAllEngineMoves(primary, primaryTree, helpers.used(), true)).toBeUndefined();
  });

  it('quarantines a helper whose tree mismatches or whose preparation fails and falls back to the owner', async () => {
    const primary = await makeEngineWorkspace('w1', 'const a = 1;\n');
    const mismatched = await makeEngineWorkspace('w2', 'const a = 999;\n');
    const broken = await makeEngineWorkspace('w3', 'const a = 1;\n');
    const primaryTree = (await git(primary.engineDir, ['rev-parse', 'HEAD^{tree}'])).trim();
    let endedCount = 0;
    const helpers = createHelperWorkspaces(
      primaryTree,
      (ws) => {
        if (ws.name === 'w3') return Promise.reject(new Error('build-stale'));
        return Promise.resolve({
          ended: () => {
            endedCount += 1;
          },
        });
      },
      { skipLeftovers: true }
    );
    const quarantined: string[] = [];
    const sequence = [mismatched, broken, primary];
    let leasesReleased = 0;
    const pool: ChunkWorkspacePool = {
      maxWorkspaces: 3,
      quarantine: (ws) => {
        quarantined.push(ws.name);
      },
      acquire: () => {
        const workspace = sequence.shift() ?? primary;
        return Promise.resolve({
          workspace,
          release: () => {
            leasesReleased += 1;
          },
        });
      },
    };
    const run = vi.fn((ws: Workspace) => Promise.resolve(ws.name));
    const ranOn = await withChunkWorkspace(primary, pool, helpers, run);
    expect(ranOn).toBe('w1');
    // Neither mismatched w2 nor broken w3 ever executed tests; both were quarantined and released.
    expect(run).toHaveBeenCalledTimes(1);
    expect(quarantined).toEqual(['w2', 'w3']);
    expect(helpers.isQuarantined(mismatched)).toBe(true);
    expect(helpers.isQuarantined(broken)).toBe(true);
    expect(helpers.used()).toEqual([]);
    expect(endedCount).toBe(1);
    expect(leasesReleased).toBe(3);
  });
});
