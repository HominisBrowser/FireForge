// SPDX-License-Identifier: EUPL-1.2
/**
 * Whether a workspace's build still matches its engine. The one answer
 * `test`, `run` and `package` all ask for.
 *
 * A build marks the workspace as building in its state before mach starts,
 * and a successful build clears the mark when it records its baseline. While
 * the mark stands, an earlier build's baseline vouches for nothing: the build
 * that failed or was killed may have replaced part of the output. The
 * workspace is stale, needing at least that build.
 *
 * A successful build records a baseline in the workspace's state: a snapshot
 * of the engine's working tree as a git tree (kept alive by a ref in the
 * engine's repository), a second one for the last full build, and the digest
 * of the mozconfig. Staleness is the diff from those snapshots to the working
 * tree now, read through what each changed path means to the build:
 *
 *  - compiled sources and build definitions reach the browser only through a
 *    full build, so they are compared with the last full build;
 *  - a `moz.build` that differs from the last full build's only in the test
 *    manifests and script modules it lists is installed by a UI build once
 *    the build backend is regenerated: it is compared with the last build of
 *    any kind, and makes a UI build run `mach build-backend` first;
 *  - packaged front-end files are compared with the last build of any kind,
 *    and do not count while the object directory serves them by symlink;
 *  - a `jar.mn` needs a full build only when the build backend has never
 *    seen it, or when it installs outside the default chrome root; an entry
 *    added to a known manifest is installed by a UI build;
 *  - tests, documentation and repository housekeeping never make a build
 *    stale;
 *  - any other path is assumed to reach the browser: through a full build
 *    under a branding directory, whose icons and installer scripts the
 *    compile and packaging steps read, and through a UI build elsewhere.
 */
import { join } from 'node:path';

import { captureWorktree } from '../git/capture.js';
import { changedPaths } from '../git/diff.js';
import { commitTree, readBlobs } from '../git/objects.js';
import { updateRefs } from '../git/refs.js';
import { resolveRevision } from '../git/repo.js';
import { exists, readTextIfExists } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { type Infer, s } from '../kernel/schema.js';
import { mozBuildChangesInstallsOnly } from '../mozbuild/mozbuild.js';
import { defineStateSection, readStateIfReadable, updateState } from '../project/state.js';
import { deliveryOf, readInstallIndex } from './installManifests.js';
import { renderMozconfig } from './mozconfig.js';
import { findBrowserBinary, movedFrom } from './objdir.js';
import type { Workspace } from './workspace.js';

/** Which `mach build` ran: everything, or the front end only (`mach build faster`). */
export type BuildKind = 'full' | 'ui';

const baselineSection = defineStateSection(
  'build',
  s.object({
    kind: s.enum(['full', 'ui']),
    builtAt: s.string(),
    /** Commit wrapping the engine's working tree as the last build saw it. */
    tree: s.string({ min: 1 }),
    /** The same for the last full build. */
    fullTree: s.string({ min: 1 }),
    /** SHA-256 of the mozconfig the object directory was configured with. */
    mozconfig: s.string({ min: 1 }),
    /** The project directory whose source the build was made from. */
    checkout: s.string().optional(),
  }),
  'fireforge build'
);

/** What a workspace records about its last successful build. */
export type BuildBaseline = Infer<typeof baselineSection.schema>;

const buildingSection = defineStateSection(
  'building',
  s.object({
    /** The build that started and has not been recorded as successful. */
    kind: s.enum(['full', 'ui']),
    startedAt: s.string(),
  }),
  'fireforge build'
);

/** The answer of {@link buildStaleness}. */
export type BuildStaleness =
  | { state: 'fresh' }
  | {
      state: 'stale';
      /** Engine-relative paths that changed since the build that would have consumed them. */
      paths: string[];
      /** The smallest build that makes the workspace fresh. */
      needs: BuildKind;
      /**
       * A UI build must regenerate the build backend first: a `moz.build`
       * changed only in the test manifests or script modules it lists.
       */
      backend?: true;
      /** One sentence saying why, for a message. */
      why: string;
    };

const COMPILED_EXTENSIONS = new Set(
  'c cc cpp cxx h hh hpp m mm rs idl webidl ipdl ipdlh yaml yml s S asm inc tbl def py'.split(' ')
);
const COMPILED_NAMES = new Set(['Bindings.conf', 'Cargo.toml', 'Cargo.lock', 'components.conf']);
/** Files the build backend is generated from. */
const BACKEND_NAMES = new Set(['moz.build', 'moz.configure', 'Makefile.in', 'mozbuild.in']);
const BACKEND_EXTENSIONS = new Set(['mozbuild', 'configure']);
/** Directories whose compiled sources never reach the browser binary. */
const NON_RUNTIME_SEGMENTS = new Set(['test', 'tests', 'gtest', 'testing', 'taskcluster']);
const PACKAGED_EXTENSIONS = new Set('js mjs jsm css ftl xhtml xul html properties'.split(' '));
const PACKAGED_FRAGMENTS = ['/app/profile/', '/chrome/', '/locales/'];
/** Directories no build reads; so is every dot file and dot directory. */
const UNBUILT_SEGMENTS = new Set(['docs', 'doc']);
const UNBUILT_EXTENSIONS = new Set(['md', 'rst', 'orig', 'rej']);
/** The working copy of the build configuration is compared by its digest instead. */
const UNBUILT_NAMES = new Set(['mozconfig']);

/** How a changed engine path bears on the build. */
export type BuildInputClass =
  /** Reaches the browser only through a full build. */
  | 'full'
  /** A chrome packaging manifest. */
  | 'jar'
  /** A front-end file a UI build installs. */
  | 'ui'
  /**
   * Nothing known by its name. It is assumed to reach the browser, since
   * calling a build fresh over a file it packages is the costlier mistake:
   * through a UI build, as an image, a font or a data file does.
   */
  | 'unrecognised';

/**
 * Whether a path belongs to the test tree rather than the browser: a test
 * directory, the harness tree, or a file named like a test.
 *
 * @param path - Engine-relative path
 */
export function isTestPath(path: string): boolean {
  if (/(?:^|\/)(?:test|tests|testing)\//.test(path)) return true;
  return /^(?:browser|test)_.+\.(?:js|toml|ini)$/.test(path.slice(path.lastIndexOf('/') + 1));
}

/**
 * How a changed engine path bears on the build, by its name alone.
 *
 * @param path - Engine-relative path
 * @returns Undefined for a path no build consumes: a test, documentation,
 *   repository housekeeping
 */
export function buildInputClass(path: string): BuildInputClass | undefined {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
  const segments = path.split('/');
  if (segments.some((segment) => segment.startsWith('.'))) return undefined;
  if (name === 'jar.mn') return 'jar';
  if (BACKEND_NAMES.has(name) || BACKEND_EXTENSIONS.has(extension)) return 'full';
  if (COMPILED_EXTENSIONS.has(extension) || COMPILED_NAMES.has(name)) {
    return segments.some((segment) => NON_RUNTIME_SEGMENTS.has(segment)) ? undefined : 'full';
  }
  if (
    PACKAGED_EXTENSIONS.has(extension) ||
    PACKAGED_FRAGMENTS.some((part) => path.includes(part))
  ) {
    return 'ui';
  }
  if (
    isTestPath(path) ||
    UNBUILT_NAMES.has(name) ||
    UNBUILT_EXTENSIONS.has(extension) ||
    segments.some((segment) => UNBUILT_SEGMENTS.has(segment) || NON_RUNTIME_SEGMENTS.has(segment))
  ) {
    return undefined;
  }
  // Icons, installer scripts and the like: read while compiling and packaging.
  return segments.includes('branding') ? 'full' : 'unrecognised';
}

/** A jar declaration that installs under another base directory: `[dir] name.jar:` at column zero. */
const REDIRECTED_JAR = /^\[[^\]]*\]\s*[^\s[\]]+\.jar:\s*$/m;

const digest = (text: string): string => hash(text);

/** The engine's working tree and mozconfig as a build is about to read them. */
export interface EngineSnapshot {
  /** Commit wrapping the working tree. */
  readonly tree: string;
  /** SHA-256 of the mozconfig. */
  readonly mozconfig: string;
}

/**
 * Snapshots the engine as a build is about to read it: what a successful
 * build then records, so an edit made while the build ran is not taken as
 * built.
 *
 * @param workspace - The workspace
 */
export async function snapshotEngine(workspace: Workspace): Promise<EngineSnapshot> {
  const { engineDir } = workspace;
  const head = await resolveRevision(engineDir, 'HEAD', 'commit');
  const tree = await commitTree(engineDir, await captureWorktree(engineDir), {
    message: 'fireforge build input',
    parents: head === undefined ? [] : [head],
  });
  const mozconfig = digest((await readTextIfExists(join(engineDir, 'mozconfig'))) ?? '');
  return { tree, mozconfig };
}

/**
 * Marks the workspace's build as in progress, before mach starts: a build
 * that fails or is killed leaves the mark, and only {@link recordBuild}
 * clears it.
 *
 * @param workspace - The workspace
 * @param kind - The build about to run
 */
export async function markBuilding(workspace: Workspace, kind: BuildKind): Promise<void> {
  await updateState(
    workspace,
    buildingSection,
    () => ({ kind, startedAt: new Date().toISOString() }),
    { replaceUnreadable: true }
  );
}

/**
 * The build a workspace was left owing: the one that started and was never
 * recorded as successful. A mark this FireForge cannot read counts as a full
 * build.
 *
 * @param workspace - The workspace
 * @returns Undefined when no build is marked
 */
export async function interruptedBuild(
  workspace: Pick<Workspace, 'paths'>
): Promise<BuildKind | undefined> {
  const read = { unreadable: false };
  const marked = await readStateIfReadable(workspace, buildingSection, () => {
    read.unreadable = true;
  });
  return read.unreadable ? 'full' : marked?.kind;
}

/**
 * Records that a build of the workspace succeeded, as the baseline
 * {@link buildStaleness} measures from.
 *
 * @param workspace - The workspace
 * @param kind - Which build ran
 * @param snapshot - The engine as the build started reading it
 * @returns The baseline as recorded
 */
export async function recordBuild(
  workspace: Workspace,
  kind: BuildKind,
  snapshot: EngineSnapshot
): Promise<BuildBaseline> {
  const { engineDir } = workspace;
  const { tree, mozconfig } = snapshot;
  const refs = kind === 'full' ? ['last', 'full'] : ['last'];
  await updateRefs(
    engineDir,
    refs.map((ref) => ({ ref: `refs/fireforge/build/${ref}`, value: tree }))
  );
  const recorded = await updateState(
    workspace,
    baselineSection,
    (previous) => ({
      kind,
      builtAt: new Date().toISOString(),
      tree,
      // A UI build on top of nothing recorded can only follow a full build made elsewhere.
      fullTree: kind === 'full' ? tree : (previous?.fullTree ?? tree),
      mozconfig,
      checkout: workspace.project.root,
    }),
    // A record another FireForge version wrote in a form this one cannot read is replaced.
    { replaceUnreadable: true }
  );
  // Cleared only once the baseline stands: a crash between the two leaves the workspace stale.
  await updateState(workspace, buildingSection, () => undefined, { replaceUnreadable: true });
  return recorded as BuildBaseline;
}

/**
 * The baseline of a workspace's last successful build. A record this
 * FireForge cannot read (another version wrote it with a key this one does
 * not know) reads as no record: nothing then says the build is current, so
 * the next build is a full one.
 *
 * @param workspace - The workspace
 * @param unreadable - Told why, when a record is there and cannot be read
 */
export function readBuildBaseline(
  workspace: Pick<Workspace, 'paths'>,
  unreadable?: (reason: string) => void
): Promise<BuildBaseline | undefined> {
  return readStateIfReadable(workspace, baselineSection, unreadable);
}

/** A stale answer of {@link buildStaleness}. */
type StaleBuild = Extract<BuildStaleness, { state: 'stale' }>;

function stale(needs: BuildKind, why: string, paths: string[] = []): StaleBuild {
  return { state: 'stale', paths: [...paths].sort(), needs, why };
}

/** The changed `jar.mn` files that a UI build cannot install. */
async function escalatingJars(
  engineDir: string,
  jars: readonly string[],
  fullTree: string
): Promise<string[]> {
  if (jars.length === 0) return [];
  const known = await readBlobs(
    engineDir,
    jars.map((path) => `${fullTree}:${path}`)
  );
  const escalating: string[] = [];
  for (const path of jars) {
    const text = await readTextIfExists(join(engineDir, path));
    // Removed: the backend still installs its entries. New: it has no install manifest yet.
    if (text === undefined || !known.has(`${fullTree}:${path}`) || REDIRECTED_JAR.test(text)) {
      escalating.push(path);
    }
  }
  return escalating;
}

/** The changed front-end files the object directory does not already serve. */
async function unserved(workspace: Workspace, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const { engineDir, objDir } = workspace;
  const index = await readInstallIndex(engineDir, objDir);
  const remaining: string[] = [];
  for (const path of paths) {
    if (!(await exists(join(engineDir, path)))) {
      // A deleted file is served by nothing; whether it was ever packaged is all that matters.
      if (!isTestPath(path)) remaining.push(path);
      continue;
    }
    const delivery = index === undefined ? 'unlisted' : await deliveryOf(index, engineDir, path);
    if (delivery === 'live' || delivery === 'at-test') continue;
    if (delivery === 'unlisted' && isTestPath(path)) continue;
    remaining.push(path);
  }
  return remaining;
}

/**
 * Whether the workspace's development build matches its engine. A build that
 * started and was never recorded as successful makes it stale whatever the
 * tree says, needing at least that build.
 *
 * @param workspace - The workspace
 * @returns `fresh`, or what changed and the smallest build that catches up
 */
export async function buildStaleness(workspace: Workspace): Promise<BuildStaleness> {
  const owed = await interruptedBuild(workspace);
  const staleness = await treeStaleness(workspace);
  if (owed === undefined) return staleness;
  const why = `a ${owed} build of this workspace started and did not end successfully, so its output may be partly replaced`;
  if (staleness.state === 'fresh') return stale(owed, why);
  return {
    ...staleness,
    needs: owed === 'full' ? 'full' : staleness.needs,
    why: `${why}; also ${staleness.why}`,
  };
}

/** Whether the engine's tree matches what the last recorded build read. */
async function treeStaleness(workspace: Workspace): Promise<BuildStaleness> {
  const { engineDir, objDir, project } = workspace;
  let unreadable: string | undefined;
  const baseline = await readBuildBaseline(workspace, (reason) => {
    unreadable = reason;
  });
  if (unreadable !== undefined) {
    return stale(
      'full',
      `the record of this workspace's last build is not one this FireForge reads (${unreadable}); another FireForge version probably wrote it`
    );
  }
  if (baseline === undefined) return stale('full', 'no build of this workspace is recorded');
  if ((await findBrowserBinary(objDir, project.config.binaryName)) === undefined) {
    return stale('full', 'the object directory holds no launchable browser');
  }
  if ((await movedFrom(workspace)) !== undefined) {
    return stale(
      'full',
      'the object directory was configured at another path and cannot be used here'
    );
  }
  if (digest(await renderMozconfig(workspace)) !== baseline.mozconfig) {
    return stale('full', 'the build configuration (configs/ or the identity) changed', [
      'mozconfig',
    ]);
  }
  for (const snapshot of [baseline.tree, baseline.fullTree]) {
    if ((await resolveRevision(engineDir, snapshot, 'commit')) === undefined) {
      return stale('full', "the engine's repository does not hold the recorded build");
    }
  }
  const now = await captureWorktree(engineDir);
  const sinceFull = await changedPaths(engineDir, baseline.fullTree, now);
  const sinceLast =
    baseline.tree === baseline.fullTree
      ? sinceFull
      : await changedPaths(engineDir, baseline.tree, now);

  const installsOnly = await installListsOnly(
    engineDir,
    sinceFull.filter((path) => path.slice(path.lastIndexOf('/') + 1) === 'moz.build'),
    baseline.fullTree
  );
  const compiled = sinceFull.filter(
    (path) => buildInputClass(path) === 'full' && !installsOnly.has(path)
  );
  const jars = await escalatingJars(
    engineDir,
    sinceFull.filter((path) => buildInputClass(path) === 'jar'),
    baseline.fullTree
  );
  if (compiled.length > 0 || jars.length > 0) {
    const what = [
      ...(compiled.length > 0 ? [`${compiled.length} compiled source or build definition`] : []),
      ...(jars.length > 0 ? [`${jars.length} jar.mn the build backend must regenerate for`] : []),
    ];
    return stale('full', `${what.join(' and ')} changed since the last full build`, [
      ...compiled,
      ...jars,
    ]);
  }
  // Once full-build escalation is ruled out, any moz.build changed since the last build
  // (including an install-only addition reverted back to fullTree) needs backend regeneration.
  const backend = sinceLast.filter((path) => path.slice(path.lastIndexOf('/') + 1) === 'moz.build');
  const frontEnd = [
    ...backend,
    ...sinceLast.filter((path) => buildInputClass(path) === 'jar'),
    ...(await unserved(
      workspace,
      sinceLast.filter((path) => {
        const kind = buildInputClass(path);
        return kind === 'ui' || kind === 'unrecognised';
      })
    )),
  ];
  if (frontEnd.length === 0) return { state: 'fresh' };
  const ui = stale(
    'ui',
    `${frontEnd.length} file(s) a UI build installs changed since the last build${backend.length === 0 ? '' : `, ${backend.length} of them moz.build listing only test manifests or script modules anew, for which the build backend is regenerated first`}`,
    frontEnd
  );
  return backend.length === 0 ? ui : { ...ui, backend: true };
}

/**
 * The changed `moz.build` files that differ from the last full build's only
 * in the test manifests and script modules they list. A file the last full
 * build did not have, one removed since, or one whose text cannot be read is
 * none of them.
 */
async function installListsOnly(
  engineDir: string,
  mozbuilds: readonly string[],
  fullTree: string
): Promise<Set<string>> {
  const only = new Set<string>();
  if (mozbuilds.length === 0) return only;
  const built = await readBlobs(
    engineDir,
    mozbuilds.map((path) => `${fullTree}:${path}`)
  );
  for (const path of mozbuilds) {
    const before = built.get(`${fullTree}:${path}`)?.toString('utf8');
    const after = await readTextIfExists(join(engineDir, path));
    if (before !== undefined && after !== undefined && mozBuildChangesInstallsOnly(before, after)) {
      only.add(path);
    }
  }
  return only;
}
