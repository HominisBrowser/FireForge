// SPDX-License-Identifier: EUPL-1.2
/** What `--red` takes from a results document, and what it refuses. */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDir, writeTree } from '../testing/temp.js';
import { readRedRun, redTests } from './redRun.js';

const dir = useTempDir();

/** A file record; green and ended unless `over` says otherwise. */
const file = (test: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  test,
  run: 1,
  dispatch: 1,
  planned: true,
  started: true,
  finished: true,
  unexpected: false,
  ...over,
});

const red = (test: string): Record<string, unknown> => file(test, { unexpected: true });

const start = (
  kind: string,
  paths: readonly string[],
  over: Record<string, unknown> = {}
): Record<string, unknown> => ({ run: 1, index: 1, paths, verdict: { kind }, ...over });

const document = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schemaVersion: 1,
  verdict: 'fail',
  reason: 'test-failures',
  files: [red('a.js')],
  dispatches: [start('test-failures', ['a.js'])],
  ...over,
});

/** Reads the document `content` written as `results.json`. */
async function read(content: unknown): ReturnType<typeof readRedRun> {
  await writeTree(dir(), {
    'run/results.json': typeof content === 'string' ? content : JSON.stringify(content),
  });
  return readRedRun(join(dir(), 'run'));
}

describe('readRedRun', () => {
  it('takes what was unexpected, timed out or did not end, each file once', async () => {
    const run = await read(
      document({
        files: [
          file('green.js'),
          file('skipped.js', { skipped: true }),
          red('red.js'),
          { ...red('red.js'), run: 2 },
          file('timed-out.js', { finished: false, unexpected: true, timedOut: true }),
          file('unfinished.js', { finished: false }),
          file('never-started.js', { started: false, finished: false }),
          // A record of the harness about itself is no file to run.
          { ...red('automation.py'), planned: false },
        ],
        headed: true,
        dispatchMode: 'standalone',
      })
    );
    expect(run).toEqual({
      from: join(dir(), 'run', 'results.json'),
      files: ['never-started.js', 'red.js', 'timed-out.js', 'unfinished.js'],
      besides: [],
      headed: true,
      dispatchMode: 'standalone',
    });
  });

  it('says what else made the run red, beside its red files', async () => {
    const run = await read(
      document({
        validateExit: 3,
        files: [red('a.js'), { ...file('b.js'), dispatch: 2 }, { ...file('c.js'), dispatch: 3 }],
        dispatches: [
          start('test-failures', ['a.js']),
          start('test-failures', ['b.js'], { index: 2 }),
          start('crash', ['c.js'], {
            index: 3,
            verdict: { kind: 'crash', incomplete: { leaks: ['2 windows leaked'] } },
          }),
        ],
      })
    );
    expect(run.besides).toEqual([
      'its validator rejected what the harness produced',
      'processes leaked (2 windows leaked)',
      'a start of the harness over 1 file(s) ended test-failures with no red file',
      'a start of the harness over 1 file(s) ended crash with no red file',
    ]);
  });

  it('does not take the red of the browser that ran the rest for the one that ended early', async () => {
    const run = await read(
      document({
        files: [file('a.js'), red('b.js')],
        dispatches: [
          start('test-failures', ['a.js', 'b.js']),
          start('test-failures', ['b.js'], { rest: true }),
        ],
      })
    );
    expect(run.besides).toEqual([
      'a start of the harness over 2 file(s) ended test-failures with no red file',
    ]);
  });

  it.each([
    ['that does not parse', '{ "files": [', /is not valid JSON/],
    [
      'of something else',
      { verdict: 'fail' },
      /is not the results document of a run of test files/,
    ],
    ['of a native test run', { schemaVersion: 1, verdict: 'fail', runs: [] }, /is not the results/],
    ['of a control', document({ control: 'missed' }), /is of a negative control/],
    ['of a run that passed', document({ verdict: 'pass', reason: undefined }), /passed/],
    [
      'of a run whose engine moved',
      document({ reason: 'inconclusive' }),
      /judged nothing \(reason=inconclusive\)/,
    ],
    [
      'of a run whose test server failed',
      document({ reason: 'server-startup' }),
      /judged nothing \(reason=server-startup\)/,
    ],
    [
      'of a run only its validator rejected',
      document({
        reason: 'validate',
        validateExit: 1,
        files: [file('a.js')],
        dispatches: [start('pass', ['a.js'])],
      }),
      /has no red test file.*reason=validate.*validator rejected/s,
    ],
  ])('refuses a document %s', async (_what, content, message) => {
    await expect(read(content)).rejects.toThrow(message);
  });

  it('refuses a directory and a path without a document', async () => {
    await mkdir(join(dir(), 'empty'));
    for (const path of ['empty', 'nowhere.json']) {
      await expect(readRedRun(join(dir(), path))).rejects.toThrow(/No results document found/);
    }
  });
});

describe('redTests', () => {
  const run = (files: string[]): Parameters<typeof redTests>[1] => ({
    from: 'results.json',
    files,
    besides: [],
    headed: undefined,
    dispatchMode: undefined,
  });

  it('names the files that are gone or no tests, and refuses when none is left', async () => {
    await writeTree(dir(), {
      'engine/t/browser.toml': '[DEFAULT]\nsupport-files = ["head.js"]\n["browser_a.js"]\n',
      'engine/t/browser_a.js': '',
      'engine/t/head.js': '',
      'engine/t/browser_unlisted.js': '',
    });
    const engine = join(dir(), 'engine');
    const gone = ['t/browser_deleted.js', 't/head.js', 't/browser_unlisted.js'];
    expect(await redTests(engine, run(['t/browser_a.js', ...gone]))).toEqual({
      tests: ['t/browser_a.js'],
      gone,
    });
    await expect(redTests(engine, run(gone))).rejects.toThrow(/None of the red files.*t\/head\.js/);
  });
});
