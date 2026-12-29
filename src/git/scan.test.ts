// SPDX-License-Identifier: EUPL-1.2
import { execFile } from 'node:child_process';
import {
  chmod,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { exists, walkFiles } from '../kernel/fs.js';
import { findExecutable } from '../kernel/process/spawn.js';
import { resetShutdown, runShutdown } from '../kernel/signals.js';
import { commitAll, git, initRepo } from '../testing/git.js';
import { countScans, replaceScanner } from '../testing/scanner.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { auditCapture, captureFresh, captureWorktree } from './capture.js';
import { listTree } from './objects.js';
import { findScanner, scannerCache, scanWorktree } from './scan.js';

const parent = useTempDir();

/** Where git writes what it runs, so that a test can tell a look at every file from a scan. */
let trace: string;
beforeEach(() => {
  trace = join(parent(), 'git-trace');
  vi.stubEnv('GIT_TRACE', trace);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** How often FireForge had git look at every file since the last call. */
async function gitLooks(): Promise<number> {
  const text = await readFile(trace, 'utf8').catch(() => '');
  await rm(trace, { force: true });
  return text.split('\n').filter((line) => /built-in: git add --update$/.test(line)).length;
}

/** The default capture, which must be the tree git gives when it reads everything again. */
async function same(repo: string, what: string): Promise<string> {
  const tree = await captureWorktree(repo);
  const expected = await captureFresh(repo);
  if (tree !== expected) {
    const differs = await git(repo, ['diff', '--name-status', expected, tree]);
    throw new Error(`After ${what} the capture differs from git's:\n${differs}`);
  }
  return tree;
}

const paths = async (repo: string, tree: string): Promise<string[]> =>
  (await listTree(repo, tree)).map((entry) => entry.path);

const sh = (command: string, cwd: string): Promise<unknown> =>
  promisify(execFile)('/bin/sh', ['-c', command], { cwd });

/** Writes other content of the same size into a file and gives it its old time again, to the nanosecond. */
async function editUnderOldTime(file: string): Promise<void> {
  const [content, before] = [await readFile(file), await lstat(file)];
  const time = join(parent(), 'time');
  await sh(`touch -r '${file}' '${time}'`, parent());
  // Git compares whole seconds, so that is what the change time must differ by for git to see it.
  await waitUntil(
    () => Math.floor(Date.now() / 1000) > Math.floor(before.ctimeMs / 1000),
    'the next second'
  );
  content[0] = (content[0] ?? 0) ^ 1;
  await writeFile(file, content);
  await sh(`touch -r '${time}' '${file}'`, parent());
}

const BASE = {
  '.gitignore': '*.log\n/obj/\nout/\n',
  'a.txt': 'aaaa\n',
  'b.txt': 'bbbb\n',
  'dir/one.txt': 'one\n',
  'dir/two.txt': 'two\n',
  'dir/deep/three.txt': 'three\n',
  'other/four.txt': 'four\n',
};

async function captured(): Promise<string> {
  const repo = join(parent(), 'repo');
  await initRepo(repo, BASE);
  await writeTree(repo, { 'obj/x.o': 'o\n' });
  await same(repo, 'the first capture');
  await gitLooks();
  return repo;
}

describe.runIf(process.platform === 'darwin')('a capture through the scanner', () => {
  it('leaves git the changed files alone, and none when nothing changed', async () => {
    const repo = await captured();
    const file = (path: string): string => join(repo, path);
    const steps: [string, () => Promise<unknown>][] = [
      ['nothing', () => Promise.resolve()],
      ['an edit', () => writeFile(file('a.txt'), 'changed\n')],
      ['an edit of the same size under the old time', () => editUnderOldTime(file('b.txt'))],
      ['a new file', () => writeFile(file('dir/new.txt'), 'new\n')],
      ['an ignored file', () => writeFile(file('dir/new.log'), 'new\n')],
      ['a file in the object directory', () => writeFile(file('obj/y.o'), 'new\n')],
      ['an executable bit', () => chmod(file('dir/one.txt'), 0o755)],
      [
        'a file replaced by a link',
        async () => {
          await rm(file('dir/two.txt'));
          await symlink('one.txt', file('dir/two.txt'));
        },
      ],
      [
        'a file that becomes a directory',
        async () => {
          await rm(file('a.txt'));
          await writeTree(repo, { 'a.txt/inner.txt': 'inner\n' });
        },
      ],
      [
        'a directory that becomes a file',
        async () => {
          await rm(file('dir/deep'), { recursive: true });
          await writeFile(file('dir/deep'), 'a file\n');
        },
      ],
      [
        'a directory replaced by a link',
        async () => {
          await rename(file('dir'), file('moved'));
          await symlink('moved', file('dir'));
        },
      ],
      ['a removed directory', () => rm(file('other'), { recursive: true })],
      ['added directories', () => writeTree(repo, { 'new/er/f.txt': 'f\n', 'new/g.txt': 'g\n' })],
      ['a renamed directory', () => rename(file('new'), file('newer'))],
      ['a file put back', () => writeTree(repo, { 'other/four.txt': 'four\n' })],
    ];
    for (const [what, change] of steps) {
      await change();
      const tree = await same(repo, what);
      expect(await gitLooks(), what).toBe(0);
      expect(await captureWorktree(repo), what).toBe(tree);
    }
  });

  it('has git look when the ignore rules or the names of files are in question', async () => {
    const repo = await captured();
    const file = (path: string): string => join(repo, path);
    await writeTree(repo, { 'dir/note.md': 'n\n', 'dir/deep/x.log': 'x\n' });
    await same(repo, 'new files');
    expect(await gitLooks()).toBe(0);
    const steps: [string, () => Promise<unknown>][] = [
      ['a nested ignore file', () => writeFile(file('dir/.gitignore'), '*.md\n!*.log\n')],
      ['a changed one', () => writeFile(file('dir/.gitignore'), '*.txt\n')],
      ['a removed one', () => rm(file('dir/.gitignore'))],
      ['a rule of the repository', () => writeFile(file('.git/info/exclude'), '*.md\n')],
      ['a rename to another case', () => rename(file('b.txt'), file('B.txt'))],
      ['a removal under the other case', () => rm(file('B.txt'))],
      ['a name with an accent', () => writeFile(file('dir/é.txt'), 'e\n')],
      [
        'very many files',
        () =>
          writeTree(
            repo,
            Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`many/${i}`, '']))
          ),
      ],
      ['a commit', () => commitAll(repo, 'next')],
      ['another staged file', () => git(repo, ['add', '-f', 'dir/deep/x.log'])],
    ];
    for (const [what, change] of steps) {
      await change();
      await same(repo, what);
      expect(await gitLooks(), what).toBe(1);
      await same(repo, `${what}, and nothing since`);
      expect(await gitLooks(), `${what}, and nothing since`).toBe(0);
    }
    expect(await paths(repo, await same(repo, 'all of it'))).toContain('dir/deep/x.log');
  });

  it('gives the same tree when git cannot be spared', async () => {
    const repo = await captured();
    // A repository inside the tree, which git leaves out.
    await writeTree(repo, { 'vendor/lib/f.txt': 'f\n', 'a.txt': 'edited\n' });
    await git(join(repo, 'vendor/lib'), ['init', '-q']);
    for (const what of ['a nested repository', 'the same again']) {
      expect(await paths(repo, await same(repo, what))).not.toContain('vendor/lib/f.txt');
      expect(await gitLooks()).toBe(1);
    }
    await rm(join(repo, 'vendor'), { recursive: true });
    // A directory that nobody may read is not an empty one.
    await writeTree(repo, { 'locked/f.txt': 'f\n', 'b.txt': 'edited\n' });
    await same(repo, 'a new directory');
    await gitLooks();
    await chmod(join(repo, 'locked'), 0o000);
    try {
      await writeFile(join(repo, 'a.txt'), 'edited again\n');
      const tree = await captureWorktree(repo);
      expect(await gitLooks()).toBe(1);
      expect(await git(repo, ['show', `${tree}:a.txt`])).toBe('edited again\n');
      const after = join(parent(), 'snapshot');
      expect(await scanWorktree(repo, { skip: [], after })).toBeUndefined();
    } finally {
      await chmod(join(repo, 'locked'), 0o755);
    }
    expect(await paths(repo, await same(repo, 'readable again'))).toContain('locked/f.txt');
  });

  it('looks into an ignored directory that holds tracked files', async () => {
    const repo = await captured();
    await git(repo, ['add', '--force', 'obj/x.o']);
    await git(repo, ['commit', '-q', '-m', 'tracked']);
    await same(repo, 'a commit');
    await gitLooks();
    await writeFile(join(repo, 'obj/x.o'), 'edited\n');
    await same(repo, 'an edit');
    expect(await gitLooks()).toBe(0);
  });

  it('goes by no snapshot but the one its record names, and takes no word for a file that is gone', async () => {
    const repo = await captured();
    const newer = join(parent(), 'newer');
    await writeFile(join(repo, 'a.txt'), 'edited\n');
    await scanWorktree(repo, { skip: ['obj'], after: newer });
    await rename(newer, join(repo, '.git/fireforge/scan.snapshot'));
    await same(repo, 'a snapshot of another capture');
    await gitLooks();
    await replaceScanner(parent(), (compiled) => [
      `'${compiled}' "$@" && printf 'Ddir/one.txt\\0'`,
    ]);
    await writeFile(join(repo, 'a.txt'), 'edited again\n');
    await same(repo, 'a file said to be gone');
    expect(await gitLooks()).toBe(1);
  });

  /** Has the commands in a file run right after the next scan, before git reads any file. */
  async function hookAfterScan(repo: string): Promise<string> {
    const hook = join(parent(), 'hook');
    await replaceScanner(parent(), (compiled) => [
      `'${compiled}' "$@"; ended=$?`,
      `[ -f '${hook}' ] && (cd '${repo}' && . '${hook}')`,
      `rm -f '${hook}'; exit $ended`,
    ]);
    return hook;
  }

  it('finds with the next capture what changed while it was at work', async () => {
    const repo = await captured();
    const hook = await hookAfterScan(repo);
    const meanwhile = [
      'echo later > a.txt',
      'echo later > dir/one.txt; rm dir/two.txt',
      'rm a.txt; mkdir a.txt; echo in > a.txt/in.txt',
      'rm -r a.txt; echo back > a.txt; echo x > created.txt',
      'rm created.txt; echo dir/ > other/.gitignore',
    ];
    for (const [step, command] of meanwhile.entries()) {
      await writeFile(hook, `${command}\n`);
      // Something for git to do, so that it reads files after the scan.
      await writeFile(join(repo, 'b.txt'), `${step}\n`);
      await captureWorktree(repo);
      expect(await exists(hook)).toBe(false);
      await same(repo, command);
    }
  });

  it.each([
    ['a file that was there', 'echo x > passing.txt', 'rm passing.txt'],
    ['a directory that was away', 'mv dir ../away', 'mv ../away dir'],
  ])('is not misled by %s only while git looked', async (_, meanwhile, after) => {
    const repo = await captured();
    const hook = await hookAfterScan(repo);
    // The first has git look at every file, the second gives it one file alone.
    for (const changed of ['other/.gitignore', 'dir/one.txt']) {
      await writeFile(join(repo, changed), 'changed\n');
      await writeFile(hook, `${meanwhile}\n`);
      await captureWorktree(repo);
      expect(await exists(hook)).toBe(false);
      await sh(after, repo);
      await same(repo, `${meanwhile} beside ${changed}, and ${after}`);
    }
  });

  it('agrees with git over random changes', async () => {
    const repo = join(parent(), 'repo');
    await initRepo(repo, {
      '.gitignore': '*.log\n/obj/\nout/\n',
      ...Object.fromEntries(
        Array.from({ length: 60 }, (_, i) => [
          `d${i % 5}/e${i % 3}/f${i}.${i % 6 === 0 ? 'log' : 'js'}`,
          `file ${i}\n`,
        ])
      ),
    });
    await git(repo, ['add', '--all', '--force']);
    await git(repo, ['commit', '-q', '--amend', '--no-edit']);
    const random = generator(20_261_224);
    const change = randomChanges(repo, random);
    for (let round = 0; round < 20; round += 1) {
      const made: string[] = [];
      for (let i = 0; i <= random(4); i += 1) made.push(await change());
      await same(repo, `round ${round} (${made.join(', ')})`);
    }
    // Most rounds were the scanner's work.
    expect(await gitLooks()).toBeLessThan(14);
  });
});

describe.runIf(process.platform === 'darwin')('the scanner of a host', () => {
  /** A host directory without a scanner, as on a host where FireForge is new. */
  async function newHost(): Promise<string> {
    const cache = join(parent(), 'host', 'cache');
    await mkdir(dirname(cache), { recursive: true });
    scannerCache.directory = () => cache;
    return cache;
  }

  it('is compiled once, whole, by commands that start at once', async () => {
    const cache = await newHost();
    const commands: (() => Promise<unknown>)[] = [];
    for (let i = 0; i < 4; i += 1) {
      // Each command is a process with a module of its own.
      vi.resetModules();
      const own = await import('./scan.js');
      own.scannerCache.directory = () => cache;
      commands.push(own.findScanner);
    }
    const scanners = await Promise.all(commands.map((find) => find()));
    const [name, ...rest] = await readdir(cache);
    expect(rest).toEqual([]);
    expect(name).toMatch(/^worktree-scan-[0-9a-f]{16}$/);
    expect(scanners).toEqual(scanners.map(() => ({ program: join(cache, name ?? '') })));
    // The next command finds it, and needs no compiler.
    vi.stubEnv('PATH', parent());
    expect(await findScanner()).toEqual(scanners[0]);
  });

  it('is done without, silently, where there is no compiler', async () => {
    const repo = await captured();
    const bin = join(parent(), 'bin');
    await writeTree(bin, {
      git: `#!/bin/sh\nexec '${(await findExecutable('git')) ?? 'git'}' "$@"\n`,
    });
    await chmod(join(bin, 'git'), 0o755);
    await newHost();
    vi.stubEnv('PATH', bin);
    const written = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      expect(await findScanner()).toEqual({
        reason: expect.stringContaining('no C compiler') as string,
      });
      await writeFile(join(repo, 'a.txt'), 'edited\n');
      await same(repo, 'an edit');
      expect(await gitLooks()).toBe(1);
      await auditCapture(repo);
      expect(written).not.toHaveBeenCalled();
    } finally {
      written.mockRestore();
    }
  });

  it('is not made in a home that is not there', async () => {
    const home = join(parent(), 'no-home');
    scannerCache.directory = () => join(home, 'cache');
    expect(await findScanner()).toEqual({ reason: `${home} does not exist` });
    expect(await exists(home)).toBe(false);
  });

  it.each([
    ['ends before it saw everything', (compiled: string) => [`'${compiled}' "$@"`, 'exit 2'], true],
    ['is damaged', () => ['kill -9 $$'], false],
  ])('is not believed when it %s', async (_, script, stays) => {
    const repo = await captured();
    await replaceScanner(parent(), script);
    const scanner = await findScanner();
    await writeFile(join(repo, 'a.txt'), 'edited\n');
    await same(repo, 'an edit');
    expect(await gitLooks()).toBe(1);
    expect(await exists('program' in scanner ? scanner.program : '')).toBe(stays);
  });

  it('stays when the command that wants it is interrupted, and the capture ends', async () => {
    const repo = await captured();
    const scanner = await findScanner();
    await runShutdown('SIGINT');
    try {
      await expect(
        scanWorktree(repo, { skip: [], after: join(parent(), 'snapshot') })
      ).rejects.toMatchObject({ code: 'interrupted' });
    } finally {
      resetShutdown();
    }
    expect(await exists('program' in scanner ? scanner.program : '')).toBe(true);
  });

  it('is not needed for a capture to stand: one whose snapshot cannot be kept is git`s', async () => {
    const repo = await captured();
    await rm(join(repo, '.git', 'fireforge', 'scan.json'));
    await replaceScanner(parent(), () => ['exit 0']);
    await writeFile(join(repo, 'a.txt'), 'edited\n');
    await same(repo, 'an edit');
    expect(await gitLooks()).toBe(1);
    expect(await exists(join(repo, '.git', 'fireforge', 'scan.json'))).toBe(false);
  });

  it('looks once for captures asked for at once', async () => {
    const repo = await captured();
    const scans = await countScans(parent());
    const first = captureWorktree(repo);
    // One is at work. All the others start after this edit, as one.
    await waitUntil(async () => (await scans()) > 0, 'a scan');
    await writeFile(join(repo, 'a.txt'), 'edited\n');
    const rest = await Promise.all(Array.from({ length: 5 }, () => captureWorktree(repo)));
    await first;
    expect(await scans()).toBe(1);
    expect(new Set(rest)).toEqual(new Set([await captureFresh(repo)]));
  });

  it('leaves no file of a dead capture behind, and those of a live one alone', async () => {
    const repo = await captured();
    const directory = join(repo, '.git', 'fireforge');
    const live = `capture-work.${process.pid}-live`;
    await writeTree(directory, { 'capture-work.99999999-dead': 'x', [live]: 'x' });
    await captureWorktree(repo);
    expect(await readdir(directory)).toEqual([
      expect.stringMatching(/^capture-index\.[0-9a-f]+$/),
      live,
      'scan.json',
      'scan.snapshot',
    ]);
  });
});

describe.runIf(process.platform === 'darwin')('the audit of the scanner', () => {
  it('passes a scanner that sees what git sees', async () => {
    const repo = await captured();
    await writeFile(join(repo, 'a.txt'), 'edited\n');
    await auditCapture(repo);
    // The look at every file is part of it, and the next capture is the scanner's again.
    expect(await gitLooks()).toBe(1);
    await captureWorktree(repo);
    expect(await gitLooks()).toBe(0);
  });

  it('refuses one that misses a change, and has git look for the next capture', async () => {
    const repo = await captured();
    const before = await captureWorktree(repo);
    // Compared with an earlier scan, it never finds a difference.
    await replaceScanner(parent(), (compiled) => [
      `[ "$3" = - ] && exec '${compiled}' "$@"; exit 0`,
    ]);
    await writeFile(join(repo, 'dir/one.txt'), 'edited\n');
    expect(await captureWorktree(repo)).toBe(before);
    await expect(auditCapture(repo)).rejects.toMatchObject({
      code: 'engine-scan-differs',
      exitCode: 14,
      message: expect.stringContaining('dir/one.txt') as string,
    });
    await gitLooks();
    expect(await same(repo, 'the refusal')).not.toBe(before);
    expect(await gitLooks()).toBe(1);
  });

  it('says so when the tree does not hold still', async () => {
    const repo = await captured();
    await replaceScanner(parent(), (compiled) => [
      `'${compiled}' "$@"; ended=$?`,
      `echo x > '${repo}'/written-$$.txt; exit $ended`,
    ]);
    await expect(auditCapture(repo)).rejects.toMatchObject({
      code: 'engine-not-still',
      exitCode: 14,
    });
  });
});

/** A small deterministic generator of whole numbers below `limit`. */
function generator(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % limit;
  };
}

/** Makes one change of a random kind to a repository with every call, and names it. */
function randomChanges(repo: string, random: (limit: number) => number): () => Promise<string> {
  const pick = async (): Promise<string> => {
    const files = await walkFiles(repo, (path) => path === '.git' || path === 'obj');
    return join(repo, files[random(files.length)] ?? '.gitignore');
  };
  const beside = async (name: string): Promise<string> => join(dirname(await pick()), name);
  const kinds: Record<string, () => Promise<unknown>> = {
    edit: async () => writeFile(await pick(), `edit ${random(1e6)}\n`),
    oldTime: async () => editUnderOldTime(await pick()),
    replaceUnderOldTime: async () => {
      const file = await pick();
      const before = await lstat(file);
      await writeFile(`${file}.new`, Buffer.alloc(before.size, 'x'));
      await utimes(`${file}.new`, before.atime, before.mtime);
      await rename(`${file}.new`, file);
    },
    remove: async () => rm(await pick()),
    add: async () => writeFile(await beside(`n${random(1e6)}.js`), 'new\n'),
    addIgnored: async () => writeFile(await beside(`n${random(1e6)}.log`), 'new\n'),
    addIgnoredDirectory: async () => {
      const directory = await beside('out');
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'a.js'), `${random(99)}\n`);
    },
    rename: async () => rename(await pick(), await beside(`r${random(1e6)}.js`)),
    renameCase: async () => {
      const file = await pick();
      await rename(file, join(dirname(file), basename(file).toUpperCase()));
    },
    renameDirectory: async () => {
      const directory = dirname(await pick());
      if (directory !== repo) await rename(directory, `${directory}x${random(99)}`);
    },
    renameDirectoryCase: async () => {
      const directory = dirname(await pick());
      if (directory === repo) return;
      await rename(directory, join(dirname(directory), basename(directory).toUpperCase()));
    },
    swap: async () => {
      const [a, b] = [await pick(), await pick()];
      if (a === b) return;
      await rename(a, `${a}.swap`);
      await rename(b, a);
      await rename(`${a}.swap`, b);
    },
    link: async () => {
      const file = await pick();
      await rm(file);
      await symlink(basename(await pick()), file);
    },
    fileToDirectory: async () => {
      const file = await pick();
      await rm(file);
      await mkdir(file);
      await writeFile(join(file, 'in.js'), 'in\n');
    },
    mode: async () => {
      const file = await pick();
      const stat = await lstat(file);
      if (stat.isFile()) await chmod(file, (stat.mode & 0o100) === 0 ? 0o755 : 0o644);
    },
    touch: async () => utimes(await pick(), new Date(), new Date()),
    hardLink: async () => link(await pick(), await beside(`h${random(1e6)}.js`)),
    emptyDirectory: async () => mkdir(join(repo, `empty${random(99)}`), { recursive: true }),
    ignoreFile: async () =>
      writeFile(await beside('.gitignore'), random(2) === 0 ? `n${random(10)}*\n` : '!n1*.log\n'),
    exclude: async () => writeFile(join(repo, '.git/info/exclude'), `r${random(10)}*\n`),
    stage: async () => {
      const file = await beside(`s${random(1e6)}.log`);
      await writeFile(file, 'staged\n');
      // Not `git add`, which gives a directory the spelling the index knows, whatever it is on disk.
      await git(repo, ['update-index', '--add', relative(repo, file)]);
    },
    commit: async () => commitAll(repo, 'next'),
    checkout: async () => git(repo, ['checkout', '-q', 'HEAD', '--', '.']),
    objectDirectory: async () => {
      await mkdir(join(repo, 'obj'), { recursive: true });
      await writeFile(join(repo, 'obj/x'), `${random(99)}`);
    },
  };
  const names = Object.keys(kinds);
  return async () => {
    const name = names[random(names.length)] ?? 'edit';
    // A change that the state of the tree does not allow is none.
    await kinds[name]?.().catch(() => undefined);
    return name;
  };
}
