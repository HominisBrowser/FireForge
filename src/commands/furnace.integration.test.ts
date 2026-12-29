// SPDX-License-Identifier: EUPL-1.2
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { engineLockPath } from '../engine/workspace.js';
import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { acquireLock } from '../kernel/lock.js';
import { hostPaths, JOURNALS, LOCKS, type SourceProject } from '../project/project.js';
import { runCli } from '../testing/cli.js';
import { makeSourceProject, seedPristine, useMachSandbox } from '../testing/engine.js';
import { makeFurnaceFixture } from '../testing/furnace.js';
import { createPatchProject } from '../testing/patch-project.js';
import { sourceUrl, startScript } from '../testing/script.js';
import { leaveHalfDone } from '../testing/source.js';
import { useTempDir, writeTree } from '../testing/temp.js';

const dir = useTempDir();
useMachSandbox();

const JSCONFIG = 'browser/base/content/jsconfig.json';
const UPSTREAM_JSCONFIG = '{ "compilerOptions": {} }\n';

/** A source-mode project whose typing file is an upstream jsconfig, and its commands. */
async function jsconfigProject(): Promise<{
  project: SourceProject;
  env: { FIREFORGE_HOME: string };
  /** Runs a command that must succeed and gives its output. */
  run: (...args: string[]) => Promise<string>;
  /** Runs `furnace types` and gives the paths it changed. */
  types: () => Promise<string[]>;
  record: string;
  owned: string;
}> {
  const env = { FIREFORGE_HOME: join(dir(), 'home') };
  await seedPristine(hostPaths(env), {
    [JSCONFIG]: UPSTREAM_JSCONFIG,
    'browser/first.txt': 'text\n',
    'browser/second.txt': 'text\n',
  });
  const project = await makeSourceProject(dir(), {
    files: {
      'furnace.json': JSON.stringify({
        version: 1,
        typecheckJsconfig: `engine/${JSCONFIG}`,
        custom: {
          'moz-test-chip': {
            description: 'A chip',
            targetPath: 'toolkit/content/widgets/moz-test-chip',
            register: true,
            localized: false,
          },
        },
      }),
      'components/custom/moz-test-chip/moz-test-chip.mjs': 'export {};\n',
    },
  });
  const run = async (...args: string[]): Promise<string> => {
    const result = await runCli(args, { cwd: project.root, env });
    expect(result.exitCode, `${args.join(' ')}: ${result.stdout}${result.stderr}`).toBe(0);
    return result.stdout;
  };
  return {
    project,
    env,
    run,
    types: async () =>
      (JSON.parse(await run('furnace', 'types', '--json')) as { paths: string[] }).paths,
    record: `upstream/overrides/${JSCONFIG}.json`,
    owned: `src/${JSCONFIG}`,
  };
}

/** Runs the update of the typing files in a process that dies just before or after it writes the owned jsconfig. */
async function killTypes(
  project: SourceProject,
  env: { FIREFORGE_HOME: string },
  when: 'before' | 'after'
): Promise<void> {
  const script = `import { updateTypingFiles } from '${sourceUrl('furnace/typing.ts')}';
import { trackedFiles } from '${sourceUrl('mode/tracked.ts')}';
import { loadProject } from '${sourceUrl('project/project.ts')}';
const project = await loadProject(process.cwd());
const tracked = await trackedFiles(project);
const dying = (tx) => ({
  ...tx,
  async write(path, ...rest) {
    const last = path === ${JSON.stringify(join(project.paths.source, JSCONFIG))};
    if (!last || ${String(when === 'after')}) await tx.write(path, ...rest);
    if (last) await new Promise(() => process.kill(process.pid, 'SIGKILL'));
  },
});
await updateTypingFiles(project, {
  ...tracked,
  write: (tx, ...file) => tracked.write(dying(tx), ...file),
});
`;
  await writeTree(project.paths.stateDir, { 'killed.mts': script });
  const { result } = startScript(join(project.paths.stateDir, 'killed.mts'), [], {
    cwd: project.root,
    env,
  });
  expect((await result).exitCode).toBe(128);
}

describe('fireforge furnace', () => {
  it('applies, validates and keeps the typing files current', async () => {
    const f = await makeFurnaceFixture(dir(), {
      furnace: {
        version: 1,
        typecheckTagMap: 'types/widgets.d.ts',
        custom: {
          'moz-acme-chip': {
            description: 'A chip',
            targetPath: 'toolkit/content/widgets/moz-acme-chip',
            register: true,
            localized: false,
          },
        },
      },
      files: {
        'components/custom/moz-acme-chip/moz-acme-chip.mjs':
          'import { html } from "chrome://global/content/vendor/lit.all.mjs";\n' +
          'import { MozLitElement } from "chrome://global/content/lit-utils.mjs";\n' +
          'export class MozAcmeChip extends MozLitElement {\n' +
          '  render() {\n    return html`<span data-l10n-id="chip"></span>`;\n  }\n}\n' +
          'customElements.define("moz-acme-chip", MozAcmeChip);\n',
        'components/custom/moz-acme-chip/moz-acme-chip.css': ':host { display: block; }\n',
      },
    });
    const cwd = f.root;

    expect((await runCli(['furnace', 'types'], { cwd })).exitCode).toBe(0);

    const dry = await runCli(['furnace', 'apply', '--dry-run', '--json'], { cwd });
    expect(JSON.parse(dry.stdout)).toMatchObject({ schemaVersion: 1, changed: true, dryRun: true });

    const applied = await runCli(['furnace', 'apply'], { cwd });
    expect(applied.stdout).toContain('deployed moz-acme-chip');
    expect(
      await readFile(join(f.engineDir, 'toolkit/content/customElements.js'), 'utf8')
    ).toContain('"moz-acme-chip"');
    expect((await runCli(['furnace', 'apply'], { cwd })).stdout).toBe('Components are current.\n');

    const status = await runCli(['furnace', 'status'], { cwd });
    expect(status.stdout).toBe('moz-acme-chip (custom) current\n');

    const validated = await runCli(['furnace', 'validate'], { cwd });
    expect(validated.exitCode).toBe(0);
    expect(validated.stdout).toMatch(
      /1 component\(s\): 0 error\(s\), 0 warning\(s\)\nFIREFORGE-VERDICT: PASS/
    );

    expect((await runCli(['furnace', 'types', '--check'], { cwd })).exitCode).toBe(0);
  });

  it('fails validation with exit code 9 and a failing verdict', async () => {
    const f = await makeFurnaceFixture(dir(), {
      furnace: {
        version: 1,
        custom: {
          'moz-acme-x': { description: '', targetPath: 'x', register: true, localized: false },
        },
      },
      files: { 'components/custom/moz-acme-x/moz-acme-x.css': ':host { color: #fff; }\n' },
    });
    const result = await runCli(['furnace', 'validate', '--json'], { cwd: f.root });
    expect(result.exitCode).toBe(9);
    const report = JSON.parse(result.stdout) as { pass: boolean; findings: { check: string }[] };
    expect(report.pass).toBe(false);
    expect(report.findings.map((finding) => finding.check)).toEqual([
      'missing-mjs',
      'raw-color-value',
      'deployment-stale',
    ]);
    const text = await runCli(['furnace', 'validate'], { cwd: f.root });
    expect(text.stdout).toMatch(
      /\nFIREFORGE-VERDICT: FAIL reason=furnace-validation-failed errors=\d+ warnings=\d+\n$/
    );
  });

  it('reports a stale typing file under --check', async () => {
    const f = await makeFurnaceFixture(dir(), {
      furnace: { version: 1, typecheckTagMap: 'types/widgets.d.ts' },
    });
    const result = await runCli(['furnace', 'types', '--check'], { cwd: f.root });
    expect(result.exitCode).toBe(9);
    expect(result.stdout).toBe('types/widgets.d.ts: the file does not exist\n');
  });

  it('takes engine/ of a patch-mode project for writing, and under --check beside others that read it', async () => {
    const file = 'engine/types/widgets.d.ts';
    const f = await makeFurnaceFixture(dir(), { furnace: { version: 1, typecheckTagMap: file } });
    const text = (): Promise<string> => readFile(join(f.root, file), 'utf8');
    const types = (...args: string[]): ReturnType<typeof runCli> =>
      runCli(['furnace', 'types', '--wait-lock', '0', ...args], { cwd: f.root });
    await leaveHalfDone(f.project, { [file]: 'half done' }, JOURNALS.engine);

    const reader = await acquireLock(engineLockPath(f.project), { mode: 'shared' });
    try {
      const late = await types();
      expect(late.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
      expect(late.stderr).toContain('Could not take the engine lock');
      expect(await text()).toBe('half done');
      expect((await types('--check')).exitCode).toBe(ExitCode.FURNACE_ERROR);
    } finally {
      await reader.release();
    }
    const writer = await acquireLock(engineLockPath(f.project));
    try {
      expect((await types('--check')).exitCode).toBe(ExitCode.LOCK_TIMEOUT);
    } finally {
      await writer.release();
    }
    expect((await types()).stdout).toBe(`changed ${file}\n`);
    expect(await text()).toContain('interface HTMLElementTagNameMap');
    expect((await types('--check')).exitCode).toBe(0);
  });

  it('takes engine/ of a patch-mode project only to deploy into it, and leaves an interrupted change to that', async () => {
    const chip = 'components/custom/moz-acme-chip/moz-acme-chip.css';
    const f = await makeFurnaceFixture(dir(), {
      furnace: {
        version: 1,
        custom: {
          'moz-acme-chip': {
            description: 'A chip',
            targetPath: 'toolkit/content/widgets/moz-acme-chip',
            register: false,
            localized: false,
          },
        },
      },
      files: { [chip]: ':host { display: block; }\n' },
    });
    const run = (...args: string[]): ReturnType<typeof runCli> =>
      runCli(['furnace', ...args, '--wait-lock', '0'], { cwd: f.root });
    await leaveHalfDone(f.project, { 'engine/half.txt': 'half done' }, JOURNALS.engine);
    const half = join(f.engineDir, 'half.txt');
    const reader = await acquireLock(engineLockPath(f.project), { mode: 'shared' });
    try {
      expect((await run('status')).stdout).toContain('moz-acme-chip (custom) outdated');
      expect((await run('apply', '--dry-run')).stdout).toContain('would deploy moz-acme-chip');
      expect((await run('validate')).stdout).toContain('1 component(s)');
      expect((await run('apply')).exitCode).toBe(ExitCode.LOCK_TIMEOUT);
      expect(await exists(half)).toBe(true);
    } finally {
      await reader.release();
    }
    expect((await run('apply')).stdout).toContain('deployed moz-acme-chip');
    expect(await exists(half)).toBe(false);
  });

  it('undoes a killed import of a patch-mode project before it writes', async () => {
    const file = 'engine/types/widgets.d.ts';
    const f = await createPatchProject(dir());
    await writeTree(f.root, {
      'furnace.json': JSON.stringify({ version: 1, typecheckTagMap: file }),
    });
    const text = '// exported\n';
    await f.addPatch('types', { 'types/widgets.d.ts': text });
    await f.resetEngine();
    await leaveHalfDone(await f.project(), { [file]: text }, JOURNALS.engine);
    for (const args of [
      ['furnace', 'types'],
      ['import', '--force'],
    ]) {
      const result = await runCli(args, { cwd: f.root });
      expect(result.exitCode, result.stderr).toBe(0);
    }
    expect(await f.read('types/widgets.d.ts')).toBe(text);
  });

  it('declares the first touch of an upstream jsconfig and names every file it changed', async () => {
    const { project, env, types, record, owned } = await jsconfigProject();
    expect(await types()).toEqual([record, owned]);
    expect(await readFile(join(project.root, owned), 'utf8')).toContain(
      'chrome://global/content/elements/moz-test-chip.mjs'
    );
    expect(await types()).toEqual([]);

    // Another writer of the owned files is waited for no longer than --wait-lock says.
    await writeFile(join(project.root, owned), UPSTREAM_JSCONFIG);
    const other = await acquireLock(join(project.paths.stateDir, LOCKS.sourceEdit));
    try {
      const late = await runCli(['furnace', 'types', '--wait-lock', '0'], {
        cwd: project.root,
        env,
      });
      expect(late.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
      expect(late.stderr).toContain('Could not take the source lock');
    } finally {
      await other.release();
    }
  });

  it('undoes a change of owned files that a killed command left half done before it reads them', async () => {
    const { project, run, types, record, owned } = await jsconfigProject();

    // An override that had written the record, but not yet the owned file.
    await run('override', JSCONFIG);
    const declared = await readFile(join(project.root, record), 'utf8');
    await run('restore', JSCONFIG);
    await leaveHalfDone(project, { [record]: declared });
    expect(await types()).toEqual([record, owned]);
    await run('override', 'browser/first.txt');
    await run('verify');

    // A restore that had removed the owned file, but not yet the record.
    const current = await readFile(join(project.root, owned), 'utf8');
    await leaveHalfDone(project, { [owned]: null });
    expect(await types()).toEqual([]);
    expect(await readFile(join(project.root, owned), 'utf8')).toBe(current);
    await run('override', 'browser/second.txt');
    await run('verify');
  });

  it('is undone by the next restore or override when it was killed', async () => {
    const { project, env, run, types, record, owned } = await jsconfigProject();
    const present = async (): Promise<boolean[]> => [
      await exists(join(project.root, record)),
      await exists(join(project.root, owned)),
    ];

    // Killed after the record of the first touch, before the owned file.
    await killTypes(project, env, 'before');
    expect(await present()).toEqual([true, false]);
    const refused = await runCli(['restore', JSCONFIG], { cwd: project.root, env });
    expect(refused.stderr).toContain('has no override record');
    expect(await present()).toEqual([false, false]);
    await killTypes(project, env, 'before');
    await run('override', JSCONFIG);
    expect(await present()).toEqual([true, true]);
    expect(await types()).toEqual([owned]);
    await run('verify');

    // Killed after the owned file, which had been declared before.
    await writeFile(join(project.root, owned), UPSTREAM_JSCONFIG);
    await killTypes(project, env, 'after');
    expect(await readFile(join(project.root, owned), 'utf8')).toContain('moz-test-chip');
    await run('restore', JSCONFIG);
    await run('override', JSCONFIG);
    expect(await types()).toEqual([owned]);
    await run('verify');
  });

  it('leaves a source-mode workspace undeployed under --dry-run and status, and reports what is pending', async () => {
    const project = await makeSourceProject(dir(), {
      files: {
        'furnace.json': JSON.stringify({
          version: 1,
          custom: {
            'moz-test-chip': {
              description: 'A chip',
              targetPath: 'toolkit/content/widgets/moz-test-chip',
              register: true,
              localized: false,
            },
          },
        }),
        'components/custom/moz-test-chip/moz-test-chip.mjs':
          'export default class MozTestChip extends HTMLElement {}\n' +
          'customElements.define("moz-test-chip", MozTestChip);\n',
      },
    });
    const env = { FIREFORGE_HOME: project.host.root };
    const run = (args: string[]): ReturnType<typeof runCli> =>
      runCli(['furnace', ...args], { cwd: project.root, env });
    const chip = join(
      project.host.workspaces,
      'w1/engine/toolkit/content/widgets/moz-test-chip/moz-test-chip.mjs'
    );

    const dry = await run(['apply', '--dry-run', '--json']);
    expect(JSON.parse(dry.stdout)).toMatchObject({ changed: true, dryRun: true });
    expect(await exists(chip)).toBe(false);
    const status = await run(['status']);
    expect(status.stdout).toContain('moz-test-chip (custom) outdated');
    expect(await exists(chip)).toBe(false);

    expect((await run(['apply'])).stdout).toContain('deployed moz-test-chip');
    expect(await exists(chip)).toBe(true);
    expect((await run(['status'])).stdout).toBe('moz-test-chip (custom) current\n');
  });

  it('ends with the whole report in source mode while a component cannot be deployed', async () => {
    const component = {
      description: '',
      targetPath: 'toolkit/content/widgets/moz-test',
      register: true,
      localized: false,
    };
    const project = await makeSourceProject(dir(), {
      files: {
        'furnace.json': JSON.stringify({
          version: 1,
          custom: {
            'moz-test-chip': component,
            'moz-test-gone': { ...component, targetPath: 'toolkit/content/widgets/moz-gone' },
          },
        }),
        'components/custom/moz-test-chip/moz-test-chip.css':
          '/* @fireforge-include gone.css */\n:host { color: #fff; }\n',
      },
    });
    const env = { FIREFORGE_HOME: project.host.root };
    const validate = (...args: string[]): ReturnType<typeof runCli> =>
      runCli(['furnace', 'validate', ...args], { cwd: project.root, env });
    const json = await validate('--json');
    expect(json.exitCode).toBe(9);
    const report = JSON.parse(json.stdout) as {
      pass: boolean;
      findings: { component: string; check: string }[];
    };
    expect(report.pass).toBe(false);
    expect(report.findings.map(({ component: at, check }) => [at, check])).toEqual([
      ['moz-test-chip', 'missing-mjs'],
      ['moz-test-chip', 'missing-fragment'],
      ['moz-test-chip', 'raw-color-value'],
      ['moz-test-gone', 'missing-component-dir'],
    ]);
    expect((await validate()).stdout).toMatch(
      /\nFIREFORGE-VERDICT: FAIL reason=furnace-validation-failed errors=4 warnings=0\n$/
    );
  });

  it('registers a file added to a component in the workspace of a source-mode project that owns jar.mn', async () => {
    const element = (imports: string): string =>
      'import { html } from "chrome://global/content/vendor/lit.all.mjs";\n' +
      'import { MozLitElement } from "chrome://global/content/lit-utils.mjs";\n' +
      imports +
      'export default class MozTestChip extends MozLitElement {\n' +
      '  render() {\n    return html`<span data-l10n-id="chip"></span>`;\n  }\n}\n' +
      'customElements.define("moz-test-chip", MozTestChip);\n';
    const project = await makeSourceProject(dir(), {
      files: {
        'furnace.json': JSON.stringify({
          version: 1,
          custom: {
            'moz-test-chip': {
              description: 'A chip',
              targetPath: 'toolkit/content/widgets/moz-test-chip',
              register: true,
              localized: false,
            },
          },
        }),
        'components/custom/moz-test-chip/moz-test-chip.mjs': element(''),
        'components/custom/moz-test-chip/moz-test-chip.css': ':host { display: block; }\n',
      },
    });
    const env = { FIREFORGE_HOME: project.host.root };
    const run = (...args: string[]): ReturnType<typeof runCli> =>
      runCli(args, { cwd: project.root, env });
    const jar = 'toolkit/content/jar.mn';
    const authored = join(project.root, 'src', jar);
    const deployed = (): Promise<string> =>
      readFile(join(project.host.workspaces, 'w1/engine', jar), 'utf8');
    const part = (kind: string): string =>
      `   content/global/elements/moz-test-chip-part.${kind}  (widgets/moz-test-chip/moz-test-chip-part.${kind})\n`;

    // The checkout owns the registration file and writes no line for the component.
    expect((await run('override', jar)).exitCode).toBe(0);
    await writeFile(authored, `${await readFile(authored, 'utf8')}# The fork's own lines.\n`);
    const owned = await readFile(authored, 'utf8');
    expect((await run('furnace', 'apply')).exitCode).toBe(0);
    expect(await deployed()).toContain(
      '   content/global/elements/moz-test-chip.mjs  (widgets/moz-test-chip/moz-test-chip.mjs)\n'
    );

    // A module and a stylesheet join the component: the next deployment packages both.
    const partUrl = 'chrome://global/content/elements/moz-test-chip-part.mjs';
    await writeTree(project.root, {
      'components/custom/moz-test-chip/moz-test-chip.mjs': element(`import "${partUrl}";\n`),
      'components/custom/moz-test-chip/moz-test-chip-part.mjs': 'export const part = 1;\n',
      'components/custom/moz-test-chip/moz-test-chip-part.css': ':host { display: block; }\n',
    });
    const status = await run('furnace', 'status');
    expect(status.stdout).toContain('moz-test-chip (custom) outdated');
    const applied = await run('furnace', 'apply');
    expect(applied.stdout).toContain(
      `${jar} lacks content/global/elements/moz-test-chip-part.css, content/global/elements/moz-test-chip-part.mjs`
    );
    expect(await deployed()).toContain(part('css') + part('mjs'));
    expect(await deployed()).toContain("# The fork's own lines.\n");
    // The owned file is the checkout's, and stays as it was written.
    expect(await readFile(authored, 'utf8')).toBe(owned);
    // Every later lease finds the workspace as the deployment left it.
    expect((await run('furnace', 'status')).stdout).toBe('moz-test-chip (custom) current\n');
    const validated = await run('furnace', 'validate', '--json');
    expect(JSON.parse(validated.stdout)).toMatchObject({ pass: true, findings: [] });
    expect((await run('verify')).exitCode).toBe(0);

    // A file that leaves the component takes its line along, and a URL that still names it is refused.
    await rm(join(project.root, 'components/custom/moz-test-chip/moz-test-chip-part.mjs'));
    const broken = await run('furnace', 'validate', '--json');
    expect(broken.exitCode).toBe(9);
    const report = JSON.parse(broken.stdout) as { findings: { check: string; message: string }[] };
    expect(report.findings.map((finding) => finding.check)).toEqual(['unpackaged-element-url']);
    expect(report.findings[0]?.message).toContain(`moz-test-chip.mjs names ${partUrl}`);
    expect(await deployed()).not.toContain(part('mjs'));
    expect(await deployed()).toContain(part('css'));
  });
});
