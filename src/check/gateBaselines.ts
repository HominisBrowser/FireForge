// SPDX-License-Identifier: EUPL-1.2
/**
 * What a lane of a full gate leaves for the controls that follow it, as
 * `green.json` in the lane's output directory: for each workspace that ran
 * tests of it, the invocations it passed there with nothing unexpected, the
 * engine directory, the engine tree and the build they tested and whether
 * they ran with a window.
 *
 * A control whose test file a lane passed that way, on the engine the control
 * is about to mutate, has its unmutated run already: the controls read these
 * files instead of running the same tests again. The file lies with the
 * lane's output, so a lane that runs again replaces it. A gate that continues
 * an earlier run of its commit finds what the lanes it does not repeat left
 * ({@link readGreens}), and a deep or a feedback run what the lanes of the
 * commit's landing gate left ({@link earlierGreens}). Whether a file still
 * speaks for the engine is judged where it is used (`adoptBaselines` of the
 * test module).
 *
 * A green of an earlier run counts only in the kind of login session it was
 * made in ({@link loginSession}).
 */
import { join } from 'node:path';

import { toError } from '../kernel/errors.js';
import { readJsonIfExists, writeJson } from '../kernel/json.js';
import { verbose } from '../kernel/log.js';
import { loginSession } from '../kernel/process/loginSession.js';
import { s } from '../kernel/schema.js';
import type { Project } from '../project/project.js';
import type { GreenRun } from '../test/control.js';
import { gateDir, type GateEntry, isRecorded, outputName } from './record.js';

const GREEN_FILE = 'green.json';

const greensSchema = s.array(
  s.object({
    from: s.string({ min: 1 }),
    engineDir: s.string({ min: 1 }),
    tree: s.string({ min: 1 }),
    headed: s.boolean(),
    // A record without the build it tested is not eligible.
    build: s.string({ min: 1 }),
    /** The kind of login session it ran in ({@link loginSession}). */
    session: s.string({ min: 1 }),
    dispatches: s.array(
      s.object({
        suite: s.enum(['mochitest', 'xpcshell', 'generic']),
        paths: s.array(s.string()),
        restart: s.boolean(),
      })
    ),
  })
);

/** Stands for a session macOS did not name: it equals none, itself included. */
const UNKNOWN_SESSION = 'unknown';

/** What an entry passed, and the kind of login session it ran in. */
interface KeptGreen {
  green: GreenRun;
  made: string;
}

/** The records an entry's output directory holds of it, as {@link recordGreens} wrote them. */
async function greensIn(dir: string, id: string): Promise<KeptGreen[]> {
  const kept = await readJsonIfExists(join(dir, GREEN_FILE), greensSchema).catch(() => undefined);
  return (kept ?? [])
    .filter(({ from }) => from === id)
    .map(({ session: made, ...green }) => ({ green, made }));
}

/**
 * Keeps what a lane passed beside its output. A file that cannot be written
 * only means the controls run their own unmutated tests.
 *
 * @param artifacts - The lane's output directory
 * @param greens - What the lane passed in each workspace that ran tests of it
 */
export async function recordGreens(artifacts: string, greens: readonly GreenRun[]): Promise<void> {
  const [first] = greens;
  if (first === undefined) return;
  try {
    // Without a name the greens still count in this run, and in no later one.
    const made = (await loginSession()) ?? UNKNOWN_SESSION;
    await writeJson(
      join(artifacts, GREEN_FILE),
      greens.map((green) => ({ ...green, session: made }))
    );
  } catch (error: unknown) {
    verbose(`What ${first.from} passed was not kept for the controls: ${toError(error).message}`);
  }
}

/**
 * What the lanes and stress runs among `entries` passed, for the controls of
 * the same gate: the records of each entry that passed and left some.
 *
 * @param dir - The run's directory of outputs
 * @param entries - The entries that ended so far, run in this gate or taken from the run being continued
 * @param options - `reused`: the IDs of the entries taken from an earlier run, which count only in their own workspace and in a login session like theirs
 */
export async function readGreens(
  dir: string,
  entries: readonly GateEntry[],
  options: { reused?: ReadonlySet<string> } = {}
): Promise<GreenRun[]> {
  const found: GreenRun[] = [];
  for (const entry of entries) {
    if (!isRecorded(entry) || entry.status !== 'pass' || entry.artifacts === undefined) continue;
    const greens = await greensIn(join(dir, entry.artifacts), entry.id);
    if (options.reused?.has(entry.id) === true) {
      found.push(...(await madeEarlier(greens)));
      continue;
    }
    for (const { green } of greens) {
      const currentRun = green.build !== 'interrupted' && green.build !== 'unbuilt';
      found.push({ ...green, currentRun });
    }
  }
  return found;
}

/** The greens of an earlier run that count in this login session, marked as of an earlier run. */
async function madeEarlier(greens: readonly KeptGreen[]): Promise<GreenRun[]> {
  if (greens.length === 0) return [];
  const now = await loginSession();
  return greens.flatMap(({ green, made }) =>
    made === now && made !== UNKNOWN_SESSION ? [{ ...green, currentRun: false }] : []
  );
}

/**
 * What lanes and stress runs passed in the last full gate of a commit in this
 * checkout, for the controls of a later run of the same commit that does not
 * run those entries. Read it before the commit's directory is prepared for
 * that run, which may empty it. An entry that was red leaves no record, so a
 * record speaks for the entry's last run there.
 *
 * @param project - The project
 * @param commit - The commit
 * @param ids - The entries asked about; the caller leaves out those that were red since they passed
 */
export async function earlierGreens(
  project: Project,
  commit: string,
  ids: readonly string[]
): Promise<GreenRun[]> {
  const dir = gateDir(project, commit);
  const kept = await Promise.all(
    ids.filter((id) => isRecorded({ id })).map((id) => greensIn(join(dir, outputName({ id })), id))
  );
  return madeEarlier(kept.flat());
}
