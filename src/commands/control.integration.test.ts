// SPDX-License-Identifier: EUPL-1.2
/**
 * `control new` through the CLI: the diff of a mutation made on a file with
 * uncommitted work, which must hold the mutation alone, read as
 * `test --control` reads it, and never change the checkout.
 */
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { applyFileDiff } from '../diff/apply.js';
import { parseLoosePatch } from '../diff/loose.js';
import { ExitCode } from '../kernel/errors.js';
import { cliJson, runCli } from '../testing/cli.js';
import { makeEngineProject, makeProjectEngine } from '../testing/engine.js';
import { git } from '../testing/git.js';
import { TEST_ENGINE_FILES } from '../testing/harness.js';
import { createSourceFixture } from '../testing/source.js';
import { useTempDir } from '../testing/temp.js';

const dir = useTempDir();
const MANIFEST = 'browser/manifest.txt';

/** A source-mode project whose file has one committed edit and one that is not committed. */
async function dirtySource(): Promise<{
  root: string;
  options: { cwd: string; env: Record<string, string> };
  file: string;
}> {
  const value = await createSourceFixture(dir());
  const options = { cwd: value.root, env: await value.hostEnv() };
  expect((await runCli(['override', MANIFEST], options)).exitCode).toBe(0);
  await value.commit('override');
  // Work that is not committed: the diff of the control must not carry it.
  await value.write({ [`src/${MANIFEST}`]: 'first\nSECOND\nthird\nfourth\nfifth\n' });
  return { root: value.root, options, file: join(value.root, 'src', MANIFEST) };
}

const stamp = async (file: string): Promise<string> => {
  const info = await stat(file);
  return `${info.mtimeMs}:${info.size}:${await readFile(file, 'utf8')}`;
};

describe('control new', () => {
  it('writes the mutation alone for a file with uncommitted work, and leaves the file as it was', async () => {
    const { root, options, file } = await dirtySource();
    const before = await stamp(file);
    const out = join(dir(), 'neuter.diff');

    const result = await runCli(
      [
        'control',
        'new',
        `src/${MANIFEST}`,
        '--out',
        out,
        '--replace',
        'fourth',
        '--with',
        'FOURTH',
      ],
      options
    );
    expect(result.exitCode).toBe(ExitCode.SUCCESS);

    const diff = await readFile(out, 'utf8');
    expect(diff).toContain(`--- a/${MANIFEST}\n+++ b/${MANIFEST}\n`);
    expect(diff).toContain('-fourth\n+FOURTH\n');
    // The uncommitted edit is context, not part of the change.
    expect(diff).not.toMatch(/^[-+]SECOND$/m);
    expect(diff).not.toMatch(/^-second$/m);
    expect(await stamp(file)).toBe(before);

    // Applied at the checkout's source root it takes the mutation and nothing else.
    await git(root, ['apply', '--check', '--directory=src', out]);
    expect(await git(root, ['status', '--porcelain'])).toBe(' M src/browser/manifest.txt\n');

    const document = cliJson(
      await runCli(
        [
          'control',
          'new',
          MANIFEST,
          '--out',
          out,
          '--force',
          '--replace',
          'fourth',
          '--with',
          'x',
          '--json',
        ],
        options
      )
    );
    expect(document).toMatchObject({ path: MANIFEST, out, hunks: 1, added: 1, removed: 1 });
  });

  it('takes the neutered text from a file, and the same path as the engine names it', async () => {
    const { options, file } = await dirtySource();
    const neutered = join(dir(), 'neutered.txt');
    await writeFile(neutered, 'first\nSECOND\nthird\nfourth\n');
    const out = join(dir(), 'neuter.diff');
    const result = await runCli(
      ['control', 'new', MANIFEST, '--out', out, '--neutered', neutered],
      options
    );
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    const section = parseLoosePatch(await readFile(out)).files[0];
    if (section === undefined) throw new Error('the diff holds a section');
    expect(Buffer.from(applyFileDiff(section, await readFile(file)) ?? '')).toEqual(
      Buffer.from('first\nSECOND\nthird\nfourth\n')
    );
  });

  it('refuses a text that is absent, found twice or already what the file holds, and writes nothing', async () => {
    const { options, file } = await dirtySource();
    await writeFile(file, 'same\nsame\nonce\n');
    const before = await stamp(file);
    const out = join(dir(), 'neuter.diff');
    const refuse = async (...args: string[]): Promise<string> => {
      const result = await runCli(
        ['control', 'new', `src/${MANIFEST}`, '--out', out, ...args],
        options
      );
      expect(result.exitCode).toBe(ExitCode.GENERAL_ERROR);
      expect(await stamp(file)).toBe(before);
      await expect(readFile(out)).rejects.toMatchObject({ code: 'ENOENT' });
      return result.stderr;
    };
    expect(await refuse('--replace', 'missing', '--with', 'x')).toContain('does not occur');
    expect(await refuse('--replace', 'same', '--with', 'x')).toContain('occurs 2 times');
    expect(await refuse('--replace', 'once', '--with', 'once')).toContain('leaves');
    const same = join(dir(), 'same.txt');
    await writeFile(same, 'same\nsame\nonce\n');
    expect(await refuse('--neutered', same)).toContain('leaves');
  });

  it('refuses a mutation that leaves a script unparseable, and a diff that would replace a file without --force', async () => {
    const value = await createSourceFixture(dir());
    const options = { cwd: value.root, env: await value.hostEnv() };
    await value.write({ 'src/browser/base/a.js': 'const a = 1;\nexport { a };\n' });
    const out = join(dir(), 'neuter.diff');
    const broken = await runCli(
      [
        'control',
        'new',
        'src/browser/base/a.js',
        '--out',
        out,
        '--replace',
        'export { a };',
        '--with',
        'export {',
      ],
      options
    );
    expect(broken.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(broken.stderr).toContain('unparseable');

    const args = [
      'control',
      'new',
      'browser/base/a.js',
      '--out',
      out,
      '--replace',
      'a = 1',
      '--with',
      'a = 2',
    ];
    expect((await runCli(args, options)).exitCode).toBe(ExitCode.SUCCESS);
    const again = await runCli(args, options);
    expect(again.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(again.stderr).toContain('control-diff-exists');
    expect((await runCli([...args, '--force'], options)).exitCode).toBe(ExitCode.SUCCESS);
    // The file the control would change is never the place the diff goes.
    const onto = await runCli(
      [
        'control',
        'new',
        'src/browser/base/a.js',
        '--out',
        join(value.root, 'src/browser/base/a.js'),
        '--force',
        '--replace',
        'a = 1',
        '--with',
        'a = 2',
      ],
      options
    );
    expect(onto.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(await readFile(join(value.root, 'src/browser/base/a.js'), 'utf8')).toBe(
      'const a = 1;\nexport { a };\n'
    );
  });

  it('refuses a mutation without its replacement, and both ways of giving the text', async () => {
    const { options } = await dirtySource();
    const out = join(dir(), 'neuter.diff');
    for (const args of [
      ['--replace', 'fourth'],
      ['--with', 'x'],
      [],
      ['--replace', 'fourth', '--with', 'x', '--neutered', join(dir(), 'none.txt')],
    ]) {
      const result = await runCli(['control', 'new', MANIFEST, '--out', out, ...args], options);
      expect(result.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    }
  });

  it('removes the text with an empty replacement, and reads a patch-mode engine file', async () => {
    const project = await makeEngineProject(dir());
    await makeProjectEngine(project, {
      ...TEST_ENGINE_FILES,
      'browser/f.txt': 'one\ntwo\nthree\n',
    });
    const options = { cwd: project.root, env: { FIREFORGE_HOME: join(dir(), 'home') } };
    const out = join(dir(), 'neuter.diff');
    for (const path of ['browser/f.txt', 'engine/browser/f.txt']) {
      const result = await runCli(
        ['control', 'new', path, '--out', out, '--force', '--replace', 'two\n', '--with', ''],
        options
      );
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(await readFile(out, 'utf8')).toContain('--- a/browser/f.txt\n+++ b/browser/f.txt\n');
      expect(await readFile(out, 'utf8')).toContain('-two\n');
    }
    expect(await readFile(join(project.root, 'engine/browser/f.txt'), 'utf8')).toBe(
      'one\ntwo\nthree\n'
    );
  });

  it('names a component source by its place in the checkout, after judging what it deploys to', async () => {
    const chip = 'components/custom/moz-acme-chip/moz-acme-chip.css';
    const project = await makeEngineProject(dir(), {
      files: {
        'furnace.json': JSON.stringify({
          version: 1,
          componentPrefix: 'moz-',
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
          'import { MozLitElement } from "chrome://global/content/lit-utils.mjs";\nexport default class MozAcmeChip extends MozLitElement {}\ncustomElements.define("moz-acme-chip", MozAcmeChip);\n',
        [chip]: ':host { color: red; }\n.chip { gap: 0; }\n',
      },
    });
    await makeProjectEngine(project, TEST_ENGINE_FILES);
    const options = { cwd: project.root, env: { FIREFORGE_HOME: join(dir(), 'home') } };
    const out = join(dir(), 'neuter.diff');
    const result = await runCli(
      ['control', 'new', chip, '--out', out, '--replace', 'gap: 0', '--with', 'gap: 1px'],
      options
    );
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(await readFile(out, 'utf8')).toContain(`--- a/${chip}\n+++ b/${chip}\n`);
    expect(await readFile(join(project.root, chip), 'utf8')).toBe(
      ':host { color: red; }\n.chip { gap: 0; }\n'
    );
  });
});
