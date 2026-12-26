// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { fragmentEnd, fragmentInclude } from '../syntax/fragments.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import {
  controlDiffPaths,
  type ControlPreflight,
  type DiffPlaces,
  type DiffTarget,
  type EngineFiles,
  enginePathOf,
  mutated,
  type MutationRoot,
  preflightControl,
  readTargets,
} from './controlDiff.js';

const dir = useTempDir();

const PLACES: DiffPlaces = {
  engineDirs: ['/work/project/engine'],
  pool: '/home/.fireforge/workspaces',
  roots: [
    { directory: 'src', engine: '' },
    { directory: 'components/custom/moz-chip', engine: 'toolkit/content/widgets/moz-chip' },
  ],
};

const section = (path: string, from: string, to: string, prefixes = ['a/', 'b/']): string[] => [
  `--- ${prefixes[0] ?? ''}${path}`,
  `+++ ${prefixes[1] ?? ''}${path}`,
  '@@ -1 +1 @@',
  `-${from}`,
  `+${to}`,
];

const bytes = (lines: readonly string[]): Buffer => Buffer.from(`${lines.join('\n')}\n`);

/** The targets of a diff of these bytes. */
async function targetsOf(diff: Buffer): Promise<DiffTarget[]> {
  await writeTree(dir(), { 'c.diff': diff });
  return (await readTargets(join(dir(), 'c.diff'), PLACES)).targets;
}

describe('enginePathOf', () => {
  it('reads an engine-relative path, one under engine/, and one as the checkout holds it', () => {
    expect(enginePathOf('browser/base/a.js', PLACES)).toBe('browser/base/a.js');
    expect(enginePathOf('engine/browser/base/a.js', PLACES)).toBe('browser/base/a.js');
    expect(enginePathOf('src/browser/base/a.js', PLACES)).toBe('browser/base/a.js');
    expect(enginePathOf('./src/browser/base/a.js', PLACES)).toBe('browser/base/a.js');
    expect(enginePathOf('components/custom/moz-chip/moz-chip.css', PLACES)).toBe(
      'toolkit/content/widgets/moz-chip/moz-chip.css'
    );
  });

  it('reads an absolute path into an engine, with or without its leading slash', () => {
    expect(enginePathOf('work/project/engine/browser/a.js', PLACES)).toBe('browser/a.js');
    expect(enginePathOf('/work/project/engine/browser/a.js', PLACES)).toBe('browser/a.js');
    expect(enginePathOf('home/.fireforge/workspaces/w2/engine/browser/a.js', PLACES)).toBe(
      'browser/a.js'
    );
  });
});

describe('readTargets', () => {
  it('groups the sections of one file and applies them one after another', async () => {
    const diff = bytes([
      ...section('src/f.txt', 'one', 'ONE'),
      '--- a/src/f.txt',
      '+++ b/src/f.txt',
      '@@ -3 +3 @@',
      '-three',
      '+THREE',
      ...section('browser/g.txt', 'x', 'y'),
    ]);
    const targets = await targetsOf(diff);
    expect(targets.map((target) => [target.path, target.sections.length])).toEqual([
      ['f.txt', 2],
      ['browser/g.txt', 1],
    ]);
    const [first] = targets;
    expect(
      first === undefined ? undefined : mutated(first, Buffer.from('one\ntwo\nthree\n'))
    ).toEqual(Buffer.from('ONE\ntwo\nTHREE\n'));
  });

  it('reads a reverse diff and a diff without a git header', () => {
    const reverse = bytes([
      'diff --git b/src/f.txt a/src/f.txt',
      ...section('src/f.txt', 'one', 'ONE', ['b/', 'a/']),
    ]);
    expect(controlDiffPaths(reverse, PLACES)).toEqual(['f.txt']);
    expect(controlDiffPaths(bytes(section('browser/f.txt', 'a', 'b', ['', ''])), PLACES)).toEqual([
      'browser/f.txt',
    ]);
  });

  it('says what it read from a diff that names no file', async () => {
    await expect(targetsOf(Buffer.from('just words\n'))).rejects.toThrow(
      /names no file to change: it holds no "--- <path>" line/
    );
    const headerOnly = Buffer.from('diff --git a/x.txt b/x.txt\nindex 1..2 100644\n');
    await expect(targetsOf(headerOnly)).rejects.toThrow(/holds no hunk/);
    expect(controlDiffPaths(Buffer.from('just words\n'), PLACES)).toBeUndefined();
  });

  it('refuses a hunk whose header counts fewer lines than it changes', async () => {
    const hunk = [' one', '-two', '+TWO', ' three', ' four', '-five', '+FIVE'];
    const diff = (counts: string, ...after: string[]): Buffer =>
      bytes(['--- a/f.txt', '+++ b/f.txt', `@@ -1,${counts} +1,${counts} @@`, ...hunk, ...after]);
    const refused = (line: string): RegExp =>
      new RegExp(
        `the section for f\\.txt holds a changed line that belongs to no hunk: "${line}"\\. .* the counts in the one above it are too small`
      );
    await expect(targetsOf(diff('3'))).rejects.toThrow(refused('-five'));
    // An empty line is context whose space an editor stripped.
    await expect(targetsOf(diff('5', '', '-seven'))).rejects.toThrow(refused('-seven'));
    const text = Buffer.from('one\ntwo\nthree\nfour\nfive\n');
    // What may follow a complete hunk: surplus context, a signature, mail text, the next section.
    for (const after of [
      [' surplus'],
      ['-- ', '2.40.0'],
      ['---', ' f.txt | 4 ++--'],
      ['', 'commit 1f2e', '- a list'],
      section('browser/g.txt', 'g', 'G'),
      ['diff --git a/browser/g.txt b/browser/g.txt', ...section('browser/g.txt', 'g', 'G')],
    ]) {
      const [target] = await targetsOf(diff('5', ...after));
      expect(target === undefined ? undefined : mutated(target, text)).toEqual(
        Buffer.from('one\nTWO\nthree\nfour\nFIVE\n')
      );
    }
  });

  it.each([
    { what: 'cut short', header: '@@ -5 +5 @' },
    { what: 'without its numbers', header: '@@ five @@' },
    { what: 'of a merge', header: '@@@ -5 -5 +5 @@@' },
  ])('refuses a hunk header $what instead of leaving its hunk out', async ({ header }) => {
    const hunk = [header, '-five', '+FIVE'];
    const refused = `holds a line that starts like a hunk header and heads no hunk of a file: "${header}"`;
    const f = section('f.txt', 'one', 'ONE');
    await expect(targetsOf(bytes([...f, ...hunk]))).rejects.toThrow(refused);
    await expect(targetsOf(bytes([...f, 'some text', ...hunk]))).rejects.toThrow(refused);
    await expect(targetsOf(bytes(['diff --git a/f.txt b/f.txt', ...hunk]))).rejects.toThrow(
      refused
    );
    expect(controlDiffPaths(bytes([...f, ...hunk]), PLACES)).toBeUndefined();
  });

  it('refuses a change that belongs to no hunk or to no file', async () => {
    const f = section('f.txt', 'one', 'ONE');
    const refused = /holds a changed line that belongs to no hunk: "-five"/;
    const headless = ['@ -5 +5 @@', '-five', '+FIVE'];
    await expect(targetsOf(bytes([...f, ...headless]))).rejects.toThrow(refused);
    // The same above the first hunk that has a header, with and without "---" and "+++" lines.
    const [old = '', next = '', ...one] = f;
    for (const header of [
      [old, next],
      ['diff --git a/f.txt b/f.txt', 'index 1..2 100644'],
    ]) {
      await expect(targetsOf(bytes([...header, ...headless, ...one]))).rejects.toThrow(refused);
    }
    // The same after a section git wrote no "---" and "+++" lines for.
    const [, , ...hunk] = f;
    const bare = ['diff --git a/f.txt b/f.txt', ...hunk];
    expect((await targetsOf(bytes(bare))).map((target) => target.path)).toEqual(['f.txt']);
    await expect(targetsOf(bytes([...bare, '-five', '+FIVE']))).rejects.toThrow(refused);
    const nameless = ['-- a/g.txt', '+++ b/g.txt', '@@ -1 +1 @@', '-g', '+G'];
    await expect(targetsOf(bytes([...nameless, ...f]))).rejects.toThrow(
      /heads no hunk of a file: "@@ -1 \+1 @@"/
    );
  });

  it('refuses a rename and a binary change', async () => {
    const renamed = bytes(['diff --git a/a.txt b/b.txt', 'rename from a.txt', 'rename to b.txt']);
    await expect(targetsOf(renamed)).rejects.toThrow(/rename, copy or binary/);
  });

  it('names the path as written when the hunks do not fit', async () => {
    const [target] = await targetsOf(bytes(section('src/f.txt', 'one', 'ONE')));
    expect(() =>
      target === undefined ? undefined : mutated(target, Buffer.from('else\n'))
    ).toThrow(/does not apply to f\.txt \(written as src\/f\.txt\)/);
  });
});

describe('preflightControl', () => {
  const engineOf = (files: Readonly<Record<string, string>>): EngineFiles => ({
    read: (path) =>
      Promise.resolve(files[path] === undefined ? undefined : Buffer.from(files[path])),
  });

  async function project(diff: readonly string[]): Promise<{ root: string; host: never }> {
    const root = join(dir(), 'project');
    await writeTree(root, { 'controls/c.diff': `${diff.join('\n')}\n` });
    return { root, host: { workspaces: join(dir(), 'pool') } as never };
  }

  const request = (
    engine: EngineFiles,
    tests = ['browser/test/browser_a.js']
  ): ControlPreflight => ({
    diff: 'controls/c.diff',
    expect: ['the guard holds'],
    tests,
    roots: PLACES.roots,
    engine,
  });

  it('passes a diff that fits the file the checkout holds, and names its targets', async () => {
    const at = await project(section('src/browser/f.txt', 'one', 'ONE'));
    const engine = engineOf({ 'browser/f.txt': 'one\n', 'browser/test/browser_a.js': '' });
    expect(await preflightControl(at, request(engine))).toEqual(['browser/f.txt']);
  });

  it('refuses a label that is both expected and allowed, before anything else is read', async () => {
    const at = await project(section('src/browser/f.txt', 'one', 'ONE'));
    const engine = engineOf({ 'browser/f.txt': 'one\n', 'browser/test/browser_a.js': '' });
    await expect(
      preflightControl(at, { ...request(engine), allow: ['a later red', 'the guard holds'] })
    ).rejects.toThrow(/either expected or allowed, not both: "the guard holds"/);
    expect(await preflightControl(at, { ...request(engine), allow: ['a later red'] })).toEqual([
      'browser/f.txt',
    ]);
  });

  it('refuses a diff whose hunks do not fit, or whose file the engine lacks', async () => {
    const at = await project(section('src/browser/f.txt', 'one', 'ONE'));
    await expect(
      preflightControl(at, request(engineOf({ 'browser/f.txt': 'other\n' })))
    ).rejects.toMatchObject({ code: 'negative-control' });
    await expect(preflightControl(at, request(engineOf({})))).rejects.toThrow(
      /changes browser\/f\.txt, written as src\/browser\/f\.txt, which the engine of this checkout does not hold/
    );
  });

  it('refuses a mutation that leaves a JavaScript file unparseable, and judges no file that did not parse before', async () => {
    const script = 'function layout() {\n  const box = 1;\n  return box;\n}\n';
    const redeclared = [
      '--- a/src/browser/chip.js',
      '+++ b/src/browser/chip.js',
      '@@ -2,2 +2,3 @@',
      '   const box = 1;',
      '+  const box = 2;',
      '   return box;',
    ];
    const at = await project(redeclared);
    await expect(
      preflightControl(at, request(engineOf({ 'browser/chip.js': script })))
    ).rejects.toMatchObject({
      code: 'negative-control',
      message:
        "The control leaves browser/chip.js unparseable at line 3 of the file with the diff applied: Identifier 'box' has already been declared.",
    });
    // The same text in a file FireForge's parser does not read, and in one that is no script.
    const TEST = { 'browser/test/browser_a.js': '' };
    const broken = `${script}}\n`;
    for (const files of [{ 'browser/chip.js': broken }, { 'browser/chip.txt': script }]) {
      const [path = ''] = Object.keys(files);
      const other = await project(redeclared.map((line) => line.replace('browser/chip.js', path)));
      expect(await preflightControl(other, request(engineOf({ ...files, ...TEST })))).toEqual([
        path,
      ]);
    }
    // A change that parses, in a module, passes.
    const fine = await project(
      section('src/browser/m.sys.mjs', 'export const a = 1;', 'export const a = 2;')
    );
    const module = engineOf({ 'browser/m.sys.mjs': 'export const a = 1;\n', ...TEST });
    expect(await preflightControl(fine, request(module))).toEqual(['browser/m.sys.mjs']);
  });

  it('refuses a test file the engine lacks, and leaves directories and globs to the workspace', async () => {
    const at = await project(section('browser/f.txt', 'one', 'ONE'));
    const engine = engineOf({ 'browser/f.txt': 'one\n' });
    await expect(preflightControl(at, request(engine))).rejects.toMatchObject({
      code: 'test-path-missing',
    });
    expect(
      await preflightControl(at, request(engine, ['browser/test', 'browser/test/browser_*.js']))
    ).toEqual(['browser/f.txt']);
  });

  it('refuses a label that lists functions of the test file, and leaves a message with a separator alone', async () => {
    const at = await project(section('browser/f.txt', 'one', 'ONE'));
    const test = [
      'add_task(async function test_opens() {});',
      'add_task(function test_closes() {});',
      'async function test_keeps_focus() {}',
    ].join('\n');
    const engine = engineOf({ 'browser/f.txt': 'one\n', 'browser/test/browser_a.js': test });
    const listed = 'test_opens; test_closes;test_keeps_focus';
    await expect(
      preflightControl(at, { ...request(engine), expect: [listed] })
    ).rejects.toMatchObject({
      code: 'negative-control',
      message: `The label "${listed}" lists 3 test functions (test_opens, test_closes, test_keeps_focus) and is read as one label, which no red matches.`,
      hint: expect.stringContaining('one entry per name') as string,
    });
    await expect(
      preflightControl(at, { ...request(engine), allow: ['test_opens, test_closes'] })
    ).rejects.toThrow(/lists 2 test functions/);
    const messages = ['the panel opens; focus stays, as before', 'test_opens, then closes'];
    const passes = { ...request(engine), expect: ['test_opens', ...messages] };
    expect(await preflightControl(at, passes)).toEqual(['browser/f.txt']);
    // A test that is not read as one file here decides nothing.
    const unread = { ...request(engine, ['browser/test']), expect: [listed] };
    expect(await preflightControl(at, unread)).toEqual(['browser/f.txt']);
  });

  it('does not judge a file a component deployment writes or edits', async () => {
    const at = await project([
      ...section('components/custom/moz-chip/moz-chip.css', 'a', 'b'),
      ...section('toolkit/content/jar.mn', 'a', 'b'),
    ]);
    expect(await preflightControl(at, request(engineOf({}), ['browser/test']))).toEqual([
      'toolkit/content/widgets/moz-chip/moz-chip.css',
      'toolkit/content/jar.mn',
    ]);
  });

  it('settles a section whose sides share a prefix by the file the engine holds', async () => {
    const at = await project(section('file.js', 'one', 'ONE', ['a/', 'a/']));
    const tests = ['browser/test'];
    // `git diff -R --relative` wrote it for file.js.
    expect(await preflightControl(at, request(engineOf({ 'file.js': 'one\n' }), tests))).toEqual([
      'file.js',
    ]);
    // A tool that writes no prefixes wrote it for a file under a directory `a`.
    expect(await preflightControl(at, request(engineOf({ 'a/file.js': 'one\n' }), tests))).toEqual([
      'a/file.js',
    ]);
    await expect(
      preflightControl(at, request(engineOf({ 'file.js': 'one\n', 'a/file.js': 'one\n' }), tests))
    ).rejects.toThrow(
      /names file\.js \(with git's prefix dropped\) or a\/file\.js, and the engine holds both/
    );
    await expect(preflightControl(at, request(engineOf({}), tests))).rejects.toThrow(
      /the engine holds neither/
    );
    // Whoever cannot ask takes git's reading, and says both paths when asked what the diff touches.
    expect(
      await preflightControl(at, { ...request(engineOf({}), tests), engine: undefined })
    ).toEqual(['file.js']);
    expect(controlDiffPaths(bytes(section('file.js', 'one', 'ONE', ['a/', 'a/'])), PLACES)).toEqual(
      ['file.js', 'a/file.js']
    );
  });

  it('judges only the diff itself when no engine can be read', async () => {
    const at = await project(section('browser/f.txt', 'one', 'ONE'));
    const blind = { ...request(engineOf({})), engine: undefined };
    expect(await preflightControl(at, blind)).toEqual(['browser/f.txt']);
    await expect(preflightControl(at, { ...blind, expect: [] })).rejects.toMatchObject({
      code: 'negative-control',
    });
    await expect(preflightControl(at, { ...blind, diff: 'controls/none.diff' })).rejects.toThrow(
      /Cannot read the control diff/
    );
  });
});

describe('a control diff written against component sources', () => {
  const CHIP = 'components/custom/moz-acme-chip/moz-acme-chip.css';
  const ROW = 'components/custom/moz-acme-row/moz-acme-row.css';
  const CHIP_ENGINE = 'toolkit/content/widgets/moz-acme-chip/moz-acme-chip.css';
  const ROW_ENGINE = 'toolkit/content/widgets/moz-acme-row/moz-acme-row.css';
  const FILES = {
    'components/custom/moz-acme-chip/moz-acme-chip.mjs': 'export {};\n',
    [CHIP]: ':host { color: red; }\n/* @fireforge-include base.css */\n.chip { gap: 0; }\n',
    'components/custom/moz-acme-chip/notes.txt': 'a note\n',
    'components/custom/moz-acme-row/moz-acme-row.mjs': 'export {};\n',
    [ROW]: '/* @fireforge-include base.css */\n.row { gap: 0; }\n',
    'components/shared/base.css': ':host { display: block; }\n',
    'components/shared/extra.css': '.extra { gap: 0; }\n',
  };

  /** A stylesheet as deployed: each include directive followed by the fragment and its end line. */
  const expanded = (css: string, fragments: Readonly<Record<string, string | undefined>>): string =>
    css
      .split('\n')
      .flatMap((line) => {
        const name = fragmentInclude(line);
        if (name === undefined) return [line];
        const text = fragments[`components/shared/${name}`];
        if (text === undefined) throw new Error(`CSS fragment "${name}" does not exist.`);
        return [line, text.replace(/\n$/, ''), fragmentEnd(name)];
      })
      .join('\n');

  const read =
    (directory: string) =>
    (file: string): Promise<Uint8Array | undefined> => {
      const text = (FILES as Record<string, string | undefined>)[`${directory}/${file}`];
      return Promise.resolve(text === undefined ? undefined : Buffer.from(text));
    };

  /** A widget's directory: stylesheets deploy expanded, modules as they are, nothing else. */
  const widget = (tag: string): MutationRoot => {
    const directory = `components/custom/${tag}`;
    const engine = `toolkit/content/widgets/${tag}`;
    return {
      directory,
      engine,
      component: {
        read: read(directory),
        unused: 'deployment does not copy into the engine',
        deploy: (file, source) =>
          Promise.resolve(
            file.endsWith('.css')
              ? [
                  {
                    path: `${engine}/${file}`,
                    content: Buffer.from(expanded(Buffer.from(source).toString(), FILES)),
                  },
                ]
              : file.endsWith('.mjs')
                ? [{ path: `${engine}/${file}`, content: source }]
                : []
          ),
      },
    };
  };

  /** The shared fragments: a fragment reaches the stylesheets that include it. */
  const SHARED: MutationRoot = {
    directory: 'components/shared',
    engine: 'components/shared',
    component: {
      isSharedFragments: true,
      read: read('components/shared'),
      unused: 'no component stylesheet includes',
      deploy: (file, source, fragmentOverrides) => {
        const overridden: Record<string, string> = { ...FILES };
        for (const [name, text] of fragmentOverrides ?? []) {
          overridden[`components/shared/${name}`] = text;
        }
        overridden[`components/shared/${file}`] = Buffer.from(source).toString();
        return Promise.resolve(
          [
            [CHIP, CHIP_ENGINE],
            [ROW, ROW_ENGINE],
          ]
            .filter(([from = '']) =>
              (FILES as Record<string, string>)[from]?.includes(`include ${file} `)
            )
            .map(([from = '', path = '']) => ({
              path,
              content: Buffer.from(
                expanded((FILES as Record<string, string>)[from] ?? '', overridden)
              ),
            }))
        );
      },
    },
  };

  /** A project with two widgets that share a fragment, the roots a control gets for it, and a diff. */
  async function setup(diff: readonly string[]): Promise<{
    root: string;
    places: DiffPlaces;
    project: { root: string; host: never };
  }> {
    const root = join(dir(), 'project');
    await writeTree(root, { 'controls/c.diff': `${diff.join('\n')}\n` });
    return {
      root,
      places: {
        engineDirs: [join(root, 'engine')],
        roots: [widget('moz-acme-chip'), widget('moz-acme-row'), SHARED],
      },
      project: { root, host: { workspaces: join(dir(), 'pool') } as never },
    };
  }

  const contents = async (
    root: string,
    places: DiffPlaces
  ): Promise<Record<string, string | undefined>> => {
    const { targets } = await readTargets(join(root, 'controls/c.diff'), places);
    return Object.fromEntries(
      targets.map((target) => [target.path, mutated(target, undefined)?.toString('utf8')])
    );
  };

  it('refuses a mutation that leaves a component script unparseable', async () => {
    const script = 'components/custom/moz-acme-chip/moz-acme-chip.mjs';
    const broken = await setup(section(script, 'export {};', 'const a = 1; const a = 2;'));
    await expect(contents(broken.root, broken.places)).rejects.toMatchObject({
      code: 'negative-control',
      message: expect.stringContaining(`leaves ${script} unparseable`) as string,
    });
    const valid = await setup(section(script, 'export {};', 'export const a = 1;'));
    expect(await contents(valid.root, valid.places)).toEqual({
      'toolkit/content/widgets/moz-acme-chip/moz-acme-chip.mjs': 'export const a = 1;\n',
    });
  });

  it('drops an include directive: the engine file loses the rules of the fragment', async () => {
    const { root, places } = await setup([
      `--- a/${CHIP}`,
      `+++ b/${CHIP}`,
      '@@ -1,3 +1,2 @@',
      ' :host { color: red; }',
      '-/* @fireforge-include base.css */',
      ' .chip { gap: 0; }',
    ]);
    expect(await contents(root, places)).toEqual({
      [CHIP_ENGINE]: ':host { color: red; }\n.chip { gap: 0; }\n',
    });
  });

  it('adds an include directive: the engine file gets the fragment inlined and fenced', async () => {
    const { root, places } = await setup([
      `--- a/${CHIP}`,
      `+++ b/${CHIP}`,
      '@@ -3 +3,2 @@',
      ' .chip { gap: 0; }',
      '+/* @fireforge-include extra.css */',
    ]);
    expect(await contents(root, places)).toEqual({
      [CHIP_ENGINE]: [
        ':host { color: red; }',
        '/* @fireforge-include base.css */',
        ':host { display: block; }',
        '/* @fireforge-end-include base.css */',
        '.chip { gap: 0; }',
        '/* @fireforge-include extra.css */',
        '.extra { gap: 0; }',
        '/* @fireforge-end-include extra.css */',
        '',
      ].join('\n'),
    });
  });

  it('refuses an include of a fragment that does not exist', async () => {
    const { root, places } = await setup([
      `--- a/${CHIP}`,
      `+++ b/${CHIP}`,
      '@@ -3 +3,2 @@',
      ' .chip { gap: 0; }',
      '+/* @fireforge-include gone.css */',
    ]);
    await expect(contents(root, places)).rejects.toThrow(
      /moz-acme-chip\.css as the control leaves it cannot be deployed: CSS fragment "gone\.css" does not exist\./
    );
  });

  it('carries a hunk on a shared fragment into every stylesheet that includes it', async () => {
    const { root, places } = await setup(
      section('components/shared/base.css', ':host { display: block; }', ':host { display: none; }')
    );
    const reached = await contents(root, places);
    expect(Object.keys(reached).sort()).toEqual([CHIP_ENGINE, ROW_ENGINE]);
    expect(reached[ROW_ENGINE]).toBe(
      [
        '/* @fireforge-include base.css */',
        ':host { display: none; }',
        '/* @fireforge-end-include base.css */',
        '.row { gap: 0; }',
        '',
      ].join('\n')
    );
    expect(reached[CHIP_ENGINE]).toContain(':host { display: none; }');
    expect(reached[CHIP_ENGINE]).not.toContain('display: block');
  });

  it('refuses a fragment nothing includes, a file deployment does not copy, and a missing source', async () => {
    const unused = await setup(
      section('components/shared/extra.css', '.extra { gap: 0; }', '.extra { gap: 9px; }')
    );
    await expect(contents(unused.root, unused.places)).rejects.toThrow(
      /changes components\/shared\/extra\.css, which no component stylesheet includes, so it changes no engine file/
    );
    const note = await setup(
      section('components/custom/moz-acme-chip/notes.txt', 'a note', 'another')
    );
    await expect(contents(note.root, note.places)).rejects.toThrow(
      /notes\.txt, which deployment does not copy into the engine, so it changes no engine file/
    );
    const gone = await setup(section('components/shared/gone.css', 'a', 'b'));
    await expect(contents(gone.root, gone.places)).rejects.toThrow(
      /changes components\/shared\/gone\.css, which the checkout does not hold/
    );
  });

  it('still reads a diff written against the deployed copy, with the fragment inlined', async () => {
    const { root, places } = await setup([
      `--- a/${CHIP}`,
      `+++ b/${CHIP}`,
      '@@ -2,4 +2,4 @@',
      ' /* @fireforge-include base.css */',
      '-:host { display: block; }',
      '+:host { display: none; }',
      ' /* @fireforge-end-include base.css */',
      ' .chip { gap: 0; }',
    ]);
    expect(await contents(root, places)).toEqual({
      [CHIP_ENGINE]: [
        ':host { color: red; }',
        '/* @fireforge-include base.css */',
        ':host { display: none; }',
        '/* @fireforge-end-include base.css */',
        '.chip { gap: 0; }',
        '',
      ].join('\n'),
    });
  });

  it('says both readings when the hunks fit neither the source nor the deployed copy', async () => {
    const { root, places } = await setup(section(CHIP, '.nothing { gap: 0; }', '.x { gap: 1px; }'));
    await expect(contents(root, places)).rejects.toThrow(
      /does not apply to components\/custom\/moz-acme-chip\/moz-acme-chip\.css: its hunks fit neither the component source \(.+\) nor the file as deployed, toolkit\/content\/widgets\/moz-acme-chip\/moz-acme-chip\.css \(.+\)/
    );
    const fragment = await setup(section('components/shared/base.css', '.nothing {}', '.x {}'));
    await expect(contents(fragment.root, fragment.places)).rejects.toThrow(
      /The control does not apply to components\/shared\/base\.css: /
    );
  });

  it('refuses one engine file changed through two paths', async () => {
    const { root, places } = await setup([
      ...section(
        'components/shared/base.css',
        ':host { display: block; }',
        ':host { display: none; }'
      ),
      ...section(ROW, '/* @fireforge-include base.css */', '/* gone */'),
    ]);
    await expect(contents(root, places)).rejects.toThrow(
      /changes toolkit\/content\/widgets\/moz-acme-row\/moz-acme-row\.css twice, through components\/custom\/moz-acme-row\/moz-acme-row\.css and through components\/shared\/base\.css|twice, through components\/shared\/base\.css and through components\/custom\/moz-acme-row\/moz-acme-row\.css/
    );
  });

  it('composes two mutated shared fragments included by one stylesheet into a single target', async () => {
    const BOTH = 'components/custom/moz-acme-both/moz-acme-both.css';
    const BOTH_ENGINE = 'toolkit/content/widgets/moz-acme-both/moz-acme-both.css';
    const bothFiles: Record<string, string> = {
      ...FILES,
      [BOTH]: '/* @fireforge-include base.css */\n/* @fireforge-include extra.css */\n.both {}\n',
    };
    const sharedBoth: MutationRoot = {
      directory: 'components/shared',
      engine: 'components/shared',
      component: {
        isSharedFragments: true,
        read: (file) => {
          const text = bothFiles[`components/shared/${file}`];
          return Promise.resolve(text === undefined ? undefined : Buffer.from(text));
        },
        unused: 'no component stylesheet includes',
        deploy: (file, source, fragmentOverrides) => {
          const overridden: Record<string, string> = { ...bothFiles };
          for (const [name, text] of fragmentOverrides ?? []) {
            overridden[`components/shared/${name}`] = text;
          }
          overridden[`components/shared/${file}`] = Buffer.from(source).toString();
          return Promise.resolve(
            [
              [CHIP, CHIP_ENGINE],
              [BOTH, BOTH_ENGINE],
            ]
              .filter(([from = '']) => bothFiles[from]?.includes(`include ${file} `))
              .map(([from = '', path = '']) => ({
                path,
                content: Buffer.from(expanded(bothFiles[from] ?? '', overridden)),
              }))
          );
        },
      },
    };
    const { root } = await setup([
      ...section(
        'components/shared/base.css',
        ':host { display: block; }',
        ':host { display: none; }'
      ),
      ...section('components/shared/extra.css', '.extra { gap: 0; }', '.extra { gap: 9px; }'),
    ]);
    const reached = await contents(root, {
      engineDirs: [join(root, 'engine')],
      roots: [sharedBoth],
    });
    expect(Object.keys(reached).sort()).toEqual([BOTH_ENGINE, CHIP_ENGINE]);
    expect(reached[BOTH_ENGINE]).toBe(
      [
        '/* @fireforge-include base.css */',
        ':host { display: none; }',
        '/* @fireforge-end-include base.css */',
        '/* @fireforge-include extra.css */',
        '.extra { gap: 9px; }',
        '/* @fireforge-end-include extra.css */',
        '.both {}',
        '',
      ].join('\n')
    );
    expect(reached[CHIP_ENGINE]).toContain(':host { display: none; }');
  });

  it('applies multiple sections spelling the same shared fragment differently in sequence', async () => {
    const multiFiles: Record<string, string> = {
      ...FILES,
      'components/shared/base.css': ':host { display: block; }\n.base { gap: 1px; }\n',
    };
    const sharedMulti: MutationRoot = {
      directory: 'components/shared',
      engine: 'components/shared',
      component: {
        isSharedFragments: true,
        read: (file) => {
          const text = multiFiles[`components/shared/${file}`];
          return Promise.resolve(text === undefined ? undefined : Buffer.from(text));
        },
        unused: 'no component stylesheet includes',
        deploy: (file, source, fragmentOverrides) => {
          const overridden: Record<string, string> = { ...multiFiles };
          for (const [name, text] of fragmentOverrides ?? []) {
            overridden[`components/shared/${name}`] = text;
          }
          overridden[`components/shared/${file}`] = Buffer.from(source).toString();
          return Promise.resolve([
            { path: ROW_ENGINE, content: Buffer.from(expanded(multiFiles[ROW] ?? '', overridden)) },
          ]);
        },
      },
    };
    const { root } = await setup([
      '--- a/components/shared/base.css',
      '+++ b/components/shared/base.css',
      '@@ -1,2 +1,2 @@',
      '-:host { display: block; }',
      '+:host { display: none; }',
      ' .base { gap: 1px; }',
      '--- ./components/shared/base.css',
      '+++ ./components/shared/base.css',
      '@@ -1,2 +1,2 @@',
      ' :host { display: none; }',
      '-.base { gap: 1px; }',
      '+.base { gap: 9px; }',
    ]);
    const reached = await contents(root, {
      engineDirs: [join(root, 'engine')],
      roots: [sharedMulti],
    });
    expect(reached[ROW_ENGINE]).toContain(':host { display: none; }');
    expect(reached[ROW_ENGINE]).toContain('.base { gap: 9px; }');
  });

  it('is judged before the wait, from the sources alone', async () => {
    const good = await setup([
      `--- a/${CHIP}`,
      `+++ b/${CHIP}`,
      '@@ -1,3 +1,2 @@',
      ' :host { color: red; }',
      '-/* @fireforge-include base.css */',
      ' .chip { gap: 0; }',
    ]);
    const request = (roots: DiffPlaces['roots']): ControlPreflight => ({
      diff: 'controls/c.diff',
      expect: ['the guard holds'],
      tests: [],
      roots,
      // A checkout's engine holds no deployed component file.
      engine: { read: () => Promise.resolve(undefined) },
    });
    expect(await preflightControl(good.project, request(good.places.roots))).toEqual([CHIP_ENGINE]);
    const fragment = await setup(
      section('components/shared/base.css', ':host { display: block; }', ':host { display: none; }')
    );
    expect(
      (await preflightControl(fragment.project, request(fragment.places.roots))).sort()
    ).toEqual([CHIP_ENGINE, ROW_ENGINE]);
    const bad = await setup(section(CHIP, '.nothing { gap: 0; }', '.x { gap: 1px; }'));
    await expect(preflightControl(bad.project, request(bad.places.roots))).rejects.toMatchObject({
      code: 'negative-control',
    });
    const unused = await setup(
      section('components/shared/extra.css', '.extra { gap: 0; }', '.extra { gap: 9px; }')
    );
    await expect(preflightControl(unused.project, request(unused.places.roots))).rejects.toThrow(
      /no component stylesheet includes/
    );
  });

  it('names a source path as the engine file it deploys to, for a reader that only asks what a diff touches', async () => {
    const { places } = await setup([]);
    expect(
      controlDiffPaths(
        bytes([...section(CHIP, 'a', 'b'), ...section('components/shared/base.css', 'a', 'b')]),
        places
      )
    ).toEqual([CHIP_ENGINE, 'components/shared/base.css']);
  });
});
