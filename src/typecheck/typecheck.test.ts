// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { engineFiles, textChangeSet, type TextStep } from '../testing/changes.js';
import { testConfig } from '../testing/config.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { explainTypecheck } from './explain.js';
import {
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
    const report = await runTypecheck(
      request({
        typecheck: {
          projects: ['a/jsconfig.json', 'b/jsconfig.json'],
          extraShim: 'types/shim.d.ts',
          projectOverrides: { 'b/jsconfig.json': null },
          undefinedIdentifiers: 'error',
        },
      })
    );
    expect(issues(report)).toEqual([
      ['b/jsconfig.json', 'b/b.js', '1', 'error', "Cannot find name 'gMine'."],
    ]);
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
          projectOverrides: { 'off/jsconfig.json': null },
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

  it('names the file the compiler failed on, and still checks the other programs', async () => {
    // Each return type is inferred from the next function's, which overflows the checker's stack.
    const overflow =
      Array.from({ length: 4000 }, (_, at) => `function f${at}() { return f${at + 1}(); }\n`).join(
        ''
      ) + 'function f4000() { return 1; }\nexport { f0 };\n';
    await writeTree(dir(), {
      'project/one/jsconfig.json': JSCONFIG,
      'project/one/a.mjs': '/** @type {number} */\nexport const n = "x";\n',
      'project/one/deep.mjs': overflow,
      'project/two/jsconfig.json': JSCONFIG,
      'project/two/b.mjs': '/** @type {number} */\nexport const n = "x";\n',
    });
    const report = await runTypecheck(
      request(
        {
          typecheck: { projects: ['one/jsconfig.json', 'two/jsconfig.json'] },
          patchLint: { checkJs: true },
        },
        [
          { path: 'browser/Deep.sys.mjs', after: overflow },
          { path: 'browser/tests/browser_a.js', after: '/** @type {number} */\nconst n = "x";\n' },
        ]
      )
    );
    const failed = (program: string): string =>
      `The TypeScript compiler failed here (Maximum call stack size exceeded), so the rest of ${program} was not checked. ` +
      'A type that is built from itself without end does this: look at the last type-level edit.';
    expect(issues(report)).toEqual([
      ['one/jsconfig.json', 'one/deep.mjs', '1', 'error', failed('project one/jsconfig.json')],
      [
        'one/jsconfig.json',
        'one/a.mjs',
        '2',
        'error',
        "Type 'string' is not assignable to type 'number'.",
      ],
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
    expect(typecheckVerdict(report)).toEqual({ pass: false, errors: 4, warnings: 0 });
  });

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

  it('invalidates the project cache when a file is added or an extended base config changes', async () => {
    await writeTree(dir(), {
      'project/base.json': JSON.stringify({
        compilerOptions: { checkJs: true, strictNullChecks: false },
      }),
      'project/sub/jsconfig.json': JSON.stringify({
        extends: '../base.json',
        include: ['*.js'],
      }),
      'project/sub/a.js': '/** @type {string} */\nconst s = null;\nexport const ok = s;\n',
    });
    const req = request({ typecheck: { projects: ['sub/jsconfig.json'] } });
    // Clean under strictNullChecks: false -> cached.
    expect(issues(await runTypecheck(req))).toEqual([]);

    // Adding a new broken file matching include must invalidate the cached clean result.
    await writeTree(dir(), {
      'project/sub/b.js': '/** @type {number} */\nexport const bad = "nope";\n',
    });
    expect(issues(await runTypecheck(req)).map((row) => row[1])).toEqual(['sub/b.js']);

    // Remove the broken file, re-cache clean, then flip strictNullChecks in the extended base config.
    await writeTree(dir(), { 'project/sub/b.js': 'export const bad = 1;\n' });
    expect(issues(await runTypecheck(req))).toEqual([]);
    await writeTree(dir(), {
      'project/base.json': JSON.stringify({
        compilerOptions: { checkJs: true, strictNullChecks: true },
      }),
    });
    expect(issues(await runTypecheck(req)).map((row) => row[1])).toEqual(['sub/a.js']);
  });
});

describe('explainTypecheck', () => {
  it('names the projects that see a file and how the owned pass does', async () => {
    await writeTree(dir(), {
      'workspace/engine/browser/jsconfig.json': JSCONFIG,
      'workspace/engine/browser/A.sys.mjs': 'export const a = 1;\n',
      'project/c/jsconfig.json': JSCONFIG,
    });
    const explanation = await explainTypecheck(
      request(
        {
          patchLint: { checkJs: true },
          typecheck: {
            projects: ['engine/browser/jsconfig.json', 'c/jsconfig.json'],
            litTypes: true,
          },
        },
        [{ path: 'browser/A.sys.mjs', after: 'export const a = 1;\n' }]
      ),
      'engine/browser/A.sys.mjs'
    );
    expect(explanation).toMatchObject({
      file: 'engine/browser/A.sys.mjs',
      exists: true,
      projects: [
        { project: 'engine/browser/jsconfig.json', membership: 'root', litTypes: true },
        { project: 'c/jsconfig.json', membership: 'not-root' },
      ],
      owned: { program: 'module', imports: [] },
    });
  });
});
