// SPDX-License-Identifier: EUPL-1.2
/**
 * The native compiler behind both type passes. A failure is tested against a
 * stand-in program that passes everything on to the real compiler and dies
 * at the moment the test names.
 */
import { chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { isProcessAlive } from '../kernel/process/identity.js';
import { resetShutdown, runShutdown } from '../kernel/signals.js';
import { importSpecifiers } from '../syntax/js.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import {
  type Compiler,
  compilerBinary,
  type CompilerSetup,
  libraryNames,
  type ProgramRequest,
  withCompiler,
} from './compiler.js';

const dir = useTempDir();

afterEach(resetShutdown);

const OPTIONS = { allowJs: true, checkJs: true, strict: true, noEmit: true, types: [] };

const program = (...paths: string[]): ProgramRequest => ({
  roots: paths,
  report: paths,
  options: OPTIONS,
});

const WRONG = '/** @type {number} */\nexport const n = "x";\n';
const FILES = new Map([
  ['/r/good.mjs', WRONG],
  ['/r/bad.mjs', WRONG],
]);

/** Checks programs, with what is said as `<file>:<line> <code>`. */
function check(setup: CompilerSetup, ...requests: ProgramRequest[]): ReturnType<Compiler['check']> {
  return withCompiler(setup, (compiler) =>
    compiler.check(requests, (_, said) =>
      Promise.resolve(said.map(({ file, line, code }) => `${file ?? ''}:${line} ${code}`))
    )
  );
}

/** Writes a program to run as the compiler. */
async function standIn(source: string): Promise<string> {
  await writeTree(dir(), { 'stand-in': source });
  const path = join(dir(), 'stand-in');
  await chmod(path, 0o755);
  return path;
}

/** A stand-in that dies when it is asked for the type errors of one file. */
const dyingAt = (file: string): Promise<string> =>
  standIn(`#!${process.execPath}
const real = require('node:child_process').spawn(
  ${JSON.stringify(compilerBinary())}, process.argv.slice(2), { stdio: ['pipe', 'inherit', 'inherit'] }
);
process.stdin.on('data', (chunk) => {
  if (!/"getSemanticDiagnostics".*${file.replaceAll('/', '\\/')}/.test(chunk)) return real.stdin.write(chunk);
  real.kill('SIGKILL');
  console.error('fatal error: out of memory');
  process.exit(9);
});
`);

/** A stand-in that writes down its process id and becomes the compiler. */
const recorded = (): Promise<string> =>
  standIn(`#!/bin/sh\necho $$ > ${join(dir(), 'pid')}\nexec ${compilerBinary()} "$@"\n`);

const pid = async (): Promise<number> => Number(await readFile(join(dir(), 'pid'), 'utf8'));

describe('the compiler program', () => {
  it('comes with FireForge, and refuses a platform it is not installed for', () => {
    expect(compilerBinary()).toContain(`typescript-${process.platform}-${process.arch}`);
    expect(() => compilerBinary('plan9-mips')).toThrow(
      expect.objectContaining({
        code: 'typescript-missing',
        exitCode: ExitCode.MISSING_DEPENDENCY,
        hint: expect.stringContaining('--omit=optional') as string,
      })
    );
  });

  it('declares its global names in its libraries', async () => {
    const names = await libraryNames();
    for (const name of ['Array', 'document', 'parseInt', 'Intl', 'ReadonlyArray'])
      expect(names).toContain(name);
    expect(names).not.toContain('Services');
  });
});

describe('Compiler.check', () => {
  it('says what is wrong, where, with nested messages and the files of its notes', async () => {
    const files = new Map([
      ['/r/a.js', 'const twice = 1;\n'],
      [
        '/r/b.js',
        'const twice = 2;\n  /** @type {{ a: { b: number } }} */\n  var o = { a: { b: "x" } };\nwindow.addEventListener;\nElement.isInstance(1);\n/** @type {(a: string) => void} */\nvar f = (/** @type {number} */ a) => {};\n',
      ],
    ]);
    const [result] = await withCompiler({ files }, (compiler) =>
      compiler.check([{ ...program('/r/a.js', '/r/b.js'), report: ['/r/b.js'] }], (_, said) =>
        Promise.resolve(
          said.map(({ file, line, column, code, severity, message, related }) => [
            [file, line, column, code, severity],
            message.split('\n').length,
            related,
          ])
        )
      )
    );
    expect(result).toEqual({
      findings: [
        [['/r/b.js', 1, 7, 2451, 'error'], 1, ['/r/a.js']],
        [['/r/b.js', 3, 18, 2322, 'error'], 1, ['/r/b.js']],
        [['/r/b.js', 7, 5, 2322, 'error'], 3, []],
      ],
      failure: undefined,
    });
  });

  it('asks for every module a file names, in whatever form the parser finds it', async () => {
    const source = [
      'import a from "x:static";',
      'import "x:bare";',
      'export { b } from "x:named";',
      'export * from "x:star";',
      'const c = import("x:dynamic");',
      'const d = import(`x:template`);',
      '/** @type {import("x:type").T} */',
      'let e;',
      '/** @import { F } from "x:tag" */',
      '/** @typedef {typeof import("x:typeof")} G */',
      'export { a, c, d, e };',
    ].join('\n');
    const shim = 'declare var g: import("x:shim").T;\n';
    const asked = new Set<string>();
    const files = new Map([
      ['/r/a.mjs', source],
      ['/r/shim.d.ts', shim],
      ['/r/found.mjs', 'export const b = 1;\nexport {} from "x:onward";\n'],
    ]);
    const setup: CompilerSetup = {
      files,
      resolveModule: (specifier) => {
        asked.add(specifier);
        return specifier === 'x:named' ? '/r/found.mjs' : undefined;
      },
    };
    const [result] = await withCompiler(setup, (compiler) =>
      compiler.check([program('/r/a.mjs', '/r/shim.d.ts')], async (_, said) =>
        said[0] === undefined ? [] : await said[0].imports()
      )
    );
    const parsed = importSpecifiers(source).map(({ specifier }) => specifier);
    expect(parsed).toHaveLength(5);
    // The parser is not asked for types, and reads no template as a specifier.
    const others = ['x:template', 'x:type', 'x:tag', 'x:typeof'];
    expect([...asked].sort()).toEqual([...parsed, ...others, 'x:shim', 'x:onward'].sort());
    const known = result?.findings ?? [];
    expect(known.map(({ specifier }) => specifier).sort()).toEqual([...parsed, ...others].sort());
    expect(known.filter(({ resolved }) => resolved).map(({ specifier }) => specifier)).toEqual([
      'x:named',
    ]);
    // Only a declaration, an `@import` tag among them, has a place.
    const placed = known.filter(({ statement }) => statement !== undefined);
    expect(placed.map(({ specifier }) => specifier)).not.toContain('x:type');
    expect(placed).toHaveLength(5);
  });

  it('reads files on disk only where it also looks for modules there', async () => {
    await writeTree(dir(), { 'types.d.ts': 'declare var gDisk: number;\n' });
    const source = `/// <reference path="${join(dir(), 'types.d.ts')}" />\ngDisk.gone;\n`;
    const files = new Map([['/r/a.js', source]]);
    const request = program('/r/a.js');
    expect((await check({ files }, request))[0]?.findings).toEqual(['/r/a.js:2 2339']);
    const [result] = await check({ files, resolveModule: () => undefined }, request);
    expect(result?.findings).toEqual(['/r/a.js:1 6053', '/r/a.js:2 2304']);
  });

  it('names the file it failed on, keeps what came before, and checks the other programs', async () => {
    const setup = { files: FILES, binary: await dyingAt('/r/bad.mjs') };
    const results = await check(
      setup,
      program('/r/good.mjs', '/r/bad.mjs'),
      program('/r/good.mjs')
    );
    expect(results.map(({ findings }) => findings)).toEqual([
      ['/r/good.mjs:2 2322'],
      ['/r/good.mjs:2 2322'],
    ]);
    expect(results[0]?.failure?.file).toBe('/r/bad.mjs');
    expect(results[0]?.failure?.error.message).toBe(
      'it ended with exit code 9: fatal error: out of memory'
    );
    expect(results[1]?.failure).toBeUndefined();
  });

  it('reports a program it refuses, and checks the others', async () => {
    const results = await check(
      { files: FILES },
      { ...program('/r/good.mjs'), report: ['/r/elsewhere.mjs'] },
      program('/r/good.mjs')
    );
    expect(results.map(({ findings }) => findings)).toEqual([[], ['/r/good.mjs:2 2322']]);
    expect(results[0]?.failure?.file).toBe('/r/elsewhere.mjs');
    expect(results[0]?.failure?.error.message).toContain('/r/elsewhere.mjs');
  });

  it('answers a type that is built from itself without end with an error', async () => {
    const endless =
      '/** @template {unknown[]} T @typedef {T["length"] extends 100000 ? T : Grow<[...T, 1]>} Grow */\n' +
      '/** @type {Grow<[]>} */\nexport const x = 1;\n';
    const files = new Map([['/r/a.mjs', endless]]);
    expect(await check({ files }, program('/r/a.mjs'))).toEqual([
      { findings: ['/r/a.mjs:2 2589'], failure: undefined },
    ]);
  });

  it('refuses a program that is no compiler', async () => {
    const mute = await standIn('#!/bin/sh\nexit 3\n');
    for (const [binary, said] of [
      [join(dir(), 'nothing'), 'exit code 127'],
      [mute, 'exit code 3'],
    ] as const) {
      await expect(check({ files: FILES, binary }, program('/r/good.mjs'))).rejects.toMatchObject({
        code: 'typescript-failed',
        message: expect.stringContaining(said) as string,
      });
    }
    for (const said of ['Hello\\r\\n\\r\\n', 'Content-Length: 5\\r\\n\\r\\nhello']) {
      const chatty = await standIn(`#!/bin/sh\nprintf "${said}"\nexec cat > /dev/null\n`);
      await expect(
        check({ files: FILES, binary: chatty }, program('/r/good.mjs'))
      ).rejects.toMatchObject({
        code: 'typescript-failed',
        message: expect.stringContaining('it sent something that is no answer') as string,
      });
    }
  });
});

describe('the compiler process', () => {
  it('has ended when the pass has, however the pass ended', async () => {
    const setup = { files: FILES, binary: await recorded() };
    await check(setup, program('/r/good.mjs'));
    expect(isProcessAlive(await pid())).toBe(false);
    await expect(
      withCompiler(setup, async (compiler) => {
        await compiler.check([program('/r/good.mjs')], () => Promise.resolve([]));
        expect(isProcessAlive(await pid())).toBe(true);
        throw new Error('the pass failed');
      })
    ).rejects.toThrow('the pass failed');
    expect(isProcessAlive(await pid())).toBe(false);
  });

  it('ends on an interrupt, and no other is started in its place', async () => {
    const setup = { files: FILES, binary: await recorded() };
    const interrupted = withCompiler(setup, async (compiler) => {
      await compiler.check([program('/r/good.mjs')], () => Promise.resolve([]));
      await runShutdown('SIGTERM');
      expect(isProcessAlive(await pid())).toBe(false);
      return compiler.check([program('/r/good.mjs')], () => Promise.resolve([]));
    });
    await expect(interrupted).rejects.toMatchObject({ code: 'interrupted' });
  });
});
