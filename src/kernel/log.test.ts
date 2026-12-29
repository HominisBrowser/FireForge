// SPDX-License-Identifier: EUPL-1.2
import { mkdir, readdir, readFile, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { useTempDir } from '../testing/temp.js';
import * as log from './log.js';

const strip = stripVTControlCharacters;
const dir = useTempDir();

describe('log', () => {
  let previous: log.LogConfig | undefined;
  afterEach(() => {
    if (previous !== undefined) log.configureLog(previous);
    previous = undefined;
  });

  function capture(config: Omit<log.LogConfig, 'write'> = {}): string[] {
    const lines: string[] = [];
    previous = log.configureLog({ ...config, write: (text) => lines.push(strip(text)) });
    return lines;
  }

  it('writes every level through the configured sink with its prefix', () => {
    const lines = capture({ verbose: true });
    log.info('plain');
    log.step('working');
    log.warn('careful');
    log.verbose('detail');
    expect(lines).toEqual(['plain\n', '> working\n', 'warning: careful\n', 'debug: detail\n']);
  });

  it('reports a failure as error[code] and its hint', () => {
    const lines = capture();
    log.failure('lock-timeout', 'The engine is busy.', 'Run it again later.');
    log.failure('internal', 'No hint here.');
    expect(lines).toEqual([
      'error[lock-timeout]: The engine is busy.\n',
      'hint: Run it again later.\n',
      'error[internal]: No hint here.\n',
    ]);
  });

  it('hides verbose lines by default', () => {
    const lines = capture();
    log.verbose('detail');
    expect(lines).toEqual([]);
    expect(log.isVerbose()).toBe(false);
  });

  it('writes the lines of work run through logWhole as one block when the work ends', async () => {
    const lines = capture();
    let releaseSlow = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const slow = log.logWhole(async () => {
      log.info('slow 1');
      await gate;
      log.info('slow 2');
    });
    const fast = log.logWhole(async () => {
      log.info('fast 1');
      await Promise.resolve();
      log.warn('fast 2');
    });
    log.info('outside');
    await fast;
    releaseSlow();
    await slow;
    expect(lines).toEqual(['outside\n', 'fast 1\n', 'warning: fast 2\n', 'slow 1\n', 'slow 2\n']);
  });

  it('writes what was held when the work throws, and joins an inner block to the outer one', async () => {
    const lines = capture();
    await expect(
      log.logWhole(async () => {
        log.info('outer');
        await log.logWhole(() => {
          log.info('inner');
          return Promise.resolve();
        });
        expect(lines).toEqual([]);
        throw new Error('stop');
      })
    ).rejects.toThrow('stop');
    expect(lines).toEqual(['outer\n', 'inner\n']);
  });

  it('lets go of child-process output past the limit of a block, and keeps what FireForge logged', async () => {
    const lines = capture();
    await log.logWhole(
      async () => {
        log.step('lane');
        log.passthrough('one');
        log.info('a dispatch');
        log.passthrough('two');
        log.passthrough('three');
        log.warn('at the end');
        await Promise.resolve();
      },
      // "one\n" and "two\n" fit; the third line is past the limit.
      { limit: 8, dropped: (count) => `${count} lines are in the log` }
    );
    expect(lines).toEqual([
      '> lane\n',
      'a dispatch\n',
      'warning: at the end\n',
      '3 lines are in the log\n',
    ]);
  });

  it('holds child-process output whole below the limit, shows it as info outside a block, and counts an inner block against the outer limit', async () => {
    const lines = capture();
    log.passthrough('unheld');
    await log.logWhole(
      async () => {
        log.passthrough('one');
        log.info('own');
        await Promise.resolve();
      },
      { limit: 100 }
    );
    expect(lines).toEqual(['unheld\n', 'one\n', 'own\n']);
    lines.length = 0;
    await log.logWhole(
      async () => {
        await log.logWhole(() => {
          log.passthrough('inner output');
          log.info('inner own');
          return Promise.resolve();
        });
      },
      { limit: 4 }
    );
    expect(lines).toEqual(['inner own\n', '1 line(s) of output are not shown here.\n']);
  });

  it('keeps every line it lets go of in a file, from the first line the work printed, and names that file', async () => {
    const lines = capture();
    const keep = join(dir(), 'out', 'printed.log');
    const printed = Array.from({ length: 5000 }, (_, index) => `line ${index} ${'x'.repeat(40)}`);
    await log.logWhole(
      async () => {
        log.step('entry');
        // What a build prints before any log of the harness is open.
        for (const line of printed) log.passthrough(line);
        log.info('after the output');
        await Promise.resolve();
      },
      {
        limit: 1024,
        keep,
        dropped: (count, kept) => `${count} lines are in ${kept ?? 'nowhere'}`,
      }
    );
    expect(lines).toEqual(['> entry\n', 'after the output\n', `5000 lines are in ${keep}\n`]);
    expect(await readFile(keep, 'utf8')).toBe(`${printed.join('\n')}\n`);
  });

  it('writes no file for output that fits, and says so when the file cannot be written', async () => {
    const lines = capture();
    const keep = join(dir(), 'fits', 'printed.log');
    await log.logWhole(
      () => {
        log.passthrough('short');
        return Promise.resolve();
      },
      { limit: 100, keep }
    );
    await expect(readFile(keep, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    lines.length = 0;
    // A directory where the file should be: nothing can be appended to it.
    await log.logWhole(
      () => {
        log.passthrough('too much');
        return Promise.resolve();
      },
      {
        limit: 2,
        keep: dir(),
        dropped: (_count, kept) => (kept === undefined ? 'not kept' : `in ${kept}`),
      }
    );
    expect(lines).toEqual(['not kept\n']);
  });

  it('writes nothing more to the file once a write to it failed', async () => {
    capture();
    const keep = join(dir(), 'printed.log');
    await mkdir(keep);
    await log.logWhole(
      async () => {
        log.passthrough('x'.repeat(100_000));
        await rmdir(keep);
        log.passthrough('the end');
      },
      { limit: 2, keep }
    );
    expect(await readdir(dir())).toEqual([]);
  });
});
