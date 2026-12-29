// SPDX-License-Identifier: EUPL-1.2
/**
 * `lint` and `typecheck` through the CLI, in source-mode projects over the
 * seeded pristine repository.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Head } from '../check/gateHead.js';
import { withGateTurn } from '../check/gateTurn.js';
import { VERIFIED_REF } from '../check/record.js';
import { withQuiet } from '../engine/hostLocks.js';
import { ExitCode } from '../kernel/errors.js';
import { loadProject } from '../project/project.js';
import { type CliResult, runCli, spawnCli } from '../testing/cli.js';
import { makeSourceProject, useMachSandbox } from '../testing/engine.js';
import { SYNTHETIC_FIREFOX_PATHS } from '../testing/firefox.js';
import { useTempDir, writeTree } from '../testing/temp.js';

const dir = useTempDir();
useMachSandbox();

const HEADER = '/* SPDX-License-Identifier: EUPL-1.2 */\n';
const BROWSER = SYNTHETIC_FIREFOX_PATHS.browserScript;
const SERVICE = SYNTHETIC_FIREFOX_PATHS.serviceModule;

const cli = (root: string, ...args: string[]): Promise<CliResult> =>
  runCli(args, { cwd: root, env: { FIREFORGE_HOME: join(dir(), 'home') } });

describe('fireforge lint', () => {
  it('passes clean owned files and fails on an error with a next step, as text and as JSON', async () => {
    const clean = await makeSourceProject(dir(), {
      config: { license: 'EUPL-1.2' },
      files: { 'src/browser/a.mjs': `${HEADER}export {};\n` },
    });
    const passed = await cli(clean.root, 'lint');
    expect(passed.exitCode).toBe(ExitCode.SUCCESS);
    expect(passed.stdout).toBe('Lint: 0 error(s), 0 warning(s), 0 notice(s)\n');

    const dirty = await makeSourceProject(
      dir(),
      {
        config: { license: 'EUPL-1.2' },
        files: { 'src/browser/a.mjs': `${HEADER}import "./b.mjs";\n` },
      },
      'dirty'
    );
    const failed = await cli(dirty.root, 'lint', '--json');
    expect(failed.exitCode).toBe(ExitCode.GENERAL_ERROR);
    const document = JSON.parse(failed.stdout) as { findings: { rule: string }[] };
    expect(document).toMatchObject({ schemaVersion: 1, pass: false, errors: 1 });
    expect(document.findings.map((finding) => finding.rule)).toContain('relative-import');
    expect(failed.stderr).toContain('Lint failed: ');
    expect(failed.stderr).toContain('patchLint.waivers in fireforge.json');
  });

  it('fails on warnings only past --max-warnings, and narrows to the paths named', async () => {
    const project = await makeSourceProject(dir(), {
      config: {
        license: 'EUPL-1.2',
        patchLint: {
          patchSizeThresholds: { general: { files: { notice: 1, warning: 1, error: 50 } } },
        },
      },
      // Any number of created files is no finding: a group of created files is not sized.
      files: Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [`src/browser/app/f${i}.js`, HEADER])
      ),
    });
    for (const path of [BROWSER, SERVICE]) {
      const declared = await cli(project.root, 'override', path, '--component', 'ui-title');
      expect(declared.exitCode).toBe(ExitCode.SUCCESS);
      await writeTree(project.root, {
        [`src/${path}`]: `${HEADER}export const changed = 1; // TESTBROWSER: changed\n`,
      });
    }
    const all = await cli(project.root, 'lint', '--json');
    expect(all.exitCode).toBe(ExitCode.SUCCESS);
    expect(JSON.parse(all.stdout)).toMatchObject({
      warnings: 1,
      findings: [{ rule: 'large-patch-files', group: 'ui-title' }],
    });
    const strict = await cli(project.root, 'lint', '--max-warnings', '0');
    expect(strict.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(strict.stderr).toContain('more than --max-warnings 0');
    const narrowed = await cli(project.root, 'lint', 'toolkit/', '--json');
    // A finding about a group surfaces whatever paths are named.
    expect(JSON.parse(narrowed.stdout)).toMatchObject({
      warnings: 1,
      findings: [{ rule: 'large-patch-files' }],
    });
  });

  it('takes repository paths, and refuses a path that holds no owned file', async () => {
    const project = await makeSourceProject(dir(), {
      config: { license: 'EUPL-1.2' },
      files: {
        'src/browser/a.mjs': `${HEADER}import "./b.mjs";\n`,
        'src/toolkit/b.mjs': `${HEADER}export {};\n`,
      },
    });
    for (const path of ['src/browser/a.mjs', './browser/a.mjs', 'src/browser', 'src', './src/']) {
      expect((await cli(project.root, 'lint', path)).stdout).toContain('relative-import');
    }
    expect((await cli(project.root, 'lint', 'src/toolkit')).exitCode).toBe(ExitCode.SUCCESS);
    const missed = await cli(project.root, 'lint', 'src/', 'src/browser/gone.mjs');
    expect(missed.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(missed.stderr).toContain('No owned change is at browser/gone.mjs');
    // An engine path named like the source root is not the source root.
    const same = await cli(project.root, 'lint', 'src/src');
    expect(same.stderr).toContain('No owned change is at src');
  });
});

describe('a source-mode project with Furnace components', () => {
  it('judges the files its components deploy, in one group per component, with no deployment by hand', async () => {
    const project = await makeSourceProject(dir(), {
      config: { license: 'EUPL-1.2' },
      files: {
        'src/browser/a.mjs': `${HEADER}export {};\n`,
        'furnace.json': JSON.stringify({
          version: 1,
          custom: {
            'moz-acme-chip': {
              description: 'A chip',
              targetPath: 'toolkit/content/widgets/moz-acme-chip',
              register: true,
              localized: false,
            },
          },
        }),
        'components/custom/moz-acme-chip/moz-acme-chip.mjs':
          `${HEADER}import { html } from "chrome://global/content/vendor/lit.all.mjs";\n` +
          `import { MozLitElement } from "chrome://global/content/lit-utils.mjs";\n` +
          `export class MozAcmeChip extends MozLitElement {\n  render() {\n    return html\`<span data-l10n-id="chip"></span>\`;\n  }\n}\n` +
          `customElements.define("moz-acme-chip", MozAcmeChip);\n`,
        'components/custom/moz-acme-chip/moz-acme-chip.css': `${HEADER}:host { display: block; }\n`,
      },
    });
    const vendored = 'toolkit/content/widgets/moz-acme-chip/moz-acme-chip-vendor.mjs';
    await writeTree(project.root, {
      'components/custom/moz-acme-chip/moz-acme-chip-vendor.mjs': 'export const vendored = 1;\n',
    });

    const groups = await cli(project.root, 'status', '--groups');
    expect(groups.stdout).toContain(', and 1 Furnace component(s)\n');
    expect(groups.stdout).toContain('  moz-acme-chip  furnace  3 path(s)\n');

    // The registration the component's files answer is found, and the vendored file is judged.
    const failed = await cli(project.root, 'lint', '--json');
    const report = JSON.parse(failed.stdout) as {
      findings: { rule: string; path: string | null; group: string | null }[];
    };
    expect(report.findings).toEqual([
      expect.objectContaining({
        rule: 'missing-license-header',
        path: vendored,
        group: 'moz-acme-chip',
      }),
    ]);

    // A waiver names the component, and its size is no finding however large it is.
    const configFile = join(project.root, 'fireforge.json');
    const config = JSON.parse(await readFile(configFile, 'utf8')) as Record<string, unknown>;
    config['patchLint'] = {
      waivers: [{ group: 'moz-acme-chip', rule: 'missing-license-header', reason: 'Vendored.' }],
    };
    await writeFile(configFile, JSON.stringify(config));
    expect((await cli(project.root, 'lint')).exitCode).toBe(ExitCode.SUCCESS);

    // Narrowed to the vendored file, the waiver leaves the component's own files judged.
    const own = 'toolkit/content/widgets/moz-acme-chip/moz-acme-chip-own.mjs';
    await writeTree(project.root, {
      'components/custom/moz-acme-chip/moz-acme-chip-own.mjs': 'export const own = 1;\n',
    });
    expect((await cli(project.root, 'lint')).exitCode).toBe(ExitCode.SUCCESS);
    config['patchLint'] = {
      waivers: [
        {
          group: 'moz-acme-chip',
          rule: 'missing-license-header',
          reason: 'Vendored.',
          files: ['moz-acme-chip-vendor.*'],
        },
      ],
    };
    await writeFile(configFile, JSON.stringify(config));
    const narrowed = JSON.parse((await cli(project.root, 'lint', '--json')).stdout) as {
      findings: { rule: string; path: string | null }[];
      suppressed: { path: string | null }[];
      waivers: { group: string; files: string[] | null; state: string }[];
    };
    expect(narrowed.findings.map((finding) => [finding.rule, finding.path])).toEqual([
      ['missing-license-header', own],
    ]);
    expect(narrowed.suppressed.map((finding) => finding.path)).toEqual([vendored]);
    expect(narrowed.waivers).toEqual([
      expect.objectContaining({
        group: 'moz-acme-chip',
        files: ['moz-acme-chip-vendor.*'],
        state: 'within',
      }),
    ]);
    await writeTree(project.root, {
      'components/custom/moz-acme-chip/moz-acme-chip-own.mjs': `${HEADER}export const own = 1;\n`,
    });
    expect((await cli(project.root, 'lint')).exitCode).toBe(ExitCode.SUCCESS);

    // Leasing a workspace deploys the components, so validation judges this checkout.
    const validated = await cli(project.root, 'furnace', 'validate');
    expect(validated.stdout).not.toContain('deployment-stale');
    expect(validated.stdout).toContain('FIREFORGE-VERDICT: PASS');
  });
});

describe('fireforge typecheck', () => {
  it('checks the owned files in a leased workspace', async () => {
    const project = await makeSourceProject(dir(), {
      config: { license: 'EUPL-1.2', patchLint: { checkJs: true } },
      files: {
        'src/browser/A.sys.mjs': `${HEADER}/** @type {number} */\nexport const n = "x";\n`,
      },
    });
    const result = await cli(project.root, 'typecheck');
    expect(result.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(result.stdout).toContain(
      "[owned files] engine/browser/A.sys.mjs:3 error TS2322: Type 'string' is not assignable to type 'number'."
    );
  });
  it('checks an engine project that names project files beside the engine, wherever the workspace is', async () => {
    const jsconfig = {
      compilerOptions: {
        allowJs: true,
        checkJs: true,
        noEmit: true,
        strict: true,
        lib: ['ES2022'],
      },
      // Written for an engine at <project>/engine: four levels up is the project.
      include: ['*.js', '../../../../tools/types/globals.d.ts'],
    };
    const project = await makeSourceProject(dir(), {
      config: {
        license: 'EUPL-1.2',
        typecheck: {
          projects: ['engine/browser/modules/mine/jsconfig.json'],
          undefinedIdentifiers: 'error',
        },
      },
      files: {
        'tools/types/globals.d.ts': 'declare function mineGlobal(value: number): number;\n',
        'src/browser/modules/mine/jsconfig.json': JSON.stringify(jsconfig),
        'src/browser/modules/mine/a.js': `${HEADER}export const a = mineGlobal(1);\n`,
      },
    });
    const clean = await cli(project.root, 'typecheck');
    expect(clean.stdout).toContain('Typecheck: 0 error(s), 0 warning(s) across 1 project(s)');
    expect(clean.exitCode).toBe(ExitCode.SUCCESS);

    await writeTree(project.root, {
      'src/browser/modules/mine/a.js': `${HEADER}export const a = mineGlobal("one");\n`,
    });
    const failed = await cli(project.root, 'typecheck');
    expect(failed.exitCode).toBe(ExitCode.GENERAL_ERROR);
    // The file is named as the project names it, not by where the workspace is.
    expect(failed.stdout).toContain(
      '[engine/browser/modules/mine/jsconfig.json] engine/browser/modules/mine/a.js:2:'
    );
    expect(failed.stdout).toContain('TS2345');
  });
});

describe('the static checks beside a landing gate', () => {
  it('wait while its quiet lanes run, and only then', async () => {
    const home = join(dir(), 'home');
    await writeTree(home, { 'host.json': JSON.stringify({ yieldToGate: true }) });
    const made = await makeSourceProject(dir(), {
      config: { license: 'EUPL-1.2' },
      files: { 'src/browser/a.mjs': `${HEADER}export {};\n` },
    });
    const project = await loadProject(made.root, { FIREFORGE_HOME: home });
    // Processes of their own, which no gate started: this one plays the gate.
    const run = (...args: string[]): Promise<CliResult> =>
      spawnCli([...args, '--wait-lock', '0'], {
        cwd: made.root,
        env: { FIREFORGE_HOME: home, FIREFORGE_ACTIVE_GATE_PID: '' },
      });
    const head = { commit: 'a'.repeat(40) } as unknown as Head;
    await withGateTurn(project, head, [VERIFIED_REF], { env: {} }, async () => {
      expect((await run('check', '--only', 'lint')).exitCode).toBe(ExitCode.SUCCESS);
      await withQuiet(project.host, {}, async () => {
        for (const args of [['check', '--only', 'lint'], ['typecheck']]) {
          const held = await run(...args);
          expect(held.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
          expect(held.stderr).toContain('Waiting for the quiet lanes of a landing gate');
          expect(held.stderr).toContain(`commit ${'a'.repeat(12)}, PID ${process.pid}`);
        }
      });
    });
  });
});
