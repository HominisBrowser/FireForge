// SPDX-License-Identifier: EUPL-1.2
/**
 * Whether the proof of a declared negative control stands for a tree: it does when none of the
 * control's inputs differ from the tree it was caught on. docs/gate.md lists the inputs.
 *
 * What cannot be read counts as the wider reach, never as nothing. A proof is taken only for the
 * gated tree itself, or from a commit that has the recorded tree and is an ancestor of the gated
 * one. A newer run in this checkout that was not caught outweighs every older proof.
 *
 * What this cannot see: a change elsewhere that keeps the mutation from reaching the test. Such a
 * control keeps its proof until one of its inputs changes or every control runs again.
 */
import { join, posix as posixPath, relative } from 'node:path';

import { proofSemanticsVersion } from '../cli/version.js';
import { controlTarget, type GateConfig, type GateLane } from '../config/schema/gate.js';
import { ftlDir, loadFurnaceConfig } from '../furnace/config.js';
import { changedPaths } from '../git/diff.js';
import { readBlobs } from '../git/objects.js';
import { isAncestor, resolveRevision } from '../git/repo.js';
import { exists, readBytesIfExists } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { mapLimit } from '../kernel/time.js';
import { mutationRoots } from '../mode/changes.js';
import type { Project } from '../project/project.js';
import { controlDiffPaths } from '../test/controlDiff.js';
import { type ControlProof, readControlProofs } from '../test/controlProofs.js';
import {
  controlPin,
  type ControlRun,
  normalizeControlTarget,
  readControlRuns,
  sameLabels,
} from '../test/controlRecord.js';
import {
  add,
  type Context,
  type InputChange,
  type Inputs,
  inRepository,
  type StandingHead,
  type TestPlace,
} from './proofContext.js';
import {
  componentsDir,
  deploymentWrites,
  furnaceFile,
  landing,
  type Mapping,
  mappingOf,
  posix,
  type Root,
} from './proofMapping.js';
import { countedInputs } from './proofReach.js';
import { type Selection, selectionOf } from './testDirectory.js';
export type { InputChange, StandingHead } from './proofContext.js';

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

/**
 * Whether a control is owed because its last run did not catch the mutation:
 * a defect to look at, not only a run to catch up on.
 *
 * @param owed - The owed control
 */
export const notCaught = ({ reason }: OwedControl): boolean =>
  reason === 'missed' || reason === 'wrong-red' || reason === 'not-caught';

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

/** How many controls are judged at once: each waits on git reads, which they share. */
const JUDGED_AT_ONCE = 16;
/** Input paths a detail names before it counts the rest. */
const NAMED_PATHS = 3;
/** Changed inputs an owed control lists. */
const LISTED_INPUTS = 50;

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
  sameLabels(run.tests.map(normalizeControlTarget), [
    normalizeControlTarget(controlTarget(control)),
  ]) &&
  sameLabels(run.expect, control.assertions ?? []) &&
  sameLabels(run.allow ?? [], control.allowed ?? []);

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

const sameRoot = (a: Root, b: Root): boolean =>
  a.directory === b.directory && a.engine === b.engine;

const samePlace = (a: TestPlace, b: TestPlace): boolean =>
  a.directory === b.directory && a.engine === b.engine && a.root === b.root && a.test === b.test;

const union = (a: Inputs, b: Inputs): Inputs => ({
  files: new Map([...b.files, ...a.files]),
  directories: new Map([...b.directories, ...a.directories]),
  manifestDirectories: [...new Set([...a.manifestDirectories, ...b.manifestDirectories])],
  places: [
    ...a.places,
    ...b.places.filter((place) => !a.places.some((one) => samePlace(one, place))),
  ],
  roots: [...a.roots, ...b.roots.filter((root) => !a.roots.some((one) => sameRoot(one, root)))],
  components: new Set([...a.components, ...b.components]),
});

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
  selection: Selection | undefined,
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
  const inputs = emptyInputs(context, mapping);
  add(inputs.files, at(control.diff), 'other');
  const sourceRoots = mapping.roots.filter((root) => root.engine === '');
  // A patch-mode project holds its components' changes in the queue, where no file is one component's.
  let every = sourceRoots.length === 0;
  let deployed = every;
  for (const path of engine) {
    for (const root of sourceRoots) add(inputs.files, at(`${root.directory}/${path}`), 'patched');
    // The shared fragments are a root of their own, but serve whichever stylesheet includes them.
    const own = mapping.roots.filter(
      (root) =>
        root.engine !== '' &&
        root.directory !== `${componentsDir(project)}/shared` &&
        (path.startsWith(`${root.directory}/`) || path.startsWith(`${root.engine}/`))
    );
    for (const root of own) {
      inputs.components.add(at(root.directory));
      // The source of the file itself, whichever of its two names the diff gives it.
      const rest = [root.directory, root.engine].find((top) => path.startsWith(`${top}/`));
      if (rest !== undefined) {
        add(inputs.files, at(`${root.directory}/${path.slice(rest.length + 1)}`), 'patched');
      }
    }
    if (path.startsWith(`${componentsDir(project)}/`)) add(inputs.files, at(path), 'patched');
    deployed ||= own.length > 0;
    // A registration file, a Fluent file, or a path under the components directory that is no one
    // component's (a shared fragment): which components it serves is not one directory.
    if (
      own.length === 0 &&
      (deploymentWrites(mapping, path) || path.startsWith(`${componentsDir(project)}/`))
    ) {
      deployed = every = true;
    }
  }
  if (deployed) add(inputs.files, at(furnaceFile(project)), 'furnace.json');
  if (every) add(inputs.directories, at(componentsDir(project)), 'components-all');
  if (sourceRoots.length === 0) {
    add(inputs.directories, at(relative(project.root, project.paths.patches)), 'other');
  }
  if (selection !== undefined) addPlaces(inputs, selection);
  return inputs;
}

/** Inputs that name no file yet: the roots of a mapping, as repository paths. */
function emptyInputs(context: Context, mapping: Mapping): Inputs {
  return {
    files: new Map(),
    directories: new Map(),
    manifestDirectories: [],
    places: [],
    roots: mapping.roots.map((root) => ({
      directory: inRepository(context, root.directory),
      engine: root.engine,
    })),
    components: new Set(),
  };
}

/**
 * Adds the directory a selection lies in to the inputs: where each root of
 * the checkout holds it, and the manifests and `moz.build` files above it.
 */
function addPlaces(inputs: Inputs, selection: Selection): void {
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
    if (test === undefined) add(inputs.directories, found.directory, 'other');
    else {
      add(inputs.files, test, 'other');
      add(inputs.files, `${found.directory}/moz.build`, 'moz.build');
    }
    // A manifest above the directory can list the test or include its manifest, and moz.build files register
    // manifests; those of the directory itself count with its other files.
    for (let above = found.directory; above !== root.directory && above.includes('/');) {
      above = posixPath.dirname(above);
      inputs.manifestDirectories.push(above);
      add(inputs.files, `${above}/moz.build`, 'moz.build');
    }
  }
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
      proof.test === controlTarget(control) &&
      sameLabels(proof.assertions, control.assertions ?? []) &&
      sameLabels(proof.allowed ?? [], control.allowed ?? []) &&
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

/**
 * The inputs a proof made on `trees.proof` has: as `build` gives them under the
 * gated tree's mapping, and under that tree's when `furnace.json` differs.
 */
async function inputsBetween(
  context: Context,
  build: (mapping: Mapping) => Inputs | undefined,
  trees: { proof: string; changed: readonly string[] }
): Promise<Inputs | undefined> {
  const gated = build(context.mapping);
  if (gated === undefined) return undefined;
  const furnace = inRepository(context, furnaceFile(context.project));
  if (!trees.changed.includes(furnace)) return gated;
  const then = await mappingAt(context, trees.proof);
  const before = then === undefined ? undefined : build(then);
  if (before !== undefined) return union(gated, before);
  // What deployed where on that tree is unknown, so the mapping itself and every component count.
  return union(gated, {
    files: new Map([[furnace, 'furnace.json']]),
    directories: new Map([
      [inRepository(context, componentsDir(context.project)), 'components-all'],
    ]),
    manifestDirectories: [],
    places: [],
    roots: [],
    components: new Set(),
  });
}

/** Why a proof candidate fails declaration, diff, tool or pin checks, or undefined when all four match. */
function changedRefusal(
  context: Context,
  candidate: Candidate,
  identity: string
): Omit<OwedControl, 'id'> | undefined {
  if (candidate.diff !== identity) {
    return { reason: 'changed', detail: 'its diff changed since it last ran' };
  }
  if (!candidate.declared) {
    return {
      reason: 'changed',
      detail:
        'its declaration (test, assertions, allowed labels, window or lane) changed since it last ran',
    };
  }
  if (candidate.tool !== context.tool) {
    return { reason: 'changed', detail: 'FireForge changed since it was last caught' };
  }
  if (candidate.pin !== context.pin) {
    return { reason: 'changed', detail: 'the pinned Firefox changed since it was last caught' };
  }
  return undefined;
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
  const changedMeta = changedRefusal(context, candidate, identity);
  if (changedMeta !== undefined) return changedMeta;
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
  const selection = control.test === undefined ? undefined : selected(control.test);
  if (control.test !== undefined && selection === undefined) {
    return {
      reason: 'tree-changed',
      detail: 'its test is not an engine path, so its inputs are unknown',
    };
  }
  const inputs =
    diff === undefined
      ? undefined
      : await inputsBetween(
          context,
          (mapping) => inputsOf(context, control, selection, diff, mapping),
          { proof: candidate.tree, changed }
        );
  if (inputs === undefined) {
    return { reason: 'tree-changed', detail: 'its diff cannot be read, so its inputs are unknown' };
  }
  const counted = await countedInputs(
    context,
    inputs,
    { proof: candidate.tree, head: head.tree },
    changed
  );
  // For a native gtest control, any changed C++ gtest file also owes the control.
  if (control.gtest !== undefined) {
    const seen = new Set(counted.map((change) => change.path));
    for (const path of changed) {
      if (
        !seen.has(path) &&
        (/(?:^|\/)gtest\//i.test(path) || /Test[^/]*\.(?:cpp|cc|h|mm)$/i.test(path))
      ) {
        counted.push({ path });
      }
    }
  }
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
        `the last run was red, but not as expected` +
        (run.why !== undefined
          ? ` (${run.why})`
          : run.unexpected.length > 0
            ? `: red at ${quoted(run.unexpected)}`
            : ''),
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
  const caught = [
    ...shared.map((proof) => fromShared(proof, control, way)),
    ...own.filter((run) => run.outcome === 'caught').map((run) => fromLocal(run, control, way)),
  ].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const candidates = caught.filter(
    (candidate) => failing === undefined || candidate.at > failing.at
  );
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
  // A later run of the same diff and declaration that did catch it has settled the one that did not.
  const settled = candidates.some(({ declared, diff }) => declared && diff === identity);
  if (failing !== undefined && !settled) return owed(failed(failing));
  if (first !== undefined) return owed(first);
  // Only runs that were not caught, of the control as it was declared before.
  const what =
    last !== undefined && last.diff.hash === identity
      ? 'its declaration (test, assertions, allowed labels, window or lane)'
      : 'its diff';
  return owed({ reason: 'changed', detail: `${what} changed since it last ran` });
}

/** What the judgement of a project's controls shares. */
async function contextOf(project: Project, head: StandingHead | undefined): Promise<Context> {
  const repository = project.checkout.worktree;
  const fluent = (await exists(project.paths.furnace))
    ? ftlDir(await loadFurnaceConfig(project))
    : undefined;
  return {
    project,
    repository,
    prefix: repository === undefined ? '' : posix(relative(repository, project.root)),
    mapping: { roots: await mutationRoots(project), fluent },
    tool: await proofSemanticsVersion(),
    pin: controlPin(project),
    head,
    changed: new Map(),
    provenance: new Map(),
    mappings: new Map(),
    places: new Map(),
    reaches: new Map(),
    blobs: new Map(),
    listings: new Map(),
    held: new Map(),
    scripts: new Map(),
    componentReaches: new Map(),
    changes: new Map(),
  };
}

/**
 * Per test the changed paths it takes, as repository paths, in the order of `changed`.
 *
 * @param changed - The repository paths that differ between the two trees, each below a source or component root
 * @param tests - Engine paths of the test files, which the end tree holds
 */
export type TestReach = (
  changed: readonly string[],
  tests: readonly string[]
) => Promise<Map<string, InputChange[]>>;

/**
 * Starts reading which changed paths regular test files take, by the rule a
 * control's proof reads: the test itself, the `moz.build` of its
 * directory and the manifests above it, the part that applies to it of the
 * directory's manifests and of those above that list it, what that installs,
 * the scripts it loads and the files they name; what cannot be read that way
 * counts the whole directory. It reads git objects and nothing else, each of
 * them once.
 *
 * @param project - The project whose repository holds both trees
 * @param trees - The tree the change starts from and the tree it ends in
 */
export async function testReach(
  project: Project,
  trees: { base: string; head: string }
): Promise<TestReach> {
  const context = await contextOf(project, { tree: trees.head });
  context.mapping = (await mappingAt(context, trees.head)) ?? context.mapping;
  const pair = { proof: trees.base, head: trees.head };
  return async (changed, tests) => {
    const reached = new Map<string, InputChange[]>();
    for (const file of tests) {
      // `furnace.json` lies below no root, so it is not among the changes and the mapping is the end tree's.
      const inputs = emptyInputs(context, context.mapping);
      addPlaces(inputs, { kind: 'file', file });
      reached.set(file, await countedInputs(context, inputs, pair, changed));
    }
    return reached;
  };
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
  const context = await contextOf(project, head);
  const runs = await readControlRuns(project);
  const { repository } = context;
  const proofs = repository === undefined ? {} : await readControlProofs(repository);
  return mapLimit(declared, JUDGED_AT_ONCE, (control) => {
    const shared = Object.hasOwn(proofs, control.id) ? proofs[control.id] : undefined;
    return standingOf(context, control, runs, shared ?? []);
  });
}
