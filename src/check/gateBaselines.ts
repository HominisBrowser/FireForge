// SPDX-License-Identifier: EUPL-1.2
/**
 * What a lane of a full gate leaves for the controls that follow it, as
 * `green.json` in the lane's output directory: for each workspace that ran
 * tests of it, the invocations it passed there with nothing unexpected, the
 * engine directory, the engine tree and the build they tested and whether
 * they ran with a window.
 *
 * A control whose test file a lane of the same gate passed that way, on the
 * engine the control is about to mutate, has its unmutated run already: the
 * controls read these files instead of running the same tests again. The
 * file lies with the lane's output, so a lane that runs again replaces it,
 * and a gate that continues an earlier run of its commit finds what the
 * lanes it does not repeat left. Whether a file still speaks for the engine
 * is judged where it is used (`adoptBaselines` of the test module).
 */
import { join } from 'node:path';

import { toError } from '../kernel/errors.js';
import { readJsonIfExists, writeJson } from '../kernel/json.js';
import { verbose } from '../kernel/log.js';
import { s } from '../kernel/schema.js';
import type { GreenRun } from '../test/control.js';
import type { GateEntry } from './record.js';

const GREEN_FILE = 'green.json';

const greensSchema = s.array(
  s.object({
    from: s.string({ min: 1 }),
    engineDir: s.string({ min: 1 }),
    tree: s.string({ min: 1 }),
    headed: s.boolean(),
    // A record without the build it tested is not eligible.
    build: s.string({ min: 1 }),
    dispatches: s.array(
      s.object({
        suite: s.enum(['mochitest', 'xpcshell', 'generic']),
        paths: s.array(s.string()),
        restart: s.boolean(),
      })
    ),
  })
);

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
    await writeJson(join(artifacts, GREEN_FILE), greens);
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
 * @param options - Optional set of reused entry IDs from an earlier run (ineligible for cross-workspace adoption)
 */
export async function readGreens(
  dir: string,
  entries: readonly GateEntry[],
  options: { reused?: ReadonlySet<string> } = {}
): Promise<GreenRun[]> {
  const found: GreenRun[] = [];
  for (const entry of entries) {
    const lane = entry.id.startsWith('lane:') || entry.id.startsWith('stress:');
    if (!lane || entry.status !== 'pass' || entry.artifacts === undefined) continue;
    const greens = await readJsonIfExists(
      join(dir, entry.artifacts, GREEN_FILE),
      greensSchema
    ).catch(() => undefined);
    for (const green of greens ?? []) {
      if (green.from !== entry.id) continue;
      const currentRun =
        options.reused?.has(entry.id) !== true &&
        green.build !== 'interrupted' &&
        green.build !== 'unbuilt';
      found.push({ ...green, currentRun });
    }
  }
  return found;
}
