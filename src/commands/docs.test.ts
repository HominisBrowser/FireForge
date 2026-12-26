// SPDX-License-Identifier: EUPL-1.2
/**
 * The documentation against what the code declares: the commands with
 * `--json` and a verdict line, the exit codes, the keys and defaults of
 * `fireforge.json`, the lint rules and the component checks. The rule IDs
 * in the skills exist, and every link between the pages leads somewhere.
 */
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Command } from '../cli/command.js';
import { configSchema } from '../config/schema/index.js';
import { LINT_RULE_IDS } from '../config/schema/lint.js';
import { ExitCode } from '../kernel/errors.js';
import type { Schema } from '../kernel/schema.js';
import { RULES } from '../lint/run.js';
import { REPO_ROOT } from '../testing/script.js';
import { commands } from './index.js';

const text = (path: string): Promise<string> => readFile(join(REPO_ROOT, path), 'utf8');
const doc = (name: string): Promise<string> => text(`docs/${name}`);

/** Every runnable command with its full name, in help order. */
function runnable(list: readonly Command[], prefix = 'fireforge'): [string, Command][] {
  return list.flatMap((command): [string, Command][] => {
    const name = `${prefix} ${command.name}`;
    return [
      ...(command.run === undefined ? [] : [[name, command] as [string, Command]]),
      ...runnable(command.subcommands, name),
    ];
  });
}

/** The list between a section's markers, as the documentation writes it. */
function listed(text: string, section: string): string[] {
  const block = new RegExp(`<!-- ${section} -->\\n([\\s\\S]*?)\\n<!-- /${section} -->`).exec(text);
  return (block?.[1] ?? '').split('\n').filter((line) => line.trim() !== '');
}

const declared = (pick: (command: Command) => boolean): string[] =>
  runnable(commands)
    .filter(([, command]) => pick(command))
    .map(([name]) => `- \`${name}\``);

describe('docs/machine-output.md', () => {
  it('lists exactly the commands that declare --json', async () => {
    expect(listed(await doc('machine-output.md'), 'json-commands')).toEqual(
      declared((command) => command.json)
    );
  });

  it('lists exactly the commands that end with a verdict line', async () => {
    expect(listed(await doc('machine-output.md'), 'verdict-commands')).toEqual(
      declared((command) => command.verdict)
    );
  });
});

describe('docs/exit-codes.md', () => {
  it('tables exactly the exit codes of kernel/errors.ts', async () => {
    const rows = [...(await doc('exit-codes.md')).matchAll(/^\| +(\d+) \| `([A-Z_]+)` +\|/gm)];
    expect(Object.fromEntries(rows.map((row) => [row[2], Number(row[1])]))).toEqual(ExitCode);
  });
});

/** The cells of every table row of a page whose first cell is a code span. */
function rows(page: string): string[][] {
  return page
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .map((line) =>
      line
        .split(/(?<!\\)\|/)
        .slice(1, -1)
        .map((cell) => cell.trim())
    );
}

/** The content of a cell that is one code span; any other cell as it is. */
const span = (cell = ''): string => /^`([^`]+)`$/.exec(cell)?.[1] ?? cell;

/** A page without its fenced code. */
const prose = (page: string): string =>
  page.replace(/^( *)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\2 *$/gm, '');

/** The files under a directory of the repository with this ending, repository-relative. */
async function files(directory: string, ending: string): Promise<string[]> {
  return (await readdir(join(REPO_ROOT, directory), { recursive: true }))
    .filter((entry) => entry.endsWith(ending))
    .map((entry) => `${directory}/${entry.replaceAll('\\', '/')}`);
}

type AnySchema = Schema<unknown, boolean>;

/** The keys inside a value, for an object or an array of objects, as the tables write them. */
function keysIn(schema: AnySchema, path: string): [string, AnySchema][] {
  const item = schema.type.startsWith('an array') ? schema.structure.element : undefined;
  const prefix = path === '' ? '' : `${path}${item === undefined ? '' : '[]'}.`;
  return Object.entries((item ?? schema).structure.shape ?? {}).flatMap(([name, child]) => [
    [`${prefix}${name}`, child] as [string, AnySchema],
    ...keysIn(child, `${prefix}${name}`),
  ]);
}

describe('docs/configuration.md', () => {
  const keys = new Map(keysIn(configSchema, ''));
  /** Required by a refinement of the entry, which the key's own schema does not show. */
  const refined = 'gate.controls[].assertions';
  const page = async (): Promise<string> =>
    (await doc('configuration.md')).split('\n## `furnace.json`')[0] ?? '';

  it('tables only keys of fireforge.json, each with its default', async () => {
    const tabled = rows(await page()).filter((row) => row.length === 4);
    const wrong = tabled.flatMap(([cell, , stated = '']) => {
      const key = span(cell);
      const schema = keys.get(key);
      if (schema === undefined) return [`${key} is no key`];
      const required = !schema.isOptional && schema.fallback === undefined;
      if ((stated === 'required') !== (required || key === refined)) {
        return [`${key} is ${required ? '' : 'not '}required`];
      }
      const value = schema.fallback?.value;
      const fallback = typeof value === 'string' ? value : JSON.stringify(value);
      const compared = value !== undefined && typeof value !== 'object';
      return compared && span(stated) !== fallback
        ? [`${key} defaults to ${fallback}, not ${stated}`]
        : [];
    });
    expect(wrong).toEqual([]);
  });

  it('leaves out no key of fireforge.json', async () => {
    const content = await page();
    const tabled = rows(content).map(([key]) => span(key));
    const missing = [...keys].filter(([key, schema]) => {
      // An entry of gate.stress takes the keys of a lane, and the lanes' tables hold them.
      const names = [key, key.replace('gate.stress[]', 'gate.lanes[]')];
      if (keysIn(schema, key).length > 0 || names.some((name) => tabled.includes(name)))
        return false;
      // Where only the value that holds the key has a row, the text names the key.
      const held = tabled.some((row) => key.startsWith(`${row}.`) || key.startsWith(`${row}[`));
      return !held || !content.includes(`\`${key.slice(key.lastIndexOf('.') + 1)}\``);
    });
    expect(missing.map(([key]) => key)).toEqual([]);
  });
});

describe('rule IDs', () => {
  it('are all in docs/quality.md, with their default severity', async () => {
    const section = (await doc('quality.md')).split('\n### Rules')[1]?.split('\n### ')[0] ?? '';
    const tabled = new Map(rows(section).map(([id, severity]) => [span(id), severity]));
    expect([...tabled.keys()].sort()).toEqual([...LINT_RULE_IDS].sort());
    const wrong = RULES.filter(({ id, severity }) => {
      const stated = tabled.get(id);
      return stated !== severity && stated !== 'by band';
    });
    expect(wrong.map((rule) => rule.id)).toEqual([]);
  });

  it('of the component checks are all in docs/furnace.md', async () => {
    const source = await text('src/furnace/validate.ts');
    const checks = new Set([...source.matchAll(/check: '([a-z-]+)'/g)].map((match) => match[1]));
    const tabled = rows(await doc('furnace.md')).map(([id]) => span(id));
    expect(tabled.sort()).toEqual([...checks].sort());
  });

  it('in the skills are ones the code knows', async () => {
    const sources = (await files('src', '.ts')).filter((file) => !file.endsWith('.test.ts'));
    const known = (await Promise.all(sources.map(text))).join('\n');
    const unknown: string[] = [];
    for (const file of await files('skills', '.md')) {
      // A code span of hyphenated words is an identifier, except the element tag of an example.
      for (const [, id = ''] of prose(await text(file)).matchAll(/`([a-z]+(?:-[a-z]+)+)`/g)) {
        if (!id.startsWith('moz-') && !known.includes(`'${id}'`)) unknown.push(`${file}: ${id}`);
      }
    }
    expect(unknown).toEqual([]);
  });
});

/** The anchors GitHub gives the headings of a page. */
function anchorsOf(page: string): Set<string> {
  const anchors = new Set<string>();
  for (const [, heading = ''] of prose(page).matchAll(/^#{1,6} +(.+?) *$/gm)) {
    const slug = heading
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}_ -]/gu, '')
      .replaceAll(' ', '-');
    let anchor = slug;
    for (let repeat = 1; anchors.has(anchor); repeat++) anchor = `${slug}-${repeat}`;
    anchors.add(anchor);
  }
  return anchors;
}

describe('links', () => {
  it('between the pages lead to a file and to a heading of it', async () => {
    const directories = ['docs', 'contributing', 'skills'];
    const pages = (await Promise.all(directories.map((name) => files(name, '.md')))).flat();
    const broken: string[] = [];
    for (const page of ['README.md', ...pages]) {
      const content = prose(await text(page)).replace(/`[^`\n]*`/g, '');
      for (const [, link = ''] of content.matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^[a-z]+:/i.test(link)) continue;
        const [path = '', anchor] = link.split('#');
        const target = path === '' ? page : join(dirname(page), path);
        const leads =
          existsSync(join(REPO_ROOT, target)) &&
          (anchor === undefined || anchorsOf(await text(target)).has(anchor));
        if (!leads) broken.push(`${page}: ${link}`);
      }
    }
    expect(broken).toEqual([]);
  });
});
