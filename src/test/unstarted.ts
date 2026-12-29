// SPDX-License-Identifier: EUPL-1.2
/**
 * The files a browser never started. A test file that hangs or closes the
 * browser ends it for every file planned behind it, and those are then
 * neither green nor red. They run once in a new browser, so that one run
 * names every red. The browser that ended keeps its red whatever they give,
 * and files the second browser does not start either stay unstarted.
 */
import { warn } from '../kernel/log.js';
import type { HarnessVerdict, IncompleteRun } from './classify.js';
import type { PlannedDispatch } from './plan.js';

/** What this reads of an invocation's result. */
interface Ran {
  files: { test: string; planned: boolean; started: boolean }[];
  verdict: HarnessVerdict;
}

/** What the verdict says is unfinished about a browser once `started` ran in another one; undefined when nothing is. */
function stillMissing(
  incomplete: IncompleteRun | undefined,
  started: ReadonlySet<string>
): IncompleteRun | undefined {
  if (incomplete === undefined) return undefined;
  const { unstarted = [] } = incomplete;
  const missing = unstarted.filter((file) => !started.has(file));
  const [firstUnstarted] = missing;
  const evidence = {
    ...incomplete,
    started: incomplete.started + unstarted.length - missing.length,
  };
  if (firstUnstarted !== undefined) return { ...evidence, firstUnstarted, unstarted: missing };
  const { unfinished, shutdownLine, crashLine, appExit, leaks, exitEvidence } = incomplete;
  const besides = unfinished ?? shutdownLine ?? crashLine ?? appExit ?? leaks ?? exitEvidence;
  if (besides === undefined) return undefined;
  delete evidence.firstUnstarted;
  delete evidence.unstarted;
  return evidence;
}

/**
 * The first browser's result without the files that went to the second one:
 * each file is judged once. Its note says that the browser ended early, which
 * may be all that is red about it.
 */
function withoutRest<T extends Ran>(ended: T, rest: T, early: string): T {
  const started = new Set(rest.files.filter((file) => file.started).map((file) => file.test));
  const { incomplete, note, ...verdict } = ended.verdict;
  const missing = stillMissing(incomplete, started);
  return {
    ...ended,
    files: ended.files.filter((file) => !file.planned || file.started),
    verdict: {
      ...verdict,
      note: note === undefined ? early : `${note}; ${early}`,
      ...(missing === undefined ? {} : { incomplete: missing }),
    },
  };
}

/**
 * Runs an invocation and, when its browser ended with planned files it never
 * started, those files once more in a new browser. An invocation that
 * started nothing is not continued: what kept it from starting is no test
 * file's doing. xpcshell gives each file a process of its own, so no file takes others with
 * it there.
 *
 * @param dispatch - The invocation
 * @param run - Runs an invocation; `rest` says that it continues another
 * @returns The result, and that of the second browser behind it when there was one
 */
export async function runToTheLastFile<T extends Ran>(
  dispatch: PlannedDispatch,
  run: (dispatch: PlannedDispatch, rest: boolean) => Promise<T>
): Promise<T[]> {
  const ended = await run(dispatch, false);
  const planned = ended.files.filter((file) => file.planned);
  const unstarted = planned.filter((file) => !file.started).map((file) => file.test);
  if (
    dispatch.suite !== 'mochitest' ||
    unstarted.length === 0 ||
    unstarted.length === planned.length
  ) {
    return [ended];
  }
  const early = `the browser ended before ${unstarted.length} of its ${planned.length} planned test files started, the first ${unstarted[0] ?? ''}`;
  warn(`Running the files left over once in a new browser: ${early}.`);
  const rest = await run({ ...dispatch, paths: unstarted }, true);
  return [withoutRest(ended, rest, early), rest];
}
