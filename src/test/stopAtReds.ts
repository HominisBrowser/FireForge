// SPDX-License-Identifier: EUPL-1.2
/**
 * Ending the harness of a browser test at the reds its caller waits for: a
 * negative control is caught by its expected reds and by no later one, so what
 * the file does after them, and the harness's own shutdown, is time that
 * proves nothing.
 *
 * The reds are read from the raw log while the harness writes it. The browser
 * harness logs an unexpected result there as it happens, and with it what it
 * had held back.
 */
import { readTextIfExists } from '../kernel/fs.js';
import type { HarnessVerdict } from './classify.js';
import type { PlannedDispatch } from './plan.js';
import { type AssertionFailure, parseRawTestLog, type RawTestLog } from './rawLog.js';

/** Whether the reds a running test file has shown are all its caller waits for. */
export type StopAtReds = (reds: readonly AssertionFailure[]) => boolean;

/**
 * Whether a harness's test id names a planned path.
 *
 * @param id - The id, as the harness logs it
 * @param path - The engine-relative path
 */
export const sameTest = (id: string, path: string): boolean =>
  id === path || id.endsWith(`/${path}`) || path.endsWith(`/${id}`);

/**
 * What asks whether a dispatch has shown the reds its caller waits for, or
 * undefined for one that always runs to its end: anything but one browser
 * test file. The log is parsed again only once it holds a further unexpected
 * result, and a yes stays one.
 *
 * @param stopAtReds - What the caller waits for, if anything
 * @param dispatch - The invocation
 * @param rawLog - Where its harness writes the raw log
 */
export function redsShown(
  stopAtReds: StopAtReds | undefined,
  dispatch: PlannedDispatch,
  rawLog: string
): (() => Promise<boolean>) | undefined {
  const [path] = dispatch.paths;
  if (
    stopAtReds === undefined ||
    dispatch.suite !== 'mochitest' ||
    dispatch.paths.length !== 1 ||
    path?.endsWith('.js') !== true
  ) {
    return undefined;
  }
  let read = 0;
  let met = false;
  return async () => {
    if (met) return true;
    const text = (await readTextIfExists(rawLog)) ?? '';
    if (text.length === read) return false;
    // Only an unexpected result names what was expected; from the start of a line the last look cut off.
    const fresh = text.includes('"expected"', text.lastIndexOf('\n', read - 1) + 1);
    read = text.length;
    if (!fresh) return false;
    const { unfinished, openFailures } = parseRawTestLog(text);
    const [test, ...others] = unfinished;
    if (test === undefined || others.length > 0 || !sameTest(test, path)) return false;
    met = stopAtReds(openFailures.get(test) ?? []);
    return met;
  };
}

/**
 * The verdict on a dispatch whose harness was ended at the reds: its output
 * stops in the middle, so only the raw log says how it went.
 *
 * @param raw - The raw log it left
 */
export const stoppedVerdict = (raw: RawTestLog | undefined): HarnessVerdict => ({
  kind: 'test-failures',
  unexpected: [
    ...(raw?.openFailures.values() ?? []),
    ...(raw?.results ?? []).map((result) => result.failures),
  ].flat().length,
  note: 'stopped at the expected reds',
});
