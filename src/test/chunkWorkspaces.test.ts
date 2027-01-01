// SPDX-License-Identifier: EUPL-1.2
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { Workspace } from '../engine/workspace.js';
import { git } from '../testing/git.js';
import { useTempDir } from '../testing/temp.js';
import {
  createHelperWorkspaces,
  detectAllEngineMoves,
  withUnitBrowser,
} from './chunkWorkspaces.js';
import type { UnitBrowsers } from './unitLine.js';

const dir = useTempDir();
const UNIT = { weight: 1, home: false };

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
    const pool: UnitBrowsers = {
      quarantine: () => undefined,
      acquire: () =>
        Promise.resolve({
          workspace: helper,
          waited: false,
          release: () => {
            released += 1;
          },
        }),
    };
    const first = await withUnitBrowser(UNIT, primary, pool, helpers, (ws) => {
      // Harness is active while the chunk runs, not yet ended.
      expect(endedCount).toBe(0);
      return Promise.resolve(ws.name);
    });
    expect(first).toBe('w2');
    expect(endedCount).toBe(1);
    expect(released).toBe(1);

    // Second chunk reuses verified tree and skips redundant build staleness checks, ending again on finish.
    await withUnitBrowser(UNIT, primary, pool, helpers, (ws) => Promise.resolve(ws.name));
    expect(buildFlags).toEqual([false, true]);
    expect(endedCount).toBe(2);
    expect(helpers.used().map((entry) => entry.workspace.name)).toEqual(['w2']);

    expect(await detectAllEngineMoves(primary, primaryTree, helpers.used())).toBeUndefined();
    // Mutating the helper engine after execution is detected as post-run drift.
    await writeFile(join(helper.engineDir, 'a.js'), 'const a = 2;\n');
    expect(await detectAllEngineMoves(primary, primaryTree, helpers.used())).toEqual(['a.js']);
  });

  it('quarantines a helper whose tree mismatches or whose preparation fails and falls back to the owner', async () => {
    const primary = await makeEngineWorkspace('w1', 'const a = 1;\n');
    const mismatched = await makeEngineWorkspace('w2', 'const a = 999;\n');
    const broken = await makeEngineWorkspace('w3', 'const a = 1;\n');
    const primaryTree = (await git(primary.engineDir, ['rev-parse', 'HEAD^{tree}'])).trim();
    // As a run that was told its own engine's tree passes them.
    const options = { skipLeftovers: true, knownEngineTree: primaryTree };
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
      options
    );
    const quarantined: string[] = [];
    const sequence = [mismatched, broken, primary];
    let leasesReleased = 0;
    const pool: UnitBrowsers = {
      quarantine: (ws) => {
        quarantined.push(ws.name);
      },
      acquire: () => {
        const workspace = sequence.shift() ?? primary;
        return Promise.resolve({
          workspace,
          waited: false,
          release: () => {
            leasesReleased += 1;
          },
        });
      },
    };
    const run = vi.fn((ws: Workspace) => Promise.resolve(ws.name));
    const ranOn = await withUnitBrowser(UNIT, primary, pool, helpers, run);
    expect(ranOn).toBe('w1');
    // Neither mismatched w2 nor broken w3 ever executed tests; both were quarantined and released.
    expect(run).toHaveBeenCalledTimes(1);
    expect(quarantined).toEqual(['w2', 'w3']);
    expect(helpers.used()).toEqual([]);
    expect(endedCount).toBe(1);
    expect(leasesReleased).toBe(3);
  });
});
