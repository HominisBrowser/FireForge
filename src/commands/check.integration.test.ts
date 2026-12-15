// SPDX-License-Identifier: EUPL-1.2
/**
 * `check` through the CLI in each mode: a green run, each step going red,
 * step selection, project steps and their environment, and the one
 * workspace a source-mode check takes only when a step needs it.
 */
import { writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { runProgram } from '../cli/program.js';
import { program } from '../commands/index.js';
import { DEFAULT_LICENSE } from '../config/schema/sections.js';
import { speedReader } from '../git/speed.js';
import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { licenseHeader } from '../project/license.js';
import { type HostPaths, hostPaths } from '../project/project.js';
import { type CliResult, runCli } from '../testing/cli.js';
import {
  makeEngineProject,
  makeSourceProject,
  seedPristine,
  useMachSandbox,
} from '../testing/engine.js';
import { makeFurnaceFixture } from '../testing/furnace.js';
import { useTempDir, writeTree } from '../testing/temp.js';

/** The load a timed-out step reads, on 4 CPUs: quiet unless a test raises it. */
const hostState = vi.hoisted(() => ({ load: 1 }));

vi.mock('../check/hostLoad.js', () => ({
  sampleLoad: () => ({ load: hostState.load, cpus: 4 }),
  busiestOutsider: () => Promise.resolve(undefined),
}));

const dir = useTempDir();
useMachSandbox();
afterEach(() => {
  hostState.load = 1;
});

const HEADER = `${licenseHeader(DEFAULT_LICENSE, 'js')}\n`;
const PANEL = 'browser/base/content/panel.mjs';
const NODE = process.execPath;

const host = (): HostPaths => hostPaths({ FIREFORGE_HOME: join(dir(), 'home') });

const cli = (project: { root: string }, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: project.root, env: { FIREFORGE_HOME: host().root } });

interface Step {
  name: string;
  status: string;
  detail: string;
  skipped: string | null;
  output: string[];
}

const steps = (result: CliResult): Record<string, Step> => {
  const document = JSON.parse(result.stdout) as { steps: Step[] };
  return Object.fromEntries(document.steps.map((step) => [step.name, step]));
};

const verdict = (result: CliResult): string => result.stdout.trimEnd().split('\n').at(-1) ?? '';

/** A patch-mode project whose engine is the downloaded pin. */
async function patchProject(config: Record<string, unknown> = {}): Promise<{ root: string }> {
  await seedPristine(host());
  const project = await makeEngineProject(dir(), { config });
  expect((await cli(project, 'download')).exitCode).toBe(ExitCode.SUCCESS);
  return project;
}

describe('fireforge check in patch mode', () => {
  it('passes a clean project, skipping the steps with nothing to run', async () => {
    const project = await patchProject();
    const human = await cli(project, 'check');
    expect(human.exitCode).toBe(ExitCode.SUCCESS);
    expect(human.stdout).toMatch(/^status +pass/m);
    expect(human.stdout).toMatch(/^typecheck +skipped +no "typecheck" block in fireforge\.json$/m);
    expect(verdict(human)).toBe('FIREFORGE-VERDICT: PASS steps=8 passed=3 skipped=5');

    const document = await cli(project, 'check', '--json');
    expect(JSON.parse(document.stdout)).toMatchObject({ schemaVersion: 1, pass: true, failed: [] });
    expect(steps(document)).toMatchObject({
      status: { status: 'pass' },
      verify: { status: 'pass', detail: 'sound' },
      lint: { status: 'pass' },
      typecheck: { status: 'skipped', skipped: 'unavailable' },
      'furnace-validate': { status: 'skipped', detail: 'no furnace.json' },
      'token-coverage': { status: 'skipped' },
      'token-lint': { status: 'skipped' },
    });
  }, 60_000);

  it('goes red on an unaccounted edit, and selects steps with --only and --skip', async () => {
    const project = await patchProject();
    await writeTree(join(project.root, 'engine'), { [PANEL]: 'export const panel = 1;\n' });

    const red = await cli(project, 'check');
    expect(red.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(red.stdout).toMatch(/^status +fail .*1 unmanaged$/m);
    expect(red.stdout).toContain(`    unmanaged  ${PANEL}: changed, and no patch holds it`);
    expect(verdict(red)).toMatch(
      /^FIREFORGE-VERDICT: FAIL reason=check-failed failed=status steps=8 passed=2 skipped=5 log=\S+status\.log$/
    );

    const status = await cli(project, 'check', '--only', 'status', '--json');
    expect(status.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(JSON.parse(status.stdout)).toMatchObject({ pass: false, failed: ['status'] });
    expect(Object.keys(steps(status))).toEqual(['status']);

    const skipped = await cli(project, 'check', '--skip', 'status', '--json');
    expect(skipped.exitCode).toBe(ExitCode.SUCCESS);
    expect(steps(skipped)['status']).toMatchObject({ status: 'skipped', skipped: 'config' });

    const unknown = await cli(project, 'check', '--only', 'nope');
    expect(unknown.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(unknown.stderr).toContain('"nope" is not a check step');
  }, 60_000);

  it('applies check.status, check.skip and check.failOnSkipped', async () => {
    const project = await patchProject({
      check: { status: { allow: ['unmanaged'] }, skip: ['lint'], failOnSkipped: true },
    });
    await writeTree(join(project.root, 'engine'), { [PANEL]: 'export const panel = 1;\n' });
    const result = await cli(project, 'check', '--json');
    expect(result.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(steps(result)).toMatchObject({
      status: { status: 'pass' },
      lint: { status: 'skipped', detail: 'skipped by check.skip in fireforge.json' },
    });
    // A step the project left out is a decision; one with nothing to run is a gap.
    expect(JSON.parse(result.stdout)).toMatchObject({
      failed: ['typecheck', 'furnace-validate', 'token-coverage', 'token-lint', 'controls'],
    });
  }, 60_000);

  it('fails verify on a queue that does not hold together', async () => {
    const project = await patchProject();
    await writeTree(project.root, { 'patches/001-ui-lost.patch': 'not a patch\n' });
    const result = await cli(project, 'check', '--only', 'verify', '--json');
    expect(result.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(steps(result)['verify']).toMatchObject({ status: 'fail' });
  }, 60_000);

  it("writes a step's row to stdout when the step ends, not when the check does", async () => {
    const seen = join(dir(), 'first-row-seen');
    // The second step ends only once the first one's row has reached stdout: a check that
    // wrote its rows at the end would leave it waiting until it gives up.
    const waitForRow = `const fs = require("fs"); const end = Date.now() + 15000;
      const poll = () => fs.existsSync(${JSON.stringify(seen)}) ? process.exit(0)
        : Date.now() > end ? (console.log("the first row never reached stdout"), process.exit(7)) : setTimeout(poll, 20);
      poll()`;
    const project = await patchProject({
      check: {
        extraSteps: [
          { name: 'first', command: [NODE, '-e', '0'] },
          { name: 'second', command: [NODE, '-e', waitForRow] },
        ],
      },
    });
    let stdout = '';
    const exitCode = await runProgram(program, {
      argv: ['check', '--only', 'first', '--only', 'second'],
      cwd: project.root,
      env: { ...process.env, FIREFORGE_HOME: host().root },
      stdout: (text) => {
        stdout += text;
        if (/^first +pass/m.test(stdout)) writeFileSync(seen, '');
      },
      stderr: () => undefined,
      interactive: false,
    });
    expect(stdout).toMatch(/^second +pass/m);
    expect(exitCode).toBe(ExitCode.SUCCESS);
    expect(stdout.indexOf('first')).toBeLessThan(stdout.indexOf('second'));
    expect(stdout).toMatch(/^Check passed: 2 passed/m);
    expect(stdout.trimEnd().split('\n').at(-1)).toMatch(/^FIREFORGE-VERDICT: PASS/);
  }, 60_000);

  it('runs project steps after the steps they name, with the documented environment', async () => {
    const seen = join(dir(), 'seen.json');
    const record = `require("fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({
      root: process.env.FIREFORGE_PROJECT_ROOT, engine: process.env.FIREFORGE_ENGINE,
      owned: require("fs").readFileSync(process.env.FIREFORGE_OWNED_PATHS, "utf8"),
      report: require(process.env.FIREFORGE_CHECK_LINT_REPORT).findings.length, cwd: process.cwd() }))`;
    const project = await patchProject({
      check: {
        lintReport: '.fireforge/lint-report.json',
        extraSteps: [
          { name: 'record', command: [NODE, '-e', record], after: ['lint'], engine: true },
          { name: 'broken', command: [NODE, '-e', 'console.log("why"); process.exit(3)'] },
          { name: 'slow', command: [NODE, '-e', 'setTimeout(() => {}, 60000)'], timeout: 1 },
        ],
      },
    });
    await writeTree(join(project.root, 'engine'), {
      [PANEL]: `${HEADER}export const panel = 1;\n`,
    });
    const result = await cli(project, 'check', '--skip', 'status', '--json');
    expect(result.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(steps(result)).toMatchObject({
      record: { status: 'pass' },
      broken: { status: 'fail', detail: 'exit 3', output: ['why'] },
      slow: { status: 'fail', detail: 'timed out after 1s' },
    });
    const root = await readFile(seen, 'utf8').then((text) => JSON.parse(text) as unknown);
    expect(root).toMatchObject({
      engine: expect.stringMatching(/engine$/) as unknown,
      owned: `${PANEL}\n`,
      report: 0,
    });
    const only = await cli(project, 'check', '--only', 'record', '--json');
    expect(Object.keys(steps(only))).toEqual(['record']);
  }, 60_000);

  it('keeps the whole output of a failed step in a log the report and the verdict line name', async () => {
    // Longer than the lines the report keeps, so only the log still holds the first of them.
    const noisy = (name: string, exit: number): Record<string, unknown> => ({
      name,
      command: [
        NODE,
        '-e',
        `for (let i = 0; i < 100; i++) console.log("${name}-finding-" + i); process.exit(${exit})`,
      ],
    });
    const project = await patchProject({
      check: { extraSteps: [noisy('audit', 3), noisy('policy', 4), noisy('quiet', 0)] },
    });
    const text = async (path: string): Promise<string> => readFile(path, 'utf8');
    const logPath = (line: string): string =>
      / (?:whole output: )?(\S+\.log)$/.exec(line)?.[1] ?? '';

    const one = await cli(project, 'check', '--only', 'audit');
    expect(one.exitCode).toBe(ExitCode.GENERAL_ERROR);
    // The terminal keeps the last 30 lines, and the line after them names the log.
    expect(one.stdout).toContain('audit-finding-99');
    expect(one.stdout).not.toContain('audit-finding-0\n');
    const named = one.stdout.split('\n').find((line) => line.includes('whole output: ')) ?? '';
    const only = logPath(named);
    expect(only).toMatch(/audit\.log$/);
    expect((await text(only)).split('\n').slice(0, 2)).toEqual([
      'audit-finding-0',
      'audit-finding-1',
    ]);
    expect(await text(only)).toContain('audit-finding-99');
    expect(verdict(one)).toBe(
      `FIREFORGE-VERDICT: FAIL reason=check-failed failed=audit steps=1 passed=0 skipped=0 log=${encodeURI(only)}`
    );

    // Each failed step has its log: the verdict line names the first and the directory of them all.
    const two = await cli(
      project,
      'check',
      '--only',
      'audit',
      '--only',
      'policy',
      '--only',
      'quiet'
    );
    expect(two.exitCode).toBe(ExitCode.GENERAL_ERROR);
    const fields = Object.fromEntries(
      verdict(two)
        .split(' ')
        .flatMap((pair) => (pair.includes('=') ? [pair.split(/=(.*)/s).slice(0, 2)] : []))
    ) as Record<string, string>;
    const auditLog = decodeURIComponent(fields['log'] ?? '');
    const directory = decodeURIComponent(fields['logs'] ?? '');
    expect(fields['failed']).toBe('audit,policy');
    expect(auditLog).toBe(join(directory, 'audit.log'));
    expect(await text(auditLog)).toContain('audit-finding-0\n');
    expect(await text(join(directory, 'policy.log'))).toContain('policy-finding-0\n');
    // Passing extra steps with output also preserve their log file for inspection.
    expect(await exists(join(directory, 'quiet.log'))).toBe(true);

    // The document keeps the report's lines and names the log.
    const json = await cli(project, 'check', '--only', 'audit', '--json');
    const audit = steps(json)['audit'] as Step & { log: string };
    expect(audit.output).toHaveLength(30);
    expect(audit.output[0]).toBe('audit-finding-70');
    expect(await text(audit.log)).toContain('audit-finding-0\n');
    const quietStep = steps(await cli(project, 'check', '--only', 'quiet', '--json'))[
      'quiet'
    ] as Step & {
      log: string;
    };
    expect(typeof quietStep.log).toBe('string');
    expect(await text(quietStep.log)).toContain('quiet-finding-0');
  }, 60_000);

  it('keeps the logs of the newest runs only, by the settings that keep test runs', async () => {
    const project = await patchProject({
      check: {
        extraSteps: [
          { name: 'audit', command: [NODE, '-e', 'console.log("red"); process.exit(3)'] },
        ],
      },
    });
    await writeTree(host().root, {
      'host.json': JSON.stringify({ keepTestRuns: 2, keepRunsHours: 0 }),
    });
    const runs = join(project.root, '.fireforge', 'check', 'runs');
    for (let run = 0; run < 4; run++) {
      expect((await cli(project, 'check', '--only', 'audit')).exitCode).toBe(
        ExitCode.GENERAL_ERROR
      );
    }
    expect(await readdir(runs)).toHaveLength(2);
    // A check that passes makes no directory and drops none.
    expect((await cli(project, 'check', '--only', 'verify')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await readdir(runs)).toHaveLength(2);
  }, 60_000);

  it('reads a step that timed out on an overloaded host as inconclusive, beside a real red too', async () => {
    const project = await patchProject({
      check: {
        extraSteps: [
          { name: 'broken', command: [NODE, '-e', 'process.exit(3)'] },
          { name: 'slow', command: [NODE, '-e', 'setTimeout(() => {}, 60000)'], timeout: 1 },
        ],
      },
    });
    hostState.load = 9;
    const starved = await cli(project, 'check', '--only', 'slow');
    expect(starved.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(starved.stdout).toMatch(
      /^slow +inconclusive +\S+ +timed out after 1s; host load 9 at the start, 9 at the end, on 4 CPUs \(above the CPU count\)/m
    );
    expect(starved.stdout).toContain(
      'Check inconclusive (slow): 0 passed, 0 failed, 1 inconclusive'
    );
    expect(verdict(starved)).toBe(
      'FIREFORGE-VERDICT: FAIL reason=check-inconclusive inconclusive=slow steps=1 passed=0 skipped=0'
    );
    expect(starved.stderr).toContain('"fireforge check --only slow"');

    hostState.load = 1;
    speedReader.callMs = () => Promise.resolve(200);
    const red = await cli(project, 'check', '--only', 'slow', '--only', 'broken', '--json');
    expect(red.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(JSON.parse(red.stdout)).toMatchObject({ failed: ['broken'], inconclusive: ['slow'] });
    expect(steps(red)).toMatchObject({
      broken: { status: 'fail' },
      slow: {
        status: 'inconclusive',
        detail: expect.stringContaining('host slow: a git call takes 200 ms (limit 75)') as unknown,
      },
    });
  }, 60_000);

  it('fails furnace-validate on a component that breaks the rules', async () => {
    const f = await makeFurnaceFixture(dir(), {
      furnace: {
        version: 1,
        componentPrefix: 'moz-',
        custom: {
          'moz-acme-x': { description: '', targetPath: 'x', register: true, localized: false },
        },
      },
      files: { 'components/custom/moz-acme-x/moz-acme-x.css': ':host { color: #fff; }\n' },
    });
    const result = await runCli(['check', '--only', 'furnace-validate', '--json'], { cwd: f.root });
    expect(result.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(steps(result)['furnace-validate']).toMatchObject({ status: 'fail' });
    expect(steps(result)['furnace-validate']?.output.length).toBeGreaterThan(0);
  }, 60_000);
});

describe('fireforge check in source mode', () => {
  it('reads the owned files without a workspace, and leases one when a step needs the engine', async () => {
    const project = await makeSourceProject(dir(), {
      files: { [`src/${PANEL}`]: `${HEADER}export const panel = 1;\n` },
      config: {
        check: {
          extraSteps: [
            {
              name: 'engine-reader',
              command: [
                NODE,
                '-e',
                `if (!require("fs").existsSync(process.env.FIREFORGE_ENGINE + "/${PANEL}")) process.exit(1)`,
              ],
              engine: true,
            },
          ],
        },
      },
    });
    const reads = await cli(project, 'check', '--skip', 'engine-reader');
    expect(reads.stderr).toBe('');
    expect(reads.exitCode).toBe(ExitCode.SUCCESS);
    expect(verdict(reads)).toBe('FIREFORGE-VERDICT: PASS steps=9 passed=3 skipped=6');
    expect(await exists(host().workspaces)).toBe(false);

    const all = await cli(project, 'check', '--json');
    expect(all.exitCode).toBe(ExitCode.SUCCESS);
    expect(steps(all)['engine-reader']).toMatchObject({ status: 'pass' });
    expect(await exists(join(host().workspaces, 'w1', 'engine', PANEL))).toBe(true);

    await writeTree(project.root, {
      'src/browser/base/content/browser.js': 'export const browserTitle = "mine";\n',
      'src/browser/base/content/bare.mjs': 'export const bare = 1;\n',
    });
    const red = await cli(project, 'check', '--skip', 'engine-reader', '--json');
    expect(red.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(JSON.parse(red.stdout)).toMatchObject({ failed: ['status', 'verify', 'lint'] });
    expect(steps(red)['lint']?.output.join('\n')).toContain('missing-license-header');
  }, 60_000);

  it('ends inconclusive, not red, when the workspace holds what the lease cannot put back', async () => {
    const project = await makeSourceProject(dir(), {
      files: { [`src/${PANEL}`]: `${HEADER}export const panel = 1;\n` },
      config: {
        check: {
          extraSteps: [{ name: 'engine-reader', command: [NODE, '-e', '0'], engine: true }],
        },
      },
    });
    expect((await cli(project, 'check')).exitCode).toBe(ExitCode.SUCCESS);
    // An owned file edited in the engine itself: the next lease refuses to overwrite it.
    await writeTree(join(host().workspaces, 'w1', 'engine'), { [PANEL]: 'edited in the engine\n' });
    const refused = await cli(project, 'check');
    expect(refused.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(refused.stderr).toContain('materialize-drift');
    expect(verdict(refused)).toContain('reason=materialize-drift');
  }, 60_000);

  it('type-checks the configured projects in the leased workspace', async () => {
    const at = 'browser/base/content/typed';
    const project = await makeSourceProject(dir(), {
      files: {
        [`src/${at}/jsconfig.json`]: JSON.stringify({
          compilerOptions: { checkJs: true, noEmit: true },
          files: ['count.mjs'],
        }),
        [`src/${at}/count.mjs`]: `${HEADER}/** @type {number} */\nexport const count = "one";\n`,
      },
      config: { typecheck: { projects: [`engine/${at}/jsconfig.json`] } },
    });
    const red = await cli(project, 'check', '--only', 'typecheck', '--json');
    expect(red.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(steps(red)['typecheck']).toMatchObject({ status: 'fail' });
    expect(steps(red)['typecheck']?.output.join('\n')).toContain(
      "Type 'string' is not assignable to type 'number'"
    );

    await writeTree(project.root, {
      [`src/${at}/count.mjs`]: `${HEADER}/** @type {number} */\nexport const count = 1;\n`,
    });
    const green = await cli(project, 'check', '--only', 'typecheck', '--json');
    expect(green.exitCode).toBe(ExitCode.SUCCESS);
    expect(steps(green)['typecheck']).toMatchObject({ detail: '0 errors, 0 warnings' });
  }, 120_000);

  it('judges the declared controls without a workspace, and names each that cannot run', async () => {
    const test = 'browser/base/content/test/browser_panel.js';
    const control = (id: string, assertions: string[], extra: object = {}): object => ({
      id,
      diff: `controls/${id}.diff`,
      test,
      assertions,
      ...extra,
    });
    const diffOf = (path: string, from: string, to: string): string =>
      [`--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', `-${from}`, `+${to}`, ''].join('\n');
    const project = await makeSourceProject(dir(), {
      files: {
        [`src/${PANEL}`]: 'export const panel = 1;\n',
        [`src/${test}`]: [
          'add_task(async function panelOpens() {',
          '  ok(true, "the panel opens");',
          '  for (const name of ["a"]) is(1, 1, `${name} counts once`);',
          '  ok(true, "tile " + 3 + " moves");',
          '});',
          '',
        ].join('\n'),
        'src/browser/base/content/test/head.js': 'ok(true, "the head is ready");\n',
        'controls/fits.diff': diffOf(
          `src/${PANEL}`,
          'export const panel = 1;',
          'export const panel = 2;'
        ),
        'controls/stale.diff': diffOf(
          `src/${PANEL}`,
          'export const panel = 9;',
          'export const panel = 2;'
        ),
        'controls/elsewhere.diff': diffOf('browser/base/content/gone.mjs', 'a', 'b'),
        'controls/labels.diff': diffOf(
          `src/${PANEL}`,
          'export const panel = 1;',
          'export const panel = 3;'
        ),
      },
      config: {
        gate: {
          controls: [
            control('fits', ['the panel opens']),
            control('stale', ['the panel opens']),
            control('elsewhere', ['the panel opens']),
            control('unread', ['the panel opens'], { diff: 'controls/missing.diff' }),
            // A function, a message of the head, a template and a chain: each names something; a misspelt one does not.
            control('labels', [
              'panelOpens',
              'the head is ready',
              'b counts once',
              'tile 4 moves',
              'the panel open',
            ]),
          ],
        },
      },
    });
    const red = await cli(project, 'check', '--only', 'controls', '--json');
    expect(red.exitCode).toBe(ExitCode.GENERAL_ERROR);
    const step = steps(red)['controls'];
    expect(step).toMatchObject({ status: 'fail', detail: '5 controls, 4 findings' });
    const output = step?.output ?? [];
    expect(output.map((line) => line.slice(0, line.indexOf(':')))).toEqual([
      'stale',
      'elsewhere',
      'unread',
      'labels',
    ]);
    expect(output[0]).toMatch(/does not apply/);
    expect(output[1]).toMatch(/does not hold/);
    expect(output[2]).toMatch(/Cannot read the control diff/);
    expect(output[3]).toBe(
      `labels: The label "the panel open" is neither a function ${test} declares nor a message it or a script it loads writes, so no red can match it.`
    );
    // No workspace was leased for it.
    expect(await exists(host().workspaces)).toBe(false);

    // Fixed, the step passes; a project without controls skips it.
    await writeTree(project.root, {
      'controls/stale.diff': diffOf(
        `src/${PANEL}`,
        'export const panel = 1;',
        'export const panel = 4;'
      ),
      'controls/elsewhere.diff': diffOf(
        `src/${PANEL}`,
        'export const panel = 1;',
        'export const panel = 5;'
      ),
      'controls/missing.diff': diffOf(
        `src/${PANEL}`,
        'export const panel = 1;',
        'export const panel = 6;'
      ),
    });
    const config = JSON.parse(await readFile(join(project.root, 'fireforge.json'), 'utf8')) as {
      gate: { controls: { id: string; assertions: string[] }[] };
    };
    const labels = config.gate.controls.find((entry) => entry.id === 'labels');
    if (labels !== undefined) labels.assertions = labels.assertions.slice(0, 4);
    await writeTree(project.root, { 'fireforge.json': JSON.stringify(config) });
    const green = await cli(project, 'check', '--only', 'controls');
    expect(green.exitCode).toBe(ExitCode.SUCCESS);
    expect(green.stdout).toMatch(/^controls +pass .*5 controls, 0 findings$/m);
  }, 60_000);

  it('judges the design tokens once the project has a token file', async () => {
    const themes = 'browser/themes/shared';
    const project = await makeSourceProject(dir(), {
      files: {
        [`src/${themes}/testbrowser-tokens.css`]: `${HEADER}:root {\n  --testbrowser-accent: #123456;\n}\n`,
        [`src/${themes}/panel.css`]: `${HEADER}.panel {\n  color: #ffffff;\n}\n`,
      },
      config: { check: { minTokenCoverage: 50 } },
    });
    const red = await cli(project, 'check', '--only', 'token-coverage', '--json');
    expect(red.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(steps(red)['token-coverage']).toMatchObject({
      status: 'fail',
      detail: 'coverage 0%, below 50%',
    });

    await writeTree(project.root, {
      [`src/${themes}/panel.css`]: `${HEADER}.panel {\n  color: var(--testbrowser-accent);\n}\n`,
    });
    const green = await cli(project, 'check', '--only', 'token-coverage', '--only', 'token-lint');
    expect(green.exitCode).toBe(ExitCode.SUCCESS);
    expect(green.stdout).toMatch(/^token-coverage +pass .*coverage 100%$/m);
    expect(green.stdout).toMatch(/^token-lint +pass .*0 findings in \d+ stylesheets?$/m);
  }, 60_000);
});
