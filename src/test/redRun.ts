// SPDX-License-Identifier: EUPL-1.2
/**
 * The red files of a recorded test run, for `fireforge test --red`: which of
 * the files a results document names were red, and which of those are still
 * tests of the source.
 */
import { join } from 'node:path';

import { usageError } from '../cli/command.js';
import { FireForgeError } from '../kernel/errors.js';
import { pathInfo, readTextIfExists } from '../kernel/fs.js';
import { parseJson } from '../kernel/json.js';
import { type Infer, s } from '../kernel/schema.js';
import { firstFew } from '../kernel/text.js';
import { type DispatchMode, Manifests, refusal, resolveTests } from './plan.js';

/** The results document a run keeps in its directory. */
export const RESULTS_FILE = 'results.json';

const keep = { unknownKeys: 'keep' } as const;

/** What `--red` reads of the results document of a test run. */
const runDocument = s.object(
  {
    schemaVersion: s.literal(1),
    verdict: s.enum(['pass', 'fail']),
    reason: s.string().optional(),
    headed: s.boolean().optional(),
    dispatchMode: s.enum(['shards', 'one-browser', 'standalone']).optional(),
    validateExit: s.int().optional(),
    files: s.array(
      s.object(
        {
          test: s.string({ min: 1 }),
          run: s.int(),
          dispatch: s.int(),
          planned: s.boolean(),
          finished: s.boolean(),
          unexpected: s.boolean(),
        },
        keep
      )
    ),
    dispatches: s.array(
      s.object(
        {
          run: s.int(),
          index: s.int(),
          rest: s.boolean().optional(),
          paths: s.array(s.string()),
          verdict: s.object(
            {
              kind: s.string(),
              incomplete: s.object({ leaks: s.array(s.string()).optional() }, keep).optional(),
            },
            keep
          ),
        },
        keep
      )
    ),
  },
  keep
);
type RunDocument = Infer<typeof runDocument>;
type RecordedFile = Pick<
  RunDocument['files'][number],
  'test' | 'planned' | 'finished' | 'unexpected'
>;

/** Whether a run with this reason judged no test: what it says of a file does not count. */
const judgedNothing = (reason: string | undefined): boolean =>
  reason === 'inconclusive' || reason === 'server-startup';

/**
 * The red files of a run: every planned file that was unexpected or did not
 * end, whether it timed out, crashed or never started. None for a pass, and
 * none for a run that judged nothing.
 *
 * @param reason - Why the run is not a pass
 * @param files - Its file records
 */
export function redFiles(reason: string | undefined, files: readonly RecordedFile[]): string[] {
  if (reason === undefined || judgedNothing(reason)) return [];
  const red = files.filter((file) => file.planned && (file.unexpected || !file.finished));
  return [...new Set(red.map((file) => file.test))].sort();
}

/** What made a run red besides its red files, which running files does not show again. */
function besidesFiles(document: RunDocument): string[] {
  const { dispatches, files, validateExit = 0 } = document;
  const red = files.filter((file) => file.planned && (file.unexpected || !file.finished));
  const uncarried = dispatches.filter((dispatch) => {
    if (dispatch.verdict.kind === 'pass') return false;
    // A browser that ended early and the one that ran its rest share a place: each has its own files.
    const rest = dispatches.find(
      (other) => other.rest === true && other.run === dispatch.run && other.index === dispatch.index
    );
    return !red.some(
      (file) =>
        file.run === dispatch.run &&
        file.dispatch === dispatch.index &&
        (dispatch.rest === true
          ? dispatch.paths.includes(file.test)
          : rest?.paths.includes(file.test) !== true)
    );
  });
  const leaks = dispatches.flatMap((dispatch) => dispatch.verdict.incomplete?.leaks ?? []);
  return [
    ...(validateExit === 0 ? [] : ['its validator rejected what the harness produced']),
    ...(leaks.length === 0 ? [] : [`processes leaked (${firstFew(leaks, 2, '; ')})`]),
    ...uncarried.map(
      (dispatch) =>
        `a start of the harness over ${dispatch.paths.length} file(s) ended ${dispatch.verdict.kind} with no red file`
    ),
  ];
}

/** A recorded run, as far as running its red files again goes. */
export interface RedRun {
  /** The results document it was read from. */
  from: string;
  /** Its red files; never empty. */
  files: string[];
  /** What else made it red. */
  besides: string[];
  /** Whether it ran with a window, when the document says. */
  headed: boolean | undefined;
  /** How its mochitest files shared browsers, when the document says. */
  dispatchMode: DispatchMode | undefined;
}

/**
 * Reads the red files of a recorded run.
 *
 * @param path - Its results document, or the directory that holds it as `results.json`
 * @throws `invalid-argument` when there is no document, it is not that of a
 *   test run, the run judged nothing, or no file of it is red;
 *   `json-invalid` when it does not parse
 */
export async function readRedRun(path: string): Promise<RedRun> {
  const from = (await pathInfo(path))?.kind === 'directory' ? join(path, RESULTS_FILE) : path;
  const hint =
    'Pass the run directory a red run printed, the directory of a lane of a gate, ' +
    'or a file that --results wrote.';
  const text = await readTextIfExists(from);
  if (text === undefined) throw usageError(`No results document found at ${from}.`, hint);
  const value = parseJson(text, { source: from, hint });
  if (typeof value === 'object' && value !== null && 'control' in value) {
    throw usageError(
      `${from} is of a negative control or of a run under a diff: its reds are those of the diff.`,
      'Run the control again, or name the test files.'
    );
  }
  const read = runDocument.validate(value);
  if (!read.ok)
    throw usageError(`${from} is not the results document of a run of test files.`, hint);
  const { reason, headed, dispatchMode, files } = read.value;
  if (judgedNothing(reason)) {
    throw usageError(
      `The run of ${from} judged nothing (reason=${reason ?? ''}), so none of its files counts as red.`,
      'Run what it ran again.'
    );
  }
  if (reason === undefined) {
    throw usageError(`${from} is of a run that passed: it has no red file.`);
  }
  const red = redFiles(reason, files);
  const besides = besidesFiles(read.value);
  if (red.length === 0) {
    throw usageError(
      `${from} has no red test file: the run is red (reason=${reason}) for something no file carries` +
        `${besides.length === 0 ? '' : `: ${besides.join('; ')}`}.`,
      'Running files cannot show it again. Run what it ran, such as "fireforge gate --lane <id>" for a lane.'
    );
  }
  return { from, files: red, besides, headed, dispatchMode };
}

/** The refusals of the planner that say a path is no test of the engine. */
const NO_TEST = new Set(['test-path-missing', 'not-a-test', 'no-tests']);

/**
 * Splits the red files of a run into those that are tests of the engine as it
 * is now, and those that are gone or no tests.
 *
 * @param engineDir - The engine that holds the source
 * @param run - The recorded run
 * @throws `no-tests` when none of them is a test any more
 */
export async function redTests(
  engineDir: string,
  run: RedRun
): Promise<{ tests: string[]; gone: string[] }> {
  const manifests = new Manifests(engineDir);
  const tests: string[] = [];
  const gone: string[] = [];
  for (const file of run.files) {
    try {
      await resolveTests(engineDir, [file], [], manifests);
      tests.push(file);
    } catch (error: unknown) {
      if (!(error instanceof FireForgeError) || !NO_TEST.has(error.code)) throw error;
      gone.push(file);
    }
  }
  if (tests.length === 0) {
    throw refusal(
      'no-tests',
      `None of the red files of ${run.from} is a test of the source any more: ${gone.join(', ')}`
    );
  }
  return { tests, gone };
}
