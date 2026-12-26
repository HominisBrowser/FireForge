// SPDX-License-Identifier: EUPL-1.2
/**
 * Deploying components into an engine.
 *
 * Deployment is a comparison of two states: what the project's components
 * want the engine to hold (each component file at its engine path, CSS
 * fragments inlined; the jar.mn lines; the customElements.js entries) and
 * what the engine holds. Whatever differs is written, in one transaction
 * together with the deployment record, so an error, a signal or a crash
 * leaves the engine and its record as they were, and the next run undoes an
 * interrupted one before planning.
 *
 * The record (`furnace-deployment.json` in the workspace's state directory)
 * says what each component deployed and what the deployment left in the two
 * files it registers components in. It describes the engine, not the
 * project, and answers two questions the comparison cannot: what to take
 * away, and which engine files hold a deployment's bytes rather than an edit
 * ({@link deployedDigests}). A file no component has any more goes back to
 * what lies under the components ({@link FurnaceWorkspace.checkout}), or away
 * when nothing does. Everything else is decided from the bytes on disk, so a
 * reset engine, a hand edit or a lost record is repaired by the next run, and
 * an unchanged component costs a read and a hash.
 */
import { join, posix } from 'node:path';

import { markerComment } from '../config/schema/sections.js';
import { readBlobs } from '../git/objects.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import {
  type FileWrite,
  listDir,
  pathInfo,
  readBytes,
  readBytesIfExists,
  readTextIfExists,
  resolveContained,
} from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { recoverJournal, transaction } from '../kernel/journal.js';
import { readJsonIfExists, stringifyJson } from '../kernel/json.js';
import { withLock } from '../kernel/lock.js';
import { type Infer, s } from '../kernel/schema.js';
import { foldCase } from '../kernel/text.js';
import { JOURNALS, LOCKS } from '../project/project.js';
import {
  componentDir,
  type ComponentKind,
  CUSTOM_ELEMENTS_JS,
  type CustomComponent,
  fragmentsDir,
  ftlDir,
  type FurnaceConfig,
  furnaceError,
  type FurnaceProject,
  jarSource,
  loadFurnaceConfig,
  type OverrideComponent,
  WIDGETS_JAR,
} from './config.js';
import { deployedContent } from './fragments.js';
import {
  elementEntries,
  elementJarEntry,
  type JarFile,
  jarFiles,
  missingJarFiles,
  planJar,
  registerElement,
  unregisterElement,
} from './registration.js';

/** Where an engine and its deployment record live. */
export interface DeployedEngine {
  /** The engine: a git work tree whose `HEAD` holds the upstream files. */
  readonly engineDir: string;
  /** Where the deployment record, its journal and its lock live. */
  readonly stateDir: string;
}

/** The engine Furnace deploys into. */
export interface FurnaceWorkspace extends DeployedEngine {
  /**
   * Reads engine files as the checkout holds them without its components: its
   * own copy, else upstream's; a path neither has is left out. Undefined
   * where the engine is itself the project's copy (patch mode): upstream then
   * lies under the components, and the two registration files are edited as
   * they stand.
   */
  readonly checkout: ((paths: readonly string[]) => Promise<Map<string, Buffer>>) | undefined;
}

/** Fields it does not know are passed over: what to take away can still be read from the others. */
const DeployedComponent = s.object(
  {
    kind: s.enum(['custom', 'override']),
    /** Engine path to the SHA-256 of the bytes deployed there. */
    files: s.record(s.string()),
    /** Listed in customElements.js. */
    registered: s.boolean(),
  },
  { unknownKeys: 'keep' }
);

const DeploymentRecord = s.object({
  version: s.literal(1),
  components: s.record(DeployedComponent),
  /** `jar.mn` and `customElements.js`, where components are registered in them: the SHA-256 left there. */
  registration: s.record(s.string()).optional(),
});
type DeploymentRecord = Infer<typeof DeploymentRecord>;
type DeployedComponent = Infer<typeof DeployedComponent>;

const RECORD_FILE = 'furnace-deployment.json';
const JOURNAL_FILE = JOURNALS.furnaceDeploy;
const LOCK_DIR = LOCKS.furnaceDeploy;

/** Where one component stands against the engine. */
export type ComponentDeployment = {
  name: string;
  kind: ComponentKind;
  /** `outdated`: the engine lacks some of it; `removed`: deployed, no longer configured. */
  status: 'current' | 'outdated' | 'removed';
  /** Why it is not current, one entry per difference. */
  reasons: string[];
};

/** What a deployment did, or for a dry run would do. */
export type DeploymentResult = {
  /** Whether the engine was (or would be) changed. */
  changed: boolean;
  components: ComponentDeployment[];
  /** Engine paths written, including jar.mn and customElements.js. */
  written: string[];
  /** Engine paths removed or put back to what lies under the components. */
  removed: string[];
};

/** What one configured component wants deployed. */
interface Wanted {
  name: string;
  kind: ComponentKind;
  files: Map<string, Buffer>;
  registered: boolean;
  jar: JarFile[];
}

interface Plan {
  writes: Map<string, Buffer>;
  /** Engine path to the bytes to put back, or null to delete. */
  removals: Map<string, Buffer | null>;
  /** The registration files whose text changes, by engine path. */
  registration: Map<string, string>;
  record: DeploymentRecord;
  recordChanged: boolean;
  components: ComponentDeployment[];
}

function missingComponent(kind: ComponentKind, name: string): FireForgeError {
  return furnaceError(
    'furnace-component-missing',
    `furnace.json lists ${kind} component "${name}", but components/${kind === 'custom' ? 'custom' : 'overrides'}/${name}/ does not exist.`,
    {
      hint: `Restore the directory, or remove "${name}" from furnace.json and re-run "fireforge furnace types".`,
    }
  );
}

/** The regular files of a component directory, by name. */
async function sourceFiles(dir: string): Promise<string[] | undefined> {
  if ((await pathInfo(dir))?.kind !== 'directory') return undefined;
  return (await listDir(dir)).filter((entry) => entry.kind === 'file').map((entry) => entry.name);
}

/** Whether an override of this type deploys the file. */
export function overrideDeploys(type: OverrideComponent['type'], file: string): boolean {
  if (file === 'override.json') return false;
  return type === 'css-only' ? file.endsWith('.css') : /\.(?:mjs|css|ftl)$/.test(file);
}

/**
 * Whether a custom component deploys the file: its modules and stylesheets,
 * and its own Fluent file when it is localized without a shared one.
 */
export function customDeploys(name: string, entry: CustomComponent, file: string): boolean {
  if (/\.(?:mjs|css)$/.test(file)) return true;
  return file === `${name}.ftl` && entry.localized && entry.sharedFtl === undefined;
}

async function wantedOverride(
  project: FurnaceProject,
  config: FurnaceConfig,
  name: string,
  entry: OverrideComponent
): Promise<Wanted> {
  const dir = componentDir(project, 'override', name);
  const names = await sourceFiles(dir);
  if (names === undefined) throw missingComponent('override', name);
  const files = new Map<string, Buffer>();
  for (const file of names.filter((candidate) => overrideDeploys(entry.type, candidate))) {
    const target = file.endsWith('.ftl') ? ftlDir(config) : entry.basePath;
    const source = await readBytes(join(dir, file));
    files.set(posix.join(target, file), await deployedContent(file, source, fragmentsDir(project)));
  }
  if (files.size === 0) {
    throw furnaceError(
      'furnace-component-empty',
      `Override "${name}" has no file to deploy (${entry.type === 'css-only' ? '.css' : '.mjs, .css or .ftl'}).`
    );
  }
  return { name, kind: 'override', files, registered: false, jar: [] };
}

async function wantedCustom(
  project: FurnaceProject,
  config: FurnaceConfig,
  name: string,
  entry: CustomComponent
): Promise<Wanted> {
  const dir = componentDir(project, 'custom', name);
  const names = await sourceFiles(dir);
  if (names === undefined) throw missingComponent('custom', name);
  const files = new Map<string, Buffer>();
  const jar: JarFile[] = [];
  const deployed = names.filter((candidate) => customDeploys(name, entry, candidate));
  for (const file of deployed.filter((candidate) => !candidate.endsWith('.ftl'))) {
    const source = await readBytes(join(dir, file));
    files.set(
      posix.join(entry.targetPath, file),
      await deployedContent(file, source, fragmentsDir(project))
    );
    jar.push(elementJarEntry(jarSource(entry.targetPath), file));
  }
  for (const file of deployed.filter((candidate) => candidate.endsWith('.ftl'))) {
    files.set(posix.join(ftlDir(config), file), await readBytes(join(dir, file)));
  }
  // Without its module the entry would name a script that does not exist.
  const registered = entry.register && names.includes(`${name}.mjs`);
  return { name, kind: 'custom', files, registered, jar };
}

async function wantedComponents(project: FurnaceProject, config: FurnaceConfig): Promise<Wanted[]> {
  const wanted: Wanted[] = [];
  for (const [name, entry] of Object.entries(config.overrides)) {
    wanted.push(await wantedOverride(project, config, name, entry));
  }
  for (const [name, entry] of Object.entries(config.custom)) {
    wanted.push(await wantedCustom(project, config, name, entry));
  }
  // By folded path: names that differ only in case are one file on a disk that ignores case.
  const owners = new Map<string, string>();
  for (const { name, files } of wanted) {
    for (const path of files.keys()) {
      const other = owners.get(foldCase(path));
      if (other !== undefined) {
        throw furnaceError(
          'furnace-component-overlap',
          `Components "${other}" and "${name}" both deploy ${path}, so every deployment would replace the file of one with that of the other.`,
          { hint: 'Take the file out of one of them, or correct its directory in furnace.json.' }
        );
      }
      owners.set(foldCase(path), name);
    }
  }
  return wanted;
}

/**
 * The engine files every configured component deploys, read from the
 * project's component sources without an engine.
 *
 * @param project - The project
 * @param config - Its component configuration
 * @returns Per component, the content by engine path and the jar.mn lines it needs
 * @throws `furnace-component-missing`, `furnace-component-empty` or `furnace-component-overlap` (exit code 9)
 */
export async function componentFiles(
  project: FurnaceProject,
  config: FurnaceConfig
): Promise<{ name: string; files: Map<string, Buffer>; jar: JarFile[] }[]> {
  return (await wantedComponents(project, config)).map(({ name, files, jar }) => ({
    name,
    files,
    jar,
  }));
}

async function readRecord(workspace: Pick<DeployedEngine, 'stateDir'>): Promise<DeploymentRecord> {
  const path = join(workspace.stateDir, RECORD_FILE);
  const record = await readJsonIfExists(path, DeploymentRecord, {
    code: 'furnace-deployment-invalid',
    exitCode: ExitCode.CONFIG_ERROR,
    hint: `Delete ${path} and run "fireforge furnace apply"; files of components removed since the last deployment then stay in the engine.`,
  });
  // It can name a file of a `<dir>/` as `<dir>//<file>`, which would be taken away with `<dir>/<file>`.
  for (const component of Object.values(record?.components ?? {})) {
    component.files = Object.fromEntries(
      Object.entries(component.files).map(([file, digest]) => [posix.normalize(file), digest])
    );
  }
  return record ?? { version: 1, components: {} };
}

/**
 * Whether a deployment record exists in the workspace: something was deployed
 * there that a project without components would have to take away.
 *
 * @param workspace - The engine's workspace
 */
export async function hasDeployment(workspace: Pick<DeployedEngine, 'stateDir'>): Promise<boolean> {
  return Object.keys((await readRecord(workspace)).components).length > 0;
}

/** Compares one component's files with the engine, filling the plan. */
async function planFiles(
  workspace: FurnaceWorkspace,
  wanted: Wanted,
  previous: DeployedComponent | undefined,
  plan: Plan
): Promise<{ reasons: string[]; hashes: Record<string, string> }> {
  const reasons: string[] = [];
  const hashes: Record<string, string> = {};
  for (const [path, content] of wanted.files) {
    const digest = hash(content);
    hashes[path] = digest;
    const engine = await readBytesIfExists(await resolveContained(workspace.engineDir, path));
    if (engine !== undefined && hash(engine) === digest) continue;
    plan.writes.set(path, content);
    const recorded = previous?.kind === wanted.kind ? previous.files[path] : undefined;
    reasons.push(
      recorded === undefined
        ? `${path} is not deployed`
        : recorded !== digest
          ? `${path} changed in the project`
          : `${path} ${engine === undefined ? 'is missing from' : 'was changed in'} the engine`
    );
  }
  return { reasons, hashes };
}

/**
 * What to put at each path taken away: the bytes that lie under the
 * components, or null to delete it. A path that holds them already is left
 * alone, so moving a component's file into the checkout touches nothing.
 */
async function planRemovals(
  workspace: FurnaceWorkspace,
  gone: readonly string[],
  beneath: ReadonlyMap<string, Buffer>
): Promise<Map<string, Buffer | null>> {
  const removals = new Map<string, Buffer | null>();
  for (const path of gone) {
    const engine = await readBytesIfExists(await resolveContained(workspace.engineDir, path));
    const bytes = beneath.get(path);
    if (bytes === undefined ? engine !== undefined : engine?.equals(bytes) !== true) {
      removals.set(path, bytes ?? null);
    }
  }
  return removals;
}

async function assertOverrideTargets(
  workspace: FurnaceWorkspace,
  config: FurnaceConfig
): Promise<void> {
  for (const [name, entry] of Object.entries(config.overrides)) {
    const target = await resolveContained(workspace.engineDir, entry.basePath);
    if ((await pathInfo(target))?.kind !== 'directory') {
      throw furnaceError(
        'furnace-override-target-missing',
        `Override "${name}" replaces files in ${entry.basePath}, which the engine does not have.`,
        { hint: 'Correct its basePath in furnace.json, or remove the override.' }
      );
    }
  }
}

/**
 * Plans one registration file. `register` makes its text from the one the
 * components are registered in: the checkout's, so a deployment gives the
 * same file whatever an earlier one left, or the engine's own where that is
 * the project's copy.
 *
 * @returns The engine's text and the new one, when they differ
 */
async function planRegistration(
  workspace: FurnaceWorkspace,
  plan: Plan,
  file: { path: string; beneath: ReadonlyMap<string, Buffer>; holds: boolean },
  register: (text: string) => string
): Promise<{ engine: string; next: string } | undefined> {
  const { path } = file;
  const engine = await readTextIfExists(join(workspace.engineDir, path));
  const text = workspace.checkout === undefined ? engine : file.beneath.get(path)?.toString('utf8');
  if (text === undefined) {
    throw furnaceError('furnace-engine-incomplete', `The engine has no ${path}.`, {
      hint: 'Components register in it; restore the engine from upstream.',
    });
  }
  const next = register(text);
  if (file.holds) (plan.record.registration ??= {})[path] = hash(next);
  if (next === engine) return undefined;
  plan.registration.set(path, next);
  return { engine: engine ?? '', next };
}

/**
 * The lines the checkout's own jar.mn holds in a component's directory for a
 * file that neither a component, the checkout nor upstream has: the file left
 * the component, and a build would stop at its line.
 */
async function emptyLines(
  workspace: FurnaceWorkspace,
  under: readonly JarFile[],
  wanted: readonly JarFile[]
): Promise<JarFile[]> {
  const directories = new Set(wanted.map((line) => posix.dirname(line.source)));
  const deployed = new Set(wanted.map((line) => line.source));
  const others = under.filter(
    ({ source }) => directories.has(posix.dirname(source)) && !deployed.has(source)
  );
  if (others.length === 0 || workspace.checkout === undefined) return [];
  const pathOf = ({ source }: JarFile): string => posix.join(posix.dirname(WIDGETS_JAR), source);
  const held = await workspace.checkout(others.map(pathOf));
  return others.filter((line) => !held.has(pathOf(line)));
}

/** Plans the jar.mn lines, attributing missing ones to their components. */
async function planJarFile(
  workspace: FurnaceWorkspace,
  plan: Plan,
  beneath: ReadonlyMap<string, Buffer>,
  components: { wanted: readonly Wanted[]; recorded: readonly DeployedComponent[] },
  reasons: ReadonlyMap<string, string[]>
): Promise<void> {
  const lines = components.wanted.flatMap((component) => component.jar);
  const recorded = components.recorded
    .filter((component) => component.kind === 'custom')
    .flatMap((component) => Object.keys(component.files))
    .filter((path) => !path.endsWith('.ftl'))
    .map((path) => elementJarEntry(jarSource(posix.dirname(path)), posix.basename(path)));
  if (lines.length === 0 && recorded.length === 0) return;
  const under = beneath.get(WIDGETS_JAR)?.toString('utf8') ?? '';
  const gone = [
    // A line that lies under the components is not a deployment's to take away.
    ...missingJarFiles(under, recorded),
    ...(await emptyLines(workspace, jarFiles(under), lines)),
  ];
  const changed = await planRegistration(
    workspace,
    plan,
    { path: WIDGETS_JAR, beneath, holds: lines.length > 0 },
    (text) => planJar(text, lines, gone)
  );
  if (changed === undefined) return;
  for (const component of components.wanted) {
    const missing = missingJarFiles(changed.engine, component.jar);
    if (missing.length > 0) {
      reasons
        .get(component.name)
        ?.push(`${WIDGETS_JAR} lacks ${missing.map((file) => file.target).join(', ')}`);
    }
  }
}

const moduleTags = (text: string): Set<string> =>
  new Set(
    elementEntries(text)
      .filter((entry) => entry.module)
      .map((entry) => entry.tag)
  );

/** Plans the customElements.js entries: recorded tags no longer wanted go, wanted tags are listed. */
async function planElements(
  workspace: FurnaceWorkspace,
  plan: Plan,
  beneath: ReadonlyMap<string, Buffer>,
  tags: { wanted: readonly string[]; recorded: readonly string[]; marker: string },
  reasons: ReadonlyMap<string, string[]>
): Promise<void> {
  if (tags.wanted.length === 0 && tags.recorded.length === 0) return;
  const under = beneath.get(CUSTOM_ELEMENTS_JS)?.toString('utf8');
  const gone = tags.recorded.filter((tag) => !tags.wanted.includes(tag));
  const changed = await planRegistration(
    workspace,
    plan,
    { path: CUSTOM_ELEMENTS_JS, beneath, holds: tags.wanted.length > 0 },
    (text) => {
      const kept = gone.reduce((next, tag) => unregisterElement(next, tag, under), text);
      const listed = moduleTags(kept);
      return tags.wanted
        .filter((tag) => !listed.has(tag))
        .reduce((next, tag) => registerElement(next, tag, tags.marker), kept);
    }
  );
  if (changed === undefined) return;
  const [before, after] = [moduleTags(changed.engine), moduleTags(changed.next)];
  // A component that is no longer configured has no reasons here; it is reported as removed.
  for (const tag of [...tags.wanted, ...gone]) {
    if (after.has(tag) === before.has(tag)) continue;
    const verb = after.has(tag) ? 'does not list' : 'still lists';
    reasons.get(tag)?.push(`${CUSTOM_ELEMENTS_JS} ${verb} it as a module element`);
  }
}

async function makePlan(
  project: FurnaceProject,
  workspace: FurnaceWorkspace,
  config: FurnaceConfig
): Promise<Plan> {
  const previous = await readRecord(workspace);
  const wanted = await wantedComponents(project, config);
  await assertOverrideTargets(workspace, config);
  const plan: Plan = {
    writes: new Map(),
    removals: new Map(),
    registration: new Map(),
    record: { version: 1, components: {} },
    recordChanged: false,
    components: [],
  };
  const reasons = new Map<string, string[]>();
  for (const component of wanted) {
    const before = previous.components[component.name];
    const files = await planFiles(workspace, component, before, plan);
    const dropped = Object.keys(before?.files ?? {}).filter(
      (path) => before?.kind !== component.kind || !component.files.has(path)
    );
    files.reasons.push(...dropped.map((path) => `${path} is no longer part of it`));
    reasons.set(component.name, files.reasons);
    plan.record.components[component.name] = {
      kind: component.kind,
      files: files.hashes,
      registered: component.registered,
    };
  }
  const configured = new Set(wanted.map((component) => component.name));
  const recorded = Object.entries(previous.components);
  const removed = recorded.filter(([name]) => !configured.has(name));
  // A path any component still wants is left alone, whichever component it moves from or to.
  const desired = new Set(wanted.flatMap((component) => [...component.files.keys()]));
  const deployed = new Set(recorded.flatMap(([, before]) => Object.keys(before.files)));
  const gone = [...deployed].filter((path) => !desired.has(path));
  const paths = [...gone, WIDGETS_JAR, CUSTOM_ELEMENTS_JS];
  const beneath = await (workspace.checkout?.(paths) ?? upstreamFiles(workspace, paths));
  plan.removals = await planRemovals(workspace, gone, beneath);
  // A file renamed only in case may be one file under both names, which leaves with the former.
  const leaving = new Set([...plan.removals.keys()].map(foldCase));
  for (const [path, content] of wanted.flatMap((component) => [...component.files])) {
    if (leaving.has(foldCase(path))) plan.writes.set(path, content);
  }
  await planJarFile(
    workspace,
    plan,
    beneath,
    { wanted, recorded: Object.values(previous.components) },
    reasons
  );
  await planElements(
    workspace,
    plan,
    beneath,
    {
      wanted: wanted.filter((component) => component.registered).map((component) => component.name),
      recorded: recorded.filter(([, before]) => before.registered).map(([name]) => name),
      marker: markerComment(project.config),
    },
    reasons
  );

  plan.components = [
    ...wanted.map((component): ComponentDeployment => {
      const why = reasons.get(component.name) ?? [];
      return {
        name: component.name,
        kind: component.kind,
        status: why.length === 0 ? 'current' : 'outdated',
        reasons: why,
      };
    }),
    ...removed.map(([name, before]): ComponentDeployment => ({
      name,
      kind: before.kind,
      status: 'removed',
      reasons: ['it is no longer in furnace.json'],
    })),
  ];
  plan.recordChanged = JSON.stringify(plan.record) !== JSON.stringify(previous);
  return plan;
}

function engineChanges(plan: Plan): boolean {
  return plan.writes.size > 0 || plan.removals.size > 0 || plan.registration.size > 0;
}

function summarize(plan: Plan): DeploymentResult {
  return {
    changed: engineChanges(plan),
    components: plan.components,
    written: [
      ...plan.writes.keys(),
      ...[...plan.removals].filter(([, bytes]) => bytes !== null).map(([path]) => path),
      ...plan.registration.keys(),
    ].sort(),
    removed: [...plan.removals.keys()].sort(),
  };
}

/** How {@link applyComponents} runs. */
export interface ApplyOptions {
  /** Plan and report without writing. */
  dryRun?: boolean;
  /** How long to wait for another deployment into the same workspace, in milliseconds. */
  waitMs?: number | undefined;
}

/**
 * Deploys the project's components into a workspace's engine: writes every
 * component file whose engine copy differs, removes what components no
 * longer have, and brings jar.mn and customElements.js in line, all in one
 * transaction with the deployment record. Unchanged components cost a read
 * and a hash; with nothing to change nothing is written.
 *
 * @param project - The project whose `furnace.json` and `components/` are deployed
 * @param workspace - The engine to deploy into
 * @param options - See {@link ApplyOptions}
 * @throws `furnace-component-missing`, `furnace-override-target-missing`,
 *   `furnace-fragment-missing`, `furnace-engine-incomplete`, `manifest-edit`
 *   (a jar.mn conflict) or `furnace-custom-elements-unreadable`; the engine is then unchanged
 */
export async function applyComponents(
  project: FurnaceProject,
  workspace: FurnaceWorkspace,
  options: ApplyOptions = {}
): Promise<DeploymentResult> {
  const journal = join(workspace.stateDir, JOURNAL_FILE);
  const lockOptions = {
    label: 'furnace deployment',
    ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
  };
  return withLock(join(workspace.stateDir, LOCK_DIR), lockOptions, async () => {
    if (options.dryRun !== true) await recoverJournal(journal);
    const plan = await makePlan(project, workspace, await loadFurnaceConfig(project));
    const result = summarize(plan);
    if (options.dryRun === true || (!result.changed && !plan.recordChanged)) return result;
    await transaction(journal, 'the component deployment', async (tx) => {
      const at = (path: string): Promise<string> => resolveContained(workspace.engineDir, path);
      const files: FileWrite[] = [];
      for (const [path, content] of plan.writes) files.push({ path: await at(path), content });
      for (const [path, bytes] of plan.removals) {
        if (bytes === null) await tx.remove(await at(path));
        else files.push({ path: await at(path), content: bytes });
      }
      for (const [path, text] of plan.registration) {
        files.push({ path: join(workspace.engineDir, path), content: text });
      }
      files.push({
        path: join(workspace.stateDir, RECORD_FILE),
        content: stringifyJson(plan.record),
      });
      await tx.writeFiles(files);
    });
    return result;
  });
}

/**
 * Undoes the deployment a command that died left unfinished in a workspace,
 * putting the engine and the deployment record back as they were before it.
 * The caller holds the workspace.
 *
 * @param workspace - The engine's workspace
 * @returns Whether there was one to undo
 * @throws `journal-busy` when its writer is still running, `journal-conflict`
 *   when a file it wrote was edited since
 */
export function undoInterruptedDeployment(workspace: DeployedEngine): Promise<boolean> {
  return recoverJournal(join(workspace.stateDir, JOURNAL_FILE));
}

/**
 * Whether an error of a deployment says that the components as the project
 * has them cannot be deployed, rather than that the workspace or the host
 * stood in the way. The engine is then as it was, and `furnace validate`
 * reports the cause.
 *
 * @param error - What {@link applyComponents} or {@link deploymentStatus} threw
 */
export function isUndeployable(error: unknown): error is FireForgeError {
  return (
    error instanceof FireForgeError &&
    (error.exitCode === ExitCode.FURNACE_ERROR || error.code === 'manifest-edit')
  );
}

/** Whether a workspace's deployed components match the project. */
export type DeploymentStatus = {
  /** True when deploying would change nothing in the engine. */
  current: boolean;
  components: ComponentDeployment[];
};

/**
 * Compares the deployed components with the project without changing
 * anything: the question a build asks before deciding to apply first.
 *
 * @param project - The project
 * @param workspace - The engine to compare
 */
export async function deploymentStatus(
  project: FurnaceProject,
  workspace: FurnaceWorkspace
): Promise<DeploymentStatus> {
  const plan = await makePlan(project, workspace, await loadFurnaceConfig(project));
  return { current: !engineChanges(plan), components: plan.components };
}

/**
 * The upstream bytes of engine paths at the engine's `HEAD`.
 *
 * @param workspace - The engine
 * @param paths - Engine paths
 * @returns Content by path; a path upstream does not have is absent
 */
export async function upstreamFiles(
  workspace: DeployedEngine,
  paths: readonly string[]
): Promise<Map<string, Buffer>> {
  const blobs = await readBlobs(
    workspace.engineDir,
    paths.map((path) => `HEAD:${path}`)
  );
  return new Map(
    paths.flatMap((path) => {
      const blob = blobs.get(`HEAD:${path}`);
      return blob === undefined ? [] : [[path, blob] as const];
    })
  );
}

/**
 * What the last deployment into an engine left at each path it wrote, the two
 * registration files included. An engine file that holds these bytes holds
 * the deployment's work and nobody's edit.
 *
 * @param workspace - The engine's workspace
 * @returns The SHA-256 of the bytes by engine path
 * @throws `furnace-deployment-invalid` for a record that cannot be read
 */
export async function deployedDigests(workspace: DeployedEngine): Promise<Map<string, string>> {
  const { components, registration = {} } = await readRecord(workspace);
  return new Map([
    ...Object.values(components).flatMap((component) => Object.entries(component.files)),
    ...Object.entries(registration),
  ]);
}

/**
 * Which of the engine paths a component deployment does not account for: the
 * engine does not hold what {@link deployedDigests} says a deployment left
 * there. A record that cannot be read accounts for nothing.
 *
 * @param workspace - The engine and the directory holding the record
 * @param paths - Engine paths
 * @returns The paths the deployment does not account for
 */
export async function unaccountedByDeployment(
  workspace: DeployedEngine,
  paths: readonly string[]
): Promise<string[]> {
  const digests = await deployedDigests(workspace).catch(() => new Map<string, string>());
  const unaccounted: string[] = [];
  for (const path of paths) {
    const digest = digests.get(path);
    const bytes =
      digest === undefined
        ? undefined
        : await readBytesIfExists(await resolveContained(workspace.engineDir, path));
    if (bytes === undefined || hash(bytes) !== digest) unaccounted.push(path);
  }
  return unaccounted;
}
