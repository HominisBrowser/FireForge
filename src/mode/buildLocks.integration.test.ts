// SPDX-License-Identifier: EUPL-1.2
/**
 * Builds in leased pool workspaces against the host's compile locks: a UI
 * build takes none, and a compile that waits for them holds no build slot
 * and, where its command lets it, no workspace either.
 */
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ensureBuilt } from '../engine/build.js';
import { readHostLocks } from '../engine/hostLocks.js';
import { readPoolWaiters } from '../engine/poolQueue.js';
import { temporaryTransaction } from '../kernel/journal.js';
import { acquireLock, type HeldLock } from '../kernel/lock.js';
import type { SourceProject } from '../project/project.js';
import { makeSourceProject, useMachSandbox } from '../testing/engine.js';
import { readMachLog, scriptMach } from '../testing/firefox.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { withWorkspace } from './workspace.js';

const dir = useTempDir();
const logged = useMachSandbox();

/** A wait long enough for any step of these tests, short enough that a wait that never ends fails the test. */
const WAIT_MS = 30_000;

const CPP = 'dom/base/Thing.cpp';
const SCRIPT = 'browser/base/content/added.js';

/** A checkout whose workspace holds a recorded build of what it holds now. */
async function builtCheckout(name = 'project'): Promise<SourceProject> {
  const project = await makeSourceProject(dir(), { files: { [`src/${SCRIPT}`]: 'A\n' } }, name);
  await withWorkspace(project, { command: 'build' }, (workspace) =>
    ensureBuilt(workspace, { build: true })
  );
  return project;
}

/** Holds the quiet lock as a quiet gate entry of another command does. */
const holdQuiet = (project: SourceProject): Promise<HeldLock> =>
  acquireLock(join(project.host.locks, 'quiet'), { info: { command: 'gate' } });

/** Starts the build a `test` runs first, in a lease that may be given back. */
const testBuild = (
  project: SourceProject
): Promise<{ kind: string | undefined; engineDir: string }> =>
  withWorkspace(project, { command: 'test', giveBack: true, waitMs: WAIT_MS }, async (leased) => ({
    kind: (await ensureBuilt(leased, { build: true, waitMs: WAIT_MS }))?.kind,
    engineDir: leased.engineDir,
  }));

const builds = async (engineDir: string): Promise<string[]> =>
  (await readMachLog(engineDir))
    .map((call) => call.args.join(' '))
    .filter((args) => args.startsWith('build'));

describe('a build while a quiet run holds the host', () => {
  it('runs a UI build without waiting, and takes no build slot for it', async () => {
    const project = await builtCheckout();
    const quiet = await holdQuiet(project);
    try {
      await writeTree(project.root, { [`src/${SCRIPT}`]: 'B\n' });
      const built = await testBuild(project);
      expect(built.kind).toBe('ui');
      expect((await builds(built.engineDir)).at(-1)).toBe('build faster');
      const locks = await readHostLocks(project.host);
      expect(locks.quiet.holders).toMatchObject([{ mode: 'exclusive', info: { command: 'gate' } }]);
      expect(locks.build.holders).toEqual([]);
    } finally {
      await quiet.release();
    }
  });

  it('gives the workspace back while a compile waits, holds no build slot meanwhile, and brings the workspace back to the checkout before it compiles', async () => {
    const project = await builtCheckout();
    const other = await makeSourceProject(
      dir(),
      { files: { 'src/browser/other.js': 'O\n' } },
      'other'
    );
    const quiet = await holdQuiet(project);
    let compiling: ReturnType<typeof testBuild> | undefined;
    try {
      await writeTree(project.root, { [`src/${CPP}`]: 'int thing;\n' });
      compiling = testBuild(project);
      await waitUntil(
        async () => (await readHostLocks(project.host)).quiet.waiting === 1,
        'the compile to wait for the quiet lock'
      );
      // Waiting for the quiet lock, the compile holds neither a build slot nor its workspace.
      expect((await readHostLocks(project.host)).build.holders).toEqual([]);
      const engineDir = await withWorkspace(
        other,
        { command: 'test', workspace: 'w1', waitMs: 0 },
        (leased) => Promise.resolve(leased.engineDir)
      );
      // Another checkout's lease brought the engine to its own files.
      await expect(readFile(join(engineDir, CPP), 'utf8')).rejects.toThrow();
      expect(await readFile(join(engineDir, 'browser/other.js'), 'utf8')).toBe('O\n');
    } finally {
      await quiet.release();
    }
    const built = await compiling;
    expect(built.kind).toBe('full');
    // Taken again, the workspace holds this checkout's files once more, and the compile built them.
    expect(await readFile(join(built.engineDir, CPP), 'utf8')).toBe('int thing;\n');
    await expect(readFile(join(built.engineDir, 'browser/other.js'), 'utf8')).rejects.toThrow();
    expect((await builds(built.engineDir)).at(-1)).toBe('build');
    expect(logged()).toContain('is given back while this build waits');
    const locks = await readHostLocks(project.host);
    expect(locks.build.holders).toEqual([]);
    expect(locks.quiet.holders).toEqual([]);
  });

  it('chooses the build anew once it has the workspace back, and runs a UI build without the locks', async () => {
    const project = await builtCheckout();
    const engineDir = join(project.host.workspaces, 'w1', 'engine');
    const quiet = await holdQuiet(project);
    let compiling: ReturnType<typeof testBuild> | undefined;
    try {
      await writeTree(project.root, { [`src/${CPP}`]: 'int thing;\n' });
      compiling = testBuild(project);
      await waitUntil(
        async () => (await readHostLocks(project.host)).quiet.waiting === 1,
        'the compile to wait for the quiet lock'
      );
      await rm(join(project.root, 'src', CPP));
      await writeTree(project.root, { [`src/${SCRIPT}`]: 'B\n' });
      await scriptMach(engineDir, 'build', { waitFor: '.mach-state/go' });
    } finally {
      await quiet.release();
    }
    await waitUntil(async () => (await builds(engineDir)).length === 2, 'the build to start');
    const locks = await readHostLocks(project.host);
    await writeTree(engineDir, { '.mach-state/go': '' });
    expect((await compiling).kind).toBe('ui');
    expect((await builds(engineDir)).at(-1)).toBe('build faster');
    expect(locks.quiet.holders).toEqual([]);
    expect(locks.build.holders).toEqual([]);
  });

  it('lets the locks go and waits for the workspace when another command took it meanwhile', async () => {
    const project = await builtCheckout();
    const quiet = await holdQuiet(project);
    let leave = (): void => undefined;
    let holder: Promise<void> | undefined;
    let compiling: ReturnType<typeof testBuild> | undefined;
    try {
      await writeTree(project.root, { [`src/${CPP}`]: 'int thing;\n' });
      compiling = testBuild(project);
      await waitUntil(
        async () => (await readHostLocks(project.host)).quiet.waiting === 1,
        'the compile to wait for the quiet lock'
      );
      let entered = (): void => undefined;
      const inside = new Promise<void>((resolve) => (entered = resolve));
      holder = withWorkspace(project, { command: 'check', workspace: 'w1', waitMs: 0 }, () => {
        entered();
        return new Promise<void>((resolve) => (leave = resolve));
      });
      await inside;
    } finally {
      await quiet.release();
    }
    // The compile came by the locks and found its workspace taken: it holds no lock while it waits for the workspace.
    await waitUntil(
      async () => (await readPoolWaiters(project.host)).length === 1,
      'the compile to wait for its workspace'
    );
    const locks = await readHostLocks(project.host);
    expect(locks.build.holders).toEqual([]);
    expect(locks.quiet.holders).toEqual([]);
    leave();
    await holder;
    const built = await compiling;
    expect(built.kind).toBe('full');
    expect(await readFile(join(built.engineDir, CPP), 'utf8')).toBe('int thing;\n');
  });

  it('keeps a workspace that holds a change only the command can undo, and waits for the locks with it', async () => {
    const project = await builtCheckout();
    const quiet = await holdQuiet(project);
    let compiling: Promise<string | undefined> | undefined;
    try {
      compiling = withWorkspace(
        project,
        { command: 'test', giveBack: true, waitMs: WAIT_MS },
        (leased) =>
          temporaryTransaction(
            join(leased.stateDir, 'journals', 'negative-control'),
            'a negative control',
            async (tx) => {
              await tx.write(join(leased.engineDir, CPP), 'int mutated;\n');
              return (await ensureBuilt(leased, { build: true, waitMs: WAIT_MS }))?.kind;
            }
          )
      );
      await waitUntil(
        async () => (await readHostLocks(project.host)).quiet.waiting === 1,
        'the compile to wait for the quiet lock'
      );
      expect((await readHostLocks(project.host)).build.holders).toEqual([]);
      await expect(
        withWorkspace(project, { command: 'check', workspace: 'w1', waitMs: 0 }, () =>
          Promise.resolve()
        )
      ).rejects.toMatchObject({ code: 'lock-timeout' });
    } finally {
      await quiet.release();
    }
    expect(await compiling).toBe('full');
  });
});
