// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` from two worktrees of one repository, which share the verified ref:
 * a gate that can move it waits for the gate running from the other worktree
 * and is then judged against where that gate left the ref; one told to go
 * ahead moves it beside the running gate, which then starts no further entry
 * and ends `gate-ref-moved` with what passed recorded; `gate status` in either
 * worktree names the other's gate. A deep run of the verified commit, which
 * moves the deep ref alone, and a landing gate wait for neither; a deep run
 * that can move the verified ref waits for a landing gate. A ref rewound
 * under a running gate ends it, one advanced just before its own move does
 * not, and a gate killed outright leaves no turn held.
 */
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { readLockStatus } from '../kernel/lock.js';
import { isProcessAlive } from '../kernel/process/identity.js';
import { type HostPaths, hostPaths } from '../project/project.js';
import { cliJson as json, type CliResult, runCli, startCli } from '../testing/cli.js';
import { makeSourceProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import type { MachScript } from '../testing/firefox.js';
import { commitAll, git } from '../testing/git.js';
import { harnessScript, TEST_ENGINE_FILES, TEST_PATHS } from '../testing/harness.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';

/** Runs once before the next move of the verified ref by a gate, as another gate landing in that moment would. */
const beforeSwap = vi.hoisted(() => ({
  hook: undefined as ((repository: string) => Promise<void>) | undefined,
}));
vi.mock('../git/refs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../git/refs.js')>();
  return {
    ...actual,
    updateRef: async (...args: Parameters<typeof actual.updateRef>) => {
      const hook = beforeSwap.hook;
      if (hook !== undefined && args[1] === 'refs/fireforge/verified') {
        beforeSwap.hook = undefined;
        await hook(args[0]);
      }
      return actual.updateRef(...args);
    },
  };
});

const dir = useTempDir();
useMachSandbox();

const { browserA: A, browserB: B } = TEST_PATHS;
const REF = 'refs/fireforge/verified';

const HOLD =
  'import { existsSync, writeFileSync } from "node:fs";\n' +
  'const [, , ready, go] = process.argv;\n' +
  'writeFileSync(ready, "ready");\n' +
  'const until = Date.now() + 90000;\n' +
  'while (!existsSync(go) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));\n';

const host = (): HostPaths => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });

const cli = (root: string, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: root, env: { FIREFORGE_HOME: host().root } });

const refAt = async (root: string): Promise<string> =>
  (await git(root, ['rev-parse', '--verify', '--quiet', REF]).catch(() => '')).trim();

/** A gate result as recorded for a commit in a checkout. */
const recorded = async (
  root: string,
  commit: string
): Promise<{ pass: boolean; entries: { id: string; status: string; detail: string }[] }> =>
  JSON.parse(await readFile(join(root, '.fireforge', 'gate', commit, 'result.json'), 'utf8')) as {
    pass: boolean;
    entries: { id: string; status: string; detail: string }[];
  };

/**
 * A source project whose first commit is verified, and two worktrees of it:
 * `a` one commit ahead with a tool change, so its gate runs the lane that
 * holds until told to go and then lane b; `b` one commit ahead with a
 * document only, so its gate runs the check alone. `harness` adds to what the
 * harness of that lane does.
 */
async function twoWorktrees(
  options: { parent?: boolean; harness?: Partial<MachScript> } = {}
): Promise<{
  verified: string;
  a: { root: string; commit: string; lane: string };
  b: { root: string; commit: string };
  turn: string;
}> {
  await seedPristine(host(), {
    ...TEST_ENGINE_FILES,
    '.mach-state/script-mochitest.json': JSON.stringify({
      byArg: { [A]: { ...harnessScript([A]), ...options.harness }, [B]: harnessScript([B]) },
    }),
  });
  const hold = {
    id: 'a',
    files: [A],
    validate: { command: ['node', 'tools/hold.mjs', '{artifacts}/ready', '{artifacts}/go'] },
  };
  const project = await makeSourceProject(dir(), {
    files: { 'tools/hold.mjs': HOLD },
    config: {
      test: { mochitestPorts: 'auto' },
      gate: { lanes: [hold, { id: 'b', files: [B] }], documents: ['docs/**'] },
    },
  });
  // With `parent`, the verified commit has one, for a ref rewound to it.
  if (options.parent === true) {
    await writeTree(project.root, { 'docs/start.md': 'start\n' });
    await commitAll(project.root, 'a start');
  }
  const verified = (await git(project.root, ['rev-parse', 'HEAD'])).trim();
  await git(project.root, ['update-ref', REF, verified]);
  const rootA = join(dir(), 'project-a');
  const rootB = join(dir(), 'project-b');
  await git(project.root, ['worktree', 'add', '--quiet', rootA, '-b', 'a']);
  await git(project.root, ['worktree', 'add', '--quiet', rootB, '-b', 'b']);
  await writeTree(rootA, { 'tools/script.mjs': 'export {};\n' });
  const commitA = await commitAll(rootA, 'a tool');
  await writeTree(rootB, { 'docs/notes.md': 'words\n' });
  const commitB = await commitAll(rootB, 'a document');
  return {
    verified,
    a: {
      root: await realpath(rootA),
      commit: commitA,
      lane: join(rootA, '.fireforge', 'gate', commitA, 'lane-a'),
    },
    b: { root: await realpath(rootB), commit: commitB },
    turn: join(await realpath(project.root), '.git', 'fireforge', 'gate-turn'),
  };
}

describe('fireforge gate from two worktrees of one repository', () => {
  it('waits for the gate of the other worktree, naming it, and is judged against where that gate left the ref', async () => {
    const { verified, a, b, turn } = await twoWorktrees();
    const long = cli(a.root, 'gate', '--json');
    await waitUntil(() => exists(join(a.lane, 'ready')), 'the long gate to reach its lane');

    // Told not to wait, the short gate says who holds the turn and runs nothing.
    const impatient = await cli(b.root, 'gate', '--wait-lock', '0');
    expect(impatient.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
    expect(impatient.stderr).toMatch(
      new RegExp(
        `A gate that can move ${REF} is running from ${a.root}: commit ${a.commit.slice(0, 12)}, ` +
          `PID ${process.pid}, since \\S+, on lane:a \\(entry 3 of 4, since \\S+\\)\\. This gate waits for it to end`
      )
    );
    expect(await refAt(b.root)).toBe(verified);
    expect(await exists(join(b.root, '.fireforge', 'gate', b.commit))).toBe(false);

    // Left to wait, it waits in line and, once the long gate has moved the ref, refuses before any work.
    const short = cli(b.root, 'gate', '--json');
    await waitUntil(
      async () => (await readLockStatus(turn)).waiting >= 1,
      'the short gate to wait for the turn'
    );
    expect(await refAt(b.root)).toBe(verified);
    await writeFile(join(a.lane, 'go'), '');
    const ended = await long;
    expect(ended.exitCode).toBe(ExitCode.SUCCESS);
    // The gate waiting in the other worktree is named as one the move reached.
    expect(json(ended)).toMatchObject({
      outcome: 'verified',
      runningElsewhere: [
        { checkout: b.root, kind: 'full', commit: b.commit, descends: false, entries: [] },
      ],
    });
    const refused = await short;
    expect(refused.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(json(refused)).toMatchObject({
      code: 'gate-not-fast-forward',
      error: `${REF} is at ${a.commit}, which is not an ancestor of ${b.commit}.`,
    });
    expect(await refAt(b.root)).toBe(a.commit);
    expect(await exists(join(b.root, '.fireforge', 'gate', b.commit))).toBe(false);
  }, 180_000);

  it('shows the gate of the other worktree in gate status, which does not wait for it', async () => {
    const { a, b } = await twoWorktrees();
    const long = cli(a.root, 'gate', '--json');
    await waitUntil(() => exists(join(a.lane, 'ready')), 'the long gate to reach its lane');
    try {
      const status = await cli(b.root, 'gate', 'status', '--wait', '--wait-lock', '0', '--json');
      expect(status.exitCode).toBe(ExitCode.SUCCESS);
      expect(json(status)).toMatchObject({
        running: [],
        runningElsewhere: [
          {
            checkout: a.root,
            pid: process.pid,
            kind: 'full',
            commit: a.commit,
            entry: { id: 'lane:a', position: 3, total: 4 },
            entries: [{ id: 'lane:a', position: 3, total: 4 }],
          },
        ],
      });
      expect((await cli(b.root, 'gate', 'status')).stdout).toMatch(
        new RegExp(
          `^A gate of ${a.commit.slice(0, 12)} is running from ${a.root}: PID ${process.pid}, since \\S+, on lane:a \\(entry 3 of 4, since \\S+\\)\\.$`,
          'm'
        )
      );
      // In its own checkout the gate is listed as before, with the checkout added.
      expect(json(await cli(a.root, 'gate', 'status', '--json'))).toMatchObject({
        running: [{ pid: process.pid, commit: a.commit, onHead: true, checkout: a.root }],
        runningElsewhere: [],
      });
    } finally {
      await writeFile(join(a.lane, 'go'), '');
    }
    expect((await long).exitCode).toBe(ExitCode.SUCCESS);
  }, 180_000);

  it('goes ahead when allowed, names the gate it reached, and that gate starts no further entry', async () => {
    const { a, b } = await twoWorktrees();
    const long = cli(a.root, 'gate', '--json');
    await waitUntil(() => exists(join(a.lane, 'ready')), 'the long gate to reach its lane');

    const short = await cli(b.root, 'gate', '--allow-concurrent', '--json');
    expect(short.exitCode).toBe(ExitCode.SUCCESS);
    expect(short.stderr).toContain(`is running from ${a.root}: commit ${a.commit.slice(0, 12)}`);
    expect(short.stderr).toContain('--allow-concurrent: this gate goes ahead beside it');
    expect(json(short)).toMatchObject({
      outcome: 'verified',
      basis: 'documents',
      runningElsewhere: [
        {
          checkout: a.root,
          pid: process.pid,
          kind: 'full',
          commit: a.commit,
          descends: false,
          entry: { id: 'lane:a' },
        },
      ],
    });
    expect(await refAt(b.root)).toBe(b.commit);

    await writeFile(join(a.lane, 'go'), '');
    const ended = await long;
    expect(ended.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(json(ended)).toMatchObject({ code: 'gate-ref-moved' });
    expect(String(json(ended)['error'])).toContain(
      `it is at ${b.commit}, which ${a.commit} does not descend from`
    );
    expect(ended.stderr).toContain(
      `${REF} moved to ${b.commit.slice(0, 12)} while this gate ran, and ${a.commit.slice(0, 12)} does not descend from it: no further entry starts`
    );
    expect(await refAt(a.root)).toBe(b.commit);
    // Lane b never started; what ended before the move is recorded for the commit.
    const gateDir = join(a.root, '.fireforge', 'gate', a.commit);
    expect(await exists(join(gateDir, 'lane-b'))).toBe(false);
    const result = await recorded(a.root, a.commit);
    expect(result.entries.map((entry) => [entry.id, entry.status])).toEqual([
      ['check', 'pass'],
      ['build', 'pass'],
      ['lane:a', 'pass'],
      ['lane:b', 'skipped'],
    ]);
    expect(result.entries.at(-1)?.detail).toContain(`not started: ${REF} moved to`);
  }, 180_000);

  it('names the gates still running when it moves the ref, in its closing lines', async () => {
    const { a, b } = await twoWorktrees();
    const long = cli(a.root, 'gate', '--json');
    await waitUntil(() => exists(join(a.lane, 'ready')), 'the long gate to reach its lane');
    try {
      const short = await cli(b.root, 'gate', '--allow-concurrent');
      expect(short.exitCode).toBe(ExitCode.SUCCESS);
      const lines = short.stdout.trimEnd().split('\n');
      const passed = lines.findIndex((line) => line.startsWith('Gate passed:'));
      expect(lines.slice(passed, passed + 3).join('\n')).toMatch(
        new RegExp(
          `^Gate passed: ${REF} is now at ${b.commit.slice(0, 12)}\\.\n` +
            `1 other gate\\(s\\) of this repository were running or waiting as ${REF} moved to ${b.commit.slice(0, 12)}:\n` +
            `  ${a.root}: the gate of ${a.commit.slice(0, 12)}, PID ${process.pid}, since \\S+, on lane:a \\(entry 3 of 4, since \\S+\\); ` +
            'its commit does not descend from the new verified commit, so it cannot be verified without a merge$'
        )
      );
    } finally {
      await writeFile(join(a.lane, 'go'), '');
    }
    expect((await long).exitCode).toBe(ExitCode.GIT_ERROR);
  }, 180_000);

  it('ends gate-ref-moved when the verified ref is rewound to an ancestor while it runs', async () => {
    const { verified, a } = await twoWorktrees({ parent: true });
    const parent = (await git(a.root, ['rev-parse', `${verified}~1`])).trim();
    const long = cli(a.root, 'gate', '--json');
    await waitUntil(() => exists(join(a.lane, 'ready')), 'the gate to reach its lane');
    // The parent is an ancestor of the gated commit, but the ref went back: no landing moved it there.
    await git(a.root, ['update-ref', REF, parent]);
    await writeFile(join(a.lane, 'go'), '');
    const ended = await long;
    expect(ended.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(json(ended)).toMatchObject({ code: 'gate-ref-moved' });
    expect(ended.stderr).toContain(`${REF} moved to ${parent.slice(0, 12)} while this gate ran`);
    expect(await refAt(a.root)).toBe(parent);
    const result = await recorded(a.root, a.commit);
    expect(result.entries.map((entry) => [entry.id, entry.status])).toEqual([
      ['check', 'pass'],
      ['build', 'pass'],
      ['lane:a', 'pass'],
      ['lane:b', 'skipped'],
    ]);
  }, 180_000);

  it('verifies when another gate advances the ref to an ancestor after its last entry and before its own move', async () => {
    const { verified, b } = await twoWorktrees();
    await writeTree(b.root, { 'docs/more.md': 'more\n' });
    const top = await commitAll(b.root, 'more words');
    let advanced = false;
    beforeSwap.hook = async (repository) => {
      await git(repository, ['update-ref', REF, b.commit, verified]);
      advanced = true;
    };
    try {
      const gate = await cli(b.root, 'gate', '--json');
      expect(advanced).toBe(true);
      expect(gate.exitCode).toBe(ExitCode.SUCCESS);
      expect(json(gate)).toMatchObject({ outcome: 'verified', commit: top });
      expect(await refAt(b.root)).toBe(top);
    } finally {
      beforeSwap.hook = undefined;
    }
  }, 180_000);

  // A process killed outright is a POSIX signal; Windows ends a process another way, which this does not model.
  it.skipIf(process.platform === 'win32')(
    'lets the next gate take the turn of a gate killed with SIGKILL while the harness it left still runs',
    async () => {
      const ready = join(dir(), 'harness-ready');
      const go = join(dir(), 'harness-go');
      const { a, b, turn } = await twoWorktrees({
        harness: { writes: { [ready]: 'ready' }, waitFor: go },
      });
      const leased = async (): Promise<boolean[]> =>
        (
          json(await cli(b.root, 'workspace', 'list', '--json')) as {
            workspaces: { leased: boolean }[];
          }
        ).workspaces.map((workspace) => workspace.leased);
      const child = startCli(['gate'], { cwd: a.root, env: { FIREFORGE_HOME: host().root } });
      try {
        await waitUntil(() => exists(ready), 'the killed gate to start its harness');
        child.kill('SIGKILL');
        await child.result;
        // The harness is still at work: the workspace it runs in stays leased, and nothing else does.
        expect(await leased()).toEqual([true]);
        expect((await readLockStatus(turn)).holders).toEqual([]);
        expect((await readLockStatus(join(host().locks, 'landing'))).holders).toEqual([]);
        const next = await cli(b.root, 'gate', '--wait-lock', '0', '--json');
        expect(next.stderr).not.toContain('is running from');
        expect(next.exitCode).toBe(ExitCode.SUCCESS);
        expect(json(next)).toMatchObject({ outcome: 'verified', commit: b.commit });
        expect(await refAt(b.root)).toBe(b.commit);
      } finally {
        child.kill('SIGKILL');
        await writeFile(go, '');
        await waitUntil(async () => !(await leased()).includes(true), 'the harness to end');
      }
    },
    180_000
  );

  it.skipIf(process.platform === 'win32')(
    'gates again after a gate killed with SIGKILL whose harness left a server running, and ends the server',
    async () => {
      const go = join(dir(), 'harness-go');
      const pidFile = join(dir(), 'server.pid');
      const serve =
        'if (!require("node:fs").existsSync(process.argv[1])) {' +
        'require("node:fs").writeFileSync(process.argv[1], String(process.pid));' +
        'setInterval(() => {}, 1000); }';
      const { a } = await twoWorktrees({
        harness: { helper: [process.execPath, '-e', serve, pidFile], waitFor: go },
      });
      const child = startCli(['gate'], { cwd: a.root, env: { FIREFORGE_HOME: host().root } });
      try {
        await waitUntil(() => exists(pidFile), 'the killed gate to start its harness');
        const server = Number(await readFile(pidFile, 'utf8'));
        child.kill('SIGKILL');
        await child.result;
        await writeFile(go, '');
        const again = cli(a.root, 'gate', '--wait-lock', '30', '--json');
        await Promise.race([again, waitUntil(() => exists(join(a.lane, 'ready')), 'its lane')]);
        await writeFile(join(a.lane, 'go'), '');
        const next = await again;
        expect(next.stderr).toContain('an earlier test run of this workspace left behind');
        expect(next.exitCode).toBe(ExitCode.SUCCESS);
        expect(isProcessAlive(server)).toBe(false);
      } finally {
        child.kill('SIGKILL');
        await writeFile(go, '');
        const left = Number(await readFile(pidFile, 'utf8').catch(() => '0'));
        if (left > 0 && isProcessAlive(left)) process.kill(left, 'SIGKILL');
      }
    },
    180_000
  );
});

const DEEP = 'refs/fireforge/deep';

const deepAt = async (root: string): Promise<string> =>
  (await git(root, ['rev-parse', '--verify', '--quiet', DEEP]).catch(() => '')).trim();

const holding = { command: ['node', 'tools/hold.mjs', '{artifacts}/ready', '{artifacts}/go'] };

/**
 * A source project whose first commit is verified, with a deep lane that
 * holds until told to go, and two worktrees: `a` at the verified commit, and
 * `b` one commit ahead. With `landingHolds`, `b` changes a tool, so its
 * landing gate runs lane b, which holds too; without it, `b` changes a
 * document only, so its landing gate runs the check alone.
 */
async function deepAndLanding(landingHolds: boolean): Promise<{
  verified: string;
  a: { root: string; soak: string };
  b: { root: string; commit: string; lane: string };
}> {
  await seedPristine(host(), {
    ...TEST_ENGINE_FILES,
    '.mach-state/script-mochitest.json': JSON.stringify({
      byArg: { [A]: harnessScript([A]), [B]: harnessScript([B]) },
    }),
  });
  const soak = { id: 'soak', files: [A], deep: true, validate: holding };
  // Lane b is owed by a tool change alone, so the deep run of the verified commit leaves it out.
  const b = {
    id: 'b',
    files: [B],
    paths: ['tools/**'],
    ...(landingHolds ? { validate: holding } : {}),
  };
  const project = await makeSourceProject(dir(), {
    files: { 'tools/hold.mjs': HOLD },
    config: {
      test: { mochitestPorts: 'auto' },
      gate: { lanes: [soak, b], documents: ['docs/**'] },
    },
  });
  const verified = (await git(project.root, ['rev-parse', 'HEAD'])).trim();
  await git(project.root, ['update-ref', REF, verified]);
  const rootA = join(dir(), 'project-a');
  const rootB = join(dir(), 'project-b');
  await git(project.root, ['worktree', 'add', '--quiet', rootA, '-b', 'a']);
  await git(project.root, ['worktree', 'add', '--quiet', rootB, '-b', 'b']);
  await writeTree(
    rootB,
    landingHolds ? { 'tools/script.mjs': 'export {};\n' } : { 'docs/notes.md': 'words\n' }
  );
  const commitB = await commitAll(rootB, 'a change');
  // Two gates that build at once each take a workspace of the pool.
  for (const name of landingHolds ? ['one', 'two'] : []) {
    expect((await cli(rootB, 'workspace', 'add', name)).exitCode).toBe(ExitCode.SUCCESS);
  }
  return {
    verified,
    a: {
      root: await realpath(rootA),
      soak: join(rootA, '.fireforge', 'gate', verified, 'lane-soak'),
    },
    b: {
      root: await realpath(rootB),
      commit: commitB,
      lane: join(rootB, '.fireforge', 'gate', commitB, 'lane-b'),
    },
  };
}

describe('fireforge gate from two worktrees, for the deep ref', () => {
  it('lets a landing gate verify beside a deep run of the verified commit, which then moves the deep ref alone', async () => {
    const { verified, a, b } = await deepAndLanding(false);
    const deep = cli(a.root, 'gate', '--deep', '--json');
    await waitUntil(() => exists(join(a.soak, 'ready')), 'the deep run to reach its deep lane');
    try {
      // The deep run holds the deep turn alone: a landing gate told not to wait goes ahead.
      const landing = await cli(b.root, 'gate', '--wait-lock', '0', '--json');
      expect(landing.stderr).not.toContain('is running from');
      expect(landing.exitCode).toBe(ExitCode.SUCCESS);
      expect(json(landing)).toMatchObject({ outcome: 'verified', commit: b.commit });
      // The deep run keeps its commit in the history of the ref it moved: the move did not reach it.
      expect(json(landing)['runningElsewhere'] ?? []).toEqual([]);
      expect(landing.stdout).not.toContain('other gate(s) of this repository');
      expect(await refAt(b.root)).toBe(b.commit);
    } finally {
      await writeFile(join(a.soak, 'go'), '');
    }
    // The verified ref moved past its commit while it ran: it ends and moves the deep ref alone.
    const ended = await deep;
    expect(ended.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(ended)).toMatchObject({
      outcome: 'verified',
      commit: verified,
      deep: { ran: true, commit: verified },
    });
    expect(await deepAt(a.root)).toBe(verified);
    expect(await refAt(a.root)).toBe(b.commit);
  }, 240_000);

  it('runs a deep run of the verified commit beside a landing gate, and keeps a deep run that can move the verified ref apart', async () => {
    const { verified, a, b } = await deepAndLanding(true);
    const landing = cli(b.root, 'gate', '--json');
    await waitUntil(() => exists(join(b.lane, 'ready')), 'the landing gate to reach lane b');
    // The landing gate holds the verified turn: a deep run that moves the deep ref alone does not wait for it.
    const deep = cli(a.root, 'gate', '--deep', '--wait-lock', '0', '--json');
    let early: CliResult | undefined;
    void deep.then((result) => (early = result));
    try {
      await waitUntil(
        async () => early !== undefined || (await exists(join(a.soak, 'ready'))),
        'the deep run to reach its deep lane or end'
      );
      expect(early?.stderr ?? '').not.toContain('is running from');
      expect(await exists(join(a.soak, 'ready'))).toBe(true);

      // A deep run of a commit that is not verified would move the verified ref too: it waits for the landing gate.
      const rootC = join(dir(), 'project-c');
      await git(a.root, ['worktree', 'add', '--quiet', rootC, '-b', 'c', verified]);
      await writeTree(rootC, { 'tools/other.mjs': 'export {};\n' });
      await commitAll(rootC, 'another tool');
      const apart = await cli(rootC, 'gate', '--deep', '--wait-lock', '0');
      expect(apart.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
      expect(apart.stderr).toContain(`A gate that can move ${REF} is running from ${b.root}`);
    } finally {
      await writeFile(join(a.soak, 'go'), '');
      await writeFile(join(b.lane, 'go'), '');
    }
    const ended = await deep;
    expect(ended.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(ended)).toMatchObject({
      outcome: 'verified',
      commit: verified,
      deep: { ran: true, commit: verified },
    });
    expect(await deepAt(a.root)).toBe(verified);
    expect((await landing).exitCode).toBe(ExitCode.SUCCESS);
    expect(await refAt(b.root)).toBe(b.commit);
  }, 240_000);
});

describe('fireforge gate --deep and the deep ref moved while it runs', () => {
  /** A deep run from `a`, two commits past the verified one, held at its deep lane. */
  async function heldDeepRun(): Promise<{
    verified: string;
    a: { root: string; middle: string; top: string; soak: string };
    b: { commit: string };
    run: Promise<CliResult>;
  }> {
    const { verified, a, b } = await deepAndLanding(false);
    await git(a.root, ['update-ref', DEEP, verified]);
    await writeTree(a.root, { 'tools/one.mjs': 'export {};\n' });
    const middle = await commitAll(a.root, 'one tool');
    await writeTree(a.root, { 'tools/two.mjs': 'export {};\n' });
    const top = await commitAll(a.root, 'two tools');
    const soak = join(a.root, '.fireforge', 'gate', top, 'lane-soak');
    const run = cli(a.root, 'gate', '--deep', '--json');
    await waitUntil(() => exists(join(soak, 'ready')), 'the deep run to reach its deep lane');
    return { verified, a: { root: a.root, middle, top, soak }, b, run };
  }

  it('goes on when the deep ref advances to an ancestor, and moves it from there', async () => {
    const { a, run } = await heldDeepRun();
    await git(a.root, ['update-ref', DEEP, a.middle]);
    await writeFile(join(a.soak, 'go'), '');
    const ended = await run;
    expect(ended.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(ended)).toMatchObject({
      outcome: 'verified',
      commit: a.top,
      deep: { ran: true, commit: a.top },
    });
    expect(await refAt(a.root)).toBe(a.top);
    expect(await deepAt(a.root)).toBe(a.top);
  }, 180_000);

  it('starts no further entry once the deep ref moves to a commit it does not descend from', async () => {
    const { verified, a, b, run } = await heldDeepRun();
    await git(a.root, ['update-ref', DEEP, b.commit]);
    await writeFile(join(a.soak, 'go'), '');
    const ended = await run;
    expect(ended.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(json(ended)).toMatchObject({ code: 'gate-ref-moved' });
    expect(ended.stderr).toContain(`${DEEP} moved to ${b.commit.slice(0, 12)} while this gate ran`);
    // Neither ref moves: the deep one stays where it was put, and the verified one is not moved without it.
    expect(await deepAt(a.root)).toBe(b.commit);
    expect(await refAt(a.root)).toBe(verified);
    const result = await recorded(a.root, a.top);
    expect(result.entries.map((entry) => [entry.id, entry.status])).toEqual([
      ['check', 'pass'],
      ['build', 'pass'],
      ['lane:soak', 'pass'],
      ['lane:b', 'skipped'],
    ]);
  }, 180_000);
});
