// SPDX-License-Identifier: EUPL-1.2
/**
 * The test files a change can affect, found without a workspace: what a
 * builder runs for feedback before the gate judges the whole.
 *
 * The change is what differs between a base revision and the working tree,
 * uncommitted and new files included. A test file the project holds, listed
 * by a test manifest it holds, is affected when one of these is so:
 *
 * - the test file itself changed;
 * - what it takes changed, by the rule a control's proof reads (`proofs.ts`):
 *   the part that applies to it of its directory's manifests and of those
 *   above that list it, what that installs, the scripts it loads, and where
 *   that cannot be read the whole directory. A change inside functions of a
 *   script it loads counts when it reaches one of them (`headFunctions.ts`);
 * - a file a declared negative control patches changed, and the control's
 *   `test` selects it;
 * - a path the project maps to tests (`test.affected`) changed.
 *
 * What it does not see: product code that no control and no mapping names,
 * a test elsewhere that a changed module breaks, and a test the project does
 * not hold (it comes with the pinned Firefox) unless a control or a mapping
 * names its file.
 */
import { join, posix as posixPath, relative } from 'node:path';

import { captureWorktree } from '../git/capture.js';
import { changedPaths } from '../git/diff.js';
import { readBlobs } from '../git/objects.js';
import { mergeBase, resolveRevision } from '../git/repo.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { globToRegExp, matchesGlob } from '../kernel/glob.js';
import type { JsonObject } from '../kernel/json.js';
import { firstFew } from '../kernel/text.js';
import { mutationRoots } from '../mode/changes.js';
import { listTests } from '../mozbuild/testManifest.js';
import type { Project } from '../project/project.js';
import { controlDiffPaths } from '../test/controlDiff.js';
import { isGlob, normalizeRequest } from '../test/plan.js';
import { engineOf, heldAt, heldFiles, posix, repositoryPath, type Root } from './proofMapping.js';
import { testReach } from './proofs.js';
import { VERIFIED_REF } from './record.js';
import { isManifestName } from './testDirectory.js';

/** Why a test file is affected. */
export type AffectedReason =
  /** The test file itself changed. */
  | { kind: 'changed' }
  /**
   * A file it takes changed: the repository path, relative to the project.
   * With `function`, only functions of it changed and the test reaches this one.
   */
  | { kind: 'loads'; path: string; function?: string }
  /** A declared control that patches a changed file selects it. */
  | { kind: 'control'; id: string }
  /** A `test.affected` entry whose `paths` glob matched a changed path selects it. */
  | { kind: 'mapped'; glob: string };

/** One affected test file. */
export interface AffectedTest {
  /** The engine-relative path `fireforge test` takes. */
  path: string;
  reasons: AffectedReason[];
}

/** What a change affects. */
export interface Affected {
  /** The revision the change is counted from, as given or as found. */
  since: string;
  /** How many paths differ between it and the working tree. */
  changed: number;
  /** The affected test files, in path order. */
  tests: AffectedTest[];
  /** What could not be judged, one sentence each. */
  notes: string[];
}

/** How a reason reads on a line. */
export function describeReason(reason: AffectedReason): string {
  switch (reason.kind) {
    case 'changed':
      return 'changed';
    case 'loads':
      return `loads ${reason.path}${reason.function === undefined ? '' : ` ${reason.function}()`}`;
    case 'control':
      return `control ${reason.id}`;
    case 'mapped':
      return `mapped ${reason.glob}`;
  }
}

const refused = (code: string, message: string, hint?: string): FireForgeError =>
  new FireForgeError(code, message, {
    exitCode: ExitCode.GENERAL_ERROR,
    ...(hint === undefined ? {} : { hint }),
  });

/** The commit the change is counted from, and its tree. */
async function baseOf(
  repository: string,
  since: string | undefined
): Promise<{ label: string; tree: string }> {
  if (since !== undefined) {
    const tree = await resolveRevision(repository, since, 'tree');
    if (tree === undefined) {
      throw new FireForgeError('invalid-argument', `--since ${since} is not a revision.`, {
        exitCode: ExitCode.INVALID_ARGUMENT,
      });
    }
    return { label: since, tree };
  }
  const hint = 'Pass --since <rev> to name where the change starts.';
  const verified = await resolveRevision(repository, VERIFIED_REF, 'commit');
  if (verified === undefined) {
    throw refused('affected-base-missing', `${VERIFIED_REF} is not set in this repository.`, hint);
  }
  const base = await mergeBase(repository, 'HEAD', verified);
  const tree = base === undefined ? undefined : await resolveRevision(repository, base, 'tree');
  if (base === undefined || tree === undefined) {
    throw refused(
      'affected-base-missing',
      `HEAD and ${VERIFIED_REF} share no history, so there is no merge base.`,
      hint
    );
  }
  return { label: base.slice(0, 12), tree };
}

/**
 * The test files a manifest of the checkout lists and the checkout holds, by
 * engine path, with the repository path each is held at.
 *
 * @param repository - The repository's top directory
 * @param tree - The tree read
 * @param roots - The roots of the checkout, their directories as repository paths
 */
export async function ownedTests(
  repository: string,
  tree: string,
  roots: readonly Root[]
): Promise<Map<string, string>> {
  const { files, manifests } = await heldFiles(repository, tree, roots);
  const specs = [...manifests].map((path) => `${tree}:${path}`);
  const blobs = await readBlobs(repository, specs);
  const owned = new Map<string, string>();
  for (const path of manifests) {
    const root = roots.find((one) => path.startsWith(`${one.directory}/`));
    const bytes = blobs.get(`${tree}:${path}`);
    if (root === undefined || bytes === undefined) continue;
    for (const test of listTests(engineOf(root, path), bytes.toString('utf8'))) {
      const held = roots
        .map((one) => heldAt(one, test))
        .find((at) => at !== undefined && files.has(at));
      if (held !== undefined) owned.set(test, held);
    }
  }
  return owned;
}

/**
 * The tests a declared `test` or a mapped `tests` entry selects: a glob by
 * the owned tests it matches, a directory or a manifest by the owned tests
 * below it, a file as itself: the project may not hold it, and a manifest whose
 * name does not say that it is one stands for the tests it lists.
 *
 * @param spec - The declared path, glob, directory or manifest
 * @param owned - From {@link ownedTests}
 * @throws What the test planner throws for a path it refuses
 */
export function selectTests(spec: string, owned: ReadonlyMap<string, string>): string[] {
  const path = normalizeRequest(spec);
  if (isGlob(path)) {
    const pattern = globToRegExp(path);
    return [...owned.keys()].filter((test) => pattern.test(test));
  }
  const name = posixPath.basename(path);
  const below = (directory: string): string[] =>
    [...owned.keys()].filter((test) => directory === '.' || test.startsWith(`${directory}/`));
  if (!/\.[^./]+$/.test(name)) return below(path);
  return isManifestName(path) ? below(posixPath.dirname(path)) : [path];
}

/** The project files a control's diff patches, as paths relative to the project. */
function patchedFiles(
  project: Project,
  roots: readonly Root[],
  bytes: Uint8Array | undefined
): string[] | undefined {
  if (bytes === undefined) return undefined;
  const engine = controlDiffPaths(bytes, {
    engineDirs: [join(project.root, 'engine')],
    pool: project.host.workspaces,
    roots,
  });
  return engine?.flatMap((path) => roots.flatMap((root) => heldAt(root, path) ?? []));
}

/** Adds a reason to a test, unless it has the same one. */
function addReason(
  found: Map<string, AffectedReason[]>,
  test: string,
  reason: AffectedReason
): void {
  const reasons = found.get(test) ?? [];
  const text = describeReason(reason);
  if (!reasons.some((have) => describeReason(have) === text)) reasons.push(reason);
  found.set(test, reasons);
}

async function addControlAffected(
  project: Project,
  context: {
    repository: string;
    head: string;
    at: (path: string) => string;
    projectRoots: readonly { directory: string; engine: string }[];
    changed: readonly string[];
    select: (spec: string, owner: string) => Promise<string[]>;
    found: Map<string, AffectedReason[]>;
    /** Receives the changed paths a test is named for. */
    led: Set<string>;
    notes: string[];
  }
): Promise<void> {
  const controls = project.config.gate?.controls ?? [];
  const diffSpecs = controls.map((control) => `${context.head}:${context.at(control.diff)}`);
  const diffBlobs =
    diffSpecs.length === 0
      ? new Map<string, Buffer>()
      : await readBlobs(context.repository, diffSpecs);
  for (let i = 0; i < controls.length; i += 1) {
    const control = controls[i];
    if (control === undefined || control.test === undefined) continue;
    const diff = diffBlobs.get(diffSpecs[i] ?? '');
    const patched = patchedFiles(project, context.projectRoots, diff);
    if (patched === undefined) {
      context.notes.push(
        `control ${control.id}: its diff cannot be read, so it names no affected test`
      );
      continue;
    }
    const guarded = context.changed.filter((path) => patched.includes(path));
    if (guarded.length === 0) continue;
    for (const path of guarded) context.led.add(path);
    for (const test of await context.select(control.test, `control ${control.id}`)) {
      addReason(context.found, test, { kind: 'control', id: control.id });
    }
  }
}

/**
 * The test files a change affects.
 *
 * @param project - A source-mode project in a git repository
 * @param options - `since`: the revision the change is counted from, by default the merge base of HEAD and the verified commit
 * @throws `affected-base-missing` without `since` when there is no verified commit or merge base
 */
export async function affectedTests(
  project: Project,
  options: { since?: string } = {}
): Promise<Affected> {
  const repository = project.checkout.worktree;
  if (project.mode !== 'source' || repository === undefined) {
    throw refused(
      'affected-needs-source',
      '--affected needs a source-mode project in a git repository.',
      'In patch mode the changes are held in the patch queue, where no file stands for one test.'
    );
  }
  const offset = posix(relative(repository, project.root));
  const at = (path: string): string => repositoryPath(offset, path);
  const base = await baseOf(repository, options.since);
  const head = await captureWorktree(repository);
  const inRepository = await changedPaths(repository, base.tree, head);
  const changed = inRepository
    .filter((path) => offset === '' || path.startsWith(`${offset}/`))
    .map((path) => (offset === '' ? path : path.slice(offset.length + 1)));
  const notes: string[] = [];
  const result = (found: Map<string, AffectedReason[]>): Affected => ({
    since: base.label,
    changed: changed.length,
    tests: [...found]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([path, reasons]) => ({
        path,
        reasons: [...reasons].sort(
          (a, b) => Number(b.kind === 'changed') - Number(a.kind === 'changed')
        ),
      })),
    notes,
  });
  const found = new Map<string, AffectedReason[]>();
  if (changed.length === 0) return result(found);

  const projectRoots = (await mutationRoots(project)).map(({ directory, engine }) => ({
    directory: posix(directory),
    engine,
  }));
  const roots = projectRoots.map((root) => ({ ...root, directory: at(root.directory) }));
  let owned: Promise<Map<string, string>> | undefined;
  const ownedOnce = (): Promise<Map<string, string>> =>
    (owned ??= ownedTests(repository, head, roots));
  const select = async (spec: string, why: string): Promise<string[]> => {
    const tests = selectTests(spec, await ownedOnce());
    if (tests.length === 0) notes.push(`${why} selects no test the project holds: ${spec}`);
    return tests;
  };

  const led = new Set<string>();
  // A test's own files and what it takes, read by the rule a control's proof reads.
  const relevant = inRepository.filter((path) =>
    roots.some((root) => path.startsWith(`${root.directory}/`))
  );
  if (relevant.length > 0) {
    const tests = await ownedOnce();
    const reach = await testReach(project, { base: base.tree, head }, true);
    const reached = await reach(relevant, [...tests.keys()]);
    for (const [test, paths] of reached) {
      const own = tests.get(test);
      for (const { path: held, functions } of paths) {
        const path = offset === '' ? held : held.slice(offset.length + 1);
        led.add(path);
        if (held === own) addReason(found, test, { kind: 'changed' });
        else if (functions === undefined) addReason(found, test, { kind: 'loads', path });
        else
          for (const name of functions)
            addReason(found, test, { kind: 'loads', path, function: name });
      }
    }
  }

  // A control names the product file its test guards — read all diffs in one batched cat-file call.
  await addControlAffected(project, {
    repository,
    head,
    at,
    projectRoots,
    changed,
    select,
    found,
    led,
    notes,
  });

  // A project maps the product code no control reaches.
  for (const entry of project.config.test.affected ?? []) {
    const glob = entry.paths.find((pattern) =>
      changed.some((path) => matchesGlob(path, pattern, { basename: true }))
    );
    if (glob === undefined) continue;
    for (const path of changed) {
      if (entry.paths.some((pattern) => matchesGlob(path, pattern, { basename: true }))) {
        led.add(path);
      }
    }
    for (const spec of entry.tests) {
      for (const test of await select(spec, `test.affected ${glob}`)) {
        addReason(found, test, { kind: 'mapped', glob });
      }
    }
  }
  const alone = changed.filter(
    (path) => !led.has(path) && projectRoots.some((root) => path.startsWith(`${root.directory}/`))
  );
  if (alone.length > 0) {
    notes.push(
      `${alone.length} changed file(s) lead to no test: ${firstFew(alone, SHOWN_ALONE)}. ` +
        `Name their tests in test.affected, or run them yourself.`
    );
  }
  return result(found);
}

/**
 * The lines a person reads: one per affected test file with its reasons, or
 * the one line that says nothing is affected.
 *
 * @param result - What {@link affectedTests} found
 */
export function renderAffected(result: Affected): string[] {
  if (result.tests.length === 0) {
    return [
      `No test file is affected by the ${result.changed} path(s) changed since ${result.since}.`,
    ];
  }
  return result.tests.map((test) => {
    const shown = test.reasons.slice(0, SHOWN_REASONS).map(describeReason);
    const more = test.reasons.length - shown.length;
    return `${test.path}  (${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''})`;
  });
}

/** Reasons a line names before it counts the rest. */
const SHOWN_REASONS = 3;

/** Changed files without a test named in one note. */
const SHOWN_ALONE = 10;

/** Counts how many affected tests each non-self reason pulled in, widest first. */
export function topAffectedReasons(
  result: Affected,
  limit = 5
): { reason: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const test of result.tests) {
    const seen = new Set<string>();
    for (const reason of test.reasons) {
      if (reason.kind === 'changed') continue;
      const label = describeReason(reason);
      if (seen.has(label)) continue;
      seen.add(label);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, limit)
    .map(([reason, count]) => ({ reason, count }));
}

/**
 * What a change affects, as a document.
 *
 * @param result - What {@link affectedTests} found
 */
export function affectedJson(result: Affected): JsonObject {
  return {
    since: result.since,
    changed: result.changed,
    tests: result.tests.map((test) => ({
      path: test.path,
      reasons: test.reasons.map((reason) => ({ ...reason })),
    })),
    notes: result.notes,
  };
}
