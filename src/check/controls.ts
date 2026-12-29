// SPDX-License-Identifier: EUPL-1.2
/**
 * What a change leaves of the proof the verified commit holds, as far as
 * negative controls go, and which declared controls are owed a run.
 *
 * A control diff and the `gate.controls` declaration are inputs of the
 * controls and of nothing else the gate runs: a commit that changes only
 * those, and documents, leaves the product code, the lanes and every other
 * control as the verified commit proved them. {@link lightChange} says
 * whether a change is that small and which controls it concerns.
 * {@link owedControls} names every declared control that has no standing
 * proof for the checkout, with the reason (`proofs.ts` judges each one).
 * Both inform: nothing here fails a gate. {@link judgeControls} is what
 * `check` asks of every declared control before any gate: whether it could
 * run at all, judged without a workspace.
 */
import { posix as posixPath, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { GateConfig } from '../config/schema/gate.js';
import { changedPaths } from '../git/diff.js';
import { readBlobs } from '../git/objects.js';
import { toError } from '../kernel/errors.js';
import { matchesAnyGlob } from '../kernel/glob.js';
import { isRecord, parseJson } from '../kernel/json.js';
import { mapLimit } from '../kernel/time.js';
import { checkoutEngine, mutationRoots } from '../mode/changes.js';
import type { Project } from '../project/project.js';
import { preflightControl } from '../test/controlDiff.js';
import { planGtest } from '../test/gtest.js';
import { splitConfig } from './gateRange.js';
import type { StandingHead } from './proofContext.js';
import { posix } from './proofMapping.js';
import { controlStandings, type OwedControl } from './proofs.js';

/** A change that leaves the verified proof standing but for some controls. */
export interface LightChange {
  /** Declared controls whose diff or declaration changed. */
  rerun: string[];
  /** Every changed path is one `gate.documents` covers. */
  documentsOnly: boolean;
  /** True when none of the changed paths lie under code/component/patch/config roots. */
  codeUntouched: boolean;
}

/** The raw `fireforge.json` at a revision, split into `gate.controls` by ID and the rest. */
async function rawConfigAt(
  project: Project,
  revision: string
): Promise<{ rest: unknown; controls: Map<string, unknown> } | undefined> {
  const repository = project.checkout.worktree ?? project.root;
  const spec = `${revision}:${posix(relative(repository, project.paths.config))}`;
  const split = splitConfig((await readBlobs(repository, [spec])).get(spec));
  if (split === undefined) return undefined;
  const byId = new Map<string, unknown>();
  for (const entry of Array.isArray(split.controls) ? split.controls : []) {
    if (isRecord(entry) && typeof entry['id'] === 'string') byId.set(entry['id'], entry);
  }
  return { rest: split.rest, controls: byId };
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

/** Parses a sidecar control JSON blob; returns null when absent and undefined when unreadable. */
function parseSidecarBlob(
  path: string,
  bytes: Buffer | undefined
): { id: string; entry: Record<string, unknown>; diff?: string } | null | undefined {
  if (bytes === undefined) return null;
  let document: unknown;
  try {
    document = parseJson(bytes.toString('utf8'), { source: path });
  } catch {
    return undefined;
  }
  if (!isRecord(document)) return undefined;
  const id =
    typeof document['id'] === 'string' ? document['id'] : posixPath.basename(path, '.json');
  const diff = typeof document['diff'] === 'string' ? posix(document['diff']) : undefined;
  return { id, entry: { ...document, id }, ...(diff === undefined ? {} : { diff }) };
}

/** Reads changed sidecar control JSON files at `from` and `to`; returns undefined when any is unreadable. */
async function readSidecarChanges(
  repository: string,
  offset: string,
  from: string,
  to: string,
  sidecarPaths: readonly string[]
): Promise<{ changedIds: Set<string>; removedDiffs: string[] } | undefined> {
  const changedIds = new Set<string>();
  const removedDiffs: string[] = [];
  if (sidecarPaths.length === 0) return { changedIds, removedDiffs };
  const repoPath = (path: string): string => (offset === '' ? path : `${offset}/${path}`);
  const blobs = await readBlobs(
    repository,
    sidecarPaths.flatMap((path) => [`${from}:${repoPath(path)}`, `${to}:${repoPath(path)}`])
  );
  for (const path of sidecarPaths) {
    const beforeSidecar = parseSidecarBlob(path, blobs.get(`${from}:${repoPath(path)}`));
    const afterSidecar = parseSidecarBlob(path, blobs.get(`${to}:${repoPath(path)}`));
    if (beforeSidecar === undefined || afterSidecar === undefined) return undefined;
    if (beforeSidecar?.diff !== undefined) removedDiffs.push(beforeSidecar.diff);
    if (!isDeepStrictEqual(beforeSidecar?.entry, afterSidecar?.entry)) {
      if (beforeSidecar !== null) changedIds.add(beforeSidecar.id);
      if (afterSidecar !== null) changedIds.add(afterSidecar.id);
    }
  }
  return { changedIds, removedDiffs };
}

/** Predicate for direct `*.json` control sidecar files under `gate.controlsDir`. */
function sidecarMatcher(controlsDir: string | undefined): (path: string) => boolean {
  const normalized = controlsDir === undefined ? undefined : posix(controlsDir).replace(/\/$/, '');
  if (normalized === undefined || normalized === '' || normalized === '.') return () => false;
  const prefix = `${normalized}/`;
  return (path) =>
    path.startsWith(prefix) && !path.slice(prefix.length).includes('/') && path.endsWith('.json');
}

/**
 * Whether a change from `from` to `to` (commits or trees) is one the proof of
 * `from` survives: every changed path is a document, the diff file of a
 * declared control that nothing builds, a per-control JSON file in
 * `gate.controlsDir`, or `fireforge.json` differing only inside `gate.controls`.
 *
 * @param project - The project, whose declarations are those of `to`
 * @param from - The revision whose proof is carried
 * @param to - The revision being judged
 * @returns Undefined when anything else changed
 */
export async function lightChange(
  project: Project,
  from: string,
  to: string
): Promise<LightChange | undefined> {
  const repository = project.checkout.worktree ?? project.root;
  const offset = posix(relative(repository, project.root));
  // Relative to the project, so a path outside a project below the repository's top starts with `../`.
  const changed = (await changedPaths(repository, from, to)).map((path) =>
    posixPath.relative(offset, posix(path))
  );
  const gate = project.config.gate;
  const documents = gate?.documents ?? [];
  const declared = gate?.controls ?? [];
  const configPath = posix(relative(project.root, project.paths.config));
  const isSidecar = sidecarMatcher(gate?.controlsDir);
  const configChanged = changed.includes(configPath);
  const before = configChanged ? await rawConfigAt(project, from) : undefined;
  const after = configChanged ? await rawConfigAt(project, to) : undefined;
  if (
    configChanged &&
    (before === undefined || after === undefined || !isDeepStrictEqual(before.rest, after.rest))
  ) {
    return undefined;
  }
  const sidecars = await readSidecarChanges(
    repository,
    offset,
    from,
    to,
    changed.filter(isSidecar)
  );
  if (sidecars === undefined) return undefined;
  const diffs = new Set([
    ...declared.map((control) => posix(control.diff)),
    ...sidecars.removedDiffs,
    ...[...(before?.controls.values() ?? [])].flatMap((entry) =>
      isRecord(entry) && typeof entry['diff'] === 'string' ? [posix(entry['diff'])] : []
    ),
  ]);
  for (const path of changed) {
    if (diffs.has(path) || isSidecar(path)) {
      if (readByTheBuild(project, path)) return undefined;
    } else if (path !== configPath && !matchesAnyGlob(path, documents, { basename: true })) {
      return undefined;
    }
  }
  const rerun = declared
    .filter(
      (control) =>
        changed.includes(posix(control.diff)) ||
        sidecars.changedIds.has(control.id) ||
        (configChanged &&
          !isDeepStrictEqual(before?.controls.get(control.id), after?.controls.get(control.id)))
    )
    .map((control) => control.id);
  // Every path that is none of these is a document: any other returned above.
  const documentsOnly = changed.every(
    (path) => !diffs.has(path) && !isSidecar(path) && path !== configPath
  );
  const codeUntouched = documentsOnly && changed.every((path) => !readByTheBuild(project, path));
  return { rerun, documentsOnly, codeUntouched };
}

/**
 * The declared controls that are owed a run, each with why: never run; the
 * diff, the declaration, FireForge or the pinned Firefox changed since the
 * last run; an input of the control changed since it was last caught; or the
 * last run stayed green, missed an expected assertion, or was otherwise not
 * caught. A control with a standing proof is not listed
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

/** A declared control that could not run as declared. */
export interface ControlFinding {
  id: string;
  /** One sentence for a person. */
  message: string;
}

/** What {@link judgeControls} found. */
export interface ControlJudgement {
  /** Declared controls judged. */
  judged: number;
  findings: ControlFinding[];
  /** Whether the engine the checkout builds could be read: without it, hunks and tests are not judged. */
  engine: boolean;
}

/** How many declared controls are judged at once: each waits on git reads, so more is faster up to the disk. */
export const CONTROLS_AT_ONCE = 8;

/**
 * Judges one declared control without a workspace, as {@link judgeControls} describes.
 *
 * @throws What the control cannot run for
 */
export async function preflightDeclared(
  project: Project,
  control: NonNullable<GateConfig['controls']>[number],
  checkout: Pick<Parameters<typeof preflightControl>[1], 'roots' | 'engine'>
): Promise<void> {
  if (control.gtest !== undefined) planGtest({ filters: [control.gtest] });
  await preflightControl(project, {
    diff: control.diff,
    expect: control.assertions,
    allow: control.allowed,
    tests: control.test === undefined ? [] : [control.test],
    ...checkout,
  });
}

/**
 * Judges every declared control as far as that needs no workspace: the
 * diff reads, each path it patches is an engine file of the project, its
 * hunks fit the file as the checkout builds it, its test exists, and no
 * label lists several functions (the gate's own preflight). A file a
 * component deployment writes is judged only in a workspace. Without the
 * pristine source on this host, only the diff's own reading and its paths
 * are judged.
 */
export async function judgeControls(project: Project): Promise<ControlJudgement> {
  const declared = project.config.gate?.controls ?? [];
  const engine = await checkoutEngine(project);
  const roots = await mutationRoots(project);
  // A judgement mostly waits for git to read a file, so several are at work at once; the findings keep the declared order.
  const found = await mapLimit(declared, CONTROLS_AT_ONCE, async (control) => {
    try {
      await preflightDeclared(project, control, { roots, engine });
      return [];
    } catch (error: unknown) {
      return [{ id: control.id, message: toError(error).message }];
    }
  });
  return { judged: declared.length, findings: found.flat(), engine: engine !== undefined };
}
