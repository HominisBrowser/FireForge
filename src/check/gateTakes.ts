// SPDX-License-Identifier: EUPL-1.2
/**
 * What a lane or a stress run takes from the checkout beyond its `paths`,
 * for the rule that decides whether it is owed since a commit
 * (`gateLanes.ts`).
 *
 * - The files its validator command and its environment name: a word of the
 *   command or a value of the environment, or the value of a `--name=value`
 *   word, that is a path of the repository, relative to the project's root
 *   (where the validator runs) or absolute. A word with a placeholder of the
 *   entry's output directory names no file of the checkout. A named directory
 *   takes everything below it.
 * - What each of its test files takes, by the rule a control's proof reads
 *   and `test --affected` lists by (`testReach` in `proofs.ts`): the test
 *   itself, the part that applies to it of its directory's manifests and of
 *   those above that list it, what that installs from wherever it lies, the
 *   scripts it loads and the files they name, and the manifests and
 *   `moz.build` files above it. A project without a source root keeps the
 *   engine's changes in its patch queue, where no file is one test's, so
 *   there every test takes the whole queue.
 *
 * Where what the tests take cannot be read, the entry is owed: a declared
 * test file the checkout does not hold (in a project with a source root,
 * whose tests the checkout holds), a declaration that selects no test file
 * the checkout holds, a declaration the test planner refuses, or anything git
 * cannot read.
 */
import { isAbsolute, join, posix as posixPath, relative } from 'node:path';

import { ARTIFACTS_PLACEHOLDER, type GateLane, LANE_PLACEHOLDER } from '../config/schema/gate.js';
import { resolveRevision } from '../git/repo.js';
import { toError } from '../kernel/errors.js';
import { toPosixPath } from '../kernel/fs.js';
import { mutationRoots } from '../mode/changes.js';
import type { Project } from '../project/project.js';
import { isGlob, normalizeRequest } from '../test/plan.js';
import { ownedTests, selectTests } from './affected.js';
import type { Declared } from './gateEntries.js';
import type { Head } from './gateHead.js';
import { repositoryPath } from './proofMapping.js';
import { type TestReach, testReach } from './proofs.js';
import { isManifestName } from './testDirectory.js';

/**
 * The declared lane or stress run behind a `kind:id`, as `fireforge.json` holds it.
 *
 * @param project - The project
 * @param id - `kind:id`
 */
export function declaredLane(project: Project, id: string): GateLane | undefined {
  const gate = project.config.gate;
  const [kind, name] = id.split(':');
  const list = kind === 'lane' ? gate?.lanes : kind === 'stress' ? gate?.stress : undefined;
  return list?.find((entry) => entry.id === name);
}

/** The value a word of a command names: the whole word, or what follows `=` in a `--name=value` word. */
function namedBy(word: string): string | undefined {
  if (word.includes(ARTIFACTS_PLACEHOLDER) || word.includes(LANE_PLACEHOLDER)) return undefined;
  const option = /^-[^=]*=(.+)$/.exec(word);
  if (option !== null) return option[1];
  return word === '' || word.startsWith('-') ? undefined : word;
}

/**
 * The repository paths the validator command and the environment of a lane
 * or a stress run name. A word that names no path of the repository yields
 * one that no change matches.
 *
 * @param project - The project
 * @param repository - The repository's top directory
 * @param id - `kind:id`
 */
export function namedFiles(project: Project, repository: string, id: string): string[] {
  const lane = declaredLane(project, id);
  if (lane === undefined) return [];
  const words = [...(lane.validate?.command ?? []), ...Object.values(lane.env ?? {})];
  const named = new Set<string>();
  for (const word of words) {
    const value = namedBy(word);
    if (value === undefined) continue;
    const path = toPosixPath(
      relative(repository, isAbsolute(value) ? value : join(project.root, value))
    );
    if (path === '' || path === '..' || path.startsWith('../') || isAbsolute(path)) continue;
    named.add(posixPath.normalize(path));
  }
  return [...named];
}

/**
 * The first changed path that is one of `named` or lies below one.
 *
 * @param named - From {@link namedFiles}
 * @param changed - Changed repository paths
 */
export const namedChange = (
  named: readonly string[],
  changed: readonly string[]
): string | undefined =>
  changed.find((path) => named.some((name) => path === name || path.startsWith(`${name}/`)));

/** Judges what one entry's tests take: why it is owed since a commit, or undefined when they take nothing that changed. */
export type TakesJudge = (
  entry: Declared,
  base: { commit: string; proved: string },
  changed: readonly string[]
) => Promise<string | undefined>;

/**
 * Starts judging what the test files of entries take, for one gated commit.
 * What the checkout holds is read once, and what tests reach once per base.
 *
 * @param project - The project
 * @param head - The gated commit
 */
export function testTakes(project: Project, head: Head): TakesJudge {
  const prefix = toPosixPath(relative(head.repository, project.root));
  const at = (path: string): string => repositoryPath(prefix, path);
  let held:
    | Promise<{ roots: { directory: string; engine: string }[]; owned: Map<string, string> }>
    | undefined;
  const checkout = (): NonNullable<typeof held> =>
    (held ??= (async () => {
      const roots = (await mutationRoots(project)).map(({ directory, engine }) => ({
        directory: at(directory),
        engine,
      }));
      return { roots, owned: await ownedTests(head.repository, head.tree, roots) };
    })());
  const reaches = new Map<string, Promise<TestReach>>();
  return async (entry, { commit, proved }, changed) => {
    try {
      const { roots, owned } = await checkout();
      const sourceRoot = roots.some((root) => root.engine === '');
      if (!sourceRoot) {
        const queue = at(relative(project.root, project.paths.patches));
        const patched = changed.find((path) => path.startsWith(`${queue}/`));
        if (patched !== undefined) {
          return `${patched}, in the patch queue, changed since ${proved}, and any test can take what the queue patches`;
        }
      }
      const tests = new Set<string>();
      for (const spec of entry.tests ?? []) {
        const selected = selectTests(spec, owned);
        const request = normalizeRequest(spec);
        const file = !isGlob(request) && /\.[^./]+$/.test(request) && !isManifestName(request);
        if (sourceRoot && (selected.length === 0 || (file && !owned.has(request)))) {
          return `${spec} names no test file the checkout holds, so what its tests take since ${proved} cannot be read`;
        }
        for (const test of selected) tests.add(test);
      }
      if (tests.size === 0) return undefined;
      const tree = await resolveRevision(head.repository, commit, 'tree');
      if (tree === undefined) return `the tree of ${proved} cannot be read`;
      const inRoots = changed.filter((path) =>
        roots.some((root) => path.startsWith(`${root.directory}/`))
      );
      if (inRoots.length === 0) return undefined;
      const reach = reaches.get(tree) ?? testReach(project, { base: tree, head: head.tree });
      reaches.set(tree, reach);
      for (const [test, paths] of await (
        await reach
      )(inRoots, [...tests])) {
        const [first] = paths;
        if (first !== undefined)
          return `${first.path}, which ${test} takes, changed since ${proved}`;
      }
      return undefined;
    } catch (error: unknown) {
      return `what its tests take since ${proved} cannot be read (${toError(error).message.split('\n')[0] ?? ''})`;
    }
  };
}
