// SPDX-License-Identifier: EUPL-1.2
/**
 * `doctor`: a table of small checks over the project and the host, each
 * answering ok, warn or fail with what to do about it, and one row per tool
 * the project declares in `externalToolchains`. Nothing here repairs
 * anything except, on request, undoing transactions a dead process left
 * unfinished.
 */
import { join, resolve } from 'node:path';

import { readCallMs } from '../check/hostSpeed.js';
import type { FireForgeConfig } from '../config/schema/index.js';
import { readHostConfig, readHostLocks } from '../engine/hostLocks.js';
import { pinKey } from '../engine/pin.js';
import { listWorkspaces, workspaceLockPath } from '../engine/pool.js';
import { machPython } from '../engine/python.js';
import { engineLockPath } from '../engine/workspace.js';
import { loadFurnaceConfig } from '../furnace/config.js';
import { typingDrift } from '../furnace/typing.js';
import { findScanner } from '../git/scan.js';
import { diskReader, GIB, gib } from '../kernel/disk.js';
import { FireForgeError, toError } from '../kernel/errors.js';
import { exists, listDir } from '../kernel/fs.js';
import { inspectJournal, recoverJournal } from '../kernel/journal.js';
import { type HeldLock, type LockStatus, readLockStatus, tryAcquireLock } from '../kernel/lock.js';
import { findExecutable, run } from '../kernel/process/spawn.js';
import { diagnose, type Diagnosis } from '../mode/diagnose.js';
import { trackedFiles } from '../mode/tracked.js';
import {
  type Environment,
  type HostPaths,
  hostPaths,
  JOURNALS,
  loadProject,
  LOCKS,
  type Project,
} from '../project/project.js';

/** One row of the report. */
export type DoctorCheck = Diagnosis;

/** What `doctor` found. */
export interface DoctorReport {
  checks: DoctorCheck[];
  /** False when any check failed; warnings do not count. */
  healthy: boolean;
}

/** How {@link runDoctor} runs. */
export interface DoctorOptions {
  /** Undo the transactions interrupted runs left unfinished. */
  recover?: boolean;
}

type Answer = Pick<Diagnosis, 'status' | 'detail' | 'fix'>;

interface Context {
  host: HostPaths;
  /** Undefined when the configuration does not load. */
  project: Project | undefined;
  recover: boolean;
}

interface Check {
  id: string;
  title: string;
  /** Returns undefined when the check does not apply. */
  run: (context: Context) => Promise<Answer | undefined>;
}

/** A full build writes about 20 GiB; below this a build is likely to run out. */
const LOW_DISK_BYTES = 25 * GIB;

const failed = (error: unknown): Answer => ({
  status: 'fail',
  detail: toError(error).message,
  ...(error instanceof FireForgeError && error.hint !== undefined ? { fix: error.hint } : {}),
});

/** The engine whose `mach` the project runs, once there is one. */
async function machEngine({ host, project }: Context): Promise<string | undefined> {
  if (project === undefined) return undefined;
  const pin = pinKey(project.config.firefox);
  const engines =
    project.mode === 'patches'
      ? [project.paths.engine]
      : (await listWorkspaces(host))
          .filter((workspace) => workspace.pin === pin)
          .map((workspace) => workspace.engineDir);
  for (const engine of engines) if (await exists(join(engine, 'mach'))) return engine;
  return undefined;
}

/** The Python the project's `mach` accepts, or any `python3` while there is no engine to ask. */
async function python(context: Context): Promise<Answer> {
  const engine = await machEngine(context);
  const found = await findExecutable(engine === undefined ? 'python3' : await machPython(engine));
  return found === undefined
    ? {
        status: 'fail',
        detail: 'python3 is not on PATH, and mach needs it',
        fix: 'Install Python 3, then run "fireforge bootstrap".',
      }
    : { status: 'ok', detail: found };
}

/** A journal on disk and the locks whose holders own what it changes. */
interface JournalFile {
  path: string;
  /** Empty when nothing known serialises the resource, so doctor cannot undo it safely. */
  locks: readonly string[];
}

/**
 * The locks a project's own journal is written under, matching the locks its
 * writer acquires (centralized in `JOURNALS` / `LOCKS`). Nothing writes a
 * furnace-edit journal, but one that is there names tracked files, whose
 * writers take the source lock or, in patch mode, the engine.
 */
function projectLocks(project: Project, name: string): readonly string[] {
  const { stateDir } = project.paths;
  if (name === JOURNALS.furnaceEdit) {
    return [project.mode === 'source' ? join(stateDir, LOCKS.sourceEdit) : engineLockPath(project)];
  }
  // A deployment writes into the engine, which others may be reading.
  if (name === JOURNALS.furnaceDeploy) {
    return [engineLockPath(project), join(stateDir, LOCKS.furnaceDeploy)];
  }
  if (name === JOURNALS.sourceEdit) return [join(stateDir, LOCKS.sourceEdit)];
  const engineWork: readonly string[] = [JOURNALS.engine, JOURNALS.sourceMaterialize];
  if (project.mode === 'patches' && (engineWork.includes(name) || name.startsWith('journals/'))) {
    return [engineLockPath(project)];
  }
  return [];
}

/** Where transactions keep their journals: the project state and every pool workspace. */
async function journalPaths({ host, project }: Context): Promise<JournalFile[]> {
  const homes: { directory: string; locksOf: (name: string) => readonly string[] }[] = [
    ...(project === undefined
      ? []
      : [
          {
            directory: project.paths.stateDir,
            locksOf: (name: string) => projectLocks(project, name),
          },
        ]),
    ...(await listWorkspaces(host)).map((workspace) => ({
      directory: workspace.dir,
      // Pool commands hold the workspace lease; furnace deployments also guard with furnace.lock.
      locksOf: (name: string) =>
        name === JOURNALS.furnaceDeploy
          ? [workspaceLockPath(host, workspace.name), join(workspace.dir, LOCKS.furnaceDeploy)]
          : [workspaceLockPath(host, workspace.name)],
    })),
  ];
  const found: JournalFile[] = [];
  for (const { directory, locksOf } of homes) {
    for (const entry of await listDir(directory)) {
      if (entry.kind === 'file' && entry.name.endsWith('.journal')) {
        found.push({ path: join(directory, entry.name), locks: locksOf(entry.name) });
      }
    }
    for (const entry of await listDir(join(directory, 'journals'))) {
      if (entry.kind === 'file') {
        found.push({
          path: join(directory, 'journals', entry.name),
          locks: locksOf(`journals/${entry.name}`),
        });
      }
    }
  }
  return found;
}

/**
 * Undoes one interrupted journal while holding every lock that serialises what
 * it changes, and reads the journal again once the locks are held: a command
 * that held the lock first may have recovered it, or begun a new transaction.
 *
 * @returns Whether it was undone (false when another command already had), or why it was left alone
 */
async function recoverUnderLock(file: JournalFile): Promise<boolean | string> {
  if (file.locks.length === 0) {
    return 'no known lock serialises it, so it is left for the command that wrote it';
  }
  const acquired: HeldLock[] = [];
  try {
    for (const lockPath of file.locks) {
      const lock = await tryAcquireLock(lockPath, {
        label: 'journal recovery',
        info: { command: 'doctor' },
      });
      if (lock === undefined) {
        const { holders } = await readLockStatus(lockPath);
        const who = holders.map((holder) => `PID ${holder.pid}`).join(', ');
        return `${lockPath} is held${who === '' ? '' : ` by ${who}`}`;
      }
      acquired.push(lock);
    }
    const pending = await inspectJournal(file.path);
    if (pending === undefined) return false;
    if (pending.ownerAlive) return `PID ${pending.pid} is running it`;
    return await recoverJournal(file.path);
  } finally {
    for (const lock of acquired.reverse()) await lock.release();
  }
}

async function journals(context: Context): Promise<Answer> {
  const interrupted: string[] = [];
  let recovered = 0;
  for (const file of await journalPaths(context)) {
    const pending = await inspectJournal(file.path);
    if (pending === undefined || pending.ownerAlive) continue;
    const named = `${pending.label} (${pending.paths.length} path(s), ${file.path})`;
    if (!context.recover) {
      interrupted.push(named);
      continue;
    }
    const outcome = await recoverUnderLock(file);
    if (outcome === true) recovered += 1;
    else if (outcome !== false) interrupted.push(`${named}: ${outcome}`);
  }
  if (interrupted.length > 0) {
    return {
      status: 'fail',
      detail: `Interrupted and not undone: ${interrupted.join('; ')}`,
      fix: context.recover
        ? 'Finish or stop the commands holding the locks named, then run "fireforge doctor --recover" again. A journal no lock covers is undone by the next run of the command that wrote it.'
        : 'Run "fireforge doctor --recover" to restore the files those runs were changing.',
    };
  }
  return {
    status: 'ok',
    detail:
      recovered > 0 ? `Undid ${recovered} interrupted run(s)` : 'No interrupted run left anything',
  };
}

async function locks({ host, project }: Context): Promise<Answer> {
  const states = Object.entries<LockStatus>({ ...(await readHostLocks(host)) }).map(
    ([name, lock]): [string, LockStatus] => [join(host.locks, name), lock]
  );
  if (project !== undefined) {
    const path = engineLockPath(project);
    states.unshift([path, await readLockStatus(path)]);
  }
  const held: string[] = [];
  const unreadable: string[] = [];
  for (const [path, lock] of states) {
    if (lock.unidentified > 0) unreadable.push(path);
    for (const holder of lock.holders) {
      const command = holder.info['command'];
      held.push(
        `${path} by PID ${holder.pid}${command === undefined ? '' : ` (${command})`} since ${holder.requestedAt}`
      );
    }
  }
  if (unreadable.length > 0) {
    return {
      status: 'warn',
      detail: `Held by something that left no readable record: ${unreadable.join(', ')}`,
      fix: 'When no fireforge command is running, delete those directories.',
    };
  }
  const detail = held.length === 0 ? 'No engine or host lock held' : `Held: ${held.join('; ')}`;
  return { status: 'ok', detail: `${detail} ("fireforge workspace list" shows the leases)` };
}

async function disk({ host, project }: Context): Promise<Answer | undefined> {
  const where = (await exists(host.root)) ? host.root : project?.root;
  const free = where === undefined ? undefined : await diskReader.free(where);
  if (free === undefined) return undefined;
  const detail = `${gib(free)} GiB free at ${where ?? ''}`;
  return free >= LOW_DISK_BYTES
    ? { status: 'ok', detail }
    : {
        status: 'warn',
        detail: `${detail}; a full build writes about 20 GiB`,
        fix: 'Free space, or remove workspaces you no longer use with "fireforge workspace remove <name>".',
      };
}

async function speed({ host }: Context): Promise<Answer | undefined> {
  const { slowCallMs } = await readHostConfig(host);
  if (slowCallMs === 0) return undefined;
  const callMs = await readCallMs(host);
  if (callMs === undefined) return undefined;
  const detail = `A git call takes ${callMs} ms (limit ${slowCallMs} ms, usual about 10 ms)`;
  return callMs <= slowCallMs
    ? { status: 'ok', detail }
    : {
        status: 'warn',
        detail: `${detail}; "fireforge gate" starts no work on a host this slow`,
        fix: 'Restart the host or close what loads it. "slowCallMs" in host.json changes the limit; 0 turns the check off.',
      };
}

async function scanner({ host }: Context): Promise<Answer | undefined> {
  if (process.platform !== 'darwin' || !(await exists(host.root))) return undefined;
  const found = await findScanner();
  return 'program' in found
    ? { status: 'ok', detail: 'Compiled' }
    : {
        status: 'warn',
        detail: `Git looks for changes in its place, which is slower: ${found.reason}`,
        fix: 'It is compiled with the C compiler of the command line tools: "xcode-select --install".',
      };
}

async function typing({ project }: Context): Promise<Answer | undefined> {
  if (project === undefined || !(await exists(project.paths.furnace))) return undefined;
  const drift = await typingDrift(
    project,
    await loadFurnaceConfig(project),
    await trackedFiles(project)
  );
  return drift.length === 0
    ? { status: 'ok', detail: 'Generated typing files are current' }
    : {
        status: 'warn',
        detail: `Out of date: ${drift.map((file) => file.file).join(', ')}`,
        fix: 'Run "fireforge furnace types".',
      };
}

type DeclaredTool = NonNullable<FireForgeConfig['externalToolchains']>[number]['tools'][number];

/** How long `xcrun -find` may take before the tool counts as missing. */
const XCRUN_TIMEOUT_MS = 5000;

/** Where a declared tool is: its `path`, what `xcrun -find` prints, or its place on PATH. */
async function locateTool(project: Project, tool: DeclaredTool): Promise<string | undefined> {
  if (tool.path !== undefined) {
    const candidate = resolve(project.root, tool.path);
    return (await exists(candidate)) ? candidate : undefined;
  }
  if (tool.xcrun !== true) return findExecutable(tool.name);
  try {
    const found = await run('xcrun', ['-find', tool.name], { timeoutMs: XCRUN_TIMEOUT_MS });
    const line = found.stdout.split(/\r?\n/).find((entry) => entry.trim() !== '');
    return found.exitCode === 0 ? line?.trim() : undefined;
  } catch {
    // No xcrun on this host, or it did not answer: the tool has no path either way.
    return undefined;
  }
}

/** One row per tool of `externalToolchains`: found, or missing as a failure or a warning. */
async function toolchains(project: Project): Promise<DoctorCheck[]> {
  const rows: DoctorCheck[] = [];
  for (const toolchain of project.config.externalToolchains ?? []) {
    for (const tool of toolchain.tools) {
      const row = {
        id: `toolchain:${toolchain.name}/${tool.name}`,
        title: `Toolchain ${toolchain.name}: ${tool.name}`,
      };
      const found = await locateTool(project, tool);
      if (found !== undefined) {
        rows.push({ ...row, status: 'ok', detail: found });
        continue;
      }
      const where =
        tool.path !== undefined
          ? `at ${tool.path}`
          : tool.xcrun === true
            ? `by "xcrun -find ${tool.name}"`
            : 'on PATH';
      rows.push({
        ...row,
        status: tool.required ? 'fail' : 'warn',
        detail: `${tool.name}, which toolchain "${toolchain.name}" ${tool.required ? 'requires' : 'uses'}, was not found ${where}`,
        fix: `Install ${tool.name}, or correct the "${toolchain.name}" entry of externalToolchains in fireforge.json.`,
      });
    }
  }
  return rows;
}

const HOST_CHECKS: readonly Check[] = [
  { id: 'python', title: 'Python for mach', run: python },
  { id: 'journals', title: 'Interrupted runs', run: journals },
  { id: 'locks', title: 'Locks', run: locks },
  { id: 'disk', title: 'Disk space', run: disk },
  { id: 'speed', title: 'Host speed', run: speed },
  { id: 'scanner', title: 'Engine scanner', run: scanner },
  { id: 'typing', title: 'Component typing files', run: typing },
];

/**
 * Diagnoses the project containing `cwd` and the host.
 *
 * @param cwd - Where the command was run
 * @param env - The environment of the invocation
 * @param options - See {@link DoctorOptions}
 */
export async function runDoctor(
  cwd: string,
  env: Environment,
  options: DoctorOptions = {}
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  let project: Project | undefined;
  try {
    project = await loadProject(cwd, env);
    checks.push({
      id: 'config',
      title: 'Configuration',
      status: 'ok',
      detail: `${project.paths.config} (${project.mode} mode)`,
    });
  } catch (error: unknown) {
    checks.push({ id: 'config', title: 'Configuration', ...failed(error) });
  }
  if (project !== undefined) checks.push(...(await diagnose(project)));
  const context = { host: hostPaths(env), project, recover: options.recover === true };
  for (const check of HOST_CHECKS) {
    const answer = await check.run(context).catch(failed);
    if (answer !== undefined) checks.push({ id: check.id, title: check.title, ...answer });
  }
  if (project !== undefined) checks.push(...(await toolchains(project)));
  return { checks, healthy: checks.every((check) => check.status !== 'fail') };
}

/**
 * The report for a person: one line per check, with the fix under anything
 * that is not ok.
 *
 * @param report - The report
 */
export function renderDoctor(report: DoctorReport): string[] {
  const width = Math.max(...report.checks.map((check) => check.title.length));
  const lines: string[] = [];
  for (const check of report.checks) {
    lines.push(`${check.status.padEnd(4)}  ${check.title.padEnd(width)}  ${check.detail}`);
    if (check.fix !== undefined) lines.push(`      ${check.fix}`);
  }
  const count = (status: DoctorCheck['status']): number =>
    report.checks.filter((check) => check.status === status).length;
  lines.push(`${count('ok')} ok, ${count('warn')} warning(s), ${count('fail')} failed.`);
  return lines;
}
