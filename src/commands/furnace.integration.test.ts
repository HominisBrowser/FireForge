// SPDX-License-Identifier: EUPL-1.2
/** The furnace commands through the CLI, in a patch-mode project whose engine is `engine/`. */
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { runCli } from '../testing/cli.js';
import { makeSourceProject, useMachSandbox } from '../testing/engine.js';
import { makeFurnaceFixture } from '../testing/furnace.js';
import { useTempDir, writeTree } from '../testing/temp.js';

const dir = useTempDir();
useMachSandbox();

describe('fireforge furnace', () => {
  it('creates, applies, validates and keeps the typing files current', async () => {
    const f = await makeFurnaceFixture(dir(), {
      furnace: { version: 1, componentPrefix: 'moz-', typecheckTagMap: 'types/widgets.d.ts' },
    });
    const cwd = f.root;

    const created = await runCli(
      ['furnace', 'create', 'moz-acme-chip', '-d', 'A chip', '--tests', 'browser-chrome'],
      { cwd }
    );
    expect(created.exitCode).toBe(0);
    expect(created.stdout).toContain('changed components/custom/moz-acme-chip/moz-acme-chip.mjs');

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
        componentPrefix: 'moz-',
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
      furnace: { version: 1, componentPrefix: 'moz-', typecheckTagMap: 'types/widgets.d.ts' },
    });
    const result = await runCli(['furnace', 'types', '--check'], { cwd: f.root });
    expect(result.exitCode).toBe(9);
    expect(result.stdout).toBe('types/widgets.d.ts: the file does not exist\n');
  });

  it('leaves a source-mode workspace undeployed under --dry-run and status, and reports what is pending', async () => {
    const project = await makeSourceProject(dir(), {
      files: {
        'furnace.json': JSON.stringify({
          version: 1,
          componentPrefix: 'moz-',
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
    const held = (): Promise<boolean> =>
      stat(chip).then(
        () => true,
        () => false
      );

    const dry = await run(['apply', '--dry-run', '--json']);
    expect(JSON.parse(dry.stdout)).toMatchObject({ changed: true, dryRun: true });
    expect(await held()).toBe(false);
    const status = await run(['status']);
    expect(status.stdout).toContain('moz-test-chip (custom) outdated');
    expect(await held()).toBe(false);

    expect((await run(['apply'])).stdout).toContain('deployed moz-test-chip');
    expect(await held()).toBe(true);
    expect((await run(['status'])).stdout).toBe('moz-test-chip (custom) current\n');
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
          componentPrefix: 'moz-',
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
  }, 120_000);

  it('takes the registration of a removed component out of the owned copies of customElements.js and jar.mn, and lists them under --dry-run', async () => {
    const entry = (name: string): unknown => ({
      description: 'A chip',
      targetPath: `toolkit/content/widgets/${name}`,
      register: true,
      localized: false,
    });
    const element = (name: string): string =>
      `export default class Chip extends HTMLElement {}\ncustomElements.define("${name}", Chip);\n`;
    const project = await makeSourceProject(dir(), {
      files: {
        'furnace.json': JSON.stringify({
          version: 1,
          componentPrefix: 'moz-',
          custom: {
            'moz-test-chip': entry('moz-test-chip'),
            'moz-test-bar': entry('moz-test-bar'),
          },
        }),
        'components/custom/moz-test-chip/moz-test-chip.mjs': element('moz-test-chip'),
        'components/custom/moz-test-bar/moz-test-bar.mjs': element('moz-test-bar'),
      },
    });
    const env = { FIREFORGE_HOME: project.host.root };
    const run = (...args: string[]): ReturnType<typeof runCli> =>
      runCli(args, { cwd: project.root, env });
    const paths = ['toolkit/content/customElements.js', 'toolkit/content/jar.mn'];
    const owned = (path: string): Promise<string> =>
      readFile(join(project.root, 'src', path), 'utf8');

    // The checkout owns both files, as a fork does that committed its registrations.
    for (const path of paths) expect((await run('override', path)).exitCode).toBe(0);
    expect((await run('furnace', 'apply')).exitCode).toBe(0);
    for (const path of paths) {
      await writeFile(
        join(project.root, 'src', path),
        await readFile(join(project.host.workspaces, 'w1/engine', path), 'utf8')
      );
    }
    const registered = await Promise.all(paths.map(owned));
    expect(registered[0]).toContain('"moz-test-chip"');
    expect(registered[1]).toContain('(widgets/moz-test-chip/moz-test-chip.mjs)');

    const dry = await run('furnace', 'remove', 'moz-test-chip', '--dry-run', '--json');
    expect(dry.exitCode).toBe(0);
    const listed = (JSON.parse(dry.stdout) as { paths: string[] }).paths;
    for (const path of paths) expect(listed).toContain(`src/${path}`);
    expect(await Promise.all(paths.map(owned))).toEqual(registered);

    expect((await run('furnace', 'remove', 'moz-test-chip')).exitCode).toBe(0);
    const [elements, jar] = await Promise.all(paths.map(owned));
    expect(elements).not.toContain('moz-test-chip');
    expect(jar).not.toContain('moz-test-chip');
    expect(elements).toContain('"moz-test-bar"');
    expect(jar).toContain('(widgets/moz-test-bar/moz-test-bar.mjs)');
    expect((await run('verify')).exitCode).toBe(0);
  }, 120_000);
});
