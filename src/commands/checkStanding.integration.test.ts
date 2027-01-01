// SPDX-License-Identifier: EUPL-1.2
/**
 * Steps of `check.extraSteps` with `paths` through the CLI: what lets one stand on an earlier green
 * run, what makes it run again, and that no red run ever stands.
 */
import { appendFile, chmod, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { cliJson, type CliResult } from '../testing/cli.js';
import { makeSourceProject } from '../testing/engine.js';
import { entry, useGateHost, verdict } from '../testing/gate.js';
import { commitAll, git } from '../testing/git.js';
import { type FileTree, writeTree } from '../testing/temp.js';

const { dir, host, cli, patchProject } = useGateHost();

type Place = { root: string };

/** Logs each of its runs, and does what a file outside the project says: nothing FireForge can see changes with it. */
const script = (): string =>
  [
    'import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";',
    `appendFileSync(${JSON.stringify(join(dir(), 'runs'))}, "run\\n");`,
    `const told = ${JSON.stringify(join(dir(), 'told'))};`,
    'const what = existsSync(told) ? readFileSync(told, "utf8") : "";',
    'if (what === "red") process.exit(1);',
    'if (what === "inconclusive") process.exit(14);',
    'if (what === "hang") await new Promise((end) => setTimeout(end, 60000));',
    'if (what === "own") { mkdirSync("src/browser/mine", { recursive: true }); writeFileSync("src/browser/mine/new.js", ""); }',
    'if (what === "edit") appendFileSync("tools/lib/data.txt", "more\\n");',
    '',
  ].join('\n');

const tell = (what: string): Promise<void> => writeFile(join(dir(), 'told'), what);

/** How often the step ran while `body` did. */
async function runsOf(body: () => Promise<unknown>): Promise<number> {
  const count = async (): Promise<number> =>
    (await readFile(join(dir(), 'runs'), 'utf8').catch(() => '')).split('\n').length;
  const before = await count();
  await body();
  return (await count()) - before;
}

const files = (): FileTree => ({
  'tools/step.mjs': script(),
  'tools/lib/data.txt': 'data\n',
  'src/browser/themes/panel.css': '.panel { color: red; }\n',
  'package-lock.json': '{}\n',
});

const config = (
  fields: Record<string, unknown> = {}
): { check: { extraSteps: Record<string, unknown>[] } } => ({
  check: {
    extraSteps: [
      {
        name: 'tooling',
        command: [process.execPath, 'tools/step.mjs'],
        paths: ['tools/lib/**'],
        ...fields,
      },
    ],
  },
});

const makeProject = (fields: Record<string, unknown> = {}): Promise<Place> =>
  makeSourceProject(dir(), { files: files(), config: config(fields) });

const check = (project: Place, ...args: string[]): Promise<CliResult> =>
  cli(project, 'check', '--only', 'tooling', ...args);

/** How often the step runs in one more check. */
const runs = (project: Place, ...args: string[]): Promise<number> =>
  runsOf(() => check(project, ...args));

describe('a check step with paths', () => {
  it('stands on its green run, says so, and runs with --fresh', async () => {
    const project = await makeProject();
    const first = await check(project, '--json');
    expect(first.exitCode, first.stderr).toBe(ExitCode.SUCCESS);
    expect(cliJson(first)['steps']).toMatchObject([{ status: 'pass', stood: null }]);

    let second: CliResult | undefined;
    expect(await runsOf(async () => (second = await check(project)))).toBe(0);
    expect(second?.stdout).toMatch(/^tooling +pass +\S+ +stood on its run of \d{4}-\S+Z$/m);
    expect(second?.stdout).toContain('1 passed (1 stood on an earlier run; --fresh runs all)');
    expect(verdict(second as CliResult)).toBe(
      'FIREFORGE-VERDICT: PASS steps=1 passed=1 skipped=0 stood=1'
    );
    const document = cliJson(await check(project, '--json'));
    expect(document).toMatchObject({
      pass: true,
      steps: [{ status: 'pass', stood: expect.stringMatching(/^\d{4}-.+Z$/) as unknown }],
    });
    expect(await runs(project, '--fresh')).toBe(1);
  });

  it('runs every time without paths', async () => {
    const project = await makeProject({ paths: undefined });
    expect(await runs(project)).toBe(1);
    expect(await runs(project)).toBe(1);
  });

  it('runs again for each thing it depends on, and only for those', async () => {
    const project = await makeProject();
    const at = (path: string): string => join(project.root, path);
    expect(await runs(project)).toBe(1);

    await writeFile(at('src/browser/themes/panel.css'), '.panel { color: blue; }\n');
    await writeTree(project.root, { '.gitignore': '.fireforge/\n*.tmp\n' });
    await writeTree(project.root, { 'tools/lib/ignored.tmp': 'x' });
    expect(await runs(project), 'a stylesheet and an ignored file').toBe(0);

    const changes: [string, () => Promise<unknown>][] = [
      ['a matching file', () => appendFile(at('tools/lib/data.txt'), 'x')],
      ['a new untracked file', () => writeFile(at('tools/lib/new.txt'), 'data\n')],
      ['another name', () => git(project.root, ['mv', 'tools/lib/data.txt', 'tools/lib/b.txt'])],
      ['the executable bit', () => chmod(at('tools/lib/b.txt'), 0o755)],
      ['a link', () => symlink('b.txt', at('tools/lib/link'))],
      [
        'the target of a link',
        async () => {
          await rm(at('tools/lib/link'));
          await symlink('new.txt', at('tools/lib/link'));
        },
      ],
      ['a deleted file', () => rm(at('tools/lib/new.txt'))],
      ['the script the command names', () => appendFile(at('tools/step.mjs'), '// more\n')],
      ['the lock file', () => writeFile(at('package-lock.json'), '{ }\n')],
      [
        'what npm installed',
        () => writeTree(project.root, { 'node_modules/.package-lock.json': '{}' }),
      ],
      ['a new owned file', () => writeFile(at('src/browser/themes/new.css'), '.a {}\n')],
      [
        'the command',
        async () => {
          const text = await readFile(at('fireforge.json'), 'utf8');
          await writeFile(
            at('fireforge.json'),
            text.replace('"tools/step.mjs"', '"tools/step.mjs", "-x"')
          );
        },
      ],
    ];
    for (const [what, change] of changes) {
      await change();
      expect(await runs(project), what).toBe(1);
      expect(await runs(project), `${what}, once more`).toBe(0);
    }
  }, 120_000);

  it('never stands on a run that was red, timed out or inconclusive', async () => {
    const project = await makeProject({ timeout: 2 });
    for (const what of ['red', 'inconclusive', 'hang']) {
      await tell(what);
      expect(await runs(project), what).toBe(1);
      expect(await runs(project), `${what}, once more`).toBe(1);
    }
    await tell('');
    expect(await runs(project)).toBe(1);
    expect(await runs(project)).toBe(0);
  }, 60_000);

  it('ends a green run with a later red one of the same content', async () => {
    const project = await makeProject();
    expect(await runs(project)).toBe(1);
    await tell('red');
    expect((await check(project, '--fresh')).exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect((await check(project)).exitCode).toBe(ExitCode.GENERAL_ERROR);
  });

  it('keeps no green run during which a matching file changed', async () => {
    const project = await makeProject();
    await tell('edit');
    expect((await check(project)).exitCode).toBe(ExitCode.SUCCESS);
    await tell('');
    expect(await runs(project), 'on what the edit left').toBe(1);
    await writeFile(join(project.root, 'tools/lib/data.txt'), 'data\n');
    expect(await runs(project), 'on what it started with').toBe(1);
  });

  it('keeps no green run during which the owned files changed, and gives each check a list of its own', async () => {
    const project = await makeProject({ name: 'tooling' });
    await tell('own');
    expect(await runs(project)).toBe(1);
    await tell('');
    await rm(join(project.root, 'src/browser/mine'), { recursive: true });
    expect(await runs(project)).toBe(1);
    expect(await runs(project)).toBe(0);

    const listing = join(dir(), 'listing');
    await writeFile(
      join(project.root, 'tools/step.mjs'),
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(listing)}, process.env.FIREFORGE_OWNED_PATHS + "\\n");\n`
    );
    await check(project, '--fresh');
    await check(project, '--fresh');
    const lists = (await readFile(listing, 'utf8')).trim().split('\n');
    expect(new Set(lists).size).toBe(2);
  });

  it('runs a step whose command or paths name a directory behind a link', async () => {
    const project = await makeProject({
      command: [process.execPath, 'tools/step.mjs', 'alias'],
    });
    await writeTree(project.root, { 'data/value': 'good\n' });
    await symlink('data', join(project.root, 'alias'));
    expect(await runs(project)).toBe(1);
    await writeFile(join(project.root, 'data/value'), 'bad\n');
    expect(await runs(project)).toBe(1);

    const linked = await makeSourceProject(join(dir(), 'linked'), {
      files: files(),
      config: config(),
    });
    await writeTree(linked.root, { 'data/value': 'good\n' });
    await symlink('../../data', join(linked.root, 'tools/lib/alias'));
    expect(await runs(linked)).toBe(1);
    await writeFile(join(linked.root, 'data/value'), 'bad\n');
    expect(await runs(linked)).toBe(1);
  });

  it('reads a damaged record as missing', async () => {
    const project = await makeProject();
    expect(await runs(project)).toBe(1);
    const steps = join(host().root, 'steps');
    const green = (await readdir(steps, { recursive: true })).filter((name) =>
      name.endsWith('green.json')
    );
    expect(green).toHaveLength(1);
    await writeFile(join(steps, green[0] ?? ''), '{"startedAt": 1');
    expect(await runs(project)).toBe(1);
    expect(await runs(project)).toBe(0);
  });

  it('stands in another worktree that holds the same files', async () => {
    const project = await makeProject();
    await commitAll(project.root, 'all');
    expect(await runs(project)).toBe(1);
    const other = { root: join(dir(), 'other') };
    await git(project.root, ['worktree', 'add', '-q', '--detach', other.root]);
    expect(await runs(other)).toBe(0);
    await appendFile(join(other.root, 'tools/lib/data.txt'), 'x');
    expect(await runs(other)).toBe(1);
    expect(await runs(project)).toBe(0);
  });

  it('refuses a glob that matches no file, naming its key', async () => {
    const project = await makeProject({ paths: ['tools/lib/**', 'scripts/**'] });
    const refused = await check(project);
    expect(refused.exitCode).toBe(ExitCode.CONFIG_ERROR);
    expect(refused.stderr).toContain('check.extraSteps[0].paths[1]: "scripts/**" matches no file');
    // A tracked file that is deleted is still in git's list.
    await writeTree(project.root, { 'scripts/a.mjs': '' });
    await git(project.root, ['add', 'scripts/a.mjs']);
    expect((await check(project)).exitCode).toBe(ExitCode.SUCCESS);
    await rm(join(project.root, 'scripts/a.mjs'));
    expect((await check(project)).exitCode).toBe(ExitCode.CONFIG_ERROR);
  });

  it('counts the content of the engine for a step with engine, components included', async () => {
    const project = await makeProject({ engine: true });
    expect(await runs(project)).toBe(1);
    expect(await runs(project)).toBe(0);
    await writeFile(join(project.root, 'src/browser/themes/panel.css'), '.panel {}\n');
    expect(await runs(project), 'an owned file').toBe(1);
    expect(await runs(project)).toBe(0);
    const component = {
      description: '',
      targetPath: 'toolkit/content/widgets/moz-acme-x',
      register: false,
      localized: false,
    };
    await writeTree(project.root, {
      'furnace.json': JSON.stringify({ version: 1, custom: { 'moz-acme-x': component } }),
      'components/custom/moz-acme-x/moz-acme-x.mjs': 'export const a = 1;\n',
    });
    expect(await runs(project), 'a new component').toBe(1);
    await writeTree(project.root, {
      'components/custom/moz-acme-x/moz-acme-x.mjs': 'export const a = 2;\n',
    });
    expect(await runs(project), 'a changed component').toBe(1);
    expect(await runs(project)).toBe(0);
  }, 120_000);
});

it('looks at the engine as it is when the step would start, not when the check did', async () => {
  // The wait lets the first step look at the engine before it changes.
  const filler = `import { existsSync, writeFileSync } from "node:fs";
if (existsSync(${JSON.stringify(join(dir(), 'move'))})) {
  await new Promise((end) => setTimeout(end, 1500));
  writeFileSync(process.env.FIREFORGE_ENGINE + "/browser/themes/panel.css", "moved");
}
`;
  // Four steps run side by side. The first stands at once; of the others one has to end, and has changed the engine, before the last starts.
  const fillers = [1, 2, 3, 4, 5].map((at) => ({
    name: `filler-${at}`,
    command: [process.execPath, 'tools/filler.mjs'],
    engine: true,
    // This one asks for the engine at the start of the check, and stands.
    ...(at === 1 ? { paths: ['tools/filler.mjs'] } : {}),
  }));
  const project = await makeSourceProject(dir(), {
    files: { ...files(), 'tools/filler.mjs': filler },
    config: {
      check: { extraSteps: [...fillers, ...config({ engine: true }).check.extraSteps] },
    },
  });
  const all = (): Promise<CliResult> =>
    cli(
      project,
      'check',
      ...[...fillers.map(({ name }) => name), 'tooling'].flatMap((name) => ['--only', name])
    );
  expect(await runsOf(all)).toBe(1);
  expect(await runsOf(all)).toBe(0);
  await writeFile(join(dir(), 'move'), '');
  expect(await runsOf(all)).toBe(1);
});

it('counts the engine of a patch-mode project for a step with engine', async () => {
  const project = await patchProject({}, { files: files(), config: config({ engine: true }) });
  expect(await runs(project)).toBe(1);
  expect(await runs(project)).toBe(0);
  // The first edit makes the file an owned one, the second changes its content alone.
  for (const content of ['export {};\n', 'export { };\n']) {
    await writeTree(project.engine, { 'browser/base/content/extra.js': content });
    expect(await runs(project)).toBe(1);
    expect(await runs(project)).toBe(0);
  }
}, 120_000);

describe('a gate over a check step with paths', () => {
  it('lets the step stand, and runs it with --fresh', async () => {
    const project = await patchProject({}, { files: files(), config: config() });
    expect(await runs(project)).toBe(1);
    const gate = async (...args: string[]): Promise<CliResult> => {
      await writeTree(project.root, { 'notes.txt': `${args.length}\n` });
      await commitAll(project.root, 'notes');
      return cli(project, 'gate', '--json', ...args);
    };
    let ran: CliResult | undefined;
    expect(await runsOf(async () => (ran = await gate()))).toBe(0);
    expect(ran?.exitCode, ran?.stderr).toBe(ExitCode.SUCCESS);
    expect(entry(ran as CliResult, 'check')).toMatchObject({ detail: '8 step(s), 1 stood' });
    expect(await runsOf(() => gate('--fresh'))).toBe(1);
  }, 120_000);

  it('runs the step with --fresh also when the check alone decides', async () => {
    const project = await patchProject(
      { documents: ['*.txt'] },
      { files: files(), config: config() }
    );
    expect((await cli(project, 'gate')).exitCode).toBe(ExitCode.SUCCESS);
    await writeTree(project.root, { 'notes.txt': 'a\n' });
    await commitAll(project.root, 'notes');
    let ran: CliResult | undefined;
    expect(await runsOf(async () => (ran = await cli(project, 'gate', '--json', '--fresh')))).toBe(
      1
    );
    expect(cliJson(ran as CliResult)).toMatchObject({ basis: 'documents', outcome: 'verified' });
  }, 120_000);
});
