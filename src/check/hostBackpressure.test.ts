// SPDX-License-Identifier: EUPL-1.2
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode, type FireForgeError } from '../kernel/errors.js';
import { hostPaths, type Project } from '../project/project.js';
import { useTempDir } from '../testing/temp.js';
import { waitForHostCapacity } from './hostBackpressure.js';

const dir = useTempDir();

async function projectWithHostConfig(hostConfig: Record<string, unknown>): Promise<Project> {
  const home = join(dir(), 'home');
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'host.json'), JSON.stringify(hostConfig));
  return {
    root: dir(),
    host: hostPaths({ FIREFORGE_HOME: home }),
    checkout: {},
  } as unknown as Project;
}

describe('waitForHostCapacity', () => {
  it('returns immediately when neither yieldToGate nor maxLoadFactor is configured', async () => {
    const project = await projectWithHostConfig({});
    let called = false;
    const result = await waitForHostCapacity(project, {
      label: 'test run',
      activeGate: () => {
        called = true;
        return Promise.resolve(true);
      },
    });
    expect(called).toBe(false);
    expect(result).toEqual({ waitedMs: 0, yieldedToGate: false, waitedForLoad: false });
  });

  it('waits until an active landing gate finishes when yieldToGate is true', async () => {
    const project = await projectWithHostConfig({ yieldToGate: true });
    let checks = 0;
    const result = await waitForHostCapacity(project, {
      label: 'test run',
      waitMs: 5_000,
      pollMs: 15,
      activeGate: () => {
        checks += 1;
        return Promise.resolve(checks < 3);
      },
    });
    expect(checks).toBe(3);
    expect(result.yieldedToGate).toBe(true);
    expect(result.waitedForLoad).toBe(false);
  });

  it('throws lock-timeout when yieldToGate wait expires while a gate remains active', async () => {
    const project = await projectWithHostConfig({ yieldToGate: true });
    let caught: FireForgeError | undefined;
    try {
      await waitForHostCapacity(project, {
        label: 'feedback gate',
        waitMs: 40,
        pollMs: 15,
        activeGate: () => Promise.resolve(true),
      });
    } catch (error: unknown) {
      caught = error as FireForgeError;
    }
    expect(caught?.code).toBe('lock-timeout');
    expect(caught?.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
  });

  it('waits for host load to drop below maxLoadFactor * cpus, then proceeds', async () => {
    const project = await projectWithHostConfig({ maxLoadFactor: 1.5 });
    const samples = [
      { load: 20, cpus: 8 },
      { load: 16, cpus: 8 },
      { load: 10, cpus: 8 },
    ];
    let index = 0;
    const result = await waitForHostCapacity(project, {
      label: 'test run',
      waitMs: 5_000,
      pollMs: 15,
      load: () => samples[Math.min(index++, samples.length - 1)],
    });
    expect(index).toBe(3);
    expect(result.waitedForLoad).toBe(true);
    expect(result.yieldedToGate).toBe(false);
  });

  it('proceeds after maxLoadWaitMs instead of deadlocking when ambient load stays high', async () => {
    const project = await projectWithHostConfig({ maxLoadFactor: 1.0 });
    const result = await waitForHostCapacity(project, {
      label: 'test run',
      waitMs: 5_000,
      maxLoadWaitMs: 45,
      pollMs: 15,
      load: () => ({ load: 24, cpus: 8 }),
    });
    expect(result.waitedForLoad).toBe(true);
    expect(result.waitedMs).toBeGreaterThanOrEqual(40);
  });
});
