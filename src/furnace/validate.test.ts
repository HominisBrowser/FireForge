// SPDX-License-Identifier: EUPL-1.2
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { makeFurnaceFixture } from '../testing/furnace.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { applyComponents } from './deploy.js';
import {
  hasHardcodedText,
  validateComponents,
  validationPasses,
  type ValidationReport,
} from './validate.js';

const dir = useTempDir();

const CLEAN_MJS = `import { html } from "chrome://global/content/vendor/lit.all.mjs";
import { MozLitElement } from "chrome://global/content/lit-utils.mjs";
export default class MozAcmeX extends MozLitElement {
  static shadowRootOptions = { ...MozLitElement.shadowRootOptions, delegatesFocus: true };
  render() {
    return html\`<button @click=\${this.go} data-l10n-id="x-go"></button>\`;
  }
}
customElements.define("moz-acme-x", MozAcmeX);
`;
const withCode = (code: string): string => `${CLEAN_MJS}${code}\n`;
const CLEAN_CSS = ':host { color: var(--acme-text); }\n';

const entry = {
  description: '',
  targetPath: 'toolkit/content/widgets/moz-acme-x',
  register: true,
  localized: false,
};

async function validate(
  files: Record<string, string>,
  furnace: object = {},
  component?: string
): Promise<ValidationReport> {
  const f = await makeFurnaceFixture(dir(), {
    furnace: {
      version: 1,
      tokenPrefix: '--acme-',
      custom: { 'moz-acme-x': entry },
      ...furnace,
    },
    files: Object.fromEntries(
      Object.entries(files).map(([name, text]) => [`components/custom/moz-acme-x/${name}`, text])
    ),
  });
  return validateComponents(f.project, f.tracked, component === undefined ? {} : { component });
}

const checks = (report: ValidationReport): string[] =>
  report.findings.map((finding) => finding.check);

describe('validateComponents', () => {
  it('passes a clean component', async () => {
    const report = await validate({ 'moz-acme-x.mjs': CLEAN_MJS, 'moz-acme-x.css': CLEAN_CSS });
    expect(report).toMatchObject({ findings: [], judged: 1, errors: 0, warnings: 0 });
  });

  it.each([
    [
      'a missing module and stylesheet',
      { 'moz-acme-x-rows.mjs': '' },
      ['missing-mjs', 'missing-css'],
    ],
    [
      'a file outside the naming',
      { 'moz-acme-x.mjs': CLEAN_MJS, 'moz-acme-x.css': CLEAN_CSS, 'other.css': '' },
      ['filename-mismatch'],
    ],
    [
      'conflict markers',
      {
        'moz-acme-x.mjs': `${CLEAN_MJS}<<<<<<< ours\n=======\n>>>>>>> theirs\n`,
        'moz-acme-x.css': CLEAN_CSS,
      },
      ['conflict-markers'],
    ],
    [
      'a missing fragment',
      { 'moz-acme-x.mjs': CLEAN_MJS, 'moz-acme-x.css': '/* @fireforge-include gone.css */\n' },
      ['missing-fragment'],
    ],
    [
      'a raw color, a foreign variable, animation without reduced motion',
      {
        'moz-acme-x.mjs': CLEAN_MJS,
        'moz-acme-x.css': ':host { color: #fff; border-color: var(--other); transition: none; }\n',
      },
      ['raw-color-value', 'token-prefix-violation', 'missing-reduced-motion'],
    ],
    [
      'a relative import and a class that is not a MozLitElement',
      {
        'moz-acme-x.mjs':
          'import { x } from "./x.mjs";\nclass MozAcmeX extends HTMLElement {}\ncustomElements.define("moz-acme-x", MozAcmeX);\n',
        'moz-acme-x.css': CLEAN_CSS,
      },
      ['relative-import', 'not-moz-lit-element'],
    ],
    [
      'a clickable div, hardcoded text, a positive tabindex and an unlabelled input in a companion module',
      {
        'moz-acme-x.mjs': CLEAN_MJS,
        'moz-acme-x-rows.mjs':
          'export const row = html`<div tabindex="2" @click=${go}>Open the thing</div><input type="text">`;\n',
        'moz-acme-x.css': CLEAN_CSS,
      },
      [
        'no-aria-role',
        'no-keyboard-handler',
        'hardcoded-text',
        'positive-tabindex',
        'unlabelled-form-input',
      ],
    ],
    [
      'animation whose only reduced-motion query is commented out',
      {
        'moz-acme-x.mjs': CLEAN_MJS,
        'moz-acme-x.css':
          '/* @media (prefers-reduced-motion: reduce) { :host { transition: none; } } */\n:host { transition: none; }\n',
      },
      ['missing-reduced-motion'],
    ],
    [
      'an input whose id no label names',
      {
        'moz-acme-x.mjs': `${CLEAN_MJS}export const a = html\`<input id="a">\`;\n`,
        'moz-acme-x.css': CLEAN_CSS,
      },
      ['unlabelled-form-input'],
    ],
    [
      'a label with text naming the input id by for',
      {
        'moz-acme-x.mjs': `${CLEAN_MJS}export const a = html\`<label for="a"><span data-l10n-id="x-name"></span></label><input id="a">\`;\n`,
        'moz-acme-x.css': CLEAN_CSS,
      },
      [],
    ],
    [
      'a localized label around its input',
      {
        'moz-acme-x.mjs': `${CLEAN_MJS}export const a = html\`<label data-l10n-id="x-name"><input></label>\`;\n`,
        'moz-acme-x.css': CLEAN_CSS,
      },
      [],
    ],
    [
      'clicks on native controls behind other expressions, and markup in comments',
      {
        'moz-acme-x.mjs': withCode(
          'html`<button .go=${() => a > b} @click=${this.go}></button><a @click=${() => this.go()} href="x:y"></a>`;\n// html`<p @click=${this.go}></p>`; el.textContent = "Delete all";'
        ),
        'moz-acme-x.css': CLEAN_CSS,
      },
      [],
    ],
    [
      'a click on an element without a keyboard handler',
      {
        'moz-acme-x.mjs': withCode('html`<p .on=${() => 1} @click=${this.go}></p>`;'),
        'moz-acme-x.css': CLEAN_CSS,
      },
      ['no-keyboard-handler'],
    ],
    [
      'a click on a shape of an svg template',
      {
        'moz-acme-x.mjs': withCode('svg`<g @click=${this.go}></g>`;'),
        'moz-acme-x.css': CLEAN_CSS,
      },
      ['no-keyboard-handler'],
    ],
    [
      'an input in a label where only the input is localized',
      {
        'moz-acme-x.mjs': withCode('html`<label><input data-l10n-id="x-name"></label>`;'),
        'moz-acme-x.css': CLEAN_CSS,
      },
      ['unlabelled-form-input'],
    ],
    [
      'a definition and a base class that only comments hold',
      {
        'moz-acme-x.mjs':
          '// class MozAcmeX extends MozLitElement\nclass MozAcmeX extends HTMLElement {}\n// customElements.define("moz-acme-x", MozAcmeX);\n',
        'moz-acme-x.css': CLEAN_CSS,
      },
      ['no-custom-element-define', 'not-moz-lit-element'],
    ],
    [
      'a customized built-in whose class argument is a call',
      {
        'moz-acme-x.mjs':
          'class X extends HTMLButtonElement {}\ncustomElements.define("moz-acme-x", mixin(X), { extends: "button" });\n',
        'moz-acme-x.css': CLEAN_CSS,
      },
      [],
    ],
    [
      'a label whose tags the formatter wrapped',
      {
        'moz-acme-x.mjs': `${CLEAN_MJS}export const a = html\`<label class="l" for="field"\n  >\${this.label}</label\n><textarea id="field"\n></textarea\n>\`;\n`,
        'moz-acme-x.css': CLEAN_CSS,
      },
      [],
    ],
  ])('reports %s', async (_what, files, expected) => {
    expect(checks(await validate(files))).toEqual(expected);
  });

  it('reads a multi-line import and judges colours in values only', async () => {
    const report = await validate({
      'moz-acme-x.mjs': `import {\n  row,\n} from "../rows.mjs";\n${CLEAN_MJS}`,
      'moz-acme-x.css': `#add-button, #fade-in { gap: 0; }\n${CLEAN_CSS}`,
    });
    expect(checks(report)).toEqual(['relative-import']);
  });

  it('exempts locally declared, allowlisted and runtime variables from the token prefix', async () => {
    const css =
      ':host { --local: 1px; gap: var(--local); color: var(--card-border-color); top: var(--cam-y); }\n';
    const report = await validate(
      { 'moz-acme-x.mjs': CLEAN_MJS, 'moz-acme-x.css': css },
      { tokenAllowlist: ['--card-border-color'], runtimeVariables: ['--cam-y'] }
    );
    expect(report.findings).toEqual([]);
  });

  it('runs an opt-in check only when furnace.json names it', async () => {
    const mjs = CLEAN_MJS.replace(
      '<button @click=${this.go} data-l10n-id="x-go"></button>',
      '<moz-button iconsrc="chrome://global/skin/icons/x.svg"\n></moz-button\n>'
    );
    const files = { 'moz-acme-x.mjs': mjs, 'moz-acme-x.css': CLEAN_CSS };
    expect(checks(await validate(files))).toEqual([]);
    expect(checks(await validate(files, { optInChecks: ['icon-button-label'] }))).toEqual([
      'icon-button-label',
    ]);
  });

  it('applies reviewed exceptions: scoped by file, never to an error, and reports stale ones', async () => {
    const files = {
      'moz-acme-x.mjs': CLEAN_MJS,
      'moz-acme-x-vendor.mjs': 'el.textContent = "abc def ghi";\n',
      'moz-acme-x.css': ':host { color: #000; }\n',
    };
    const report = await validate(
      files,
      {
        validationExceptions: [
          {
            component: 'moz-acme-x',
            check: 'hardcoded-text',
            file: 'moz-acme-x-vendor.mjs',
            reason: 'vendored',
          },
          { component: 'moz-acme-x', check: 'raw-color-value', reason: 'cannot accept an error' },
          { component: 'moz-acme-x', check: 'positive-tabindex', reason: 'long gone' },
          { component: 'moz-other', check: 'missing-css', reason: 'not this run' },
        ],
      },
      'moz-acme-x'
    );
    expect(report.excepted.map((finding) => [finding.check, finding.reason])).toEqual([
      ['hardcoded-text', 'vendored'],
    ]);
    expect(checks(report)).toEqual([
      'raw-color-value',
      'validation-exception-on-error',
      'stale-validation-exception',
    ]);
    expect(report).toMatchObject({ errors: 2, warnings: 1 });
  });

  it('holds a full run to the component floor and the typing files', async () => {
    const report = await validate(
      { 'moz-acme-x.mjs': CLEAN_MJS, 'moz-acme-x.css': CLEAN_CSS },
      { minComponents: 2, typecheckTagMap: 'types/widgets.d.ts' }
    );
    expect(checks(report)).toEqual(['component-floor', 'typing-drift']);
  });

  it('judges the deployment when given the engine', async () => {
    const f = await makeFurnaceFixture(dir(), {
      furnace: { version: 1, custom: { 'moz-acme-x': entry } },
      files: {
        'components/custom/moz-acme-x/moz-acme-x.mjs': CLEAN_MJS,
        'components/custom/moz-acme-x/moz-acme-x.css': CLEAN_CSS,
      },
    });
    const before = await validateComponents(f.project, f.tracked, { workspace: f.workspace });
    expect(checks(before)).toEqual(['deployment-stale']);
    await applyComponents(f.project, f.workspace);
    expect(
      (await validateComponents(f.project, f.tracked, { workspace: f.workspace })).findings
    ).toEqual([]);

    // Every line is there, and a deployment would still move one.
    const jar = join(f.engineDir, 'toolkit/content/jar.mn');
    const rows = (await readFile(jar, 'utf8')).split('\n');
    const [moved = ''] = rows.splice(
      rows.findIndex((row) => row.includes('moz-acme-x.css')),
      1
    );
    rows.splice(rows.findIndex((row) => row.includes('moz-acme-x.mjs')) + 1, 0, moved);
    await writeFile(jar, rows.join('\n'));
    const reordered = await validateComponents(f.project, f.tracked, { workspace: f.workspace });
    expect(reordered.findings).toEqual([
      expect.objectContaining({ component: 'furnace', check: 'deployment-stale' }),
    ]);
  });

  it.each(['toolkit/content/widgets/moz-card', 'toolkit/content/widgets/moz-card/'])(
    'accepts in an override the variables of the stylesheet it replaces in %s',
    async (basePath) => {
      const override = { type: 'css-only', description: '', baseVersion: '153.7.0esr', basePath };
      const f = await makeFurnaceFixture(dir(), {
        furnace: { version: 1, tokenPrefix: '--acme-', overrides: { 'moz-card': override } },
        files: { 'components/overrides/moz-card/moz-card.css': 'a { gap: var(--stock); }\n' },
        engine: { 'toolkit/content/widgets/moz-card/moz-card.css': 'b { top: var(--stock); }\n' },
      });
      await applyComponents(f.project, f.workspace);
      const report = await validateComponents(f.project, f.tracked, { workspace: f.workspace });
      expect(checks(report)).toEqual([]);
    }
  );

  it('reports a fragment missing behind another fragment', async () => {
    const f = await makeFurnaceFixture(dir(), {
      furnace: { version: 1, custom: { 'moz-acme-x': entry } },
      files: {
        'components/custom/moz-acme-x/moz-acme-x.mjs': CLEAN_MJS,
        'components/custom/moz-acme-x/moz-acme-x.css': '/* @fireforge-include band.css */\n',
        'components/shared/band.css': '/* @fireforge-include gone.css */\n',
      },
    });
    const report = await validateComponents(f.project, f.tracked);
    expect(report.findings.map((finding) => finding.message)).toEqual([
      'moz-acme-x.css includes "gone.css", missing from components/shared/.',
    ]);
  });

  it("accepts a class whose base the engine's lit-utils.mjs derives from MozLitElement", async () => {
    const mjs = (base: string): string =>
      `export default class MozAcmeX extends ${base} {}\ncustomElements.define("moz-acme-x", MozAcmeX);\n`;
    const f = await makeFurnaceFixture(dir(), {
      furnace: { version: 1, custom: { 'moz-acme-x': entry } },
      engine: {
        'toolkit/content/widgets/lit-utils.mjs': [
          'export class MozLitElement extends LitElement {}',
          'export class MozBaseInputElement extends MozLitElement {}',
          'export class MozCheckLike extends MozBaseInputElement {}',
          'class MozHidden extends MozLitElement {}',
        ].join('\n'),
      },
      files: { 'components/custom/moz-acme-x/moz-acme-x.css': CLEAN_CSS },
    });
    const judge = async (base: string, workspace = true): Promise<string[]> => {
      await writeTree(f.root, { 'components/custom/moz-acme-x/moz-acme-x.mjs': mjs(base) });
      const report = await validateComponents(f.project, f.tracked, {
        ...(workspace ? { workspace: f.workspace } : {}),
      });
      return checks(report).filter((check) => check === 'not-moz-lit-element');
    };
    expect(await judge('MozBaseInputElement')).toEqual([]);
    expect(await judge('MozCheckLike')).toEqual([]);
    expect(await judge('MozHidden')).toEqual(['not-moz-lit-element']);
    expect(await judge('MozBaseInputElement', false)).toEqual(['not-moz-lit-element']);
  });

  it('reports what a component directory holds that deployment leaves behind, by name', async () => {
    const report = await validate(
      {
        'moz-acme-x.mjs': CLEAN_MJS,
        'moz-acme-x.css': CLEAN_CSS,
        'moz-acme-x-icon.svg': '<svg/>',
        'moz-acme-x.ftl': 'x-go = Go\n',
        'parts/moz-acme-x-part.mjs': 'export const part = 1;\n',
        '.DS_Store': '',
      },
      {
        validationExceptions: [
          { component: 'moz-acme-x', check: 'undeployed-file', file: 'parts', reason: 'Notes.' },
        ],
      }
    );
    // The Fluent file is left behind too: the component is not localized.
    expect(report.findings).toEqual([
      expect.objectContaining({
        check: 'undeployed-file',
        severity: 'warning',
        files: ['moz-acme-x-icon.svg', 'moz-acme-x.ftl', 'parts'],
      }),
    ]);
    expect(report.findings[0]?.message).toContain(
      'Deployment does not copy moz-acme-x-icon.svg, moz-acme-x.ftl, parts/ into the engine'
    );
  });

  it('counts the Fluent file of a localized component as deployed', async () => {
    const localized = await validate(
      { 'moz-acme-x.mjs': CLEAN_MJS, 'moz-acme-x.css': CLEAN_CSS, 'moz-acme-x.ftl': 'x-go = Go\n' },
      { custom: { 'moz-acme-x': { ...entry, localized: true } } }
    );
    expect(checks(localized)).toEqual([]);
  });

  it('refuses an element URL that names a file nothing packages, and accepts what a component or the engine packages', async () => {
    const urls = (...files: string[]): string =>
      files.map((file) => `import "chrome://global/content/elements/${file}";\n`).join('');
    const f = await makeFurnaceFixture(dir(), {
      furnace: {
        version: 1,
        tokenPrefix: '--acme-',
        custom: {
          'moz-acme-x': entry,
          'moz-acme-y': { ...entry, targetPath: 'toolkit/content/widgets/moz-acme-y' },
        },
      },
      files: {
        'components/custom/moz-acme-x/moz-acme-x.mjs':
          // A stock element, another component's module, an own companion, then two nothing packages.
          urls('moz-card.mjs', 'moz-acme-y.mjs', 'moz-acme-x-part.mjs', 'moz-acme-x-icon.svg') +
          '// chrome://global/content/elements/only-a-comment.mjs\n' +
          'const url = `chrome://global/content/elements/${name}.mjs`;\n' +
          'const other = `chrome://global/content/elements/moz-${name}.mjs`;\n' +
          CLEAN_MJS,
        'components/custom/moz-acme-x/moz-acme-x-part.mjs': 'export const part = 1;\n',
        'components/custom/moz-acme-x/moz-acme-x.css':
          '@import url("chrome://global/content/elements/moz-gone.css");\n' + CLEAN_CSS,
        'components/custom/moz-acme-y/moz-acme-y.mjs': CLEAN_MJS.replaceAll('acme-x', 'acme-y'),
        'components/custom/moz-acme-y/moz-acme-y.css': CLEAN_CSS,
      },
    });
    // Without an engine there is no jar manifest to judge against.
    expect(checks(await validateComponents(f.project, f.tracked))).toEqual([]);
    await applyComponents(f.project, f.workspace);
    const report = await validateComponents(f.project, f.tracked, { workspace: f.workspace });
    expect(report.findings).toEqual([
      expect.objectContaining({
        component: 'moz-acme-x',
        check: 'unpackaged-element-url',
        severity: 'error',
        files: ['moz-acme-x.css'],
      }),
      expect.objectContaining({
        component: 'moz-acme-x',
        check: 'unpackaged-element-url',
        severity: 'error',
        files: ['moz-acme-x.mjs'],
      }),
    ]);
    expect(report.findings[1]?.message).toContain(
      'moz-acme-x.mjs names chrome://global/content/elements/moz-acme-x-icon.svg, which nothing packages'
    );
    expect(report.findings[0]?.message).toContain('moz-gone.css');
  });

  it('reports a configured component without a directory', async () => {
    expect(checks(await validate({}))).toEqual(['missing-component-dir']);
  });

  const OVERRIDE = { type: 'css-only', description: '', baseVersion: '153.7.0esr' };
  it.each<[string, object, Record<string, string>, string[]]>([
    [
      'a component without a directory',
      {
        custom: {
          'moz-acme-x': entry,
          'moz-acme-gone': { ...entry, targetPath: 'toolkit/content/widgets/moz-acme-gone' },
        },
      },
      {},
      ['raw-color-value', 'missing-component-dir'],
    ],
    [
      'a missing fragment',
      {},
      { 'custom/moz-acme-x/moz-acme-x-part.css': '/* @fireforge-include gone.css */\n' },
      ['missing-fragment', 'raw-color-value'],
    ],
    [
      'fragments that include each other',
      {},
      {
        'custom/moz-acme-x/moz-acme-x-part.css': '/* @fireforge-include a.css */\n',
        'shared/a.css': '/* @fireforge-include a.css */\n',
      },
      ['raw-color-value', 'deployment-stale'],
    ],
    [
      'an override that deploys nothing',
      { overrides: { 'moz-card': { ...OVERRIDE, basePath: 'toolkit/content/widgets/moz-card' } } },
      { 'overrides/moz-card/notes.txt': 'later' },
      ['missing-css', 'undeployed-file', 'raw-color-value', 'deployment-stale'],
    ],
    [
      'an override of a directory the engine lacks',
      { overrides: { 'moz-card': { ...OVERRIDE, basePath: 'toolkit/content/widgets/gone' } } },
      { 'overrides/moz-card/moz-card.css': '' },
      ['raw-color-value', 'deployment-stale'],
    ],
  ])('reports %s with everything else, given the engine', async (_what, furnace, files, found) => {
    const f = await makeFurnaceFixture(dir(), {
      furnace: { version: 1, custom: { 'moz-acme-x': entry }, ...furnace },
      files: {
        'components/custom/moz-acme-x/moz-acme-x.mjs': CLEAN_MJS,
        'components/custom/moz-acme-x/moz-acme-x.css': ':host { color: #fff; }\n',
        ...Object.fromEntries(
          Object.entries(files).map(([name, text]) => [`components/${name}`, text])
        ),
      },
    });
    const report = await validateComponents(f.project, f.tracked, { workspace: f.workspace });
    expect(checks(report).sort()).toEqual([...found].sort());
  });
});

describe('hasHardcodedText', () => {
  it.each([
    ['html`<span>Save</span>`', true],
    ['html`<button>\n  Delete all data\n</button>`', true],
    ['html`<button data-l10n-id="x">\n  Delete all data\n</button>`', false],
    ['html`<style>\n  .a { gap: 0; }\n</style>`', false],
    ['// el.textContent = "Delete all data";', false],
    ['html`<span data-l10n-id="save">Save</span>`', false],
    ['html`<span>→</span><span>⚙️</span><span>ℹ️</span>`', false],
    ['html`<span>保存</span>`', true],
    ['html`<span>${label}</span>`', false],
    ['html`<!-- maps a -> b here --><div title="a > b is so"></div>`', false],
    ['html`<!-- shown at once -->\n<b>Save</b>`', true],
    ['if (a > 0 && b < 10) {}', false],
    ['node.setAttribute("label", "Close");', true],
    ['// furnace-ignore: hardcoded-text\nhtml`<b>Text</b>`', false],
  ])('%s: %s', (source, expected) => {
    expect(hasHardcodedText(source)).toBe(expected);
  });
});

describe('validationPasses', () => {
  it('fails on any error, and on warnings past a ceiling', () => {
    const report = (errors: number, warnings: number): ValidationReport => ({
      findings: [],
      excepted: [],
      judged: 1,
      errors,
      warnings,
    });
    expect(validationPasses(report(0, 5))).toBe(true);
    expect(validationPasses(report(0, 5), 5)).toBe(true);
    expect(validationPasses(report(0, 6), 5)).toBe(false);
    expect(validationPasses(report(1, 0))).toBe(false);
  });
});
