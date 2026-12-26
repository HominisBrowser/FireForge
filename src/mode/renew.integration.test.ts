// SPDX-License-Identifier: EUPL-1.2
/**
 * `workspace renew`, the `old` mark of `workspace list`, and the renewal a
 * build runs by itself, through the CLI: a source-mode project in a real git
 * repository that moved to another Firefox, over a host whose pool still
 * holds the workspaces of the Firefox it left.
 */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { withPoolLock, workspaceLockPath } from '../engine/pool.js';
import { leaseWorkspace } from '../engine/poolLease.js';
import { oldWorkspaces, removeOldWorkspaces } from '../engine/poolRenew.js';
import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { acquireLock, readLockStatus } from '../kernel/lock.js';
import { configureLog, type LogConfig } from '../kernel/log.js';
import { loadProject, type Project } from '../project/project.js';
import { cliJson as json, type CliResult, runCli } from '../testing/cli.js';
import { TEST_PIN, TEST_PIN_KEY } from '../testing/config.js';
import {
  makeEngineProject,
  makeSourceProject,
  seedPristine,
  useMachSandbox,
} from '../testing/engine.js';
import { readMachLog } from '../testing/firefox.js';
import { commitAll, git, initRepo } from '../testing/git.js';
import { useTempDir } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';

const dir = useTempDir();
const logged = useMachSandbox();

const NEXT = { version: '140.10.0esr', product: 'firefox-esr' } as const;
const NEXT_KEY = 'firefox-esr-140.10.0esr';

const cli = (project: Project, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: project.host.root } });

const reload = (project: Project): Promise<Project> =>
  loadProject(project.root, { FIREFORGE_HOME: project.host.root });

/** Rewrites a pool workspace's `workspace.json` document. */
async function editRecord(
  project: Project,
  name: string,
  edit: (document: Record<string, Record<string, unknown>>) => void
): Promise<void> {
  const path = join(project.host.workspaces, name, 'workspace.json');
  const document = JSON.parse(await readFile(path, 'utf8')) as Record<
    string,
    Record<string, unknown>
  >;
  edit(document);
  await writeFile(path, JSON.stringify(document));
}

/** The names and pins of the pool, as `workspace list --json` gives them. */
async function pool(project: Project): Promise<Record<string, unknown>[]> {
  return json(await cli(project, 'workspace', 'list', '--json'))['workspaces'] as Record<
    string,
    unknown
  >[];
}

/** The record of a pristine repository, with an archive nothing was checked against. */
function unverified(record: string): string {
  const document = JSON.parse(record) as { archive: object };
  return JSON.stringify({
    ...document,
    archive: { ...document.archive, verification: 'unverified' },
  });
}

const names = async (project: Project): Promise<string[]> =>
  (await pool(project)).map(
    (workspace) => `${String(workspace['name'])}@${String(workspace['pin'])}`
  );

/** Points a checkout's `fireforge.json` at the next Firefox and commits that. */
async function moveToNext(root: string, commit: string, extra: object = {}): Promise<void> {
  const path = join(root, 'fireforge.json');
  const config = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  await writeFile(
    path,
    JSON.stringify({
      ...config,
      firefox: NEXT,
      source: { ...(config['source'] as object), pristineCommit: commit },
      ...extra,
    })
  );
  await commitAll(root, 'move to the next Firefox');
}

/**
 * A project whose pool holds a built workspace `w1` and a static one `s1`,
 * both last leased by it, on the Firefox it then left for {@link NEXT}.
 */
async function moved(config: object = {}, files: Record<string, string> = {}): Promise<Project> {
  const project = await makeSourceProject(dir(), { files });
  expect((await cli(project, 'build')).exitCode).toBe(ExitCode.SUCCESS);
  await cli(project, 'workspace', 'add', 's1', '--static');
  await leaseWorkspace(project, { name: 's1', needs: 'source' }, () => Promise.resolve());
  const commit = await seedPristine(project.host, { 'NEXT.txt': 'the next Firefox\n' }, NEXT);
  await moveToNext(project.root, commit, config);
  return reload(project);
}

describe('fireforge workspace list after the project moved to another Firefox', () => {
  it('marks each workspace on the Firefox it left as old, with why it is or is not renewable', async () => {
    const project = await moved();
    await cli(project, 'workspace', 'add', 'fresh');
    await cli(project, 'workspace', 'add', 'unused', '--static');
    const lease = await acquireLock(workspaceLockPath(project.host, 'w1'), {
      info: { checkout: project.root, command: 'run' },
    });
    try {
      const listed = await pool(project);
      expect(listed.map((workspace) => [workspace['name'], workspace['old']])).toEqual([
        ['fresh', null],
        [
          's1',
          {
            renewable: true,
            standing: 'renewable',
            reason: 'no checkout builds on its Firefox and nothing uses it',
          },
        ],
        ['unused', null],
        [
          'w1',
          {
            renewable: false,
            standing: 'leased',
            reason: expect.stringMatching(/^leased by PID \d+ \(.*command=run\)$/) as string,
          },
        ],
      ]);
      const text = (await cli(project, 'workspace', 'list')).stdout;
      expect(text).toMatch(
        /^s1 {2}firefox-esr-140\.9\.0esr {2}static {2}free .* {2}old: no checkout builds on its Firefox and nothing uses it; "fireforge workspace renew" removes it$/m
      );
      expect(text).toMatch(
        /^w1 {2}firefox-esr-140\.9\.0esr {2}built .* {2}old, kept: leased by PID \d+/m
      );
      expect(text).toMatch(
        /^fresh {2}firefox-esr-140\.10\.0esr {2}not built {2}free {2}never leased$/m
      );
    } finally {
      await lease.release();
    }
  });
});

describe('fireforge workspace renew and a pristine repository nothing uses', () => {
  const ORPHAN = { version: '140.8.0esr', product: 'firefox-esr' } as const;
  const ORPHAN_KEY = 'firefox-esr-140.8.0esr';
  // A tree of its own: seeded in the same second as the test Firefox, the same tree would be the same commit, which the built workspace uses.
  const ORPHAN_TREE = { 'ORPHAN.txt': 'a Firefox no workspace was made on\n' };
  const pristine = (project: Project, name: string): string => join(project.host.pristine, name);

  /** A project that builds on the test Firefox, with a repository of another one that no workspace was ever made on. */
  async function withOrphan(): Promise<Project> {
    const project = await makeSourceProject(dir());
    expect((await cli(project, 'build')).exitCode).toBe(ExitCode.SUCCESS);
    await seedPristine(project.host, ORPHAN_TREE, ORPHAN);
    return project;
  }

  it('names it in a dry run and in a renewal, and removes it only under --prune-pristine', async () => {
    const project = await withOrphan();
    const dry = json(await cli(project, 'workspace', 'renew', '--dry-run', '--json'));
    expect(dry).toMatchObject({ pristineRemoved: [], pristineOrphans: [ORPHAN_KEY] });
    const text = await cli(project, 'workspace', 'renew', '--dry-run');
    expect(text.stdout).toContain(`The pristine repository ${ORPHAN_KEY} serves no workspace`);
    expect(text.stdout).toContain('--prune-pristine');

    const plain = json(await cli(project, 'workspace', 'renew', '--json'));
    expect(plain).toMatchObject({ pristineRemoved: [], pristineOrphans: [ORPHAN_KEY] });
    expect(await exists(pristine(project, ORPHAN_KEY))).toBe(true);

    const would = json(
      await cli(project, 'workspace', 'renew', '--dry-run', '--prune-pristine', '--json')
    );
    expect(would).toMatchObject({ pristineRemoved: [ORPHAN_KEY], pristineOrphans: [] });
    expect(await exists(pristine(project, ORPHAN_KEY))).toBe(true);

    const pruned = await cli(project, 'workspace', 'renew', '--prune-pristine');
    expect(pruned.stdout).toContain(`Removed the pristine repository ${ORPHAN_KEY}.`);
    expect(await exists(pristine(project, ORPHAN_KEY))).toBe(false);
    // The Firefox the project builds on, and the workspace on it, stay.
    expect(await exists(pristine(project, TEST_PIN_KEY))).toBe(true);
    expect(await names(project)).toEqual([`w1@${TEST_PIN_KEY}`]);
  });

  it('never takes a repository a checkout pins or a workspace still holds', async () => {
    const project = await moved();
    // w1 stays on the old Firefox because a command holds it, so its repository serves it.
    const lease = await acquireLock(workspaceLockPath(project.host, 'w1'), {
      info: { checkout: project.root, command: 'run' },
    });
    try {
      const renewed = json(
        await cli(project, 'workspace', 'renew', '--prune-pristine', '--no-build', '--json')
      );
      expect(renewed).toMatchObject({ pristineRemoved: [], pristineOrphans: [] });
    } finally {
      await lease.release();
    }
    expect(await exists(pristine(project, TEST_PIN_KEY))).toBe(true);
    // The repository of the Firefox the project moved to is pinned by its checkout.
    expect(await exists(pristine(project, NEXT_KEY))).toBe(true);
  });

  it('is left alone by the renewal a build runs by itself', async () => {
    const project = await moved();
    await seedPristine(project.host, ORPHAN_TREE, ORPHAN);
    expect((await cli(project, 'build')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await exists(pristine(project, ORPHAN_KEY))).toBe(true);
  });
});

describe('fireforge workspace renew', () => {
  it('says what it would do in a dry run and changes nothing', async () => {
    const project = await moved();
    const before = await names(project);
    const dry = await cli(project, 'workspace', 'renew', '--dry-run', '--json');
    expect(dry.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(dry)).toEqual({
      schemaVersion: 1,
      pin: NEXT_KEY,
      dryRun: true,
      removed: [
        { name: 's1', pin: TEST_PIN_KEY, built: false, static: true },
        { name: 'w1', pin: TEST_PIN_KEY, built: true, static: false },
      ],
      left: [],
      pristineRemoved: [TEST_PIN_KEY],
      pristineOrphans: [],
      created: [
        { name: 'w1', path: join(project.host.workspaces, 'w1'), built: false, buildMs: null },
      ],
      notCreated: [],
    });
    const text = await cli(project, 'workspace', 'renew', '--dry-run');
    expect(text.stdout.trimEnd().split('\n')).toEqual([
      `Would remove workspace "s1" (${TEST_PIN_KEY}, static).`,
      `Would remove workspace "w1" (${TEST_PIN_KEY}, built).`,
      `Would remove the pristine repository ${TEST_PIN_KEY}.`,
      `Would create workspace "w1" on ${NEXT_KEY} and build it.`,
      'This was a dry run: nothing was changed.',
    ]);
    expect(await names(project)).toEqual(before);
    expect(await exists(join(project.host.pristine, TEST_PIN_KEY))).toBe(true);
  });

  it('removes the old workspaces and their pristine repository, and builds a workspace for each built one', async () => {
    const project = await moved();
    const renewed = await cli(project, 'workspace', 'renew');
    expect(renewed.exitCode).toBe(ExitCode.SUCCESS);
    const lines = renewed.stdout.trimEnd().split('\n');
    expect(lines.slice(0, 4)).toEqual([
      `Removed workspace "s1" (${TEST_PIN_KEY}, static).`,
      `Removed workspace "w1" (${TEST_PIN_KEY}, built).`,
      `Removed the pristine repository ${TEST_PIN_KEY}.`,
      `Created workspace "w1" on ${NEXT_KEY} at ${join(project.host.workspaces, 'w1')}.`,
    ]);
    expect(lines[4]).toMatch(/^Built it in /);
    expect(await pool(project)).toMatchObject([
      { name: 'w1', pin: NEXT_KEY, built: true, static: false, old: null },
    ]);
    const engine = join(project.host.workspaces, 'w1', 'engine');
    expect(await exists(join(engine, 'NEXT.txt'))).toBe(true);
    expect((await readMachLog(engine)).map((call) => call.args[0])).toContain('build');
    expect(await exists(join(project.host.pristine, TEST_PIN_KEY))).toBe(false);
    expect(await exists(join(project.host.pristine, NEXT_KEY))).toBe(true);

    const again = await cli(project, 'workspace', 'renew');
    expect(again.exitCode).toBe(ExitCode.SUCCESS);
    expect(again.stdout).toBe(`No workspace is old for ${NEXT_KEY}.\n`);
    expect(json(await cli(project, 'workspace', 'renew', '--json'))).toMatchObject({
      dryRun: false,
      removed: [],
      left: [],
      created: [],
      pristineRemoved: [],
    });
  });

  it('creates the replacements without building them under --no-build, within maxWorkspaces', async () => {
    const project = await makeSourceProject(dir());
    expect((await cli(project, 'workspace', 'add', 'w1', '--build')).exitCode).toBe(0);
    expect(
      (await cli(project, 'workspace', 'add', 'w2', '--build', '--for', 'round')).exitCode
    ).toBe(0);
    const commit = await seedPristine(project.host, { 'NEXT.txt': 'next\n' }, NEXT);
    await moveToNext(project.root, commit);
    await writeFile(join(project.host.root, 'host.json'), '{"maxWorkspaces":1}');
    const renewed = await cli(await reload(project), 'workspace', 'renew', '--no-build', '--json');
    expect(renewed.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(renewed)).toMatchObject({
      removed: [{ name: 'w1' }, { name: 'w2' }],
      created: [{ name: 'w1', built: false, buildMs: null }],
      notCreated: [
        {
          name: 'w2',
          reason: expect.stringContaining('This host allows 1 workspace(s)') as string,
        },
      ],
    });
    expect(await names(project)).toEqual([`w1@${NEXT_KEY}`]);
    const engine = join(project.host.workspaces, 'w1', 'engine');
    expect((await readMachLog(engine)).map((call) => call.args[0])).not.toContain('build');
  });

  it('names what is still to be created when a creation fails', async () => {
    const project = await makeSourceProject(dir());
    for (const name of ['w1', 'w2']) {
      expect((await cli(project, 'workspace', 'add', name, '--build')).exitCode).toBe(0);
    }
    await moveToNext(project.root, await seedPristine(project.host, { 'NEXT.txt': '' }, NEXT));
    // The record is there, and the repository it speaks of cannot be cloned.
    await rm(join(project.host.pristine, NEXT_KEY, 'objects'), { recursive: true });
    const renewed = await cli(project, 'workspace', 'renew');
    expect(renewed.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(renewed.stdout).toContain('Removed workspace "w2"');
    expect(renewed.stderr).toContain(
      'Not created yet: w1, w2; add each with "fireforge workspace add <name> --build".'
    );
  });

  it('leaves a workspace a worktree still pins, and the pristine repository with it', async () => {
    const project = await moved();
    const behind = join(dir(), 'project-behind');
    await git(project.root, ['worktree', 'add', '--quiet', behind, '-b', 'behind', 'HEAD~1']);
    const renewed = await cli(project, 'workspace', 'renew', '--json');
    expect(renewed.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(renewed)).toMatchObject({
      removed: [],
      created: [],
      pristineRemoved: [],
      left: [
        {
          name: 's1',
          pin: TEST_PIN_KEY,
          standing: 'pinned',
          reason: `the checkout ${behind} still builds on it`,
        },
        { name: 'w1', standing: 'pinned' },
      ],
    });
    expect((await cli(project, 'workspace', 'renew')).stdout).toContain(
      `Left workspace "w1" (${TEST_PIN_KEY}): the checkout ${behind} still builds on it.`
    );
    expect(await names(project)).toEqual([`s1@${TEST_PIN_KEY}`, `w1@${TEST_PIN_KEY}`]);
    expect(await exists(join(project.host.pristine, TEST_PIN_KEY))).toBe(true);

    // A checkout that does not say which Firefox it builds on may be on any of them.
    await git(behind, ['checkout', '--quiet', '-b', 'unreadable', 'main']);
    await writeFile(join(behind, 'fireforge.json'), '{ not json');
    expect(json(await cli(project, 'workspace', 'renew', '--json'))).toMatchObject({
      removed: [],
      left: [
        { name: 's1', standing: 'checkout-unread' },
        {
          name: 'w1',
          standing: 'checkout-unread',
          reason: expect.stringContaining(behind) as string,
        },
      ],
    });
    expect(await names(project)).toEqual([`s1@${TEST_PIN_KEY}`, `w1@${TEST_PIN_KEY}`]);
  });

  it('leaves a leased workspace and one nothing records as this repository’s', async () => {
    const project = await moved();
    // Added on the old Firefox by hand and never leased: nothing says whose it is.
    const old = await makeSourceProject(dir(), {}, 'elsewhere');
    await cli(old, 'workspace', 'add', 'stray');
    const lease = await acquireLock(workspaceLockPath(project.host, 'w1'), {
      info: { checkout: project.root, command: 'test' },
    });
    try {
      const renewed = await cli(project, 'workspace', 'renew', '--json');
      expect(json(renewed)).toMatchObject({
        removed: [{ name: 's1' }],
        created: [],
        pristineRemoved: [],
        left: [
          { name: 'stray', standing: 'unknown-owner' },
          { name: 'w1', standing: 'leased' },
        ],
      });
    } finally {
      await lease.release();
    }
    expect(await names(project)).toEqual([`stray@${TEST_PIN_KEY}`, `w1@${TEST_PIN_KEY}`]);
  });

  it('does not touch the workspace of another repository on the Firefox this one left', async () => {
    const project = await moved();
    const other = await makeSourceProject(dir(), {}, 'other');
    expect((await cli(other, 'workspace', 'add', 'theirs', '--build')).exitCode).toBe(0);
    const renewed = await cli(project, 'workspace', 'renew', '--no-build', '--json');
    expect(json(renewed)).toMatchObject({
      removed: [{ name: 's1' }, { name: 'w1' }],
      left: [],
      // The other repository's workspace is a checkout of it.
      pristineRemoved: [],
    });
    expect(await names(project)).toEqual([`theirs@${TEST_PIN_KEY}`, `w1@${NEXT_KEY}`]);
    expect(await exists(join(project.host.pristine, TEST_PIN_KEY))).toBe(true);
    expect((await pool(project)).map((workspace) => workspace['old'])).toEqual([null, null]);
  });

  it('refuses before removing anything when the new Firefox was never downloaded, and in patch mode', async () => {
    const project = await makeSourceProject(dir());
    expect((await cli(project, 'build')).exitCode).toBe(ExitCode.SUCCESS);
    await moveToNext(project.root, '1'.repeat(40));
    const refused = await cli(await reload(project), 'workspace', 'renew', '--json');
    expect(refused.exitCode).toBe(ExitCode.DOWNLOAD_ERROR);
    expect(json(refused)).toMatchObject({
      code: 'pristine-missing',
      hint: 'Run "fireforge download", then "fireforge workspace renew" again.',
    });
    expect(await names(project)).toEqual([`w1@${TEST_PIN_KEY}`]);

    const patches = await makeEngineProject(dir(), {}, 'patches');
    const patchMode = await cli(patches, 'workspace', 'renew', '--json');
    expect(patchMode.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(json(patchMode)).toMatchObject({ code: 'invalid-argument' });
  });
});

describe('a command that needs a build after the project moved to another Firefox', () => {
  it('removes the old workspaces first and says so in one line, and a command that only reads never does', async () => {
    const project = await moved();
    // A command that reads only the source makes its workspace and renews nothing.
    await leaseWorkspace(project, { needs: 'source', waitMs: 0 }, () => Promise.resolve());
    expect(await names(project)).toEqual([
      `s1@${TEST_PIN_KEY}`,
      `w1@${TEST_PIN_KEY}`,
      `w2@${NEXT_KEY}`,
    ]);
    expect(logged()).not.toContain('Removing the workspaces');

    const built = await cli(project, 'build');
    expect(built.exitCode).toBe(ExitCode.SUCCESS);
    expect(built.stderr.match(/No workspace on .* is built\. Removing .*\n/g)).toEqual([
      expect.stringContaining(
        `No workspace on ${NEXT_KEY} is built. Removing the workspaces left on a Firefox no checkout builds on: "s1", "w1" (${TEST_PIN_KEY}). A full build of about 20 minutes follows.`
      ) as string,
    ]);
    expect(await pool(project)).toMatchObject([{ name: 'w2', pin: NEXT_KEY, built: true }]);
    expect(await exists(join(project.host.pristine, TEST_PIN_KEY))).toBe(false);
  });

  it('leaves them and names the command when workspace.renew is manual', async () => {
    const project = await moved({ workspace: { renew: 'manual' } });
    const built = await cli(project, 'build');
    expect(built.exitCode).toBe(ExitCode.SUCCESS);
    expect(built.stderr).toContain(
      `The pool holds workspaces on a Firefox no checkout builds on: "s1", "w1" (${TEST_PIN_KEY}). "fireforge workspace renew" replaces them.`
    );
    expect(await names(project)).toEqual([
      `s1@${TEST_PIN_KEY}`,
      `w1@${TEST_PIN_KEY}`,
      `w2@${NEXT_KEY}`,
    ]);
  });

  it('removes nothing while the host lacks the new Firefox, and reports that', async () => {
    const project = await moved();
    const record = join(project.host.pristine, NEXT_KEY, 'fireforge-pin.json');
    const wanted = await readFile(record, 'utf8');
    // Never downloaded, and imported from an archive that is not the one the project pins.
    const without = {
      'pristine-missing': () => rm(record),
      'pristine-unsatisfied': () => writeFile(record, unverified(wanted)),
    };
    for (const [code, lack] of Object.entries(without)) {
      await lack();
      const built = await cli(project, 'build', '--json');
      expect(built.exitCode).toBe(ExitCode.DOWNLOAD_ERROR);
      expect(json(built)).toMatchObject({ code });
      expect(built.stderr).not.toContain('Removing the workspaces');
      expect(await names(project)).toEqual([`s1@${TEST_PIN_KEY}`, `w1@${TEST_PIN_KEY}`]);
      expect(await exists(join(project.host.pristine, TEST_PIN_KEY))).toBe(true);
    }
    await writeFile(record, wanted);
    expect((await cli(project, 'build')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await names(project)).toEqual([`w1@${NEXT_KEY}`]);
  });

  it('never removes a workspace a worktree still pins', async () => {
    const project = await moved();
    const behind = join(dir(), 'project-behind');
    await git(project.root, ['worktree', 'add', '--quiet', behind, '-b', 'behind', 'HEAD~1']);
    const built = await cli(project, 'build');
    expect(built.exitCode).toBe(ExitCode.SUCCESS);
    expect(await names(project)).toEqual([
      `s1@${TEST_PIN_KEY}`,
      `w1@${TEST_PIN_KEY}`,
      `w2@${NEXT_KEY}`,
    ]);
    expect(built.stderr).not.toContain('Removing the workspaces');
  });

  it('never removes a workspace a command leases', async () => {
    const project = await moved();
    const lease = await acquireLock(workspaceLockPath(project.host, 'w1'), {
      info: { checkout: project.root, command: 'run' },
    });
    try {
      const built = await cli(project, 'build');
      expect(built.exitCode).toBe(ExitCode.SUCCESS);
      expect(built.stderr).toContain(
        `Removing the workspaces left on a Firefox no checkout builds on: "s1" (${TEST_PIN_KEY}).`
      );
    } finally {
      await lease.release();
    }
    expect(await names(project)).toEqual([`w1@${TEST_PIN_KEY}`, `w2@${NEXT_KEY}`]);
    // The pristine repository of a Firefox a workspace still holds stays.
    expect(await exists(join(project.host.pristine, TEST_PIN_KEY))).toBe(true);
  });
});

describe("fireforge workspace renew keeps what is not FireForge's to delete", () => {
  it('removes a workspace whose engine differs only by what FireForge wrote', async () => {
    const project = await moved({}, { 'src/browser/OWNED.txt': 'owned\n' });
    // The build materialized the owned file into w1's engine: a change the ledger accounts for.
    const engine = join(project.host.workspaces, 'w1', 'engine');
    expect(await exists(join(engine, 'browser', 'OWNED.txt'))).toBe(true);
    expect(await git(engine, ['status', '--porcelain'])).toContain('browser/OWNED.txt');
    const dry = json(await cli(project, 'workspace', 'renew', '--dry-run', '--json'));
    expect(dry).toMatchObject({ removed: [{ name: 's1' }, { name: 'w1' }], left: [] });
  });

  it('keeps a workspace with a hand-edited engine file, or an unfinished change, in the dry run too', async () => {
    const project = await moved({}, { 'src/browser/OWNED.txt': 'owned\n' });
    const engine = join(project.host.workspaces, 'w1', 'engine');
    // Someone edited a file of the engine and added one; the ledger knows neither.
    await writeFile(join(engine, 'NOTES.txt'), 'my notes\n');
    await writeFile(join(engine, 'browser', 'OWNED.txt'), 'edited by hand\n');
    await writeFile(join(project.host.workspaces, 's1', 'source-materialize.journal'), '{}');
    for (const args of [['--dry-run', '--json'], ['--json']]) {
      const renewed = json(await cli(project, 'workspace', 'renew', ...args));
      expect(renewed).toMatchObject({
        removed: [],
        created: [],
        pristineRemoved: [],
        left: [
          {
            name: 's1',
            standing: 'interrupted',
            reason: expect.stringContaining('source-materialize.journal') as string,
          },
          {
            name: 'w1',
            standing: 'edited',
            reason: expect.stringMatching(
              /NOTES\.txt.*browser\/OWNED\.txt|browser\/OWNED\.txt.*NOTES\.txt/
            ) as string,
          },
        ],
      });
    }
    expect(await names(project)).toEqual([`s1@${TEST_PIN_KEY}`, `w1@${TEST_PIN_KEY}`]);
    expect(await readFile(join(engine, 'NOTES.txt'), 'utf8')).toBe('my notes\n');
  });

  it('keeps a workspace holding work that git status does not show, in the dry run too', async () => {
    const project = await moved({}, { 'src/browser/OWNED.txt': 'owned\n' });
    const engine = join(project.host.workspaces, 'w1', 'engine');
    const pristine = (await git(engine, ['rev-parse', 'HEAD'])).trim();
    const owned = join(engine, 'browser', 'OWNED.txt');
    const notes = join(engine, 'NOTES.txt');
    const beside = join(dir(), 'beside');
    const detached = (
      await git(engine, ['commit-tree', `${pristine}^{tree}`, '-p', pristine, '-m', 'x'])
    ).trim();
    const scenarios: {
      what: string;
      hold: () => Promise<void>;
      reason: RegExp;
      release: () => Promise<void>;
    }[] = [
      {
        what: 'a commit made in the engine',
        hold: async () => {
          await writeFile(notes, 'my notes\n');
          await git(engine, ['add', 'NOTES.txt']);
          await git(engine, ['commit', '--quiet', '-m', 'my work']);
        },
        reason: /HEAD is [0-9a-f]{12}, not the pristine commit [0-9a-f]{12}/,
        release: async () => {
          await git(engine, ['update-ref', 'refs/heads/main', pristine]);
          await git(engine, ['reset', '--quiet', pristine]);
          await rm(notes);
        },
      },
      {
        what: 'a detached HEAD at another commit',
        hold: () =>
          git(engine, ['checkout', '--quiet', '--detach', detached]).then(() => undefined),
        reason: /HEAD is [0-9a-f]{12}, not the pristine commit/,
        release: () => git(engine, ['checkout', '--quiet', 'main']).then(() => undefined),
      },
      {
        what: 'an edit staged while the recorded bytes were put back in the working tree',
        hold: async () => {
          await writeFile(owned, 'edited by hand\n');
          await git(engine, ['add', 'browser/OWNED.txt']);
          await writeFile(owned, 'owned\n');
        },
        reason: /changes staged against the pristine commit \(browser\/OWNED\.txt\)/,
        release: () => git(engine, ['reset', '--quiet']).then(() => undefined),
      },
      ...['skip-worktree', 'assume-unchanged'].map((flag) => ({
        what: `an edit hidden by ${flag}`,
        hold: async () => {
          await git(engine, ['update-index', `--${flag}`, 'browser/modules/moz.build']);
          await writeFile(join(engine, 'browser', 'modules', 'moz.build'), 'edited by hand\n');
          expect(await git(engine, ['status', '--porcelain'])).not.toContain(
            'browser/modules/moz.build'
          );
        },
        reason: /edits git was told not to report \(.*: browser\/modules\/moz\.build\)/,
        release: async () => {
          await git(engine, ['update-index', `--no-${flag}`, 'browser/modules/moz.build']);
          await git(engine, ['checkout', '--quiet', '--', 'browser/modules/moz.build']);
        },
      })),
      {
        what: 'a stash',
        hold: async () => {
          await writeFile(notes, 'stashed notes\n');
          await git(engine, ['stash', 'push', '--quiet', '--include-untracked', '--', 'NOTES.txt']);
        },
        reason: /holds a stash/,
        release: () => git(engine, ['stash', 'drop', '--quiet']).then(() => undefined),
      },
      {
        what: 'an edit staged in a worktree added to the engine',
        hold: async () => {
          await git(engine, ['worktree', 'add', '--quiet', '--detach', beside]);
          await writeFile(join(beside, 'NOTES.txt'), 'staged notes\n');
          await git(beside, ['add', 'NOTES.txt']);
        },
        reason: /has another worktree \(.*beside\)/,
        release: async () => {
          expect(await git(beside, ['show', ':NOTES.txt'])).toBe('staged notes\n');
          await git(engine, ['worktree', 'remove', '--force', beside]);
        },
      },
      {
        what: 'a branch the pristine repository did not give the engine',
        hold: () => git(engine, ['branch', 'side']).then(() => undefined),
        reason: /branches the pristine repository did not give it, or moved \(side\)/,
        release: () => git(engine, ['branch', '-D', '--quiet', 'side']).then(() => undefined),
      },
    ];
    for (const scenario of scenarios) {
      await scenario.hold();
      for (const args of [
        ['--dry-run', '--json'],
        ['--no-build', '--json'],
      ]) {
        const renewed = json(await cli(project, 'workspace', 'renew', ...args));
        expect(renewed['left'], `${scenario.what} (${args[0]})`).toContainEqual(
          expect.objectContaining({
            name: 'w1',
            standing: 'edited',
            reason: expect.stringMatching(scenario.reason) as string,
          })
        );
        expect((renewed['removed'] as { name: string }[]).map((entry) => entry.name)).not.toContain(
          'w1'
        );
      }
      expect(await names(project), scenario.what).toContain(`w1@${TEST_PIN_KEY}`);
      await scenario.release();
    }
    // With the engine as it was given, the workspace is removable again.
    const clean = json(await cli(project, 'workspace', 'renew', '--dry-run', '--json'));
    expect((clean['removed'] as { name: string }[]).map((entry) => entry.name)).toContain('w1');
  });

  it('does not renew such a workspace when a build asks for it, and says why', async () => {
    const project = await moved();
    await writeFile(join(project.host.workspaces, 'w1', 'engine', 'NOTES.txt'), 'my notes\n');
    const built = await cli(project, 'build');
    expect(built.exitCode).toBe(ExitCode.SUCCESS);
    expect(built.stderr).toContain(
      'Workspace "w1" was left: its engine holds files changed outside FireForge (NOTES.txt)'
    );
    expect(await names(project)).toEqual([`w1@${TEST_PIN_KEY}`, `w2@${NEXT_KEY}`]);
  });
});

describe('removing an old workspace after the facts changed', () => {
  it('leaves a workspace another repository used since it was judged', async () => {
    const project = await moved();
    const judged = await oldWorkspaces(project);
    expect(judged.filter((entry) => entry.renewable).map((entry) => entry.workspace.name)).toEqual([
      's1',
      'w1',
    ]);
    // Another repository leased and released w1 after the judgement: it records itself as the user.
    await editRecord(project, 'w1', (document) => {
      document['usedBy'] = { repository: join(dir(), 'elsewhere', '.git') };
    });
    const renewal = await removeOldWorkspaces(project, { judged });
    expect(renewal.removed.map((workspace) => workspace.name)).toEqual(['s1']);
    expect(renewal.left).toMatchObject([
      { workspace: { name: 'w1' }, renewable: false, standing: 'unknown-owner' },
    ]);
    expect(await names(project)).toEqual([`w1@${TEST_PIN_KEY}`]);
  });

  it('does not remove the workspace another renewal created under the same name', async () => {
    const project = await moved();
    const judged = await oldWorkspaces(project);
    // Another renewal removed w1 and s1 and created its replacement under the name w1.
    expect((await cli(project, 'workspace', 'renew', '--no-build')).exitCode).toBe(0);
    expect(await names(project)).toEqual([`w1@${NEXT_KEY}`]);
    const renewal = await removeOldWorkspaces(project, { judged });
    expect(renewal.removed).toEqual([]);
    expect(renewal.left).toMatchObject([
      {
        workspace: { name: 'w1' },
        standing: 'unknown-owner',
        reason: expect.stringContaining('another workspace than the one judged') as string,
      },
    ]);
    expect(await names(project)).toEqual([`w1@${NEXT_KEY}`]);
  });

  it.each([
    ['created at another time', { createdAt: '2001-01-01T00:00:00.000Z' }],
    ['holding another commit', { commit: 'f'.repeat(40) }],
  ])(
    'does not remove a workspace of the same name and Firefox that is %s',
    async (_what, change) => {
      const project = await moved();
      const judged = await oldWorkspaces(project);
      // The name and the Firefox are the judged ones; the workspace is another incarnation of them.
      await editRecord(project, 'w1', (document) => {
        document['workspace'] = { ...document['workspace'], ...change };
      });
      const renewal = await removeOldWorkspaces(project, { judged });
      expect(renewal.removed.map((workspace) => workspace.name)).toEqual(['s1']);
      expect(renewal.left).toMatchObject([
        {
          workspace: { name: 'w1' },
          standing: 'unknown-owner',
          reason: expect.stringContaining('another workspace than the one judged') as string,
        },
      ]);
      expect(await names(project)).toEqual([`w1@${TEST_PIN_KEY}`]);
    },
    120_000
  );
});

describe("removing an old workspace after the invoking checkout's Firefox changed", () => {
  /** Writes the invoking checkout's `fireforge.json` with the Firefox it left, or with something unreadable. */
  async function returnToOld(project: Project, unreadable = false): Promise<void> {
    const path = join(project.root, 'fireforge.json');
    const config = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    await writeFile(
      path,
      unreadable ? '{ not json' : JSON.stringify({ ...config, firefox: TEST_PIN })
    );
  }

  it('keeps the workspaces of a Firefox the checkout returned to while the renewal ran', async () => {
    const project = await moved();
    const judged = await oldWorkspaces(project);
    expect(judged.filter((entry) => entry.renewable)).toHaveLength(2);
    await returnToOld(project);
    const renewal = await removeOldWorkspaces(project, { judged });
    expect(renewal.removed).toEqual([]);
    expect(renewal.pristineRemoved).toEqual([]);
    expect(renewal.left).toMatchObject([
      {
        workspace: { name: 's1' },
        standing: 'pinned',
        reason: expect.stringContaining(project.root) as string,
      },
      { workspace: { name: 'w1' }, standing: 'pinned' },
    ]);
    expect(await names(project)).toEqual([`s1@${TEST_PIN_KEY}`, `w1@${TEST_PIN_KEY}`]);
    expect(await exists(join(project.host.pristine, TEST_PIN_KEY))).toBe(true);
  });

  it('keeps them when the checkout no longer says which Firefox it builds on', async () => {
    const project = await moved();
    const judged = await oldWorkspaces(project);
    await returnToOld(project, true);
    const renewal = await removeOldWorkspaces(project, { judged });
    expect(renewal.removed).toEqual([]);
    expect(renewal.left).toMatchObject([
      { standing: 'checkout-unread' },
      { standing: 'checkout-unread' },
    ]);
    // The unreadable file stops the CLI from loading the project; the pool is read from disk.
    expect((await readdir(project.host.workspaces)).sort()).toEqual(['s1', 'w1']);
  });

  it('keeps the pristine repository of a Firefox the checkout returned to while the renewal waited for the pool lock', async () => {
    const project = await moved();
    const lock = join(project.host.locks, 'pool');
    const holding = await acquireLock(lock, { label: 'a creation' });
    const renewing = removeOldWorkspaces(project, { waitMs: 60_000 });
    renewing.catch(() => undefined);
    try {
      await waitUntil(
        async () => (await readLockStatus(lock)).waiting >= 1,
        'the renewal to wait for the pool lock',
        10_000
      );
      await returnToOld(project);
    } finally {
      await holding.release();
    }
    const renewal = await renewing;
    // The workspaces went before the file changed; the repository serves the checkout's Firefox again.
    expect(renewal.removed.map((workspace) => workspace.name)).toEqual(['s1', 'w1']);
    expect(renewal.pristineRemoved).toEqual([]);
    expect(await exists(join(project.host.pristine, TEST_PIN_KEY))).toBe(true);
  });
});

describe('whose workspace is it when no repository was recorded', () => {
  it('asks git for the repository of the last lessee, not the directory it lies in', async () => {
    const project = await moved();
    // A repository cloned inside this one; its path lies inside a checkout of this repository.
    const nested = join(project.root, 'vendor', 'clone');
    await mkdir(nested, { recursive: true });
    await initRepo(nested, { 'a.txt': 'a\n' });
    await editRecord(project, 'w1', (document) => {
      delete document['usedBy'];
      document['workspace'] = {
        ...document['workspace'],
        lessee: { checkout: nested, root: nested, at: new Date().toISOString() },
      };
    });
    await editRecord(project, 's1', (document) => {
      delete document['usedBy'];
      document['workspace'] = {
        ...document['workspace'],
        lessee: { checkout: project.root, root: project.root, at: new Date().toISOString() },
      };
    });
    const renewed = json(await cli(project, 'workspace', 'renew', '--no-build', '--json'));
    expect(renewed).toMatchObject({ removed: [{ name: 's1' }], left: [] });
    expect(await names(project)).toEqual([`w1@${TEST_PIN_KEY}`]);
    // A lessee directory that is gone cannot be placed: the owner is unknown, and unknown stays.
    await editRecord(project, 'w1', (document) => {
      document['workspace'] = {
        ...document['workspace'],
        lessee: { checkout: nested, root: join(dir(), 'gone'), at: new Date().toISOString() },
      };
    });
    const unknown = json(await cli(project, 'workspace', 'renew', '--no-build', '--json'));
    expect(unknown).toMatchObject({
      removed: [],
      left: [{ name: 'w1', standing: 'unknown-owner' }],
    });
  });
});

describe('removing a pristine repository a creation may need', () => {
  const logged: string[] = [];
  let previous: LogConfig = {};
  beforeEach(() => {
    logged.length = 0;
    previous = configureLog({ write: (text) => logged.push(text) });
  });
  afterEach(() => {
    configureLog(previous);
  });

  it('keeps it while another command holds the pool lock that a creation takes, and names how to remove it', async () => {
    const project = await moved();
    const renewal = await withPoolLock(project.host, () => removeOldWorkspaces(project));
    expect(renewal.removed.map((workspace) => workspace.name)).toEqual(['s1', 'w1']);
    expect(renewal.pristineRemoved).toEqual([]);
    expect(await exists(join(project.host.pristine, TEST_PIN_KEY))).toBe(true);
    const warning = logged.join('');
    expect(warning).toContain(`The pristine repositories ${TEST_PIN_KEY} stay`);
    expect(warning).toContain('does not name them again');
    expect(warning).toContain(`remove the directory ${join(project.host.pristine, TEST_PIN_KEY)}`);
  });

  it('keeps it when a workspace that needs it was added while the renewal waited for the pool lock', async () => {
    const project = await moved();
    const lock = join(project.host.locks, 'pool');
    const holding = await acquireLock(lock, { label: 'a creation' });
    const renewing = removeOldWorkspaces(project, { waitMs: 60_000 });
    renewing.catch(() => undefined);
    try {
      await waitUntil(
        async () => (await readLockStatus(lock)).waiting >= 1,
        'the renewal to wait for the pool lock',
        10_000
      );
      // The creation under way finishes: a workspace on the old Firefox, at its pristine commit.
      const record = JSON.parse(
        await readFile(join(project.host.pristine, TEST_PIN_KEY, 'fireforge-pin.json'), 'utf8')
      ) as { commit: string };
      await mkdir(join(project.host.workspaces, 'late'), { recursive: true });
      await writeFile(
        join(project.host.workspaces, 'late', 'workspace.json'),
        JSON.stringify({
          workspace: {
            pin: TEST_PIN_KEY,
            commit: record.commit,
            createdAt: new Date().toISOString(),
          },
        })
      );
    } finally {
      await holding.release();
    }
    const renewal = await renewing;
    expect(renewal.removed.map((workspace) => workspace.name)).toEqual(['s1', 'w1']);
    expect(renewal.pristineRemoved).toEqual([]);
    expect(await exists(join(project.host.pristine, TEST_PIN_KEY))).toBe(true);
    expect(await names(project)).toEqual([`late@${TEST_PIN_KEY}`]);
  });

  it('waits for the pool lock as long as it is allowed to, and then removes it', async () => {
    const project = await moved();
    const lock = join(project.host.locks, 'pool');
    const holding = await acquireLock(lock, { label: 'a creation' });
    const renewing = removeOldWorkspaces(project, { waitMs: 60_000 });
    renewing.catch(() => undefined);
    try {
      await waitUntil(
        async () => (await readLockStatus(lock)).waiting >= 1,
        'the renewal to wait for the pool lock',
        10_000
      );
    } finally {
      await holding.release();
    }
    const renewal = await renewing;
    expect(renewal.pristineRemoved).toEqual([TEST_PIN_KEY]);
    expect(await exists(join(project.host.pristine, TEST_PIN_KEY))).toBe(false);
    expect(logged.join('')).not.toContain('stay');
  });
});
