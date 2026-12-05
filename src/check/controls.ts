// SPDX-License-Identifier: EUPL-1.2
/**
 * What a change leaves of the proof the verified commit holds, as far as
 * negative controls go, and which declared controls are owed a run.
 *
 * A control diff and the `gate.controls` declaration are inputs of the
 * controls and of nothing else the gate runs: a commit that changes only
 * those, and documents, leaves the product code, the lanes and every other
 * control as the verified commit proved them. {@link lightChange} says
 * whether a change is that small and which controls it makes run again.
 * {@link owedControls} names every declared control that has no standing
 * proof for the checkout, with the reason (`proofs.ts` judges each one).
 * Both inform: nothing here fails a gate.
 */
import { posix as posixPath, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { changedPaths, readBlobs } from '../git/index.js';
import { toPosixPath } from '../kernel/fs.js';
import { matchesAnyGlob } from '../kernel/glob.js';
import { isRecord, parseJson } from '../kernel/json.js';
import type { Project } from '../project/index.js';
import { controlStandings, type OwedControl, type StandingHead } from './proofs.js';

export type { OwedControl } from './proofs.js';

/** A change that leaves the verified proof standing but for some controls. */
export interface LightChange {
  /** Declared controls whose diff or declaration changed: they run again. */
  rerun: string[];
  /** Every changed path is one `gate.documents` covers. */
  documentsOnly: boolean;
}

const posix = (path: string): string => toPosixPath(path).replace(/^\.\//, '');

/** The raw `fireforge.json` at a revision, split into `gate.controls` and the rest. */
async function rawConfigAt(
  project: Project,
  revision: string
): Promise<{ rest: unknown; controls: Map<string, unknown> } | undefined> {
  const repository = project.checkout.worktree ?? project.root;
  const spec = `${revision}:${posix(relative(repository, project.paths.config))}`;
  const text = (await readBlobs(repository, [spec])).get(spec)?.toString('utf8');
  if (text === undefined) return undefined;
  let document;
  try {
    document = parseJson(text, { source: spec });
  } catch {
    return undefined;
  }
  if (!isRecord(document)) return undefined;
  const { gate, ...others } = document;
  const { controls, ...gateRest } = isRecord(gate) ? gate : ({} as Record<string, unknown>);
  const entries = Array.isArray(controls) ? controls : [];
  const byId = new Map<string, unknown>();
  for (const entry of entries) {
    if (isRecord(entry) && typeof entry['id'] === 'string') byId.set(entry['id'], entry);
  }
  return { rest: { ...others, gate: gateRest }, controls: byId };
}

/**
 * Whether a control diff at `path` could reach what the gate builds or runs
 * besides the controls: a file under the source root, the components, the
 * patch queue or the mozconfig fragments is read by the build, and a path
 * another declared entry names is read by that entry.
 */
function readByTheBuild(project: Project, path: string): boolean {
  const roots = [
    relative(project.root, project.paths.components),
    relative(project.root, project.paths.patches),
    relative(project.root, project.paths.configs),
    ...(project.mode === 'source'
      ? [project.config.source.root, relative(project.root, project.paths.sourceMetadata)]
      : ['engine']),
  ].map((root) => posix(root).replace(/\/$/, ''));
  if (roots.some((root) => root !== '' && (path === root || path.startsWith(`${root}/`)))) {
    return true;
  }
  const gate = project.config.gate;
  return stringsOf([gate?.lanes, gate?.stress, gate?.runs]).some((text) => names(text, path));
}

/** Every string anywhere inside a declaration. */
function stringsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  return isRecord(value) ? Object.values(value).flatMap(stringsOf) : [];
}

/**
 * Whether a declared string could name `path`: the path itself however it is
 * spelled (`a//b`, `./a/b`, backslashes), inside a longer argument, a
 * directory above it, or a glob that matches it.
 */
function names(text: string, path: string): boolean {
  const spelled = posixPath.normalize(text.replaceAll('\\', '/')).replace(/^\.\//, '');
  const directory = spelled.replace(/\/$/, '');
  return (
    spelled.includes(path) ||
    (directory !== '' && directory !== '.' && path.startsWith(`${directory}/`)) ||
    matchesAnyGlob(path, [spelled], { basename: true })
  );
}

/**
 * Whether a change from `from` to `to` (commits or trees) is one the proof of
 * `from` survives: every changed path is a document, the diff file of a
 * declared control that nothing builds, or `fireforge.json` differing only
 * inside `gate.controls`.
 *
 * @param project - The project, whose declarations are those of `to`
 * @param from - The revision whose proof is carried
 * @param to - The revision being judged
 * @returns Undefined when anything else changed; otherwise the controls to run again
 */
export async function lightChange(
  project: Project,
  from: string,
  to: string
): Promise<LightChange | undefined> {
  const repository = project.checkout.worktree ?? project.root;
  const offset = posix(relative(repository, project.root));
  const changed = (await changedPaths(repository, from, to))
    .map(posix)
    .map((path) =>
      offset !== '' && path.startsWith(`${offset}/`) ? path.slice(offset.length + 1) : path
    );
  const gate = project.config.gate;
  const documents = gate?.documents ?? [];
  const declared = gate?.controls ?? [];
  const configPath = posix(relative(project.root, project.paths.config));
  const configChanged = changed.includes(configPath);
  const before = configChanged ? await rawConfigAt(project, from) : undefined;
  const after = configChanged ? await rawConfigAt(project, to) : undefined;
  if (configChanged) {
    if (
      before === undefined ||
      after === undefined ||
      !isDeepStrictEqual(before.rest, after.rest)
    ) {
      return undefined;
    }
  }
  const diffs = new Set([
    ...declared.map((control) => posix(control.diff)),
    ...[...(before?.controls.values() ?? [])].flatMap((entry) =>
      isRecord(entry) && typeof entry['diff'] === 'string' ? [posix(entry['diff'])] : []
    ),
  ]);
  for (const path of changed) {
    if (diffs.has(path)) {
      if (readByTheBuild(project, path)) return undefined;
    } else if (path !== configPath && !matchesAnyGlob(path, documents, { basename: true })) {
      return undefined;
    }
  }
  const rerun = declared
    .filter(
      (control) =>
        changed.includes(posix(control.diff)) ||
        (configChanged &&
          !isDeepStrictEqual(before?.controls.get(control.id), after?.controls.get(control.id)))
    )
    .map((control) => control.id);
  const documentsOnly = changed.every(
    (path) =>
      !diffs.has(path) && path !== configPath && matchesAnyGlob(path, documents, { basename: true })
  );
  return { rerun, documentsOnly };
}

/**
 * The declared controls that are owed a run, each with why: never run; the
 * diff, the declaration, FireForge or the pinned Firefox changed since the
 * last run; an input of the control changed since it was last caught; or the
 * last run stayed green, went red beyond the expected assertions, or was
 * otherwise not caught. A control with a standing proof is not listed
 * ({@link controlStandings}).
 *
 * @param project - The project
 * @param head - The checked-out commit and its tree, when the working tree equals it; without it a control is not owed for a changed tree
 */
export async function owedControls(project: Project, head?: StandingHead): Promise<OwedControl[]> {
  return (await controlStandings(project, head)).flatMap((standing) =>
    standing.owed === undefined ? [] : [standing.owed]
  );
}
