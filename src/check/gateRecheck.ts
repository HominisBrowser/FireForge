// SPDX-License-Identifier: EUPL-1.2
/**
 * A second look at scenes that changed (`scenes.recheckChanged`). A picture can
 * differ once because the browser had not finished painting. So when only the
 * pixels of a few scenes differ, the test files that wrote them run once more,
 * by themselves, and write into a directory of their own. A scene whose second
 * picture matches the baseline was not changed by the commit: that picture
 * takes the place of the first, and the lane's line names the scene. Any other
 * scene keeps the picture the whole lane wrote and its validator judged.
 *
 * Which file wrote a scene is read from the clock: the picture was written
 * while that file ran. Files that ran side by side in several browsers are then
 * all run. When a scene has no such file, nothing runs and the change stands.
 */
import { basename, join } from 'node:path';

import { DEFAULT_RECHECK_CHANGED_MAX } from '../config/schema/gate.js';
import { copyFile, ensureDir, move, pathInfo, remove } from '../kernel/fs.js';
import { info } from '../kernel/log.js';
import type { Project } from '../project/project.js';
import { compareScenes, sceneFile, type ScenesDocument } from '../scenes/compare.js';
import type { FileResult, TestRunResult } from '../test/run.js';
import { compareLaneScenes, laneScenesDocument, scenesDir, type ScenesLane } from './gateScenes.js';
import type { GateEntry } from './record.js';

/** Where the second run writes, in the lane's output directory. */
const RECHECK_DIR = 'recheck';
/** Where the first pictures of the scenes it cleared are kept. */
const FIRST_DIR = 'recheck-first';
/** How far apart the clock of the harness and that of the file system may be. */
const CLOCK_SLACK_MS = 1_000;

/** What the second look came to. */
export interface Recheck {
  /** The lane's scenes, with the pictures that take the place of others in it. */
  scenes: GateEntry['scenes'];
  /** The second run, when it was red: the lane is red with it. */
  red?: TestRunResult;
  /** What the lane's line says of it. */
  note: string;
}

/** The files that ran when each picture was written, or undefined when one was written while none did. */
export function filesAt(
  files: readonly Pick<FileResult, 'test' | 'durationMs' | 'endedAt'>[],
  writtenAt: readonly number[]
): string[] | undefined {
  const found = new Set<string>();
  for (const at of writtenAt) {
    const ran = files.filter(
      ({ durationMs, endedAt }) =>
        durationMs !== undefined &&
        endedAt !== undefined &&
        at >= endedAt - durationMs - CLOCK_SLACK_MS &&
        at <= endedAt + CLOCK_SLACK_MS
    );
    if (ran.length === 0) return undefined;
    for (const { test } of ran) found.add(test);
  }
  return [...found].sort();
}

/** The scenes to look at again, or undefined when the comparison calls for no second look. */
function scenesToRecheck(lane: ScenesLane, document: ScenesDocument): string[] | undefined {
  const { counts, changed } = document;
  if (!lane.scenes.recheckChanged || changed.length === 0) return undefined;
  if (counts.resized + counts.added + counts.removed > 0) return undefined;
  const max = lane.scenes.recheckChangedMax ?? DEFAULT_RECHECK_CHANGED_MAX;
  if (max > 0 && changed.length > max) {
    info(
      `scenes: lane:${lane.id} had ${changed.length} changed scene(s), above recheckChangedMax (${max}); none is taken again.`
    );
    return undefined;
  }
  return changed.map(({ name }) => name);
}

/**
 * Takes the changed scenes of a lane that passed once more, when the lane asks
 * for that and nothing but pixels differ.
 *
 * @param project - The project
 * @param lane - The lane and its `scenes` declaration
 * @param first - The lane's output directory, its run and what its scenes came to
 * @param against - What the lane is compared for: the commit of a full gate, or the override of a feedback run
 * @param runFiles - Runs test files the way the lane does, writing into the directory it is given
 */
export async function recheckScenes(
  project: Project,
  lane: ScenesLane,
  first: { artifacts: string; result: TestRunResult; scenes: GateEntry['scenes'] },
  against: { head: { commit: string; tree: string } | undefined; baseline: string | undefined },
  runFiles: (files: readonly string[], output: string) => Promise<TestRunResult>
): Promise<Recheck> {
  const { artifacts, result } = first;
  const stands: Recheck = { scenes: first.scenes, note: '' };
  const output = join(artifacts, RECHECK_DIR);
  const aside = join(artifacts, FIRST_DIR);
  await Promise.all([remove(output), remove(aside)]);
  const document = first.scenes === undefined ? undefined : await laneScenesDocument(artifacts);
  const names = document === undefined ? undefined : scenesToRecheck(lane, document);
  if (names === undefined || typeof document?.before !== 'string') return stands;

  const taken = scenesDir(lane, artifacts);
  const written = await Promise.all(names.map((name) => pathInfo(sceneFile(taken, name))));
  const files = filesAt(
    result.dispatches.flatMap((dispatch) => dispatch.files),
    written.map((picture) => picture?.mtimeMs ?? 0)
  );
  if (files === undefined) {
    info(
      `scenes: lane:${lane.id} had ${names.length} changed scene(s); which test wrote them is not known, so none is taken again.`
    );
    return stands;
  }
  info(
    `scenes: lane:${lane.id} had ${names.length} changed scene(s); running ${files.map((file) => basename(file)).join(', ')} again to take them once more.`
  );
  const again = scenesDir(lane, output);
  await ensureDir(again);
  const second = await runFiles(files, output);
  if (!second.pass) {
    return {
      ...stands,
      red: second,
      note: `, when its changed scenes were taken again (${output})`,
    };
  }

  const compared = await compareScenes(document.before, again, lane.scenes);
  const differs = new Set(
    [compared.changed, compared.resized].flatMap((scenes) => scenes.map(({ name }) => name))
  );
  const cleared: string[] = [];
  for (const name of names) {
    const picture = sceneFile(again, name);
    if (differs.has(name) || (await pathInfo(picture)) === undefined) continue;
    await ensureDir(aside);
    await move(sceneFile(taken, name), sceneFile(aside, name));
    await copyFile(picture, sceneFile(taken, name));
    cleared.push(name);
  }
  if (cleared.length === 0) return stands;
  return {
    scenes: await compareLaneScenes(project, lane, artifacts, against.head, against.baseline),
    note: `, scenes-unsteady=${cleared.length} (${cleared.join(', ')}: changed once, then as in the baseline)`,
  };
}
