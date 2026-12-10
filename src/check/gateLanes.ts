// SPDX-License-Identifier: EUPL-1.2
/**
 * Which declared entries a gate of a commit runs, and which it leaves out.
 *
 * A lane or a stress run that declares `paths` says which repository paths
 * can affect it. It is owed only when a path that changed since the commit
 * that proved it matches one of them: the verified commit, or for a deep
 * entry the commit of the last deep pass. Everything is owed whatever the
 * paths say when there is no such commit or it is not an ancestor, when
 * `fireforge.json` changed outside `gate.controls`, when the pinned Firefox
 * or the FireForge the project pins changed (`gateRange.ts`), when every
 * lane was asked for, and when an acceptance the commit may owe stands on
 * the lane. A lane's own tests always count: a change in the directory of
 * one of its `files`, as the checkout holds that directory, owes the lane
 * whatever its `paths` name, and so does a change of a repository file its
 * validator command or its environment names. A lane without `paths` is
 * always owed.
 *
 * A deep entry is left out of a landing gate altogether and runs in a deep
 * run. Neither kind of entry left out counts against the commit.
 *
 * The same rule, with the commit of an earlier pass of an entry as its base
 * instead of the verified commit, says whether that pass stands for HEAD
 * (`owedSincePass`, used by `gatePasses.ts`). Against a pass it also owes
 * the entry for a change of anything its tests take (`gateTakes.ts`).
 * Against the verified commit `paths` stays the project's promise of what
 * reaches the tests from elsewhere; a pass stands in place of a run the
 * change since the verified commit owes, so it is held to what the tests
 * read as well.
 */
import { basename, posix as posixPath, relative } from 'node:path';

import { isAncestor } from '../git/repo.js';
import { toError } from '../kernel/errors.js';
import { toPosixPath } from '../kernel/fs.js';
import { matchesAnyGlob } from '../kernel/glob.js';
import { verbose } from '../kernel/log.js';
import { mutationRoots } from '../mode/changes.js';
import type { Project } from '../project/project.js';
import { normalizeRequest } from '../test/plan.js';
import { type LightChange, lightChange } from './controls.js';
import { acceptanceNeeds } from './gateAccept.js';
import type { Declared } from './gateEntries.js';
import type { Head } from './gateHead.js';
import { type RangeChange, rangeChange } from './gateRange.js';
import { namedChange, namedFiles, testTakes } from './gateTakes.js';
import { controlStandings } from './proofs.js';
import type { NotRun } from './record.js';
import { isTestFile } from './testDirectory.js';

/** Whether a gate runs one declared entry, and why. */
export interface EntryState {
  /** `kind:id`. */
  id: string;
  /**
   * `owed`: the gate runs it. `not-owed` and `deep`: it is left out.
   * `stood`: owed, and a pass of it at an ancestor stands for HEAD
   * (`gatePasses.ts`), so the gate does not run it again.
   */
  state: 'owed' | 'stood' | NotRun['state'];
  why: string;
  /** For `stood`: the commit of the pass it stands on. */
  commit?: string;
}

/** What a gate knows when it decides what to run. */
export interface RunScope {
  /** The verified commit, when there is one. */
  verified: string | undefined;
  /** The commit of the last deep pass, when there is one. */
  deepRef: string | undefined;
  /** Whether the gate runs the deep entries. */
  deep: boolean;
  /** Run every lane whatever paths it declares. */
  allLanes: boolean;
}

/**
 * The change from the verified commit to `commit` when it takes the shorter
 * run of documents, control diffs and `gate.controls`, or undefined when it
 * takes the full run. A person who accepted on the output of a control that
 * changed looks at it again: that takes the full run.
 */
export async function shortRun(
  project: Project,
  verified: string,
  commit: string
): Promise<LightChange | undefined> {
  const light = await lightChange(project, verified, commit);
  const evidence = (project.config.gate?.acceptance ?? []).flatMap((entry) => entry.evidence ?? []);
  return light?.rerun.some((id) => evidence.includes(`control:${id}`)) === false
    ? light
    : undefined;
}

/** The first few of an entry's globs, and how many more there are. */
const namedPaths = (paths: readonly string[]): string =>
  paths.length <= 3
    ? paths.join(', ')
    : `${paths.slice(0, 3).join(', ')} and ${paths.length - 3} more`;

/** What changed since a base commit, or why that cannot be asked of it. */
type Since = { change: RangeChange } | { unknown: 'none' | 'diverged' | 'unreadable' };

async function since(project: Project, head: Head, base: string | undefined): Promise<Since> {
  if (base === undefined) return { unknown: 'none' };
  try {
    if (!(await isAncestor(head.repository, base, head.commit))) return { unknown: 'diverged' };
    return { change: await rangeChange(head.repository, project.paths.config, base, head.commit) };
  } catch (error: unknown) {
    // A comparison that cannot be made excuses nothing.
    verbose(`The change since ${base} was not read: ${toError(error).message}`);
    return { unknown: 'unreadable' };
  }
}

/**
 * The engine paths of the changed repository paths that the checkout holds
 * as engine files: under the source root of a source-mode project, or a
 * component's directory. A patch-mode project keeps its changes in the patch
 * queue, where no path names one engine file.
 *
 * @param project - The project
 * @param head - The commit, whose repository the paths are relative to
 * @param changed - Changed repository paths
 */
export async function engineFiles(
  project: Project,
  head: Head,
  changed: readonly string[]
): Promise<string[]> {
  const roots = await mutationRoots(project);
  const top = toPosixPath(relative(head.repository, project.root));
  const inProject = changed.flatMap((path) =>
    top === '' ? [path] : path.startsWith(`${top}/`) ? [path.slice(top.length + 1)] : []
  );
  return inProject.flatMap((path) => {
    const root = roots.find((candidate) => path.startsWith(`${candidate.directory}/`));
    return root === undefined
      ? []
      : [posixPath.join(root.engine, path.slice(root.directory.length + 1))];
  });
}

/** The engine directory a declared test file, directory, manifest or glob lies in, with its slash. */
function testDirectory(raw: string): string {
  // As the test planner reads it: `engine/browser/...` names `browser/...`.
  let declared = raw;
  try {
    declared = normalizeRequest(raw);
  } catch {
    // A request the planner refuses runs nothing; the raw declaration is the best guess left.
  }
  const fixed = declared.slice(0, declared.search(/[*?]|$/));
  const directory = fixed.endsWith('/') ? fixed.slice(0, -1) : posixPath.dirname(fixed);
  return directory === '.' || directory === '' ? '' : `${directory}/`;
}

/**
 * Judges one entry against one base commit, under the rule of
 * {@link entryStates}. `takes` adds what the entry's tests take
 * (`gateTakes.ts`), which a pass at the base stands on.
 */
type Judge = (
  entry: Declared,
  base: { commit: string | undefined; proved: string; landing: string | undefined; takes: boolean }
) => Promise<EntryState>;

/** Builds a predicate matching paths that are strictly test files belonging to sibling lanes. */
function siblingTestOnly(
  project: Project,
  ownId: string,
  ownDirs: readonly string[],
  inEngine: readonly string[]
): (repoPath: string) => boolean {
  const allLanes = [
    ...(project.config.gate?.lanes ?? []).map((lane) => ({
      id: `lane:${lane.id}`,
      dirs: lane.files.map(testDirectory),
    })),
    ...(project.config.gate?.stress ?? []).map((lane) => ({
      id: `stress:${lane.id}`,
      dirs: lane.files.map(testDirectory),
    })),
  ];
  const siblingDirs = allLanes
    .filter((other) => other.id !== ownId)
    .flatMap((other) => other.dirs)
    .filter(
      (dir) => dir !== '' && !ownDirs.some((ownDir) => ownDir === dir || dir.startsWith(ownDir))
    );
  if (siblingDirs.length === 0) return () => false;
  return (repoPath) => {
    if (!isTestFile(basename(repoPath))) return false;
    const enginePath = inEngine.find(
      (candidate) => repoPath === candidate || repoPath.endsWith(`/${candidate}`)
    );
    return enginePath !== undefined && siblingDirs.some((dir) => enginePath.startsWith(dir));
  };
}

/**
 * The rule that decides whether an entry with `paths` is owed since a base
 * commit, with what it reads kept between entries. `landing` is the commit
 * the acceptances a landing entry may owe are judged against: the verified
 * commit, or the base itself when an earlier pass is the base.
 */
function owedRule(project: Project, head: Head, scope: RunScope): Judge {
  const ranges = new Map<string, Since>();
  const sinceBase = async (base: string | undefined): Promise<Since> => {
    const key = base ?? '';
    const known = ranges.get(key);
    if (known !== undefined) return known;
    const found = await since(project, head, base);
    ranges.set(key, found);
    return found;
  };
  const needs = new Map<string, Promise<Map<string, string>>>();
  /** The entries an acceptance the commit may owe stands on, its paths matched against what changed since `landing`. */
  const neededSince = (landing: string | undefined): Promise<Map<string, string>> => {
    const key = landing ?? '';
    const known =
      needs.get(key) ??
      (async () => {
        const verified = await sinceBase(landing);
        const sinceDeep = await sinceBase(scope.deepRef);
        return acceptanceNeeds(
          project,
          head,
          {
            verified: 'change' in verified ? verified.change.paths : undefined,
            sinceDeep: 'change' in sinceDeep ? sinceDeep.change.paths : undefined,
          },
          scope.deep
        );
      })();
    needs.set(key, known);
    return known;
  };
  const engineChanges = new Map<RangeChange, Promise<string[] | undefined>>();
  /** The changed engine files of a range; undefined when the checkout's roots cannot be read. */
  const changedInEngine = (change: RangeChange): Promise<string[] | undefined> => {
    const known =
      engineChanges.get(change) ??
      engineFiles(project, head, change.paths).catch((error: unknown) => {
        verbose(`The engine files of the change were not read: ${toError(error).message}`);
        return undefined;
      });
    engineChanges.set(change, known);
    return known;
  };
  const takenBy = testTakes(project, head);
  return async (entry, { commit: base, proved, landing, takes }) => {
    const { id, paths = [] } = entry;
    const found = await sinceBase(base);
    if ('unknown' in found) {
      const why = {
        none: entry.deep ? 'no deep run has passed yet' : 'no commit is verified yet',
        diverged: `${proved} is not an ancestor of HEAD`,
        unreadable: `the change since ${proved} cannot be read`,
      }[found.unknown];
      return { id, state: 'owed', why };
    }
    const { change } = found;
    if (change.wide !== undefined) {
      return { id, state: 'owed', why: `${change.wide} since ${proved}` };
    }
    const acceptance = (await neededSince(landing)).get(id);
    if (acceptance !== undefined) {
      return { id, state: 'owed', why: `acceptance "${acceptance}" stands on it` };
    }
    // Its own tests need no naming: a change beside them owes the lane.
    const inEngine = await changedInEngine(change);
    const directories = (entry.tests ?? []).map(testDirectory);
    const own = inEngine?.find((path) => directories.some((dir) => path.startsWith(dir)));
    if (inEngine === undefined || own !== undefined) {
      return {
        id,
        state: 'owed',
        why:
          own === undefined
            ? `whether its own tests changed since ${proved} cannot be read`
            : `${own}, in the directory of its tests, changed since ${proved}`,
      };
    }
    // What its validator and its environment name is read like a file of its tests.
    const named = namedChange(namedFiles(project, head.repository, id), change.paths);
    if (named !== undefined) {
      return {
        id,
        state: 'owed',
        why: `${named}, which its validator or its environment names, changed since ${proved}`,
      };
    }
    const taken =
      takes && base !== undefined
        ? await takenBy(entry, { commit: base, proved }, change.paths)
        : undefined;
    if (taken !== undefined) return { id, state: 'owed', why: taken };
    const isSiblingTest = siblingTestOnly(project, id, directories, inEngine);
    const match = change.paths.find(
      (path) => !isSiblingTest(path) && matchesAnyGlob(path, paths, { basename: true })
    );
    return match === undefined
      ? {
          id,
          state: 'not-owed',
          why: `no path changed since ${proved} (${(base ?? '').slice(0, 12)}) matches its paths (${namedPaths(paths)})`,
        }
      : { id, state: 'owed', why: `${match} changed since ${proved}` };
  };
}

/** Whether an owed control is owed because its own diff, declaration or inputs changed (not a tool/pin bump or unreadable history). */
function isOwnControlChange(owed: {
  reason: string;
  cause?: 'diff' | 'declaration' | 'tool' | 'pin' | undefined;
  inputs?: readonly unknown[] | undefined;
}): boolean {
  if (owed.reason === 'tree-changed') return (owed.inputs?.length ?? 0) > 0;
  return owed.reason === 'changed' && (owed.cause === 'diff' || owed.cause === 'declaration');
}

/**
 * For every declared entry, whether a gate of `head` runs it. Controls are
 * `owed` here unless they are deep: whether a proof of one stands is asked
 * elsewhere.
 *
 * @param project - The project
 * @param head - The commit
 * @param declared - The declared entries
 * @param scope - See {@link RunScope}
 */
export async function entryStates(
  project: Project,
  head: Head,
  declared: readonly Declared[],
  scope: RunScope
): Promise<EntryState[]> {
  const judge = owedRule(project, head, scope);
  const hasDeepControl = declared.some((entry) => entry.deep && entry.id.startsWith('control:'));
  const changedDeepControls =
    !scope.deep && hasDeepControl && project.config.gate?.deepControlsOnChange === true
      ? new Map(
          (await controlStandings(project, head))
            .filter((standing) => standing.owed !== undefined && isOwnControlChange(standing.owed))
            .map((standing) => [`control:${standing.id}`, standing.owed?.detail ?? ''])
        )
      : undefined;
  const states: EntryState[] = [];
  for (const entry of declared) {
    const { id, paths } = entry;
    if (entry.deep && !scope.deep) {
      const changedWhy = changedDeepControls?.get(id);
      if (changedWhy !== undefined) {
        states.push({
          id,
          state: 'owed',
          why: `deepControlsOnChange: ${changedWhy}`,
        });
        continue;
      }
      states.push({
        id,
        state: 'deep',
        why: 'a landing gate leaves it to "fireforge gate --deep"',
      });
      continue;
    }
    if (paths === undefined) {
      states.push({ id, state: 'owed', why: 'it declares no paths' });
      continue;
    }
    if (scope.allLanes) {
      states.push({ id, state: 'owed', why: 'every lane was asked for (--all-lanes)' });
      continue;
    }
    const commit = entry.deep ? scope.deepRef : scope.verified;
    const proved = entry.deep ? 'the last deep pass' : 'the verified commit';
    states.push(await judge(entry, { commit, proved, landing: scope.verified, takes: false }));
  }
  return states;
}

/**
 * Whether an entry with `paths` is owed since an earlier commit at which it
 * passed, under exactly the rule {@link entryStates} applies against the
 * verified commit: the same wide changes, the same directories of its tests,
 * the same files its validator and environment name, and the acceptances that
 * stand on it with their paths matched against what changed since that
 * commit; and besides, what its test files take (`gateTakes.ts`). The
 * returned judge reads each range once.
 *
 * @param project - The project
 * @param head - The commit
 * @param scope - See {@link RunScope}
 * @returns A judge of one entry against the commit of one of its passes
 */
export function owedSincePass(
  project: Project,
  head: Head,
  scope: RunScope
): (entry: Declared, commit: string) => Promise<EntryState> {
  const judge = owedRule(project, head, scope);
  return (entry, commit) =>
    judge(entry, { commit, proved: 'its pass', landing: commit, takes: true });
}

/**
 * The entries of {@link entryStates} a gate leaves out, as its report lists them.
 *
 * @param states - From {@link entryStates}
 */
export function leftOut(states: readonly EntryState[]): NotRun[] {
  return states.flatMap((entry) =>
    entry.state === 'owed' || entry.state === 'stood'
      ? []
      : [{ id: entry.id, state: entry.state, why: entry.why }]
  );
}
