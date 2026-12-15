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
 * Both inform: nothing here fails a gate. {@link judgeControls} is what
 * `check` asks of every declared control before any gate: whether it could
 * run at all, judged without a workspace.
 */
import { posix as posixPath, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { changedPaths } from '../git/diff.js';
import { readBlobs } from '../git/objects.js';
import { toError } from '../kernel/errors.js';
import { toPosixPath } from '../kernel/fs.js';
import { matchesAnyGlob } from '../kernel/glob.js';
import { isRecord, parseJson } from '../kernel/json.js';
import { mapLimit } from '../kernel/time.js';
import type { EngineReader } from '../lint/rule.js';
import { checkoutEngine, mutationRoots } from '../mode/changes.js';
import { parseTestManifest } from '../mozbuild/testManifest.js';
import type { Project } from '../project/project.js';
import { preflightControl } from '../test/controlDiff.js';
import { planGtest } from '../test/gtest.js';
import { controlStandings, type OwedControl, type StandingHead } from './proofs.js';
import { isTestFile } from './testDirectory.js';
import {
  harnessPaths,
  isScript,
  type Load,
  type Messages,
  messagesOf,
  namesAFile,
  scriptLoads,
} from './testLoads.js';

export type { OwedControl } from './proofs.js';

/** A change that leaves the verified proof standing but for some controls. */
export interface LightChange {
  /** Declared controls whose diff or declaration changed: they run again. */
  rerun: string[];
  /** Every changed path is one `gate.documents` covers. */
  documentsOnly: boolean;
  /** True when none of the changed paths lie under code/component/patch/config roots. */
  codeUntouched: boolean;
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
  const documentsOnly = changed.every(
    (path) =>
      !diffs.has(path) &&
      !isSidecar(path) &&
      path !== configPath &&
      matchesAnyGlob(path, documents, { basename: true })
  );
  const codeUntouched = documentsOnly && changed.every((path) => !readByTheBuild(project, path));
  return { rerun, documentsOnly, codeUntouched };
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
  /** Whether the engine the checkout builds could be read: without it, hunks, tests and labels are not judged. */
  engine: boolean;
}

/** A function a test file declares by name, which is how it declares a task or a test. */
const NAMED_FUNCTION = /\bfunction\s*\*?\s*([\w$]+)/g;

/** Scripts read while following what a test loads, at most. */
const SCRIPT_LIMIT = 64;

/** Manifest file names that may install relative `support-files` from other directories into a test's directory. */
const SUPPORT_MANIFESTS = [
  'browser.toml',
  'mochitest.toml',
  'chrome.toml',
  'a11y.toml',
  'xpcshell.toml',
  'browser.ini',
  'mochitest.ini',
  'chrome.ini',
  'a11y.ini',
  'xpcshell.ini',
] as const;

/** Maps installed script basenames from relative `support-files` entries in `directory`'s manifests to engine paths. */
async function supportScripts(
  engine: EngineReader,
  directory: string
): Promise<Map<string, string>> {
  const mapped = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const name of SUPPORT_MANIFESTS) {
    const manifestPath = `${directory}/${name}`;
    const bytes = await engine.read(manifestPath);
    if (bytes === undefined) continue;
    let parsed;
    try {
      parsed = parseTestManifest(manifestPath, Buffer.from(bytes).toString('utf8'));
    } catch {
      continue;
    }
    for (const section of parsed.sections) {
      for (const key of section.keys) {
        if (key.name !== 'support-files') continue;
        for (const item of key.items) {
          const cleaned = item.value.trim();
          // Skip globs, deferred `!/...` installs (placed elsewhere) and rooted `/...` installs.
          if (
            cleaned === '' ||
            cleaned.includes('*') ||
            cleaned.includes('?') ||
            cleaned.startsWith('!/') ||
            cleaned.startsWith('/')
          ) {
            continue;
          }
          const resolved = posixPath.normalize(`${directory}/${cleaned}`);
          if (resolved.startsWith('../') || !isScript(resolved)) continue;
          const base = posixPath.basename(resolved);
          const existing = mapped.get(base);
          if (existing !== undefined && existing !== resolved) {
            ambiguous.add(base);
          } else {
            mapped.set(base, resolved);
          }
        }
      }
    }
  }
  for (const base of ambiguous) mapped.delete(base);
  return mapped;
}

/** Memoized readers shared across one {@link judgeControls} run to avoid re-reading and re-parsing shared heads/manifests. */
interface JudgeCache {
  engine: EngineReader;
  support: Map<string, Promise<Map<string, string>>>;
  loads: Map<string, Load[] | undefined>;
  messages: Map<string, Messages | undefined>;
}

function createJudgeCache(engine: EngineReader): JudgeCache {
  const reads = new Map<string, Promise<Uint8Array | undefined>>();
  const cachedEngine: EngineReader = {
    read: (path: string) => {
      let pending = reads.get(path);
      if (pending === undefined) {
        pending = engine.read(path);
        reads.set(path, pending);
      }
      return pending;
    },
  };
  return { engine: cachedEngine, support: new Map(), loads: new Map(), messages: new Map() };
}

/**
 * The texts of a test and of what it loads statically: `head.js` of its
 * directory, scripts installed via `support-files` in its directory's
 * manifests, and the scripts it and those load by a name written out (as
 * `proofs.ts` follows them). Undefined when one of them cannot be read or
 * parsed, or a load cannot be placed, so nothing can be said of a label.
 */
async function testTexts(cache: JudgeCache, test: string): Promise<string[] | undefined> {
  const directory = posixPath.dirname(test);
  let supportPromise = cache.support.get(directory);
  if (supportPromise === undefined) {
    supportPromise = supportScripts(cache.engine, directory);
    cache.support.set(directory, supportPromise);
  }
  const support = await supportPromise;
  const texts: string[] = [];
  const seen = new Set<string>();
  const pending = [test, `${directory}/head.js`];
  for (let path = pending.shift(); path !== undefined; path = pending.shift()) {
    if (seen.has(path)) continue;
    seen.add(path);
    if (seen.size > SCRIPT_LIMIT) return undefined;
    let bytes = await cache.engine.read(path);
    if (bytes === undefined && path !== test) {
      const redirected = support.get(posixPath.basename(path));
      if (redirected !== undefined && !seen.has(redirected)) {
        bytes = await cache.engine.read(redirected);
        if (bytes !== undefined) seen.add(redirected);
      }
    }
    if (bytes === undefined) {
      if (path === test) return undefined;
      continue;
    }
    const text = Buffer.from(bytes).toString('utf8');
    let loads = cache.loads.get(text);
    if (loads === undefined && !cache.loads.has(text)) {
      loads = scriptLoads(text);
      cache.loads.set(text, loads);
    }
    if (loads === undefined) return undefined;
    texts.push(text);
    for (const load of loads) {
      if (load.kind === 'unknown') return undefined;
      if (/^[a-z][\w+.-]*:/i.test(load.value)) {
        pending.push(...harnessPaths(load.value));
        continue;
      }
      const tail = posixPath.normalize(load.value).replace(/^(?:\.\/)+/, '');
      if (!namesAFile(tail) || tail.startsWith('../') || !isScript(tail)) return undefined;
      pending.push(`${directory}/${tail}`);
    }
  }
  return texts;
}

/**
 * The labels of a control that name nothing its test can report: neither a
 * function the test file declares (the name a red is reported under) nor a
 * message the test or a script it loads writes, whole or as a template or a
 * `+` chain whose computed parts match anything. Empty when the test is not
 * one regular file, declares no function, or what it loads cannot all be read.
 */
async function unknownLabels(
  cache: JudgeCache,
  test: string,
  labels: readonly string[]
): Promise<string[]> {
  const path = toPosixPath(test)
    .replace(/^\.\//, '')
    .replace(/^engine\//, '');
  if (!isTestFile(posixPath.basename(path)) || /[*?[\]{}]/.test(path)) return [];
  const texts = await testTexts(cache, path).catch(() => undefined);
  if (texts === undefined) return [];
  const [own = ''] = texts;
  const functions = new Set([...own.matchAll(NAMED_FUNCTION)].map(([, name = '']) => name));
  // A test that declares no function is no test this can read: what it reports is the harness's.
  if (functions.size === 0) return [];
  const messages = texts.flatMap((text) => {
    let found = cache.messages.get(text);
    if (found === undefined && !cache.messages.has(text)) {
      found = messagesOf(text);
      cache.messages.set(text, found);
    }
    return found ?? [];
  });
  const literals = messages.flatMap((found) => found.literals);
  const patterns = messages.flatMap((found) => found.patterns);
  // A label is a whole message, or its part before the ` - <details>` a harness or `Assert` adds.
  return labels.filter(
    (label) =>
      !functions.has(label) &&
      !literals.some((literal) => literal === label || literal.startsWith(`${label} - `)) &&
      !patterns.some((pattern) => pattern.test(label))
  );
}

/** How many declared controls are judged at once: each waits on git reads, so more is faster up to the disk. */
export const CONTROLS_AT_ONCE = 8;

/**
 * Judges every declared control as far as that needs no workspace: the
 * diff reads, each path it patches is an engine file of the project, its
 * hunks fit the file as the checkout builds it, its test exists, no label
 * lists several functions (the gate's own preflight), and every expected
 * label names a function the test declares or a message it or a script it
 * loads can write, whole or before the ` - <details>` a harness adds. A file a component deployment writes is judged only in a
 * workspace. Without the pristine source on this host, only the diff's own
 * reading and its paths are judged.
 *
 * @param project - The project
 */
export async function judgeControls(
  project: Project,
  engineOverride?: EngineReader
): Promise<ControlJudgement> {
  const declared = project.config.gate?.controls ?? [];
  const rawEngine = engineOverride ?? (await checkoutEngine(project));
  const cache = rawEngine === undefined ? undefined : createJudgeCache(rawEngine);
  const engine = cache?.engine;
  const roots = await mutationRoots(project);
  // A judgement mostly waits for git to read a file, so several are at work at once; the findings keep the declared order.
  const found = await mapLimit(declared, CONTROLS_AT_ONCE, async (control) => {
    const assertions = control.assertions ?? [];
    try {
      if (control.gtest !== undefined) planGtest({ filters: [control.gtest] });
      await preflightControl(project, {
        diff: control.diff,
        expect: assertions,
        allow: control.allowed,
        expectCrash: control.expectCrash === true,
        tests: control.test === undefined ? [] : [control.test],
        roots,
        engine,
      });
    } catch (error: unknown) {
      return [{ id: control.id, message: toError(error).message }];
    }
    if (cache === undefined || control.test === undefined || assertions.length === 0) return [];
    const labels = await unknownLabels(cache, control.test, assertions);
    return labels.map((label) => ({
      id: control.id,
      message: `The label ${JSON.stringify(label)} is neither a function ${control.test} declares nor a message it or a script it loads writes, so no red can match it.`,
    }));
  });
  const findings: ControlFinding[] = found.flat();
  return { judged: declared.length, findings, engine: engine !== undefined };
}
