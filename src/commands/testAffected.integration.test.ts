// SPDX-License-Identifier: EUPL-1.2
/**
 * `fireforge test --affected` through the CLI: the listing needs no workspace,
 * and a run goes through the same command as the paths it found.
 */
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { VERIFIED_REF } from '../check/record.js';
import { ExitCode } from '../kernel/errors.js';
import type { SourceProject } from '../project/project.js';
import { makeSourceProject, seedPristine } from '../testing/engine.js';
import { readMachLog } from '../testing/firefox.js';
import { useGateHost, verdict } from '../testing/gate.js';
import { git } from '../testing/git.js';
import { TEST_ENGINE_FILES, TEST_PATHS } from '../testing/harness.js';

const { dir, host, cli } = useGateHost();

const DIR = 'browser/base/content/test/affected';
const Z = `${DIR}/browser_z.js`;
const Y = `${DIR}/browser_y.js`;
const A = TEST_PATHS.browserA;

/** A source project, committed by its fixture, holding two new tests, with the verified ref at its commit. */
async function project(): Promise<SourceProject> {
  await seedPristine(host(), {
    ...TEST_ENGINE_FILES,
    '.mach-state/script-mochitest.json': JSON.stringify({ harness: {} }),
  });
  const made = await makeSourceProject(dir(), {
    config: { test: { mochitestPorts: 'auto' } },
    files: {
      [`src/${DIR}/browser.toml`]: '["browser_z.js"]\n\n["browser_y.js"]\n',
      [`src/${Z}`]: 'add_task(async function z() {});\n',
      [`src/${Y}`]: 'add_task(async function y() {});\n',
      'docs/guide.txt': 'words\n',
    },
  });
  await git(made.root, ['update-ref', VERIFIED_REF, 'HEAD']);
  return made;
}

/** Whether any workspace of the host's pool exists. */
const pool = async (): Promise<string[]> => readdir(host().workspaces).catch(() => []);

describe('fireforge test --affected', () => {
  it('lists the affected files with their reasons, and with --json, leasing no workspace', async () => {
    const made = await project();
    await writeFile(join(made.root, 'src', Z), 'add_task(async function z() { ok(true); });\n');
    const listed = await cli(made, 'test', '--affected', '--list');
    expect(listed.exitCode).toBe(ExitCode.SUCCESS);
    expect(listed.stdout).toContain(`${Z}  (changed)`);
    expect(listed.stdout).not.toContain(Y);
    expect(verdict(listed)).toBe('FIREFORGE-VERDICT: PASS affected=1 note=list');
    const json = await cli(made, 'test', '--affected', '--list', '--json');
    expect(json.exitCode).toBe(ExitCode.SUCCESS);
    expect(JSON.parse(json.stdout)).toMatchObject({
      schemaVersion: 1,
      pass: true,
      affected: { changed: 1, tests: [{ path: Z, reasons: [{ kind: 'changed' }] }], notes: [] },
    });
    const results = join(dir(), 'results.json');
    const written = await cli(made, 'test', '--affected', '--list', '--results', results);
    expect(verdict(written)).toBe(
      `FIREFORGE-VERDICT: PASS affected=1 note=list results=${results}`
    );
    // Below a file no directory can be made.
    const lost = await cli(
      made,
      'test',
      '--affected',
      '--list',
      '--results',
      join(results, 'below.json')
    );
    expect(verdict(lost)).toBe(
      'FIREFORGE-VERDICT: FAIL affected=1 reason=results-unwritable note=list'
    );
    expect(await pool()).toEqual([]);
  });

  it('passes with a line that says so when the change affects no test, leasing no workspace', async () => {
    const made = await project();
    await writeFile(join(made.root, 'docs/guide.txt'), 'other words\n');
    for (const args of [['--list'], []]) {
      const run = await cli(made, 'test', '--affected', ...args);
      expect(run.exitCode).toBe(ExitCode.SUCCESS);
      expect(run.stdout).toContain('No test file is affected by the 1 path(s) changed since');
    }
    const plain = await cli(made, 'test', '--affected');
    expect(verdict(plain)).toBe('FIREFORGE-VERDICT: PASS affected=0 note=nothing-affected');
    expect(JSON.parse((await cli(made, 'test', '--affected', '--json')).stdout)).toMatchObject({
      verdict: 'pass',
      pass: true,
      affected: { tests: [] },
    });
    expect(await pool()).toEqual([]);
  });

  it('refuses without a verified commit and asks for --since, which then names where the change starts', async () => {
    const made = await project();
    await git(made.root, ['update-ref', '-d', VERIFIED_REF]);
    const refused = await cli(made, 'test', '--affected', '--list');
    expect(refused.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(refused.stdout).toContain('--since');
    expect(verdict(refused)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=preflight note=affected-base-missing'
    );
    const since = await cli(made, 'test', '--affected', '--list', '--since', 'HEAD');
    expect(since.exitCode).toBe(ExitCode.SUCCESS);
    expect(await pool()).toEqual([]);
  });

  it('takes --since and --list only with --affected, and not with --gtest, a control or no path at all', async () => {
    const made = await project();
    for (const args of [
      ['test', Z, '--since', 'HEAD'],
      ['test', Z, '--list'],
      ['test'],
      ['test', '--affected', '--gtest', 'Layers.*'],
      ['test', '--affected', '--control', 'c.diff', '--expect', 'x'],
      // What no harness would take, refused before a workspace is made.
      ['test', Z, '--env', 'NAME'],
      ['test', Z, '--mach-arg', '--debugger'],
      ['test', Z, '--browsers', '2', '--headed'],
    ]) {
      expect((await cli(made, ...args)).exitCode, args.join(' ')).toBe(ExitCode.INVALID_ARGUMENT);
    }
    expect(await pool()).toEqual([]);
  });

  it('runs what it found as the paths would, and with paths of its own runs the union', async () => {
    const made = await project();
    await writeFile(join(made.root, 'src', Z), 'add_task(async function z() { ok(true); });\n');
    const run = await cli(made, 'test', '--affected', '--json');
    expect(run.exitCode).toBe(ExitCode.SUCCESS);
    expect(JSON.parse(run.stdout)).toMatchObject({
      verdict: 'pass',
      tests: [{ path: Z }],
      affected: { tests: [{ path: Z }] },
    });
    const engine = join(host().workspaces, 'w1', 'engine');
    expect((await readMachLog(engine)).map((call) => call.args[0])).toEqual(['build', 'mochitest']);
    const plain = await cli(made, 'test', '--affected', '--no-build');
    expect(verdict(plain)).toMatch(/^FIREFORGE-VERDICT: PASS affected=1 /);
    // The union: a path of its own beside the file the change affects.
    const union = await cli(made, 'test', '--affected', A, '--no-build', '--json');
    expect(union.exitCode).toBe(ExitCode.SUCCESS);
    expect(
      (JSON.parse(union.stdout) as { tests: { path: string }[] }).tests.map((test) => test.path)
    ).toEqual([Z, A]);
  });

  it('defaults --affected to one-browser for multiple files and restores per-file sharding on explicit --shard', async () => {
    const made = await project();
    await writeFile(join(made.root, 'src', Z), 'add_task(async function z() { ok(true); });\n');
    await writeFile(join(made.root, 'src', Y), 'add_task(async function y() { ok(true); });\n');
    const engine = join(host().workspaces, 'w1', 'engine');

    const unsharded = await cli(made, 'test', '--affected', '--json');
    expect(unsharded.exitCode).toBe(ExitCode.SUCCESS);
    const afterDefault = (await readMachLog(engine)).filter((call) => call.args[0] === 'mochitest');
    expect(afterDefault).toHaveLength(1);

    const sharded = await cli(made, 'test', '--affected', '--shard', '--no-build', '--json');
    expect(sharded.exitCode).toBe(ExitCode.SUCCESS);
    const afterShard = (await readMachLog(engine)).filter((call) => call.args[0] === 'mochitest');
    expect(afterShard.length - afterDefault.length).toBe(2);
  });

  it('normalizes leading src/ paths and includes explicit paths in --affected --list', async () => {
    const made = await project();
    await writeFile(join(made.root, 'src', Z), 'add_task(async function z() { ok(true); });\n');
    const listed = await cli(made, 'test', '--affected', `src/${Y}`, '--list');
    expect(listed.exitCode).toBe(ExitCode.SUCCESS);
    expect(listed.stdout).toContain(`${Z}  (changed)`);
    expect(listed.stdout).toContain(`${Y}  (explicit)`);
    expect(await pool()).toEqual([]);
  });

  it('refuses --affected when selected files exceed --max and rejects --max with --list', async () => {
    const made = await project();
    await writeFile(
      join(made.root, 'src', DIR, 'browser.toml'),
      '[DEFAULT]\nprefs = ["x=1"]\n\n["browser_z.js"]\n\n["browser_y.js"]\n'
    );

    const capped = await cli(made, 'test', '--affected', '--max', '1');
    expect(capped.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(capped.stderr).toContain('affected-limit');
    expect(capped.stderr).toContain(`Widest fan-out: loads src/${DIR}/browser.toml (2)`);
    expect(await pool()).toEqual([]);

    const conflict = await cli(made, 'test', '--affected', '--max', '1', '--list');
    expect(conflict.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
  });
});
