// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { engineFiles, textChangeSet, type TextStep } from '../testing/changes.js';
import { testConfig } from '../testing/config.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import {
  checkTestTypes,
  renderTypecheckReport,
  runTypecheck,
  type TypecheckReport,
  type TypecheckRequest,
  typecheckVerdict,
} from './typecheck.js';

const dir = useTempDir();

const JSCONFIG = JSON.stringify({
  compilerOptions: {
    checkJs: true,
    target: 'es2022',
    module: 'esnext',
    moduleResolution: 'bundler',
  },
  include: ['*.js', '*.mjs'],
});

function request(config: Record<string, unknown>, steps: TextStep[] = []): TypecheckRequest {
  return {
    config: testConfig(config),
    projectRoot: join(dir(), 'project'),
    engineDir: join(dir(), 'workspace', 'engine'),
    changes: textChangeSet(steps),
    engine: engineFiles(),
  };
}

function issues(report: TypecheckReport): string[][] {
  return report.projects.flatMap((result) =>
    result.issues.map((issue) => [
      result.project,
      issue.path,
      `${issue.line}`,
      issue.severity,
      issue.message.replace(/ \(undefined identifier.*$/, ''),
    ])
  );
}

describe('runTypecheck', () => {
  it('checks engine/ projects in the workspace and other projects in the project', async () => {
    await writeTree(dir(), {
      'workspace/engine/browser/jsconfig.json': JSCONFIG,
      'workspace/engine/browser/a.js':
        '/** @type {number} */\nconst n = "x";\nServices.prefs.getBoolPref("a");\n',
      'project/components/jsconfig.json': JSCONFIG,
      'project/components/b.mjs': 'export const v = missingName;\n',
    });
    const report = await runTypecheck(
      request({
        typecheck: { projects: ['engine/browser/jsconfig.json', 'components/jsconfig.json'] },
      })
    );
    expect(issues(report)).toEqual([
      [
        'engine/browser/jsconfig.json',
        'engine/browser/a.js',
        '2',
        'error',
        "Type 'string' is not assignable to type 'number'.",
      ],
      [
        'components/jsconfig.json',
        'components/b.mjs',
        '1',
        'warning',
        "Cannot find name 'missingName'.",
      ],
    ]);
    expect(typecheckVerdict(report)).toEqual({ pass: false, errors: 1, warnings: 1 });
    expect(renderTypecheckReport(report).at(-1)).toBe(
      'Typecheck: 1 error(s), 1 warning(s) across 2 project(s) and the owned files'
    );
  });

  it('checks a composite project', async () => {
    await writeTree(dir(), {
      'project/lib/jsconfig.json': JSCONFIG.replace('"checkJs"', '"composite":true,"checkJs"'),
      'project/lib/lib.js': 'export const n = 1;\n',
    });
    const report = await runTypecheck(request({ typecheck: { projects: ['lib/jsconfig.json'] } }));
    expect(issues(report)).toEqual([]);
    expect(report.projects.map((result) => result.filesChecked)).toEqual([1]);
  });

  it('applies the shared shim, a per-project override, and undefinedIdentifiers', async () => {
    await writeTree(dir(), {
      'project/types/shim.d.ts': 'declare var gMine: number;\n',
      'project/a/jsconfig.json': JSCONFIG,
      'project/a/a.js': 'const x = gMine;\n',
      'project/b/jsconfig.json': JSCONFIG,
      'project/b/b.js': 'const y = gMine;\n',
    });
    const run = request({
      typecheck: {
        projects: ['a/jsconfig.json', 'b/jsconfig.json'],
        extraShim: 'types/shim.d.ts',
        projectOverrides: { 'b/jsconfig.json': null },
        undefinedIdentifiers: 'error',
      },
    });
    expect(issues(await runTypecheck(run))).toEqual([
      ['b/jsconfig.json', 'b/b.js', '1', 'error', "Cannot find name 'gMine'."],
    ]);
    // The override holds however `--project` writes the path.
    for (const path of ['./a/../b/jsconfig.json', join(run.projectRoot, 'b/jsconfig.json')]) {
      expect(issues(await runTypecheck({ ...run, projects: [path] }))).toEqual([
        [path, 'b/b.js', '1', 'error', "Cannot find name 'gMine'."],
      ]);
    }
  });

  it('checks the TypeScript files of a project that sets allowJs to false', async () => {
    await writeTree(dir(), {
      'project/t/tsconfig.json': JSON.stringify({ compilerOptions: { allowJs: false } }),
      'project/t/a.ts': 'export const n: number = "a";\n',
    });
    const report = await runTypecheck(request({ typecheck: { projects: ['t/tsconfig.json'] } }));
    expect(issues(report).map((issue) => issue.slice(1, 4))).toEqual([['t/a.ts', '1', 'error']]);
  });

  it('reports a missing project, a missing shim, and a project that opts out', async () => {
    await writeTree(dir(), {
      'project/off/jsconfig.json': JSON.stringify({ compilerOptions: { checkJs: false } }),
      'project/off/a.js': 'const n = 1;\n',
    });
    const report = await runTypecheck(
      request({
        typecheck: {
          projects: ['gone/jsconfig.json', 'off/jsconfig.json'],
        },
      })
    );
    expect(issues(report)).toEqual([
      [
        'gone/jsconfig.json',
        'gone/jsconfig.json',
        '1',
        'error',
        'The project file gone/jsconfig.json does not exist.',
      ],
      [
        'off/jsconfig.json',
        'off/jsconfig.json',
        '1',
        'warning',
        'The project sets "checkJs": false, in its own options or through "extends", so it was skipped.',
      ],
    ]);
    const shimless = await runTypecheck(
      request({ typecheck: { projects: ['off/jsconfig.json'], extraShim: 'types/gone.d.ts' } })
    );
    expect(issues(shimless)[0]?.[4]).toBe('The TypeScript shim types/gone.d.ts does not exist.');
  });

  it('reports a relative import that names no file and a missing package, not Gecko URLs', async () => {
    await writeTree(dir(), {
      'project/m/jsconfig.json': JSCONFIG,
      'project/m/ok.mjs': 'export const ok = 1;\n',
      'project/m/a.mjs': [
        'import { ok } from "./ok.mjs";',
        'import { gone } from "./gone.js";',
        'import { pkg } from "not-installed-package";',
        'import { r } from "resource://gre/modules/X.sys.mjs";',
        'import { c } from "chrome://x/content/y.mjs";',
        'import { m } from "moz-src:///browser/x.sys.mjs";',
        'export const all = [ok, gone, pkg, r, c, m];',
        '',
      ].join('\n'),
    });
    const report = await runTypecheck(request({ typecheck: { projects: ['m/jsconfig.json'] } }));
    expect(
      report.projects[0]?.issues.map((issue) => [
        issue.line,
        issue.severity,
        issue.code,
        issue.message.split(' or its')[0],
      ])
    ).toEqual([
      [2, 'error', 2307, "Cannot find module './gone.js'"],
      [3, 'warning', 2307, "Cannot find module 'not-installed-package'"],
    ]);
    expect(report.projects[0]?.issues[0]?.message).toContain('correct the path');
    expect(report.projects[0]?.issues[1]?.message).toContain('install it');
  });

  it('says where the compiler failed, and still checks the other programs', async () => {
    // Nested so deep that the compiler's stack overflows while it reads the file.
    const deep = `export const x = ${'!'.repeat(1_500_000)}1;\n`;
    await writeTree(dir(), {
      'project/one/jsconfig.json': JSCONFIG,
      'project/one/deep.mjs': deep,
      'project/two/jsconfig.json': JSCONFIG,
      'project/two/b.mjs': '/** @type {number} */\nexport const n = "x";\n',
    });
    const report = await runTypecheck(
      request(
        {
          typecheck: { projects: ['one/jsconfig.json', 'two/jsconfig.json'] },
          patchLint: { checkJs: true },
        },
        [{ path: 'browser/Deep.sys.mjs', after: deep }]
      )
    );
    const failed = (program: string): string =>
      'The TypeScript compiler failed here (it ended with exit code 2: runtime: goroutine stack exceeds ' +
      `1000000000-byte limit), so the rest of ${program} was not checked. ` +
      'A type that is built from itself without end can do this: look at the last type-level edit.';
    expect(issues(report)).toEqual([
      ['one/jsconfig.json', 'one/jsconfig.json', '1', 'error', failed('project one/jsconfig.json')],
      [
        'two/jsconfig.json',
        'two/b.mjs',
        '2',
        'error',
        "Type 'string' is not assignable to type 'number'.",
      ],
    ]);
    expect(report.owned.map((finding) => [finding.path, finding.line, finding.message])).toEqual([
      ['browser/Deep.sys.mjs', 1, failed('the program of browser/Deep.sys.mjs')],
    ]);
    // A compiler failure is a typecheck error like any other: the command's verdict and exit code follow it.
    expect(typecheckVerdict(report)).toEqual({ pass: false, errors: 3, warnings: 0 });
  }, 60_000);

  it('skips a project that inherits checkJs false, reporting no files checked', async () => {
    await writeTree(dir(), {
      'project/base.json': JSON.stringify({ compilerOptions: { checkJs: false } }),
      'project/inherit/jsconfig.json': JSON.stringify({
        extends: '../base.json',
        compilerOptions: { target: 'es2022', module: 'esnext', moduleResolution: 'bundler' },
        include: ['*.js'],
      }),
      'project/inherit/a.js': '/** @type {number} */\nconst n = "x";\n',
    });
    const report = await runTypecheck(
      request({ typecheck: { projects: ['inherit/jsconfig.json'] } })
    );
    expect(report.projects.map((result) => [result.filesChecked, result.issues.length])).toEqual([
      [0, 1],
    ]);
    expect(report.projects[0]?.issues[0]?.severity).toBe('warning');
    expect(report.projects[0]?.issues[0]?.message).toContain('so it was skipped');
    expect(typecheckVerdict(report).pass).toBe(true);
  });

  it('includes the strict pass over the owned files, and refuses to check nothing', async () => {
    const steps = [
      { path: 'browser/A.sys.mjs', after: '/** @type {number} */\nexport const n = "x";\n' },
    ];
    const report = await runTypecheck(request({ patchLint: { checkJs: true } }, steps));
    expect(report.owned.map((finding) => [finding.path, finding.line])).toEqual([
      ['browser/A.sys.mjs', 2],
    ]);
    expect(typecheckVerdict(report).pass).toBe(false);
    await expect(runTypecheck(request({}))).rejects.toMatchObject({
      code: 'typecheck-unconfigured',
    });
  });

  it('checks the given projects instead of the configured ones', async () => {
    await writeTree(dir(), {
      'project/a/jsconfig.json': JSCONFIG,
      'project/a/a.js': 'const a = 1;\n',
    });
    const report = await runTypecheck({
      ...request({ typecheck: { projects: ['gone/jsconfig.json'] } }),
      projects: ['a/jsconfig.json'],
    });
    expect(
      report.projects.map((result) => [result.project, result.filesChecked, result.issues.length])
    ).toEqual([['a/jsconfig.json', 1, 0]]);
  });

  it('reads the options, files, types and modules the project names', async () => {
    const project = (compilerOptions: object, rest: object): string =>
      JSON.stringify({
        compilerOptions: { target: 'es2022', module: 'esnext', ...compilerOptions },
        ...rest,
      });
    await writeTree(dir(), {
      'project/base.json': project({ checkJs: true, strictNullChecks: true }, {}),
      'project/extends/jsconfig.json': JSON.stringify({ extends: '../base.json' }),
      'project/extends/a.js': '/** @type {string} */\nconst s = null;\n',
      'project/files/jsconfig.json': project({}, { files: ['a.js', 'gone.js'] }),
      'project/files/a.js': '/// <reference path="./gone.d.ts" />\nexport {};\n',
      'project/types/jsconfig.json': project({ types: ['*'] }, { include: ['*.js'] }),
      // A byte order mark is no part of a line.
      'project/types/a.js': '\uFEFF/** @type {number} */ const n = one;\n',
      'project/types/node_modules/@types/one/index.d.ts': 'declare const one: string;\n',
      'project/paths/jsconfig.json': project(
        { moduleResolution: 'bundler', paths: { 'resource:///modules/*': ['../modules/*'] } },
        { include: ['*.mjs'] }
      ),
      'project/paths/a.mjs':
        'import { n, gone } from "resource:///modules/N.mjs";\n/** @type {string} */\nexport const s = n;\ngone;\n',
      'project/modules/N.mjs': 'export const n = 1;\n',
    });
    const projects = ['extends', 'files', 'types', 'paths'].map((name) => `${name}/jsconfig.json`);
    const report = await runTypecheck(request({ typecheck: { projects } }));
    const found = report.projects.flatMap((result) =>
      result.issues.map(({ path, line, column, code }) => `${path}:${line}:${column} TS${code}`)
    );
    expect(found).toEqual([
      'extends/a.js:2:7 TS2322',
      'files/jsconfig.json:1:1 TS6053',
      'files/a.js:1:22 TS6053',
      'types/a.js:1:29 TS2322',
      'paths/a.mjs:1:13 TS2305',
      'paths/a.mjs:3:14 TS2322',
    ]);
  });

  it('names a project file that is no JSON', async () => {
    await writeTree(dir(), { 'project/a/jsconfig.json': '{ "include": [' });
    const report = await runTypecheck(request({ typecheck: { projects: ['a/jsconfig.json'] } }));
    expect(report.projects).toEqual([
      {
        project: 'a/jsconfig.json',
        filesChecked: 0,
        issues: [
          {
            path: 'a/jsconfig.json',
            line: 1,
            column: 15,
            code: 1005,
            severity: 'error',
            message: "']' expected.",
          },
        ],
      },
    ]);
  });
});

describe('checkTestTypes', () => {
  it('names the errors in the given files only, and a project that cannot be judged', async () => {
    const wrong = '/** @type {number} */\nconst n = "x";\n';
    await writeTree(dir(), {
      'workspace/engine/browser/jsconfig.json': JSCONFIG,
      'workspace/engine/browser/product.js': wrong,
      'workspace/engine/browser/test_a.js': `{\n${wrong}missingName;\n}\n`,
      'workspace/engine/browser/test_b.js': `{\n${wrong}}\n`,
    });
    const projects = ['engine/browser/jsconfig.json', 'engine/none.json'];
    const asked = request({ typecheck: { projects } });
    // An undefined identifier is a warning of the project, which fails no typecheck either.
    expect(await checkTestTypes(asked, ['browser/test_a.js'])).toEqual([
      {
        path: 'browser/test_a.js',
        line: 3,
        message: "TS2322: Type 'string' is not assignable to type 'number'.",
      },
      { message: 'engine/none.json: The project file engine/none.json does not exist.' },
    ]);
  });

  it('reports on a test that a file of the project references, which the project does not list', async () => {
    await writeTree(dir(), {
      'workspace/engine/browser/jsconfig.json': JSCONFIG.replace(
        /\}\s*$/,
        ', "files": ["main.d.ts"], "include": [] }'
      ),
      'workspace/engine/browser/main.d.ts': '/// <reference path="./test/test_a.js" />\n',
      'workspace/engine/browser/test/test_a.js': '/** @type {number} */\nconst n = "x";\n',
    });
    const asked = request({ typecheck: { projects: ['engine/browser/jsconfig.json'] } });
    expect(await checkTestTypes(asked, ['browser/test/test_a.js'])).toMatchObject([
      { path: 'browser/test/test_a.js', line: 2 },
    ]);
  });
});
