// SPDX-License-Identifier: EUPL-1.2
/**
 * Transactions against real files. A crash is reproduced by leaving the
 * journal a killed process would have left: see `crashedJournal`.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readTree, useTempDir, writeTree } from '../testing/temp.js';
import { exists, tempPathFor } from './fs.js';
import {
  inspectJournal,
  recoverJournal,
  temporaryTransaction,
  type Transaction,
  transaction,
} from './journal.js';
import * as log from './log.js';
import { onShutdown, resetShutdown, runShutdown } from './signals.js';

const dir = useTempDir();
const work = (path = ''): string => join(dir(), 'work', path);
const journal = (): string => join(dir(), 'state', 'change.journal');
const logged: string[] = [];
let previousLog: log.LogConfig = {};

beforeEach(async () => {
  logged.length = 0;
  previousLog = log.configureLog({ write: (text) => logged.push(text), verbose: true });
  await writeTree(work(), { 'a.txt': 'a1', 'sub/b.txt': 'b1', 'sub/deep/c.txt': 'c1' });
});

afterEach(() => {
  resetShutdown();
  log.configureLog(previousLog);
});

const BEFORE = { 'a.txt': 'a1', 'sub/b.txt': 'b1', 'sub/deep/c.txt': 'c1' };

/**
 * Runs `body` in a transaction and then stops as a killed process would:
 * changes on disk, journal on disk, nothing undone. The journal is rewritten
 * to name a process that no longer exists.
 */
async function crashedJournal(body: (tx: Transaction) => Promise<void>): Promise<void> {
  const dead = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await once(dead, 'exit');
  let snapshot = '';
  const copies = new Map<string, Buffer>();
  await transaction(journal(), 'the crashed update', async (tx) => {
    await body(tx);
    snapshot = await readFile(journal(), 'utf8');
    for (const name of await readdir(`${journal()}.d`).catch(() => [])) {
      copies.set(name, await readFile(join(`${journal()}.d`, name)));
    }
  });
  for (const [name, bytes] of copies) await writeTree(`${journal()}.d`, { [name]: bytes });
  const [header = '', ...entries] = snapshot.split('\n');
  const forged = JSON.stringify({
    ...(JSON.parse(header) as object),
    pid: dead.pid,
    start: 'gone',
  });
  await writeFile(journal(), [forged, ...entries].join('\n'));
}

describe('commit', () => {
  it('keeps every change and deletes the journal', async () => {
    const result = await transaction(journal(), 'the update', async (tx) => {
      await tx.write(work('a.txt'), 'a2');
      await tx.write(work('new/dir/n.txt'), Buffer.from('n1'));
      await tx.remove(work('sub/deep'));
      expect(await exists(journal())).toBe(true);
      return 'done';
    });
    expect(result).toBe('done');
    expect(await readTree(work())).toEqual({
      'a.txt': 'a2',
      'sub/b.txt': 'b1',
      'new/dir/n.txt': 'n1',
    });
    expect(await exists(journal())).toBe(false);
    expect(await inspectJournal(journal())).toBeUndefined();
  });

  // Windows has no POSIX permission bits.
  it.skipIf(process.platform === 'win32')(
    "sets a mode when asked and otherwise keeps the replaced file's",
    async () => {
      await chmod(work('a.txt'), 0o755);
      await transaction(journal(), 'the update', async (tx) => {
        await tx.write(work('a.txt'), 'a2');
        await tx.write(work('tool'), '#!/bin/sh\n', { mode: 0o700 });
      });
      expect((await stat(work('a.txt'))).mode & 0o777).toBe(0o755);
      expect((await stat(work('tool'))).mode & 0o777).toBe(0o700);
    }
  );

  it('writes several files in one go, with their modes and the directories they need', async () => {
    await transaction(journal(), 'the update', (tx) =>
      tx.writeFiles([
        { path: work('a.txt'), content: 'a2' },
        { path: work('sub/b.txt'), content: Buffer.from('b2'), mode: 0o700 },
        { path: work('new/dir/n.txt'), content: 'n1' },
      ])
    );
    expect(await readTree(work())).toEqual({
      ...BEFORE,
      'a.txt': 'a2',
      'sub/b.txt': 'b2',
      'new/dir/n.txt': 'n1',
    });
    if (process.platform !== 'win32')
      expect((await stat(work('sub/b.txt'))).mode & 0o777).toBe(0o700);
  });

  it('leaves no journal whose header found no room', async () => {
    const probe = await open(work('a.txt'));
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    vi.spyOn(prototype, 'sync').mockRejectedValueOnce(new Error('no space'));
    try {
      const body = vi.fn(() => Promise.resolve());
      await expect(transaction(journal(), 'the update', body)).rejects.toThrow('no space');
      expect(body).not.toHaveBeenCalled();
      expect(await exists(journal())).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('refuses a relative path as a bug in the caller', async () => {
    await expect(
      transaction(journal(), 'the update', (tx) => tx.write('relative.txt', 'x'))
    ).rejects.toMatchObject({ code: 'internal' });
  });
});

describe('temporaryTransaction', () => {
  it('undoes every change once the body succeeds, modes and created directories included', async () => {
    await chmod(work('sub/b.txt'), 0o750);
    const result = await temporaryTransaction(journal(), 'the trial', async (tx) => {
      await tx.remove(work('sub/b.txt'));
      await tx.write(work('new/dir/n.txt'), 'n1');
      return 'ran';
    });
    expect(result).toBe('ran');
    expect(await readTree(work())).toEqual(BEFORE);
    // Windows has no POSIX permission bits.
    if (process.platform !== 'win32')
      expect((await stat(work('sub/b.txt'))).mode & 0o777).toBe(0o750);
    expect(await exists(work('new'))).toBe(false);
    expect(await exists(journal())).toBe(false);
  });
});

describe('rollback when the body throws', () => {
  it("restores contents and modes, removes what was added, and rethrows the body's error", async () => {
    await chmod(work('sub/b.txt'), 0o640);
    await expect(
      transaction(journal(), 'the update', async (tx) => {
        await tx.write(work('a.txt'), 'a2');
        await tx.write(work('a.txt'), 'a3');
        await tx.write(work('sub/b.txt'), 'b2', { mode: 0o755 });
        await tx.write(work('new/dir/n.txt'), 'n1');
        throw new Error('step 4 failed');
      })
    ).rejects.toThrow('step 4 failed');
    expect(await readTree(work())).toEqual(BEFORE);
    // Windows has no POSIX permission bits.
    if (process.platform !== 'win32')
      expect((await stat(work('sub/b.txt'))).mode & 0o777).toBe(0o640);
    expect(await exists(work('new'))).toBe(false);
    expect(await exists(journal())).toBe(false);
  });

  it('records a whole batch before it touches a file of it, and undoes a batch that was written', async () => {
    let tree: Record<string, string> | undefined;
    let recorded = '';
    await expect(
      transaction(journal(), 'the update', async (tx) => {
        await tx.writeFiles([
          { path: work('a.txt'), content: 'a2' },
          { path: work('new/n.txt'), content: 'n1' },
        ]);
        try {
          // A file stands where the last one needs a directory.
          await tx.writeFiles([
            { path: work('sub/b.txt'), content: 'b2' },
            { path: work('a.txt/below.txt'), content: 'x' },
          ]);
        } finally {
          tree = await readTree(work());
          recorded = await readFile(journal(), 'utf8');
        }
      })
    ).rejects.toThrow();
    expect(tree).toEqual({ ...BEFORE, 'a.txt': 'a2', 'new/n.txt': 'n1' });
    for (const path of [work('sub/b.txt'), work('a.txt/below.txt')]) {
      expect(recorded).toContain(JSON.stringify(path));
    }
    expect(await readTree(work())).toEqual(BEFORE);
    expect(await exists(work('new'))).toBe(false);
  });

  it('brings back a removed tree, empty directories and symlinks included', async () => {
    await mkdir(work('sub/empty'));
    await chmod(work('sub/empty'), 0o750);
    await symlink('b.txt', work('sub/link'));
    await expect(
      transaction(journal(), 'the removal', async (tx) => {
        await tx.remove(work('sub'));
        await tx.remove(work('a.txt'));
        await tx.remove(work('never-existed'));
        expect(await readdir(work())).toEqual([]);
        throw new Error('changed my mind');
      })
    ).rejects.toThrow('changed my mind');
    expect(await readTree(work())).toEqual(BEFORE);
    // Windows has no POSIX permission bits.
    if (process.platform !== 'win32')
      expect((await stat(work('sub/empty'))).mode & 0o777).toBe(0o750);
    expect(await readlink(work('sub/link'))).toBe('b.txt');
  });

  it('undoes changes made by other means to the paths that were named', async () => {
    await expect(
      transaction(journal(), 'the deployment', async (tx) => {
        await tx.change(
          [work('a.txt'), work('sub'), work('generated/out.txt'), work('absent')],
          async () => {
            await writeFile(work('a.txt'), 'rewritten by a tool');
            await writeFile(work('sub/b.txt'), 'b2');
            await writeFile(work('sub/deep/c.txt'), 'c2');
            await mkdir(work('generated'), { recursive: true });
            await writeFile(work('generated/out.txt'), 'out');
            await mkdir(work('absent/tree'), { recursive: true });
            await writeFile(work('absent/tree/x.txt'), 'x');
          }
        );
        throw new Error('validation failed');
      })
    ).rejects.toThrow('validation failed');
    expect(await readTree(work())).toEqual(BEFORE);
    expect(await readdir(work())).toEqual(['a.txt', 'sub']);
  });

  it('restores a file that was replaced by a directory, and the reverse', async () => {
    await expect(
      transaction(journal(), 'the reshape', async (tx) => {
        await tx.remove(work('a.txt'));
        await tx.write(work('a.txt/inside.txt'), 'now a directory');
        await tx.remove(work('sub'));
        await tx.write(work('sub'), 'now a file');
        throw new Error('no');
      })
    ).rejects.toThrow('no');
    expect(await readTree(work())).toEqual(BEFORE);
  });

  it('replaces a symlink without touching its target, and puts the link back', async () => {
    await symlink(work('a.txt'), work('link'));
    await expect(
      transaction(journal(), 'the update', async (tx) => {
        await tx.write(work('link'), 'a real file now');
        expect(await readFile(work('a.txt'), 'utf8')).toBe('a1');
        throw new Error('no');
      })
    ).rejects.toThrow('no');
    expect((await lstat(work('link'))).isSymbolicLink()).toBe(true);
    expect(await readFile(work('a.txt'), 'utf8')).toBe('a1');
  });

  it('removes a directory it created on the way even when a later change names it', async () => {
    await expect(
      transaction(journal(), 'the update', async (tx) => {
        await tx.write(work('made/one.txt'), '1');
        await tx.change([work('made')], () => writeFile(work('made/two.txt'), '2'));
        throw new Error('no');
      })
    ).rejects.toThrow('no');
    expect(await exists(work('made'))).toBe(false);
  });

  it('never restores through a symlink that replaced a directory', async () => {
    await mkdir(join(dir(), 'outside'));
    await expect(
      transaction(journal(), 'the reshape', async (tx) => {
        await tx.change([work('sub')], async () => {
          await rm(work('sub'), { recursive: true });
          await symlink(join(dir(), 'outside'), work('sub'));
        });
        throw new Error('no');
      })
    ).rejects.toThrow('no');
    expect(await readTree(work())).toEqual(BEFORE);
    expect((await lstat(work('sub'))).isDirectory()).toBe(true);
    expect(await readdir(join(dir(), 'outside'))).toEqual([]);
  });

  it('keeps before-images as file copies beside the journal, not in it, and removes them', async () => {
    const big = Buffer.alloc(3 * 1024 * 1024, 0xab);
    await writeFile(work('big.bin'), big);
    await expect(
      transaction(journal(), 'the update', async (tx) => {
        await tx.write(work('big.bin'), 'small');
        expect((await stat(journal())).size).toBeLessThan(4096);
        expect(await readdir(`${journal()}.d`)).toHaveLength(1);
        throw new Error('no');
      })
    ).rejects.toThrow('no');
    expect((await readFile(work('big.bin'))).equals(big)).toBe(true);
    expect(await exists(`${journal()}.d`)).toBe(false);
    await transaction(journal(), 'the update', (tx) => tx.write(work('big.bin'), 'small'));
    expect(await exists(`${journal()}.d`)).toBe(false);
  });

  // Windows does not make a directory read-only through its mode.
  it.skipIf(process.platform === 'win32')(
    "keeps the journal and the body's error when the undo itself fails",
    async () => {
      const failure = await transaction(journal(), 'the update', async (tx) => {
        await tx.write(work('sub/b.txt'), 'b2');
        // The undo will need to write into `sub`, which is no longer writable.
        await chmod(work('sub'), 0o500);
        throw new Error('original failure');
      }).catch((error: unknown) => error);
      await chmod(work('sub'), 0o755);
      expect(failure).toMatchObject({ message: 'original failure' });
      if (process.getuid?.() === 0) return;
      expect(logged.join('')).toContain('Could not undo the update');
      expect(await inspectJournal(journal())).toMatchObject({
        label: 'the update',
        paths: [work('sub/b.txt')],
      });
      // The next transaction on this journal finishes the undo first.
      await transaction(journal(), 'the next update', (tx) => tx.write(work('a.txt'), 'a2'));
      expect(await readTree(work())).toEqual({ ...BEFORE, 'a.txt': 'a2' });
    }
  );
});

describe('interrupts', () => {
  it('rolls back in the pipeline, lets a running step finish first, and refuses further steps', async () => {
    let reached = '';
    let started: () => void = () => undefined;
    let proceed: () => void = () => undefined;
    const inStep = new Promise<void>((resolve) => {
      started = resolve;
    });
    const mayFinish = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    const running = transaction(journal(), 'the long update', async (tx) => {
      await tx.write(work('a.txt'), 'a2');
      await tx.change([work('sub/b.txt')], async () => {
        started();
        await mayFinish;
        await writeFile(work('sub/b.txt'), 'written late');
      });
      reached = 'after the interrupted step';
      await tx.write(work('sub/deep/c.txt'), 'c2');
      reached = 'past the end';
    }).catch((error: unknown) => error);
    await inStep;
    const shutdown = runShutdown('SIGINT');
    proceed();
    await shutdown;
    // The pipeline is done: the old state is back although the body was mid-step.
    expect(await readTree(work())).toEqual(BEFORE);
    expect(await exists(journal())).toBe(false);
    expect(await running).toMatchObject({ code: 'interrupted' });
    expect(reached).toBe('after the interrupted step');
  });

  it('gives no result of a temporary change that was undone under its body', async () => {
    const running = temporaryTransaction(journal(), 'the trial', async (tx) => {
      await tx.write(work('a.txt'), 'a2');
      await runShutdown('SIGINT');
      return readFile(work('a.txt'), 'utf8');
    });
    await expect(running).rejects.toMatchObject({ code: 'interrupted' });
    expect(await readTree(work())).toEqual(BEFORE);
  });

  it('starts no further step once an interrupt has arrived', async () => {
    let started: () => void = () => undefined;
    let proceed: () => void = () => undefined;
    const inBody = new Promise<void>((resolve) => {
      started = resolve;
    });
    const mayContinue = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    const running = transaction(journal(), 'the update', async (tx) => {
      started();
      await mayContinue;
      await tx.write(work('a.txt'), 'a2');
    }).catch((error: unknown) => error);
    await inBody;
    const shutdown = runShutdown('SIGINT');
    proceed();
    await shutdown;
    expect(await running).toMatchObject({ code: 'interrupted' });
    expect(await readFile(work('a.txt'), 'utf8')).toBe('a1');
  });

  it('releases nothing until every undo has settled, also when one of them fails', async () => {
    let started: () => void = () => undefined;
    let proceed: () => void = () => undefined;
    const inStep = new Promise<void>((resolve) => {
      started = resolve;
    });
    const mayFinish = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    // The first undo fails at once: its directory no longer takes a write.
    const failing = transaction(
      join(dir(), 'state', 'other.journal'),
      'the failing update',
      async (tx) => {
        await tx.write(work('a.txt'), 'a2');
        await chmod(work(), 0o555);
        await mayFinish;
      }
    ).catch((error: unknown) => error);
    const slow = transaction(journal(), 'the slow update', async (tx) => {
      await tx.change([work('sub/b.txt')], async () => {
        started();
        await mayFinish;
        await writeFile(work('sub/b.txt'), 'written late');
      });
    }).catch((error: unknown) => error);
    await inStep;
    let finished = false;
    let releasedAfterUndo = false;
    const unregister = onShutdown('release', () => {
      releasedAfterUndo = finished;
    });
    try {
      const shutdown = runShutdown('SIGINT');
      await new Promise((resolve) => setTimeout(resolve, 100));
      finished = true;
      proceed();
      await shutdown;
    } finally {
      unregister();
      await chmod(work(), 0o755);
    }
    expect(releasedAfterUndo).toBe(true);
    expect(await readFile(work('sub/b.txt'), 'utf8')).toBe('b1');
    await Promise.all([failing, slow]);
  });

  it('does not undo a transaction that committed before the signal', async () => {
    await transaction(journal(), 'the update', (tx) => tx.write(work('a.txt'), 'a2'));
    await runShutdown('SIGTERM');
    expect(await readFile(work('a.txt'), 'utf8')).toBe('a2');
  });
});

describe('recovery after a crash', () => {
  it('restores the old state before the next transaction on the same journal runs', async () => {
    await crashedJournal(async (tx) => {
      await tx.write(work('a.txt'), 'a2');
      await tx.remove(work('sub/deep'));
      await tx.write(work('new/n.txt'), 'n1');
    });
    expect(await inspectJournal(journal())).toMatchObject({
      label: 'the crashed update',
      ownerAlive: false,
      paths: expect.arrayContaining([
        work('a.txt'),
        work('sub/deep/c.txt'),
        work('new/n.txt'),
      ]) as string[],
    });
    await transaction(journal(), 'the next update', async (tx) => {
      expect(await readTree(work())).toEqual(BEFORE);
      await tx.write(work('a.txt'), 'a3');
    });
    expect(await readTree(work())).toEqual({ ...BEFORE, 'a.txt': 'a3' });
    expect(logged.join('')).toContain('Undid an interrupted run of the crashed update');
  });

  it('recovers a change that was recorded but never made', async () => {
    await crashedJournal((tx) => tx.write(work('a.txt'), 'a2'));
    await writeFile(work('a.txt'), 'a1');
    expect(await recoverJournal(journal())).toBe(true);
    expect(await readTree(work())).toEqual(BEFORE);
    expect(await recoverJournal(journal())).toBe(false);
  });

  it('undoes a file that holds the first of two writes, the second recorded but never made', async () => {
    await crashedJournal(async (tx) => {
      await tx.write(work('a.txt'), 'a2');
      await tx.write(work('a.txt'), 'a3');
    });
    await writeFile(work('a.txt'), 'a2');
    expect(await recoverJournal(journal())).toBe(true);
    expect(await readTree(work())).toEqual(BEFORE);
  });

  it('undoes a batch of files that was cut short between two of them', async () => {
    const batch = [
      { path: work('a.txt'), content: 'a2' },
      { path: work('sub/b.txt'), content: 'b2' },
      { path: work('new/n.txt'), content: 'n1' },
    ];
    await crashedJournal((tx) => tx.writeFiles(batch));
    // The first file was replaced, and the crash came before the others were.
    await writeFile(work('sub/b.txt'), 'b1');
    await rm(work('new'), { recursive: true });
    expect(await recoverJournal(journal())).toBe(true);
    expect(await readTree(work())).toEqual(BEFORE);
    // A file of the batch that was edited since is not overwritten.
    await crashedJournal((tx) => tx.writeFiles(batch));
    await writeFile(work('sub/b.txt'), 'edited by hand since');
    await expect(recoverJournal(journal())).rejects.toMatchObject({
      code: 'journal-conflict',
      message: expect.stringContaining(work('sub/b.txt')) as string,
    });
  });

  it('removes what a killed process had staged beside its files, and nothing else', async () => {
    const paths = [work('a.txt'), work('new/n.txt')];
    await crashedJournal((tx) => tx.writeFiles(paths.map((path) => ({ path, content: 'x' }))));
    // The crash came before the first file was replaced.
    await writeFile(work('a.txt'), 'a1');
    await rm(work('new/n.txt'));
    for (const path of paths) await writeFile(tempPathFor(path), 'x');
    const foreign = tempPathFor(work('other.txt'));
    await writeFile(foreign, 'the write of somebody else');
    expect(await recoverJournal(journal())).toBe(true);
    await rm(foreign);
    expect(await readTree(work())).toEqual(BEFORE);
    expect(await exists(work('new'))).toBe(false);
  });

  it('refuses to overwrite a file edited after the crash, naming the way out', async () => {
    await crashedJournal(async (tx) => {
      await tx.write(work('a.txt'), 'a2');
      await tx.write(work('sub/b.txt'), 'b2');
    });
    await writeFile(work('a.txt'), 'edited by hand since');
    await expect(recoverJournal(journal())).rejects.toMatchObject({
      code: 'journal-conflict',
      message: expect.stringContaining(work('a.txt')) as string,
    });
    // Nothing was restored by the refused attempt.
    expect(await readFile(work('sub/b.txt'), 'utf8')).toBe('b2');
    await expect(
      transaction(journal(), 'the next update', () => Promise.resolve())
    ).rejects.toMatchObject({
      code: 'journal-conflict',
      hint: expect.stringContaining('fireforge doctor --recover') as string,
    });
    // Put back as the run left it, the file no longer blocks the undo.
    await writeFile(work('a.txt'), 'a2');
    expect(await recoverJournal(journal())).toBe(true);
    expect(await readTree(work())).toEqual(BEFORE);
  });

  it('refuses to overwrite a file edited after a completed external change', async () => {
    await crashedJournal((tx) =>
      tx.change([work('a.txt'), work('gone.txt')], async () => {
        await writeFile(work('a.txt'), 'a2');
        await writeFile(work('gone.txt'), 'g1');
      })
    );
    await writeFile(work('a.txt'), 'edited by hand since');
    await expect(recoverJournal(journal())).rejects.toMatchObject({
      code: 'journal-conflict',
      message: expect.stringContaining(work('a.txt')) as string,
    });
    expect(await readFile(work('a.txt'), 'utf8')).toBe('edited by hand since');
    await writeFile(work('a.txt'), 'a2');
    expect(await recoverJournal(journal())).toBe(true);
    expect(await readTree(work())).toEqual(BEFORE);
  });

  it('refuses to delete what somebody put where a link was removed or made', async () => {
    await symlink('a.txt', work('link'));
    await crashedJournal(async (tx) => {
      await tx.remove(work('link'));
      await tx.change([work('made')], () => symlink('a.txt', work('made')));
    });
    const refused = (path: string): Promise<void> =>
      expect(recoverJournal(journal())).rejects.toMatchObject({
        code: 'journal-conflict',
        message: expect.stringContaining(
          `1 of its file(s) were edited since:\n  ${path}`
        ) as string,
      });
    await writeTree(work('link'), { 'mine.txt': 'my new file' });
    await refused(work('link'));
    expect(await readFile(work('link/mine.txt'), 'utf8')).toBe('my new file');
    await rm(work('link'), { recursive: true });
    await symlink('sub', work('link'));
    await refused(work('link'));
    // The link is back as it was, so there is nothing to lose there.
    await rm(work('link'));
    await symlink('a.txt', work('link'));
    await rm(work('made'));
    await mkdir(work('made'));
    await refused(work('made'));
    await rm(work('made'), { recursive: true });
    await symlink('a.txt', work('made'));
    expect(await recoverJournal(journal())).toBe(true);
    expect(await exists(work('made'))).toBe(false);
    expect(await readlink(work('link'))).toBe('a.txt');
  });

  it.each(['a file', 'a link'])(
    'puts back %s that it had replaced by a directory',
    async (what) => {
      if (what === 'a link') {
        await rm(work('a.txt'));
        await symlink('sub', work('a.txt'));
      }
      await crashedJournal(async (tx) => {
        await tx.remove(work('a.txt'));
        await tx.writeFiles([
          { path: work('a.txt/deep/one.txt'), content: '1' },
          { path: work('a.txt/two.txt'), content: '2' },
        ]);
      });
      expect(await recoverJournal(journal())).toBe(true);
      if (what === 'a link') expect(await readlink(work('a.txt'))).toBe('sub');
      else expect(await readTree(work())).toEqual(BEFORE);
    }
  );

  it('refuses to delete what somebody added to a directory that took the place of a file', async () => {
    await crashedJournal(async (tx) => {
      await tx.remove(work('a.txt'));
      await tx.write(work('a.txt/deep/one.txt'), '1');
    });
    const mine = work('a.txt/deep/mine.txt');
    await writeFile(mine, 'my new file');
    // A write that was cut short is nobody's.
    await writeFile(tempPathFor(work('a.txt/deep/one.txt')), '1');
    await expect(recoverJournal(journal())).rejects.toMatchObject({
      code: 'journal-conflict',
      message: expect.stringContaining(`1 of its file(s) were edited since:\n  ${mine}`) as string,
    });
    expect(await readFile(mine, 'utf8')).toBe('my new file');
    await rm(mine);
    expect(await recoverJournal(journal())).toBe(true);
    expect(await readTree(work())).toEqual(BEFORE);
  });

  it('restores a path whose external change was cut short, whatever it holds', async () => {
    await crashedJournal(async (tx) => {
      await tx.write(work('a.txt'), 'a2');
      await tx.change([work('a.txt'), work('sub/b.txt')], async () => {
        await writeFile(work('a.txt'), 'a3 half-made');
        await writeFile(work('sub/b.txt'), 'b2');
      });
    });
    // The crash came before the change's outcome was recorded.
    const lines = (await readFile(journal(), 'utf8')).split('\n');
    const unsettled = lines.findLastIndex((line) => line.includes('"unsettled"'));
    expect(unsettled).toBeGreaterThan(0);
    const kept = lines.filter((line, index) => index <= unsettled || !line.includes('"expect"'));
    await writeFile(journal(), [...kept, ''].join('\n'));
    await writeFile(work('a.txt'), 'edited by hand since');
    expect(await recoverJournal(journal())).toBe(true);
    expect(await readTree(work())).toEqual(BEFORE);
  });

  it('ignores a torn final record: its change was never started', async () => {
    await crashedJournal((tx) => tx.write(work('a.txt'), 'a2'));
    await writeFile(
      journal(),
      `${await readFile(journal(), 'utf8')}{"op":"save","path":"${work('sub/b.txt')}","bef`
    );
    expect(await recoverJournal(journal())).toBe(true);
    expect(await readTree(work())).toEqual(BEFORE);
  });

  it('leaves alone what somebody made since where the record of a step was cut short', async () => {
    const batch = ['new/n.txt', 'new.txt'];
    await crashedJournal((tx) =>
      tx.writeFiles(batch.map((path) => ({ path: work(path), content: 'x' })))
    );
    const text = await readFile(journal(), 'utf8');
    // The record comes before the first file is written, so whatever is there is somebody's.
    const mine = Object.fromEntries(batch.map((path) => [path, 'my own']));
    await writeTree(work(), mine);
    const cuts = [...text.matchAll(/"op"/g)].map((match) => match.index);
    expect(cuts.length).toBeGreaterThan(batch.length);
    for (const cut of [...cuts, text.trimEnd().length - 1]) {
      await writeFile(journal(), text.slice(0, cut));
      expect(await recoverJournal(journal())).toBe(true);
      expect(await readTree(work())).toEqual({ ...BEFORE, ...mine });
    }
  });

  it('reads a journal whose steps have a line for each note', async () => {
    await crashedJournal(async (tx) => {
      await tx.write(work('a.txt'), 'a2');
      await tx.remove(work('sub'));
      await tx.write(work('new/n.txt'), 'n1');
    });
    const [header = '', ...steps] = (await readFile(journal(), 'utf8')).trimEnd().split('\n');
    const notes = steps.flatMap((step) => JSON.parse(step) as object[]);
    expect(notes.length).toBeGreaterThan(steps.length);
    const lines = [header, ...notes.map((note) => JSON.stringify(note)), ''];
    await writeFile(journal(), lines.join('\n'));
    expect(await recoverJournal(journal())).toBe(true);
    expect(await readTree(work())).toEqual(BEFORE);
  });

  it('removes a journal that holds no record at all', async () => {
    await mkdir(join(dir(), 'state'));
    await writeFile(journal(), '');
    expect(await recoverJournal(journal())).toBe(true);
    expect(await exists(journal())).toBe(false);
  });

  it.each([
    ['removed', (tx: Transaction) => tx.remove(work('sub'))],
    [
      'changed',
      (tx: Transaction) => tx.change([work('sub')], () => writeFile(work('sub/b.txt'), 'b3')),
    ],
  ])('undoes a file it wrote in a directory it then %s', async (_how, then) => {
    await crashedJournal(async (tx) => {
      await tx.write(work('sub/b.txt'), 'b2');
      await then(tx);
    });
    expect(await recoverJournal(journal())).toBe(true);
    expect(await readTree(work())).toEqual(BEFORE);
  });

  it('reports a damaged final line that was written whole', async () => {
    await crashedJournal((tx) => tx.write(work('a.txt'), 'a2'));
    await writeFile(journal(), `${await readFile(journal(), 'utf8')}not json\n`);
    await expect(recoverJournal(journal())).rejects.toMatchObject({ code: 'journal-corrupt' });
    await writeFile(journal(), 'not json\n');
    await expect(recoverJournal(journal())).rejects.toMatchObject({ code: 'journal-corrupt' });
  });

  it('reports damage in the middle of a journal instead of guessing', async () => {
    await crashedJournal((tx) => tx.write(work('a.txt'), 'a2'));
    const [header = '', ...rest] = (await readFile(journal(), 'utf8')).split('\n');
    await writeFile(journal(), [header, 'not json', ...rest].join('\n'));
    await expect(recoverJournal(journal())).rejects.toMatchObject({ code: 'journal-corrupt' });
  });

  it('leaves the journal of a transaction that is still running alone', async () => {
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      stdio: 'ignore',
    });
    try {
      await crashedJournal((tx) => tx.write(work('a.txt'), 'a2'));
      const [header = '', ...rest] = (await readFile(journal(), 'utf8')).split('\n');
      // No recorded start: only the pid identifies the writer, and it is alive.
      const live = { ...(JSON.parse(header) as object), pid: other.pid, start: undefined };
      await writeFile(journal(), [JSON.stringify(live), ...rest].join('\n'));
      expect((await inspectJournal(journal()))?.ownerAlive).toBe(true);
      await expect(recoverJournal(journal())).rejects.toMatchObject({ code: 'journal-busy' });
      expect(await readFile(work('a.txt'), 'utf8')).toBe('a2');
    } finally {
      other.kill('SIGKILL');
    }
  });

  // A reused pid is told apart by its recorded start, which Windows has no way to read.
  it.skipIf(process.platform === 'win32')(
    'recovers a journal whose writer pid now belongs to another process',
    async () => {
      const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
        stdio: 'ignore',
      });
      try {
        await crashedJournal((tx) => tx.write(work('a.txt'), 'a2'));
        const [header = '', ...rest] = (await readFile(journal(), 'utf8')).split('\n');
        const reused = { ...(JSON.parse(header) as object), pid: other.pid, start: 'the writer' };
        await writeFile(journal(), [JSON.stringify(reused), ...rest].join('\n'));
        expect((await inspectJournal(journal()))?.ownerAlive).toBe(false);
        expect(await recoverJournal(journal())).toBe(true);
        expect(await readFile(work('a.txt'), 'utf8')).toBe('a1');
      } finally {
        other.kill('SIGKILL');
      }
    }
  );
});
