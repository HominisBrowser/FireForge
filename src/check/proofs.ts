// SPDX-License-Identifier: EUPL-1.2
/**
 * Whether the proof of a declared negative control stands for a tree.
 *
 * A control that was caught proves that its test goes red at its labels when
 * its mutation is applied. That stays true while the control's own inputs
 * are what they were: its diff, its declaration, the files the diff patches,
 * what its `test` selects and what that can reach, the FireForge build and
 * the pinned Firefox. What a test can reach is, in the directory it lives in,
 * every file but the other tests (a test that names one counts, and so does
 * a test a manifest mentions), a test manifest above the directory and the
 * `moz.build` files that register it, and the files a manifest of the
 * directory installs from outside it. A `test` that is a glob, a directory
 * or a manifest has everything below its directory as inputs.
 * So a proof made on one tree stands for another when none of those differs
 * between the two, and the gate runs only the controls without one.
 *
 * A file a component deployment writes into the engine has no one file in
 * the checkout behind it: which component file lands where is decided by
 * `furnace.json` and by what the components hold. A control whose diff
 * patches such a file (under a component's engine directory, under the
 * Fluent directory, or a registration file the deployment edits) therefore
 * has `furnace.json` and every component directory as inputs, under the
 * mapping of the tree it was caught on as well as under the gated tree's.
 *
 * A proof is taken only from where it can have been made: for the gated
 * tree itself, or for a commit that exists, has the recorded tree and is an
 * ancestor of the gated commit.
 *
 * What this does not see: a change elsewhere that keeps the mutation from
 * reaching the test (the mutated line is not reached, the test does not
 * look at what it changes). Such a control keeps its proof until one of its
 * inputs changes or every control is run again.
 *
 * Proofs come from two places: the ones every worktree shares
 * (`refs/fireforge/controls`), and this checkout's record of its own runs. A
 * newer run in this checkout that was not caught, of the control as
 * declared, outweighs every older proof.
 */
import { isUtf8 } from 'node:buffer';
import { basename, join, posix as posixPath, relative } from 'node:path';

import { cliVersion } from '../cli/version.js';
import type { GateConfig, GateLane } from '../config/index.js';
import { ftlDir, loadFurnaceConfig } from '../furnace/index.js';
import { changedPaths, isAncestor, listTree, readBlobs, resolveRevision } from '../git/index.js';
import { exists, readBytesIfExists, toPosixPath } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { isRecord, parseJson } from '../kernel/json.js';
import { mutationRoots } from '../mode/index.js';
import type { Project } from '../project/index.js';
import {
  controlDiffPaths,
  controlPin,
  type ControlProof,
  type ControlRun,
  readControlProofs,
  readControlRuns,
} from '../test/index.js';
import {
  installedBy,
  isManifestName,
  isTestFile,
  namesFile,
  type Selection,
  selectionOf,
  withoutHeaders,
} from './testDirectory.js';

type Control = NonNullable<GateConfig['controls']>[number];

/** Why a declared control has no standing proof. */
export type OwedReason =
  'never-run' | 'changed' | 'tree-changed' | 'missed' | 'wrong-red' | 'not-caught';

/** A declared control that is owed a run. */
export interface OwedControl {
  id: string;
  reason: OwedReason;
  /** One sentence for a person. */
  detail: string;
  /** For `tree-changed` by inputs: the first of the inputs that changed. */
  inputs?: InputChange[];
  /** How many inputs changed in all. */
  inputCount?: number;
}

/** An input of a control that changed. */
export interface InputChange {
  /** The repository path. */
  path: string;
}

/** A proof that stands for the tree it was asked about. */
export interface StandingProof {
  /** The tree the control was caught on; undefined for a run on a tree that was not committed. */
  tree?: string;
  commit?: string;
  /** When it was caught. */
  at: string;
  /** `shared`: from the ref every worktree reads; `local`: from this checkout's record. */
  source: 'shared' | 'local';
}

/** How a declared control stands for a tree: proven, or owed a run. */
export interface ControlStanding {
  id: string;
  proof?: StandingProof;
  owed?: OwedControl;
}

/** Input paths a detail names before it counts the rest. */
const NAMED_PATHS = 3;
/** Changed inputs an owed control lists. */
const LISTED_INPUTS = 50;

const posix = (path: string): string => toPosixPath(path).replace(/^\.\//, '');

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);

/** How the gate runs a declared control's test. */
export interface ControlWay {
  /** Whether it runs with a window: the control's own, or its lane's. */
  headed: boolean;
  /** The lane whose way of running a test it takes. */
  lane?: GateLane;
  /** What a run records of what it takes from the lane, so that a proof falls when that changes. */
  key?: string;
}

/**
 * How the gate runs a declared control's test: with a window or not, and
 * with the dispatch, environment, mach arguments and upload directory of the
 * lane it names.
 *
 * @param gate - The project's gate section
 * @param control - The declared control
 */
export function controlWay(gate: GateConfig | undefined, control: Control): ControlWay {
  const lane = gate?.lanes?.find(({ id }) => id === control.lane);
  const headed = control.headed || lane?.headed === true;
  if (lane === undefined) return { headed };
  const { dispatch, env = {}, machArgs = [], uploadDir } = lane;
  const sorted = Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { headed, lane, key: hash(JSON.stringify({ dispatch, sorted, machArgs, uploadDir })) };
}

/** Whether a recorded run is of the control as declared: same diff file, tests and labels, required and allowed. */
const sameDeclaration = (run: ControlRun, control: Control): boolean =>
  run.diff.path === posix(control.diff) &&
  sameSet(run.tests, [control.test]) &&
  sameSet(run.expect, control.assertions) &&
  sameSet(run.allow ?? [], control.allowed ?? []);

/**
 * The runs that count for a declared control: its ID's, or an ad hoc run of
 * exactly its declaration under the plan the gate makes of it. A run with an
 * environment, a pref or a repetition of its own says nothing about the
 * control as declared, caught or not.
 */
const runsOf = (runs: readonly ControlRun[], control: Control): ControlRun[] =>
  runs.filter(
    (run) =>
      run.id === control.id ||
      (run.id === undefined && run.plain !== false && sameDeclaration(run, control))
  );

const quoted = (labels: readonly string[]): string =>
  labels.map((label) => JSON.stringify(label)).join(', ');

/** A directory of the checkout that stands for an engine directory, and where it lands. */
interface Root {
  /** The repository path of the directory. */
  directory: string;
  /** The engine directory its files land in; empty for the source root. */
  engine: string;
}

/**
 * A directory a control's tests are in, as the repository holds it. Its
 * manifests are read, to see what they install from outside it and, for a
 * test that runs alone, which other tests they mention.
 */
interface TestPlace {
  /** The repository path of the directory. */
  directory: string;
  /** Its engine path; empty at the engine's top. */
  engine: string;
  /** The root it lies in: where it counts whole when it cannot be read. */
  root: string;
  /** The repository path of the one test the control runs there; undefined when it runs every test beneath the directory. */
  test: string | undefined;
}

/**
 * The repository paths a control's proof depends on: single files, whole
 * directories, the test manifests of directories, and the directories its
 * test lives in, where the content decides what else counts.
 */
interface Inputs {
  files: Set<string>;
  directories: string[];
  /** Directories whose test manifests count whole: those above a test's directory. */
  manifestDirectories: string[];
  places: TestPlace[];
  /** Where the checkout's files land in the engine. */
  roots: Root[];
}

const under = (directories: readonly string[], path: string): boolean =>
  directories.some((directory) => path === directory || path.startsWith(`${directory}/`));

/** Whether a test lies in a directory that holds the one test a control runs alone. */
const alone = (place: TestPlace, path: string): boolean =>
  place.test !== undefined && path.startsWith(`${place.directory}/`);

/** Whether a changed path counts whatever it holds. */
function whole(inputs: Inputs, path: string): boolean {
  if (inputs.files.has(path) || under(inputs.directories, path)) return true;
  if (isManifestName(path) && inputs.manifestDirectories.includes(posixPath.dirname(path))) {
    return true;
  }
  // Beside a test that runs alone, every file counts but another test.
  return inputs.places.some(
    (place) => alone(place, path) && !isTestFile(path.slice(path.lastIndexOf('/') + 1))
  );
}

const sameRoot = (a: Root, b: Root): boolean =>
  a.directory === b.directory && a.engine === b.engine;

const samePlace = (a: TestPlace, b: TestPlace): boolean =>
  a.directory === b.directory && a.engine === b.engine && a.root === b.root && a.test === b.test;

const union = (a: Inputs, b: Inputs): Inputs => ({
  files: new Set([...a.files, ...b.files]),
  directories: [...new Set([...a.directories, ...b.directories])],
  manifestDirectories: [...new Set([...a.manifestDirectories, ...b.manifestDirectories])],
  places: [
    ...a.places,
    ...b.places.filter((place) => !a.places.some((one) => samePlace(one, place))),
  ],
  roots: [...a.roots, ...b.roots.filter((root) => !a.roots.some((one) => sameRoot(one, root)))],
});

/** Registration files a component deployment edits in the engine, by file name. */
const DEPLOYMENT_EDITED = new Set(['jar.mn', 'customElements.js']);

/** Where a tree's checkout files land in the engine. */
interface Mapping {
  /** The source root and each component directory, with the engine directory its files are found in. */
  roots: readonly { directory: string; engine: string }[];
  /** The engine directory the components' Fluent files deploy into; undefined without components. */
  fluent: string | undefined;
}

/** The head a proof is weighed against. */
export interface StandingHead {
  tree: string;
  /** The checked-out commit; without it only a proof made on this very tree stands. */
  commit?: string | undefined;
}

/** What the judgement of every control of a project shares. */
interface Context {
  project: Project;
  /** The repository's top directory; undefined outside a repository. */
  repository: string | undefined;
  /** The project directory inside the repository; empty when it is the top. */
  prefix: string;
  mapping: Mapping;
  tool: string;
  pin: string;
  head: StandingHead | undefined;
  /** Paths that differ between a proof's tree and the head's, by proof tree; undefined when git could not say. */
  changed: Map<string, Promise<string[] | undefined>>;
  /** Whether a commit can have made a proof for the head, by `commit:tree`. */
  provenance: Map<string, Promise<boolean>>;
  /** The mapping a tree's `furnace.json` gives, by tree; undefined when it cannot be read. */
  mappings: Map<string, Promise<Mapping | undefined>>;
  /** A place on a proof's tree and on the head's, by proof tree, directory and test; undefined when git could not read it. */
  places: Map<string, Promise<[Side, Side] | undefined>>;
}

const inRepository = (context: Pick<Context, 'prefix'>, path: string): string =>
  context.prefix === '' ? posix(path) : `${context.prefix}/${posix(path)}`;

const componentsDir = (project: Project): string =>
  posix(relative(project.root, project.paths.components));

const furnaceFile = (project: Project): string =>
  posix(relative(project.root, project.paths.furnace));

/** Whether a component deployment writes or edits an engine path under a mapping. */
function deploymentWrites(mapping: Mapping, path: string): boolean {
  const under = (directory: string | undefined): boolean =>
    directory !== undefined && directory !== '' && path.startsWith(`${directory}/`);
  return (
    DEPLOYMENT_EDITED.has(basename(path)) ||
    under(mapping.fluent) ||
    mapping.roots.some((root) => under(root.engine))
  );
}

/**
 * Where an engine directory lands in a root's directory of the checkout.
 * Above the root's own engine directory it is the whole root that stands
 * for it, and `engine` then names the root's.
 */
function landing(root: Root, engine: string): { directory: string; engine: string } | undefined {
  if (root.engine === '') {
    return { directory: engine === '.' ? root.directory : `${root.directory}/${engine}`, engine };
  }
  if (engine === root.engine || engine.startsWith(`${root.engine}/`)) {
    return { directory: `${root.directory}${engine.slice(root.engine.length)}`, engine };
  }
  if (engine === '.' || root.engine.startsWith(`${engine}/`)) {
    return { directory: root.directory, engine: root.engine };
  }
  return undefined;
}

/**
 * The inputs of a control as repository paths under one mapping, or
 * undefined when its diff cannot be read. A path the diff patches is named
 * as the checkout holds it under the source root. A path a component
 * deployment writes has no one file behind it, so `furnace.json` and every
 * component directory stand for it. A project without a source root keeps
 * its changes in the patch queue, where no file maps to one engine file, so
 * there any change under the queue, the components or `furnace.json` is a
 * change of an input.
 */
function inputsOf(
  context: Context,
  control: Control,
  selection: Selection,
  diff: Uint8Array,
  mapping: Mapping
): Inputs | undefined {
  const { project } = context;
  const at = (path: string): string => inRepository(context, path);
  const engine = controlDiffPaths(diff, {
    engineDirs: [join(project.root, 'engine')],
    pool: project.host.workspaces,
    roots: mapping.roots,
  });
  if (engine === undefined) return undefined;
  const inputs: Inputs = {
    files: new Set([at(control.diff)]),
    directories: [],
    manifestDirectories: [],
    places: [],
    roots: mapping.roots.map((root) => ({ directory: at(root.directory), engine: root.engine })),
  };
  const sourceRoots = mapping.roots.filter((root) => root.engine === '');
  let deployed = sourceRoots.length === 0;
  for (const path of engine) {
    for (const root of sourceRoots) inputs.files.add(at(`${root.directory}/${path}`));
    // A path under the components directory is a source deployment rewrites, or a fragment it inlines.
    deployed ||= deploymentWrites(mapping, path) || path.startsWith(`${componentsDir(project)}/`);
  }
  if (deployed) {
    inputs.files.add(at(furnaceFile(project)));
    inputs.directories.push(at(componentsDir(project)));
  }
  if (sourceRoots.length === 0) {
    inputs.directories.push(at(relative(project.root, project.paths.patches)));
  }
  const directory =
    selection.kind === 'file' ? posixPath.dirname(selection.file) : selection.directory;
  for (const root of inputs.roots) {
    const found = landing(root, directory);
    if (found === undefined) continue;
    const test =
      selection.kind === 'file' && found.engine === directory
        ? `${found.directory}/${posixPath.basename(selection.file)}`
        : undefined;
    inputs.places.push({
      directory: found.directory,
      engine: found.engine === '.' ? '' : found.engine,
      root: root.directory,
      test,
    });
    if (test === undefined) inputs.directories.push(found.directory);
    else inputs.files.add(test);
    // A manifest above the directory can list the test or include its manifest, and moz.build files register
    // manifests; those of the directory itself count with its other files.
    for (let above = found.directory; above !== root.directory && above.includes('/');) {
      above = posixPath.dirname(above);
      inputs.manifestDirectories.push(above);
      inputs.files.add(`${above}/moz.build`);
    }
  }
  return inputs;
}

/** The mapping a `furnace.json` text gives, read loosely: what it names is all that is asked of it. */
function mappingOf(project: Project, text: string | undefined): Mapping | undefined {
  const source =
    project.mode === 'source' ? [{ directory: project.config.source.root, engine: '' }] : [];
  if (text === undefined) return { roots: source, fluent: undefined };
  let document: unknown;
  try {
    document = parseJson(text, { source: 'furnace.json' });
  } catch {
    return undefined;
  }
  if (!isRecord(document)) return undefined;
  const components = componentsDir(project);
  const roots = [...source];
  for (const [kind, key] of [
    ['custom', 'targetPath'],
    ['overrides', 'basePath'],
  ] as const) {
    const entries = document[kind];
    if (entries === undefined) continue;
    if (!isRecord(entries)) return undefined;
    for (const [name, entry] of Object.entries(entries)) {
      const engine = isRecord(entry) ? entry[key] : undefined;
      // An entry that does not say where it deploys could deploy anywhere.
      if (typeof engine !== 'string') return undefined;
      roots.push({ directory: `${components}/${kind}/${name}`, engine: posix(engine) });
    }
  }
  const fluent = document['ftlBasePath'];
  return {
    roots,
    fluent: posix(ftlDir(typeof fluent === 'string' ? { ftlBasePath: fluent } : {})),
  };
}

/** The mapping the `furnace.json` of a tree gives; undefined when it cannot be read. */
function mappingAt(context: Context, tree: string): Promise<Mapping | undefined> {
  const known = context.mappings.get(tree);
  if (known !== undefined) return known;
  const { project, repository } = context;
  const spec = `${tree}:${inRepository(context, furnaceFile(project))}`;
  const reading =
    repository === undefined
      ? Promise.resolve(undefined)
      : readBlobs(repository, [spec]).then(
          (blobs) => mappingOf(project, blobs.get(spec)?.toString('utf8')),
          () => undefined
        );
  context.mappings.set(tree, reading);
  return reading;
}

/** A run that caught a control, from either place proofs come from. */
interface Candidate {
  source: StandingProof['source'];
  at: string;
  tree: string | undefined;
  commit: string | undefined;
  diff: string;
  declared: boolean;
  tool: string | undefined;
  pin: string | undefined;
}

function fromShared(proof: ControlProof, control: Control, way: ControlWay): Candidate {
  return {
    source: 'shared',
    at: proof.at,
    tree: proof.tree,
    commit: proof.commit,
    diff: proof.diff,
    declared:
      proof.test === control.test &&
      sameSet(proof.assertions, control.assertions) &&
      sameSet(proof.allowed ?? [], control.allowed ?? []) &&
      proof.headed === way.headed &&
      proof.lane === way.key,
    tool: proof.tool,
    pin: proof.pin,
  };
}

function fromLocal(run: ControlRun, control: Control, way: ControlWay): Candidate {
  return {
    source: 'local',
    at: run.at,
    tree: run.against.tree,
    commit: run.against.commit,
    diff: run.diff.hash,
    declared:
      run.plain === true &&
      sameDeclaration(run, control) &&
      (run.headed ?? false) === way.headed &&
      run.lane === way.key,
    tool: run.tool,
    pin: run.pin,
  };
}

/** The paths that differ between a proof's tree and the head's; undefined when git cannot compare them. */
function changedSince(context: Context, tree: string, head: string): Promise<string[] | undefined> {
  const known = context.changed.get(tree);
  if (known !== undefined) return known;
  const repository = context.repository ?? context.project.root;
  const reading = changedPaths(repository, tree, head).catch(() => undefined);
  context.changed.set(tree, reading);
  return reading;
}

/**
 * Whether a proof can have been made for the head's history: its commit
 * exists, has the recorded tree, and is the head's commit or an ancestor of
 * it. A record copied from elsewhere, or one naming a tree no commit of this
 * history has, does not qualify.
 */
function madeHere(context: Context, candidate: Candidate): Promise<boolean> {
  const { repository, head } = context;
  const { commit, tree } = candidate;
  if (repository === undefined || head?.commit === undefined) return Promise.resolve(false);
  if (commit === undefined || tree === undefined) return Promise.resolve(false);
  const key = `${commit}:${tree}`;
  const known = context.provenance.get(key);
  if (known !== undefined) return known;
  const headCommit = head.commit;
  const reading = (async (): Promise<boolean> => {
    try {
      if ((await resolveRevision(repository, commit, 'commit')) !== commit) return false;
      if ((await resolveRevision(repository, commit, 'tree')) !== tree) return false;
      return commit === headCommit || (await isAncestor(repository, commit, headCommit));
    } catch {
      return false;
    }
  })();
  context.provenance.set(key, reading);
  return reading;
}

/** What a control's `test` selects; undefined when it is not an engine path. */
function selected(test: string): Selection | undefined {
  try {
    return selectionOf(test);
  } catch {
    return undefined;
  }
}

/** The inputs a proof made on `tree` has: under the gated tree's mapping, and under that tree's when it differs. */
async function inputsBetween(
  context: Context,
  control: Control,
  selection: Selection,
  diff: Uint8Array,
  trees: { proof: string; changed: readonly string[] }
): Promise<Inputs | undefined> {
  const gated = inputsOf(context, control, selection, diff, context.mapping);
  if (gated === undefined) return undefined;
  const furnace = inRepository(context, furnaceFile(context.project));
  if (!trees.changed.includes(furnace)) return gated;
  const then = await mappingAt(context, trees.proof);
  const before = then === undefined ? undefined : inputsOf(context, control, selection, diff, then);
  if (before !== undefined) return union(gated, before);
  // What deployed where on that tree is unknown, so the mapping itself and every component count.
  return union(gated, {
    files: new Set([furnace]),
    directories: [inRepository(context, componentsDir(context.project))],
    manifestDirectories: [],
    places: [],
    roots: [],
  });
}

/** A blob as text; null for one that is not. */
const asText = (bytes: Buffer): string | null =>
  bytes.includes(0) || !isUtf8(bytes) ? null : bytes.toString('utf8');

/** What one tree holds of a place that is read: the text of its manifests, and of its test. */
interface Side {
  /** Each test manifest below the directory, by repository path; null for one that is not text. */
  manifests: Map<string, string | null>;
  /** The text of the one test; null when it is not text, undefined when the tree does not hold it or the place has none. */
  test: string | null | undefined;
}

async function sideAt(context: Context, tree: string, place: TestPlace): Promise<Side> {
  const repository = context.repository ?? context.project.root;
  const entries = await listTree(repository, tree, { paths: [place.directory] });
  const manifests = entries
    .filter(
      (entry) =>
        entry.type === 'blob' &&
        entry.path.startsWith(`${place.directory}/`) &&
        isManifestName(entry.path)
    )
    .map((entry) => entry.path);
  const blobs = await readBlobs(
    repository,
    [...manifests, ...(place.test === undefined ? [] : [place.test])].map(
      (path) => `${tree}:${path}`
    )
  );
  const text = (path: string): string | null | undefined => {
    const blob = blobs.get(`${tree}:${path}`);
    return blob === undefined ? undefined : asText(blob);
  };
  return {
    manifests: new Map(manifests.map((path) => [path, text(path) ?? null])),
    test: place.test === undefined ? undefined : text(place.test),
  };
}

/** A place on a proof's tree and on the gated one; undefined when git could not read it. */
function sidesOf(
  context: Context,
  trees: { proof: string; head: string },
  place: TestPlace
): Promise<[Side, Side] | undefined> {
  const key = `${trees.proof}\0${place.directory}\0${place.test ?? ''}`;
  const known = context.places.get(key);
  if (known !== undefined) return known;
  const reading = Promise.all([
    sideAt(context, trees.proof, place),
    sideAt(context, trees.head, place),
  ]).then(
    ([before, after]): [Side, Side] => [before, after],
    () => undefined
  );
  context.places.set(key, reading);
  return reading;
}

/** What a place's files and manifests reach beyond what counts whole there. */
interface Reach {
  /** Whether a test beside the control's own counts: the test or a manifest names it, or it cannot be told. */
  names: (path: string) => boolean;
  /** Repository paths that count with everything beneath them. */
  prefixes: string[];
}

/** What a place reaches, judged on both trees; undefined when git could not read it. */
async function reachOf(
  context: Context,
  inputs: Inputs,
  trees: { proof: string; head: string },
  place: TestPlace
): Promise<Reach | undefined> {
  const sides = await sidesOf(context, trees, place);
  if (sides === undefined) return undefined;
  const manifests = sides.flatMap((side) => [...side.manifests]);
  // A test that cannot be read as text, or is on neither tree, or a manifest that is not text: nothing says what it names.
  const unreadable =
    manifests.some(([, text]) => text === null) ||
    (place.test !== undefined &&
      (sides.some((side) => side.test === null) || sides.every((side) => side.test === undefined)));
  const texts = [
    ...sides.flatMap((side) => (typeof side.test === 'string' ? [side.test] : [])),
    ...manifests.flatMap(([, text]) => (text === null ? [] : [withoutHeaders(text)])),
  ];
  const prefixes = new Set<string>();
  let everything = false;
  for (const [path, text] of manifests) {
    if (text === null) {
      everything = true;
      continue;
    }
    const manifest =
      place.engine === ''
        ? path.slice(place.directory.length + 1)
        : `${place.engine}${path.slice(place.directory.length)}`;
    const installed = installedBy(manifest, text);
    everything ||= installed.everything;
    for (const prefix of installed.prefixes) {
      const within =
        place.engine === '' || prefix === place.engine || prefix.startsWith(`${place.engine}/`);
      if (within) continue;
      for (const root of inputs.roots) {
        const found = landing(root, prefix === '' ? '.' : prefix);
        if (found !== undefined) prefixes.add(found.directory);
      }
    }
  }
  if (everything) for (const root of inputs.roots) prefixes.add(root.directory);
  return {
    names: (path) => unreadable || texts.some((text) => namesFile(text, basename(path))),
    prefixes: [...prefixes],
  };
}

/** The changed paths that count for a control, in the order of `changed`. */
async function countedInputs(
  context: Context,
  inputs: Inputs,
  trees: { proof: string; head: string },
  changed: readonly string[]
): Promise<InputChange[]> {
  const open = changed.filter((path) => !whole(inputs, path));
  const reached = new Set<string>();
  // What is read of a place is read only when something that could be one of its inputs changed.
  if (open.length > 0) {
    for (const place of inputs.places) {
      const reach = await reachOf(context, inputs, trees, place);
      for (const path of open) {
        if (reach === undefined) {
          // The place cannot be read: whatever lies in its root could be an input.
          if (under([place.root], path)) reached.add(path);
        } else if ((alone(place, path) && reach.names(path)) || under(reach.prefixes, path)) {
          reached.add(path);
        }
      }
    }
  }
  return changed
    .filter((path) => whole(inputs, path) || reached.has(path))
    .map((path) => ({ path }));
}

/** Why a candidate does not stand for the head, or undefined when it does. */
async function refusal(
  context: Context,
  candidate: Candidate,
  identity: string,
  diff: Uint8Array | undefined,
  control: Control
): Promise<Omit<OwedControl, 'id'> | undefined> {
  const { head } = context;
  if (candidate.diff !== identity || !candidate.declared) {
    const what =
      candidate.diff !== identity
        ? 'its diff'
        : 'its declaration (test, assertions, allowed labels, window or lane)';
    return { reason: 'changed', detail: `${what} changed since it last ran` };
  }
  // Before any shortcut by tree: the same tree judged by another FireForge, or on another Firefox, is another proof.
  if (candidate.tool !== context.tool || candidate.pin !== context.pin) {
    const what = candidate.tool !== context.tool ? 'FireForge' : 'the pinned Firefox';
    return { reason: 'changed', detail: `${what} changed since it was last caught` };
  }
  if (head === undefined || candidate.tree === head.tree) return undefined;
  if (candidate.tree === undefined) {
    return {
      reason: 'tree-changed',
      detail: 'it was last caught on a tree that was not committed',
    };
  }
  if (!(await madeHere(context, candidate))) {
    return {
      reason: 'tree-changed',
      detail:
        'it was last caught on a commit that is not in the history of this one, or that does not hold the tree it names',
    };
  }
  const changed = await changedSince(context, candidate.tree, head.tree);
  if (changed === undefined) {
    return {
      reason: 'tree-changed',
      detail: 'the tree it was last caught on is not in this repository',
    };
  }
  const selection = selected(control.test);
  if (selection === undefined) {
    return {
      reason: 'tree-changed',
      detail: 'its test is not an engine path, so its inputs are unknown',
    };
  }
  const inputs =
    diff === undefined
      ? undefined
      : await inputsBetween(context, control, selection, diff, { proof: candidate.tree, changed });
  if (inputs === undefined) {
    return { reason: 'tree-changed', detail: 'its diff cannot be read, so its inputs are unknown' };
  }
  const counted = await countedInputs(
    context,
    inputs,
    { proof: candidate.tree, head: head.tree },
    changed
  );
  if (counted.length === 0) return undefined;
  const rest = counted.length - NAMED_PATHS;
  return {
    reason: 'tree-changed',
    detail:
      `its inputs changed since it was last seen caught: ${counted
        .slice(0, NAMED_PATHS)
        .map((change) => change.path)
        .join(', ')}` + (rest > 0 ? ` and ${rest} more` : ''),
    inputs: counted.slice(0, LISTED_INPUTS),
    inputCount: counted.length,
  };
}

/** What a run of the control as declared, which was not caught, leaves owed. */
function failed(run: ControlRun): Omit<OwedControl, 'id'> {
  if (run.outcome === 'missed') {
    return { reason: 'missed', detail: 'the last run stayed green with the mutation applied' };
  }
  if (run.outcome === 'wrong-red') {
    return {
      reason: 'wrong-red',
      detail:
        run.unexpected.length > 0
          ? `the last run was red beyond the expected assertions: ${quoted(run.unexpected)}`
          : `the last run was not red at exactly the expected assertions${run.why === undefined ? '' : ` (${run.why})`}`,
    };
  }
  return { reason: 'not-caught', detail: `the last run ended ${run.outcome}` };
}

async function standingOf(
  context: Context,
  control: Control,
  runs: readonly ControlRun[],
  shared: readonly ControlProof[]
): Promise<ControlStanding> {
  const owed = (found: Omit<OwedControl, 'id'>): ControlStanding => ({
    id: control.id,
    owed: { id: control.id, ...found },
  });
  const own = runsOf(runs, control);
  const last = own.at(-1);
  if (last === undefined && shared.length === 0) {
    return owed({
      reason: 'never-run',
      detail: 'no run of it is recorded in this checkout, and no worktree shared a proof of it',
    });
  }
  const way = controlWay(context.project.config.gate, control);
  const bytes = await readBytesIfExists(join(context.project.root, control.diff));
  const identity = bytes === undefined ? '' : hash(bytes);
  // The latest run of the control as declared that was not caught outweighs every proof older than it.
  const failing = own.findLast(
    (run) =>
      run.outcome !== 'caught' &&
      run.diff.hash === identity &&
      fromLocal(run, control, way).declared
  );
  const candidates = [
    ...shared.map((proof) => fromShared(proof, control, way)),
    ...own.filter((run) => run.outcome === 'caught').map((run) => fromLocal(run, control, way)),
  ]
    .filter((candidate) => failing === undefined || candidate.at > failing.at)
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  let first: Omit<OwedControl, 'id'> | undefined;
  for (const candidate of candidates) {
    const why = await refusal(context, candidate, identity, bytes, control);
    if (why === undefined) {
      return {
        id: control.id,
        proof: {
          ...(candidate.tree === undefined ? {} : { tree: candidate.tree }),
          ...(candidate.commit === undefined ? {} : { commit: candidate.commit }),
          at: candidate.at,
          source: candidate.source,
        },
      };
    }
    first ??= why;
  }
  if (failing !== undefined) return owed(failed(failing));
  if (first !== undefined) return owed(first);
  // Only runs that were not caught, of the control as it was declared before.
  const what =
    last !== undefined && last.diff.hash === identity
      ? 'its declaration (test, assertions, allowed labels, window or lane)'
      : 'its diff';
  return owed({ reason: 'changed', detail: `${what} changed since it last ran` });
}

/**
 * How every declared control stands: with the proof that holds for the tree,
 * or with why it is owed a run. The order is the declaration's.
 *
 * @param project - The project
 * @param head - The checked-out commit and its tree, when the working tree equals it; without it a proof is not weighed against the tree
 */
export async function controlStandings(
  project: Project,
  head?: StandingHead
): Promise<ControlStanding[]> {
  const declared = project.config.gate?.controls ?? [];
  if (declared.length === 0) return [];
  const repository = project.checkout.worktree;
  const fluent = (await exists(project.paths.furnace))
    ? ftlDir(await loadFurnaceConfig(project))
    : undefined;
  const context: Context = {
    project,
    repository,
    prefix: repository === undefined ? '' : posix(relative(repository, project.root)),
    mapping: { roots: await mutationRoots(project), fluent },
    tool: await cliVersion().catch(() => 'unknown'),
    pin: controlPin(project),
    head,
    changed: new Map(),
    provenance: new Map(),
    mappings: new Map(),
    places: new Map(),
  };
  const runs = await readControlRuns(project);
  const proofs = repository === undefined ? {} : await readControlProofs(repository);
  const standings: ControlStanding[] = [];
  for (const control of declared) {
    const shared = Object.hasOwn(proofs, control.id) ? proofs[control.id] : undefined;
    standings.push(await standingOf(context, control, runs, shared ?? []));
  }
  return standings;
}
