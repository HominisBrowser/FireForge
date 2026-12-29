// SPDX-License-Identifier: EUPL-1.2
/**
 * Commands that step back beside a landing gate. A script stands for the
 * program that is started again.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { getPriority } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withLock } from '../kernel/lock.js';
import { configureLog, type LogConfig } from '../kernel/log.js';
import { hostPaths } from '../project/project.js';
import { makeEngineProject, makeSourceProject } from '../testing/engine.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { runBesideLanding } from './besideLanding.js';

const dir = useTempDir();
const home = (): string => join(dir(), 'home');
const started = (): string => join(dir(), 'started.json');

let previous: LogConfig = {};
beforeEach(() => {
  previous = configureLog({ write: () => undefined });
});
afterEach(() => {
  configureLog(previous);
});

/** The exit code of the command line as `runBesideLanding` ran it, and what the program it started saw. */
async function invoke(
  root: string,
  argv: readonly string[],
  env: Record<string, string> = {}
): Promise<{ code: number | undefined; saw?: Record<string, unknown> }> {
  const script = join(dir(), 'program.mjs');
  await writeFile(
    script,
    `import { writeFileSync } from 'node:fs';
import { getPriority } from 'node:os';
const { FIREFORGE_LOWERED: lowered, FIREFORGE_HOME: home } = process.env;
writeFileSync(${JSON.stringify(started())}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), lowered, home, nice: getPriority() }));
process.exit(7);
`
  );
  const code = await runBesideLanding([process.execPath, script], {
    argv,
    cwd: root,
    env: { FIREFORGE_HOME: home(), ...env },
  });
  const saw = await readFile(started(), 'utf8').catch(() => undefined);
  return {
    code,
    ...(saw === undefined ? {} : { saw: JSON.parse(saw) as Record<string, unknown> }),
  };
}

/** Runs `body` as another process than the landing gate, which holds the host's mark. */
async function besideLanding<T>(body: () => Promise<T>): Promise<T> {
  const mark = join(hostPaths({ FIREFORGE_HOME: home() }).locks, 'landing');
  const { pid } = process;
  return withLock(mark, { mode: 'shared' }, async () => {
    const pretended = vi.spyOn(process, 'pid', 'get').mockReturnValue(pid + 1);
    vi.stubEnv('FIREFORGE_ACTIVE_GATE_PID', '');
    try {
      return await body();
    } finally {
      pretended.mockRestore();
      vi.unstubAllEnvs();
    }
  });
}

const yielding = (yieldToGate: boolean): Promise<void> =>
  writeTree(home(), { 'host.json': JSON.stringify({ yieldToGate }) });

describe('runBesideLanding', () => {
  it('starts the same command line again at utility priority and ends with its exit code', async () => {
    const { root } = await makeSourceProject(dir());
    await yielding(true);
    const { code, saw } = await besideLanding(() => invoke(root, ['lint', '--json', 'browser']));
    expect(code).toBe(7);
    expect(saw).toMatchObject({
      argv: ['lint', '--json', 'browser'],
      lowered: '1',
      home: home(),
    });
    // Where the priority shows as a nice value. macOS keeps it apart from that one.
    if (process.platform === 'linux') expect(saw?.['nice']).toBeGreaterThan(getPriority());
  });

  it('leaves a command where it is without a landing gate, and the one that was started again', async () => {
    const { root } = await makeSourceProject(dir());
    await yielding(true);
    expect(await invoke(root, ['lint'])).toEqual({ code: undefined });
    await besideLanding(async () => {
      expect(await invoke(root, ['lint'], { FIREFORGE_LOWERED: '1' })).toEqual({ code: undefined });
      await yielding(false);
      expect(await invoke(root, ['lint'])).toEqual({ code: undefined });
    });
  });

  it('starts no command that way that takes a lock a gate may wait for', async () => {
    const source = await makeSourceProject(dir());
    const patches = await makeEngineProject(dir(), {}, 'patches');
    await yielding(true);
    await besideLanding(async () => {
      for (const command of ['typecheck', 'check', 'test', 'build', 'gate']) {
        expect(await invoke(source.root, [command])).toEqual({ code: undefined });
      }
      // Reading the engine of a patch queue holds its lock.
      expect(await invoke(patches.root, ['lint'])).toEqual({ code: undefined });
      // What is wrong with the project is the command's own to say.
      expect(await invoke(dir(), ['lint'])).toEqual({ code: undefined });
    });
  });
});
