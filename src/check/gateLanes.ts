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
 * whatever its `paths` name. A lane without `paths` is always owed.
 *
 * A deep entry is left out of a landing gate altogether and runs in a deep
 * run. Neither kind of entry left out counts against the commit.
 */
import { posix as posixPath, relative } from 'node:path';

import { isAncestor } from '../git/index.js';
import { toError } from '../kernel/errors.js';
import { toPosixPath } from '../kernel/fs.js';
import { matchesAnyGlob } from '../kernel/glob.js';
import { verbose } from '../kernel/log.js';
import { mutationRoots } from '../mode/index.js';
import type { Project } from '../project/index.js';
import { normalizeRequest } from '../test/index.js';
import { type LightChange, lightChange } from './controls.js';
import { acceptanceNeeds } from './gateAccept.js';
import type { Declared } from './gateEntries.js';
import type { Head } from './gateHead.js';
import { type RangeChange, rangeChange } from './gateRange.js';
import type { NotRun } from './record.js';

/** Whether a gate runs one declared entry, and why. */
export interface EntryState {
  /** `kind:id`. */
  id: string;
  /** `owed`: the gate runs it. `not-owed` and `deep`: it is left out. */
  state: 'owed' | NotRun['state'];
  why: string;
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
  const ranges = new Map<string, Since>();
  const sinceBase = async (base: string | undefined): Promise<Since> => {
    const key = base ?? '';
    const known = ranges.get(key);
    if (known !== undefined) return known;
    const found = await since(project, head, base);
    ranges.set(key, found);
    return found;
  };
  let needed: Map<string, string> | undefined;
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
  const states: EntryState[] = [];
  for (const entry of declared) {
    const { id, paths } = entry;
    if (entry.deep && !scope.deep) {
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
    const base = entry.deep ? scope.deepRef : scope.verified;
    const proved = entry.deep ? 'the last deep pass' : 'the verified commit';
    const found = await sinceBase(base);
    if ('unknown' in found) {
      const why = {
        none: entry.deep ? 'no deep run has passed yet' : 'no commit is verified yet',
        diverged: `${proved} is not an ancestor of HEAD`,
        unreadable: `the change since ${proved} cannot be read`,
      }[found.unknown];
      states.push({ id, state: 'owed', why });
      continue;
    }
    const { change } = found;
    if (change.wide !== undefined) {
      states.push({ id, state: 'owed', why: `${change.wide} since ${proved}` });
      continue;
    }
    if (needed === undefined) {
      const verified = await sinceBase(scope.verified);
      const sinceDeep = await sinceBase(scope.deepRef);
      needed = await acceptanceNeeds(
        project,
        head,
        {
          verified: 'change' in verified ? verified.change.paths : undefined,
          sinceDeep: 'change' in sinceDeep ? sinceDeep.change.paths : undefined,
        },
        scope.deep
      );
    }
    const acceptance = needed.get(id);
    if (acceptance !== undefined) {
      states.push({ id, state: 'owed', why: `acceptance "${acceptance}" stands on it` });
      continue;
    }
    // Its own tests need no naming: a change beside them owes the lane.
    const inEngine = await changedInEngine(change);
    const directories = (entry.tests ?? []).map(testDirectory);
    const own = inEngine?.find((path) => directories.some((dir) => path.startsWith(dir)));
    if (inEngine === undefined || own !== undefined) {
      states.push({
        id,
        state: 'owed',
        why:
          own === undefined
            ? `whether its own tests changed since ${proved} cannot be read`
            : `${own}, in the directory of its tests, changed since ${proved}`,
      });
      continue;
    }
    const match = change.paths.find((path) => matchesAnyGlob(path, paths, { basename: true }));
    states.push(
      match === undefined
        ? {
            id,
            state: 'not-owed',
            why: `no path changed since ${proved} (${(base ?? '').slice(0, 12)}) matches its paths (${namedPaths(paths)})`,
          }
        : { id, state: 'owed', why: `${match} changed since ${proved}` }
    );
  }
  return states;
}

/**
 * The entries of {@link entryStates} a gate leaves out, as its report lists them.
 *
 * @param states - From {@link entryStates}
 */
export function leftOut(states: readonly EntryState[]): NotRun[] {
  return states.flatMap((entry) =>
    entry.state === 'owed' ? [] : [{ id: entry.id, state: entry.state, why: entry.why }]
  );
}
