// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import {
  asScript,
  blankJsComments,
  blankJsCommentsParsed,
  importSpecifiers,
  jsTokens,
  parseEither,
  parseJs,
  relativeImportLines,
  walkJs,
} from './js.js';

describe('parseJs and parseEither', () => {
  it('parses each goal and keeps comments', () => {
    const parsed = parseJs('#!/usr/bin/env node\n// c\nimport x from "y";\n', 'module');
    expect(parsed.program.body[0]?.type).toBe('ImportDeclaration');
    expect(parsed.comments.map((comment) => comment.value)).toEqual(['/usr/bin/env node', ' c']);
    expect(() => parseJs('import x from "y";', 'script')).toThrow();
  });

  it('falls back to the script goal and gives up on what neither parses', () => {
    expect(parseEither('with (a) {}')?.program.sourceType).toBe('script');
    expect(parseEither('#ifdef X\n')).toBeUndefined();
  });
});

describe('walkJs', () => {
  it('passes ancestors and skips the children of a node when told', () => {
    const { program } = parseJs('f(g(1)); h(2);', 'script');
    const seen: string[] = [];
    walkJs(program, (node, ancestors) => {
      if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier') return true;
      seen.push(`${node.callee.name}@${String(ancestors.length)}`);
      return node.callee.name !== 'f';
    });
    expect(seen).toEqual(['f@2', 'h@2']);
  });
});

describe('comment blanking', () => {
  it('blanks comments by the tokenizer, keeping offsets and regex literals', () => {
    const source = 'a = /\\/*x/; // c\nb = "//"; /* d\n */';
    expect(blankJsCommentsParsed(source)).toBe('a = /\\/*x/;     \nb = "//";     \n   ');
  });

  it('is undefined for source that does not tokenize', () => {
    expect(blankJsCommentsParsed('@ // c\n')).toBeUndefined();
  });

  it.each([
    ['@ // c\n"//"', '@     \n"//"'],
    ["@ don't // c\nx; // d", "@ don't // c\nx;     "],
    ['@ `a ${`chrome://b`} c`; // d', '@ `a ${`chrome://b`} c`;     '],
    ['@ /* a\r\nb', '@     \r\n '],
  ])('blanks %j, which does not tokenize, to %j', (source, blanked) => {
    expect(blankJsComments(source)).toBe(blanked);
  });
});

describe('positions', () => {
  it('tokenizes a module up to the first error', () => {
    expect(jsTokens('html`<b>${x}</b>`; @').map((token) => token.label)).toEqual([
      'name',
      '`',
      'template',
      '${',
      'name',
      '}',
      'template',
      '`',
      ';',
    ]);
  });
});

describe('importSpecifiers', () => {
  it('reads static, dynamic, ChromeUtils and getter-map specifiers with their lines', () => {
    const source = [
      'import { a } from "resource:///modules/A.sys.mjs";',
      '// import "resource:///modules/Commented.sys.mjs";',
      'const b = await import("chrome://b.mjs");',
      'ChromeUtils.defineESModuleGetters(lazy, {',
      '  C: "resource://gre/modules/C.sys.mjs",',
      '});',
    ].join('\n');
    expect(importSpecifiers(source)).toEqual([
      { specifier: 'resource:///modules/A.sys.mjs', line: 1 },
      { specifier: 'chrome://b.mjs', line: 3 },
      { specifier: 'resource://gre/modules/C.sys.mjs', line: 5 },
    ]);
  });

  it('reads a bare getter property line, as a change adds inside an existing map', () => {
    expect(importSpecifiers('  D: "resource:///modules/D.sys.mjs",')).toEqual([
      { specifier: 'resource:///modules/D.sys.mjs', line: 1 },
    ]);
  });
});

describe('importSpecifiers on re-exports', () => {
  it.each([
    ['a program', ''],
    ['a fragment that does not parse', '} // closes something above\n'],
  ])('reads the source of every form in %s', (_, before) => {
    const source = [
      'export { a, b as c } from "resource:///modules/A.sys.mjs";',
      'export * from "resource:///modules/B.sys.mjs";',
      'export * as ns from "chrome://x/content/C.mjs";',
      'const from = "resource:///modules/No.sys.mjs"; export { from };',
      'export const text = `export * from "resource:///modules/No.sys.mjs"`;',
    ].join('\n');
    expect(importSpecifiers(before + source).map((entry) => entry.specifier)).toEqual([
      'resource:///modules/A.sys.mjs',
      'resource:///modules/B.sys.mjs',
      'chrome://x/content/C.mjs',
    ]);
  });
});

describe('importSpecifiers on strings and getter keys', () => {
  const specifiers = (source: string): string[] =>
    importSpecifiers(source).map((entry) => entry.specifier);

  it('ignores import-looking text in strings and templates of a program that parses', () => {
    const source = [
      'const a = "import { x } from \'resource://fake/A.sys.mjs\'";',
      'const b = `',
      '  import "resource://fake/B.sys.mjs";',
      '  ChromeUtils.importESModule("resource://fake/C.sys.mjs");',
      '`;',
      'import { real } from "resource://real/R.sys.mjs"; const c = "import \'resource://fake/D.sys.mjs\'";',
    ].join('\n');
    expect(importSpecifiers(source)).toEqual([{ specifier: 'resource://real/R.sys.mjs', line: 6 }]);
  });

  it('takes only the values of a getter map, whatever braces its strings and comments hold', () => {
    const source = [
      'ChromeUtils.defineESModuleGetters(lazy, {',
      '  "Quoted": "resource://gre/modules/Q.sys.mjs",',
      '  "chrome://key.mjs": "resource://gre/modules/K.sys.mjs",',
      '  Brace: "resource://gre/modules/B.sys.mjs", // }',
      '  Text: "}{",',
      '});',
    ].join('\n');
    expect(specifiers(source)).toEqual([
      'resource://gre/modules/Q.sys.mjs',
      'resource://gre/modules/K.sys.mjs',
      'resource://gre/modules/B.sys.mjs',
      '}{',
    ]);
  });

  it('reads a fragment that does not parse as text, with string contents masked', () => {
    const fragment = [
      '  } // closes something above',
      '  const s = "import \'resource://fake/F.sys.mjs\'";',
      '  const t = `ChromeUtils.importESModule("resource://fake/G.sys.mjs")`;',
      '  import { x } from "resource://real/X.sys.mjs";',
      '  const p = await import("resource://real/P.sys.mjs");',
    ].join('\n');
    expect(importSpecifiers(fragment)).toEqual([
      { specifier: 'resource://real/X.sys.mjs', line: 4 },
      { specifier: 'resource://real/P.sys.mjs', line: 5 },
    ]);
  });

  it('reads a getter map that never closes, past an escaped quote and brace in a value', () => {
    const fragment = [
      'ChromeUtils.defineESModuleGetters(lazy, {',
      '  "Quoted": "resource://gre/modules/Q.sys.mjs",',
      '  Escaped: "}{\\"",',
      '  Last: "resource://gre/modules/L.sys.mjs",',
      '  trailing: ',
    ].join('\n');
    expect(specifiers(fragment)).toEqual([
      'resource://gre/modules/Q.sys.mjs',
      '}{\\"',
      'resource://gre/modules/L.sys.mjs',
    ]);
  });

  it('keeps reading a bare getter line without a trailing comma', () => {
    expect(specifiers('  D: "resource:///modules/D.sys.mjs"')).toEqual([
      'resource:///modules/D.sys.mjs',
    ]);
    expect(specifiers('  "Quoted": "resource:///modules/D.sys.mjs",')).toEqual([
      'resource:///modules/D.sys.mjs',
    ]);
    // The added lines end inside a template that the unchanged lines close.
    expect(specifiers('const a = `${\n  D: "resource:///modules/D.sys.mjs",')).toEqual([
      'resource:///modules/D.sys.mjs',
    ]);
  });
});

describe('relativeImportLines', () => {
  it.each([
    ['import { a } from "./a.sys.mjs";', [1]],
    ['import "../side.mjs";', [1]],
    ['const m = await import("./dyn.mjs");', [1]],
    ['export { a } from "./a.mjs";', [1]],
    ['export * from "../all.mjs";', [1]],
    ['import {\n  a,\n} from "./multi.mjs";', [3]],
    ['ChromeUtils.importESModule("./x.sys.mjs");', [1]],
    ['Cu.import("./old.jsm");', [1]],
    ['// import { a } from "./a.mjs";\n/* import "./b.mjs" */', []],
    ['const s = "import x from \'./a.mjs\'";', []],
    ['import { a } from "resource:///modules/a.sys.mjs";', []],
    ['#ifdef X\nimport { a } from "./a.mjs";\n#endif', [2]],
    [
      '#ifdef X\nimport { A } from "resource:///modules/A.sys.mjs";\nconst b = await import("./b.mjs");\nimport { c } from "./c.mjs";\nCu.import("./d.jsm");\n#endif',
      [3, 4, 5],
    ],
    ["#ifdef X\nexport const A = 1;\nconst s = \"import './x' from './x'\";\n#endif", []],
  ])('%j -> %j', (source, lines) => {
    expect(relativeImportLines(source)).toEqual(lines);
  });
});

describe('asScript', () => {
  const read = (source: string): unknown => asScript(source, parseEither(source))?.program.body;
  const alone = (source: string): unknown => {
    try {
      return parseJs(source, 'script').program.body;
    } catch {
      return undefined;
    }
  };

  it('takes the tree of a module that a script parses to as well', () => {
    const parsed = parseEither('async function f() { await g(); }\nclass A { b() {} }');
    expect(parsed?.program.sourceType).toBe('module');
    expect(asScript('async function f() { await g(); }\nclass A { b() {} }', parsed)).toBe(parsed);
  });

  it.each([
    ['an import', 'import "x";'],
    ['an export', 'export const a = 1;'],
    ['await at the top', 'if (a) { await b; }'],
    ['await in a computed key', 'class A { [await b]() {} }'],
    ['for await at the top', 'for await (const a of b) {}'],
    ['using at the top', 'using a = b;'],
    ['import.meta in a function', 'function f() { return import.meta.url; }'],
    ['import.meta with a comment in it', 'function f() { return import/**/.meta.url; }'],
    ['an HTML-like comment', 'let a = b\n<!--c\n'],
    ['the end of an HTML-like comment', 'let a = b\n--> c\n'],
    ['a name only a script may use', 'var await = 1;'],
    ['no program at all', 'function ('],
  ])('reads %s as the script goal does', (_, source) => {
    expect(read(source)).toEqual(alone(source));
  });
});
