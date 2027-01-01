// SPDX-License-Identifier: EUPL-1.2
/**
 * Which extra steps of a check stand on an earlier green run. docs/quality.md has the rules.
 *
 * A step that declares `paths` has a key: the hash of everything FireForge knows the step to depend
 * on. Its last green and its last red under a key lie in `~/.fireforge/steps/<repository>/<key>/`,
 * which all worktrees of the repository share. Whatever cannot be read for certain gives no key,
 * and a step without a key runs.
 */
import { delimiter, dirname, join, relative, resolve } from 'node:path';

import { buildTag } from '../cli/version.js';
import type { CheckExtraStep } from '../config/schema/sections.js';
import { listFiles } from '../git/status.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { exists, isInside, pathInfo, readLink, realPath, remove, writeFile } from '../kernel/fs.js';
import { matchesAnyGlob, matchesGlob } from '../kernel/glob.js';
import { hash, hashFile } from '../kernel/hash.js';
import { readJsonIfExists, writeJson } from '../kernel/json.js';
import { verbose, warn } from '../kernel/log.js';
import { HOUR_MS, pruneDirectories } from '../kernel/retention.js';
import { s } from '../kernel/schema.js';
import { mapLimit } from '../kernel/time.js';
import { type Project, repositoryKey } from '../project/project.js';

/** Records kept for a repository whatever their age, and the age from which a further one goes. */
const KEPT_RECORDS = 200;
const KEPT_MS = 14 * 24 * HOUR_MS;
/** Files read at once for a key. */
const READS = 16;
/** A pattern without a slash matches a file name at any depth. */
const ANY_DEPTH = { basename: true };

/** What npm, yarn, pnpm and bun install by, the scripts npm runs, and what npm did install. */
const PACKAGE_FILES = [
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'node_modules/.package-lock.json',
];

/** The files of the project that git does not ignore, project-relative; undefined outside git. */
async function projectFiles(project: Project): Promise<string[] | undefined> {
  if (project.checkout.worktree === undefined) return undefined;
  return listFiles(project.root, { which: 'present' });
}

/**
 * Refuses `paths` of which a glob matches no file: a mistyped one would let its step stand whatever
 * changes.
 *
 * @param project - The project
 * @param names - The steps about to run
 * @throws `config-invalid` (exit code 2) naming the key
 */
export async function requireLivePaths(project: Project, names: readonly string[]): Promise<void> {
  const steps = project.config.check.extraSteps ?? [];
  if (!steps.some((step) => step.paths !== undefined && names.includes(step.name))) return;
  const files = await projectFiles(project);
  if (files === undefined) return;
  for (const [index, step] of steps.entries()) {
    if (!names.includes(step.name)) continue;
    for (const [at, glob] of (step.paths ?? []).entries()) {
      let live = false;
      for (const file of files) {
        if (!matchesGlob(file, glob, ANY_DEPTH)) continue;
        // Git also lists a tracked file that is deleted.
        live = await exists(join(project.root, file));
        if (live) break;
      }
      if (live) continue;
      throw new FireForgeError(
        'config-invalid',
        `fireforge.json: check.extraSteps[${index}].paths[${at}]: "${glob}" matches no file`,
        {
          exitCode: ExitCode.CONFIG_ERROR,
          hint: `Name the files step "${step.name}" reads, relative to the project, or remove the glob. Files git ignores do not count.`,
        }
      );
    }
  }
}

/** What a path holds: content and executable bit of a file, target of a link and the file behind it. */
async function contentOf(path: string): Promise<string> {
  const info = await pathInfo(path);
  if (info === undefined) return 'absent';
  if (info.kind === 'file') {
    return `${(info.mode & 0o111) === 0 ? 'file' : 'executable'} ${await hashFile(path)}`;
  }
  if (info.kind !== 'symlink') throw new Error(`${path} is no file`);
  const target = await readLink(path);
  const behind = await realPath(path).catch(() => undefined);
  const kind = behind === undefined ? undefined : (await pathInfo(behind))?.kind;
  if (kind === 'directory') throw new Error(`${path} is a link to a directory`);
  return `link ${target} ${behind !== undefined && kind === 'file' ? await contentOf(behind) : ''}`;
}

/** Which file outside the project this is: a file written in its place, or changed, is another one. */
async function identityOf(path: string): Promise<string> {
  const real = await realPath(path);
  const info = await pathInfo(real);
  if (info?.kind !== 'file') throw new Error(`${path} is no file`);
  return `${real} ${info.size} ${info.mtimeMs} ${info.ctimeMs}`;
}

/** The file a program named without a directory is on this PATH. */
async function onPath(program: string): Promise<string> {
  for (const directory of (process.env['PATH'] ?? '').split(delimiter)) {
    const path = join(directory, program);
    const real = directory === '' ? undefined : await realPath(path).catch(() => undefined);
    if (real !== undefined && (await pathInfo(real))?.kind === 'file') return real;
  }
  throw new Error(`"${program}" is not on PATH`);
}

/**
 * What the words of the command name: the program, and each file or directory a word is, also
 * behind the `=` of an option. Files of the project count by content, any other as the file it is.
 */
async function namedByCommand(
  project: Project,
  command: readonly string[],
  files: readonly string[]
): Promise<{ inside: string[]; outside: string[] }> {
  const [program = '', ...args] = command;
  const root = await realPath(project.root);
  const inside: string[] = [];
  const outside: string[] = [];
  const words = [
    // It can be one the project installed, which then counts by content like any file of the project.
    program.includes('/') ? program : await onPath(program),
    ...args.flatMap((word) => [word, word.slice(word.indexOf('=') + 1)]),
  ];
  for (const word of new Set(words)) {
    // Longer than a path can be: an inline script, for example.
    if (word === '' || word.split('/').some((part) => Buffer.byteLength(part) > 255)) continue;
    const named = resolve(project.root, word);
    if (!(await exists(named))) continue;
    const real = await realPath(named);
    const directory = (await pathInfo(real))?.kind === 'directory';
    const within = [project.root, root].find((base) => isInside(base, named));
    if (within === undefined) {
      if (directory) throw new Error(`its command names ${word}, a directory outside the project`);
      outside.push(await identityOf(named));
    } else if (directory) {
      const below = relative(within, named);
      // Git lists the files behind a link under their own paths, or not at all.
      if (relative(root, real) !== below) {
        throw new Error(`its command names ${word}, a directory behind a link`);
      }
      inside.push(...files.filter((file) => below === '' || file.startsWith(`${below}/`)));
    } else {
      inside.push(relative(within, named));
    }
  }
  return { inside, outside };
}

/** What a check gives a step to work with. */
interface StepInputs {
  /** The owned engine paths FireForge lists for the step. */
  owned: readonly string[];
  /** The tree of the engine, with the components deployed, for a step that declares `engine`. */
  engine?: string | undefined;
}

/**
 * The key of a step that declares `paths`, for the files as they are at this moment.
 *
 * @param project - The project
 * @param step - The step
 * @param inputs - Gives what the check hands the step
 * @returns The key, or undefined when the step has none and has to run
 */
export async function stepKey(
  project: Project,
  step: CheckExtraStep,
  inputs: () => Promise<StepInputs>
): Promise<string | undefined> {
  const { paths } = step;
  if (paths === undefined) return undefined;
  try {
    const files = await projectFiles(project);
    if (files === undefined) throw new Error('the project is not in git');
    const named = await namedByCommand(project, step.command, files);
    const { lintReport } = project.config.check;
    const worktree = project.checkout.worktree ?? project.root;
    // npm workspaces keep one lock file at the top of the repository.
    const packageRoots = new Set(['', relative(project.root, worktree)]);
    const counted = new Set([
      ...files.filter((file) => matchesAnyGlob(file, paths, ANY_DEPTH)),
      ...named.inside,
      ...[...packageRoots].flatMap((at) => PACKAGE_FILES.map((file) => join(at, file))),
      ...(lintReport === undefined ? [] : [lintReport]),
    ]);
    const { owned, engine } = await inputs();
    return hash(
      JSON.stringify({
        fireforge: await buildTag(),
        node: process.version,
        platform: `${process.platform} ${process.arch}`,
        step,
        // A repository can hold several projects.
        project: relative(await realPath(worktree), await realPath(project.root)),
        outside: named.outside,
        files: await mapLimit([...counted].sort(), READS, async (file) => [
          file,
          await contentOf(join(project.root, file)),
        ]),
        owned,
        ...(engine === undefined ? {} : { engine, setup: project.config.workspace.setup ?? [] }),
      })
    );
  } catch (error: unknown) {
    verbose(`Step "${step.name}" cannot stand on an earlier run: ${toError(error).message}`);
    return undefined;
  }
}

const Green = s.object({ startedAt: s.int({ min: 0 }), at: s.string({ min: 1 }) });

const recordsOf = (project: Project): string =>
  join(project.host.root, 'steps', repositoryKey(project));

const filesOf = (project: Project, key: string): { green: string; red: string } => ({
  green: join(recordsOf(project), key, 'green.json'),
  red: join(recordsOf(project), key, 'red'),
});

/**
 * The time of the green run that stands for a key: the last one, unless a red run ended after it
 * began. A record that cannot be read stands for nothing.
 */
export async function standingGreen(project: Project, key: string): Promise<string | undefined> {
  const { green, red } = filesOf(project, key);
  try {
    const found = await readJsonIfExists(green, Green);
    const redAt = (await pathInfo(red))?.mtimeMs;
    return found !== undefined && (redAt === undefined || redAt < found.startedAt)
      ? found.at
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Keeps a green run for later checks. One that cannot be kept costs them the run. `startedAt` is
 * the time before its key was taken, in epoch milliseconds.
 */
export async function keepGreen(project: Project, key: string, startedAt: number): Promise<void> {
  const { green } = filesOf(project, key);
  try {
    await writeJson(green, { startedAt, at: new Date().toISOString() });
    await pruneDirectories(recordsOf(project), KEPT_RECORDS, KEPT_MS);
  } catch (error: unknown) {
    verbose(`The green run of a check step was not kept: ${toError(error).message}`);
  }
}

/** Ends the green run of a key. The time of the red stays, for a green of a step still at work. */
export async function endGreen(project: Project, key: string): Promise<void> {
  const { green, red } = filesOf(project, key);
  const [removed, written] = await Promise.allSettled([remove(green), writeFile(red, '')]);
  if (removed.status === 'rejected' && written.status === 'rejected') {
    warn(
      `The red run of a check step could not be recorded in ${dirname(red)}, so a later check may ` +
        `stand on an earlier green one: ${toError(removed.reason).message}. Remove that directory.`
    );
  }
}
