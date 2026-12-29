// SPDX-License-Identifier: EUPL-1.2
/**
 * Packaging the browser. A plain package ships the development build as it
 * stands. A release is built for the purpose: with the project's release
 * overlay appended to the mozconfig, in an object directory of its own that
 * is emptied first, so nothing an earlier build left reaches it and the
 * development build stays untouched.
 */
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';

import { cliVersion } from '../cli/version.js';
import { dirtyPaths } from '../git/dirty.js';
import { resolveRevision } from '../git/repo.js';
import { errnoCode, ExitCode, FireForgeError } from '../kernel/errors.js';
import {
  cloneTree,
  ensureDir,
  exists,
  isInside,
  listDir,
  move,
  pathInfo,
  readLink,
  readTextIfExists,
  realPath,
  remove,
  tempPathFor,
  writeFile,
} from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { writeJson } from '../kernel/json.js';
import { info, step, warn } from '../kernel/log.js';
import { escapeRegExp } from '../kernel/text.js';
import type { Project } from '../project/project.js';
import { readHostConfig, withCompileLocks } from './hostLocks.js';
import { machFailure, runMach } from './mach.js';
import { renderMozconfig } from './mozconfig.js';
import { requireBuilt } from './objdir.js';
import type { Workspace } from './workspace.js';

/** The document beside a release's outputs that says what decided it. */
const RELEASE_RECORD = 'release.json';

/** How the browser is packaged. */
export interface PackageOptions {
  /** Build and package a release with the project's `build.release` recipe. */
  release?: boolean;
  /** Where a release's declared outputs go. Default `.fireforge/release-output` in the project. */
  outputDir?: string;
  /** Parallel jobs of the release build. Default `build.jobs`. */
  jobs?: number;
  /** How long to wait for the host's build slot, in milliseconds. */
  waitMs?: number;
}

/** What packaging produced. */
export interface PackageResult {
  /** The object directory that was packaged. */
  objDir: string;
  /**
   * Absolute paths of the results: a release's collected outputs, or the
   * files `mach package` wrote into the development build's `dist/`.
   */
  outputs: string[];
  /** A release's output directory, which also holds `release.json`. */
  outputDir?: string;
  /** The links among a release's outputs that were replaced by what they pointed at. */
  materialized?: MaterializedLink[];
}

/** A symbolic link of a release output that was replaced by a copy of its target. */
export interface MaterializedLink {
  /** The output path that was a link, relative to the output directory. */
  path: string;
  /** The file or directory it pointed at, whose content took its place. */
  target: string;
}

/**
 * The mozconfig of a release build: the development one, the project's
 * overlay after it so its options win, and the object directory last.
 *
 * @param generated - The rendered development mozconfig
 * @param overlay - The project's release overlay
 * @param objDir - The release object directory
 */
export function composeReleaseMozconfig(
  generated: string,
  overlay: string,
  objDir: string
): string {
  return `${generated.trimEnd()}\n\n# Release overlay\n${overlay.trimEnd()}\n\nmk_add_options MOZ_OBJDIR="${objDir}"\n`;
}

/**
 * The paths in an object directory that one declared output names: the path
 * itself, or what a `*` in its last segment matches.
 *
 * @param objDir - The object directory
 * @param declared - A relative path as `build.release.outputs` declares it
 * @returns The matches, relative to `objDir`, sorted
 */
export async function matchReleaseOutput(objDir: string, declared: string): Promise<string[]> {
  const name = posix.basename(declared);
  if (!name.includes('*')) return (await exists(join(objDir, declared))) ? [declared] : [];
  const parent = posix.dirname(declared);
  const pattern = new RegExp(`^${name.split('*').map(escapeRegExp).join('.*')}$`);
  return (await listDir(join(objDir, parent)))
    .filter((entry) => pattern.test(entry.name))
    .map((entry) => (parent === '.' ? entry.name : `${parent}/${entry.name}`));
}

function refusal(code: string, message: string, hint?: string): FireForgeError {
  return new FireForgeError(code, message, {
    exitCode: ExitCode.BUILD_ERROR,
    ...(hint === undefined ? {} : { hint }),
  });
}

/** An absolute path as the file system has it, also when its last parts do not exist yet. */
async function settled(path: string): Promise<string> {
  try {
    return await realPath(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(await settled(parent), basename(path));
  }
}

/** Refuses an output directory that holds the object directory or lies inside it. */
async function requireSeparate(objDir: string, outputDir: string): Promise<void> {
  const [build, output] = await Promise.all([
    settled(resolve(objDir)),
    settled(resolve(outputDir)),
  ]);
  if (isInside(build, output) || isInside(output, build)) {
    throw new FireForgeError(
      'release-output-overlaps-build',
      `The release output directory ${outputDir} overlaps the release object directory ${objDir}`,
      {
        exitCode: ExitCode.INVALID_ARGUMENT,
        hint: 'Collecting outputs would copy a build over itself; choose a directory outside the build.',
      }
    );
  }
}

/**
 * Every declared output resolved against the object directory, before
 * anything is copied. A path another match already contains is left out.
 */
async function resolveOutputs(objDir: string, declared: readonly string[]): Promise<string[]> {
  const matched: string[] = [];
  for (const output of declared) {
    const matches = await matchReleaseOutput(objDir, output);
    if (matches.length === 0) {
      throw refusal(
        'release-output-missing',
        `The release build did not produce ${output} in ${objDir}`
      );
    }
    matched.push(...matches);
  }
  const unique = [...new Set(matched)];
  return unique.filter(
    (path) => !unique.some((other) => other !== path && path.startsWith(`${other}/`))
  );
}

/**
 * Puts staged files into `outputDir` together: each previous file is moved
 * aside first, and when any placement fails everything placed is removed and
 * the previous files are put back.
 *
 * @param staging - Holds the new files at their relative paths
 * @param outputDir - The output directory; files in it that are not replaced stay
 * @param paths - The relative paths to replace, in placement order
 */
async function publishOutputs(
  staging: string,
  outputDir: string,
  paths: readonly string[]
): Promise<void> {
  const aside = tempPathFor(outputDir);
  const done: { path: string; displaced: boolean; placed: boolean }[] = [];
  let keepAside = false;
  try {
    for (const path of paths) {
      const target = join(outputDir, path);
      const displaced = (await pathInfo(target)) !== undefined;
      if (displaced) {
        await ensureDir(dirname(join(aside, path)));
        await move(target, join(aside, path));
      }
      const entry = { path, displaced, placed: false };
      done.push(entry);
      await ensureDir(dirname(target));
      await move(join(staging, path), target);
      entry.placed = true;
    }
  } catch (error: unknown) {
    for (const { path, displaced, placed } of done.reverse()) {
      const target = join(outputDir, path);
      try {
        if (placed) await remove(target);
        if (displaced) await move(join(aside, path), target);
      } catch {
        keepAside = true;
      }
    }
    if (keepAside) {
      warn(`The previous release outputs could not all be put back; they are in ${aside}.`);
    }
    throw error;
  } finally {
    if (!keepAside) await remove(aside);
  }
}

/** Links followed from one output before the chain is taken for a loop. */
const LINK_DEPTH = 16;

/** Where a staged copy came from, and which link targets are exported with it. */
export interface LinkScope {
  /**
   * Where an absolute path beside the original lies in the staged copy, or
   * undefined when it is not part of what is exported.
   */
  stagedAt: (target: string) => string | undefined;
  /** The staged path as the output directory will hold it. */
  path: string;
}

/**
 * Makes a staged output stand on its own: a symbolic link whose target is
 * not exported with it (an absolute link, or one that leaves the collected
 * outputs, such as a library linked from the host's toolchain directory) is
 * replaced by a copy of the file or directory it points at, with modes kept.
 * A relative link stays a link only when it leads, from where it lies in the
 * export, to the exported copy of what it pointed at. Links inside a
 * directory that took a link's place are judged against that directory as
 * the export names it: one that reaches a file of the directory by way of
 * the directory's original name would point at nothing there, and is
 * replaced by a copy too.
 *
 * @param staged - The staged copy
 * @param origin - Where it was copied from, which is what its relative links resolve against
 * @param scope - See {@link LinkScope}
 * @param materialized - Receives each replaced link
 * @throws `release-output-dangling-link` for a link whose target does not
 *   exist, `release-output-link-loop` for a chain of links that does not end
 */
export async function settleLinks(
  staged: string,
  origin: string,
  scope: LinkScope,
  materialized: MaterializedLink[],
  depth = 0
): Promise<void> {
  const kind = (await pathInfo(staged))?.kind;
  if (kind === 'directory') {
    for (const entry of await listDir(staged)) {
      await settleLinks(
        join(staged, entry.name),
        join(origin, entry.name),
        { ...scope, path: `${scope.path}/${entry.name}` },
        materialized,
        depth
      );
    }
    return;
  }
  if (kind !== 'symlink') return;
  const written = await readLink(staged);
  const target = resolve(dirname(origin), written);
  let real: string;
  try {
    real = await realPath(target);
  } catch (error: unknown) {
    const code = errnoCode(error);
    if (code === 'ELOOP') {
      throw refusal(
        'release-output-link-loop',
        `The release output ${scope.path} is a symbolic link to ${written}, which leads back to itself`
      );
    }
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    throw refusal(
      'release-output-dangling-link',
      `The release output ${scope.path} is a symbolic link to ${written}, which does not exist`,
      'Declare an output the release build really produces, or correct what creates the link.'
    );
  }
  // Kept only when the same words, read from where the link will lie, name the exported copy of its target.
  if (!isAbsolute(written) && resolve(dirname(staged), written) === scope.stagedAt(target)) return;
  if (depth >= LINK_DEPTH) {
    throw refusal(
      'release-output-link-loop',
      `The release output ${scope.path} leads through more than ${LINK_DEPTH} symbolic links to directories`
    );
  }
  await remove(staged);
  await cloneTree(real, staged, { allowCopy: true });
  materialized.push({ path: scope.path, target: real });
  if ((await pathInfo(staged))?.kind !== 'directory') return;
  for (const entry of await listDir(staged)) {
    await settleLinks(
      join(staged, entry.name),
      join(real, entry.name),
      {
        stagedAt: (inner) =>
          isInside(real, inner) ? join(staged, relative(real, inner)) : undefined,
        path: `${scope.path}/${entry.name}`,
      },
      materialized,
      depth + 1
    );
  }
}

async function packageDevelopment(workspace: Workspace): Promise<PackageResult> {
  await requireBuilt(workspace);
  const dist = join(workspace.objDir, 'dist');
  const startedAt = Date.now();
  step('Packaging the development build');
  const result = await runMach(workspace, ['package']);
  if (result.exitCode !== 0) throw machFailure('mach package', result);
  const outputs: string[] = [];
  for (const entry of await listDir(dist)) {
    if (entry.kind !== 'file') continue;
    const path = join(dist, entry.name);
    // Second granularity on some file systems: allow the write to predate the start by one.
    if (((await pathInfo(path))?.mtimeMs ?? 0) >= startedAt - 1_000) outputs.push(path);
  }
  return { objDir: workspace.objDir, outputs };
}

async function releaseSecrets(
  workspace: Workspace,
  secrets: { variable: string; files: string[] } | undefined
): Promise<Record<string, string>> {
  if (secrets === undefined) return {};
  const directory = (await readHostConfig(workspace.project.host)).releaseSecrets;
  if (directory === undefined) {
    throw refusal(
      'release-secrets-missing',
      'This release declares secrets and this host names no directory for them',
      `Set "releaseSecrets" in ${join(workspace.project.host.root, 'host.json')} to the directory holding ${secrets.files.join(', ')}.`
    );
  }
  for (const file of secrets.files) {
    if (!(await exists(join(directory, file)))) {
      throw refusal('release-secrets-missing', `Release secret ${file} is not in ${directory}`);
    }
  }
  return { [secrets.variable]: directory };
}

/**
 * The checkout a release is built from. Asked for as the release starts, just
 * after the checkout was brought into the workspace: the checkout may move on
 * while the release builds.
 *
 * @returns Nothing for a project outside a git repository
 */
async function releaseSource(project: Project): Promise<{ commit?: string; clean?: boolean }> {
  const { worktree } = project.checkout;
  if (worktree === undefined) return {};
  const commit = await resolveRevision(worktree, 'HEAD', 'commit');
  if (commit === undefined) return {};
  const changed = await dirtyPaths(worktree);
  if (changed.length > 0) {
    const shown = changed.slice(0, 5);
    warn(
      `This release is built from a checkout that is not clean: ${changed.length} path(s) differ from commit ${commit.slice(0, 12)} ` +
        `(${shown.join(', ')}${changed.length > shown.length ? ', ...' : ''}). ${RELEASE_RECORD} records it.`
    );
  }
  return { commit, clean: changed.length === 0 };
}

async function packageRelease(
  workspace: Workspace,
  options: PackageOptions
): Promise<PackageResult> {
  const { project } = workspace;
  const release = project.config.build?.release;
  if (release === undefined) {
    throw new FireForgeError(
      'release-not-configured',
      'A release needs "build.release" in fireforge.json',
      {
        exitCode: ExitCode.CONFIG_ERROR,
        hint: 'Declare build.release.overlay, the mozconfig fragment a release appends.',
      }
    );
  }
  const overlay = await readTextIfExists(join(project.root, release.overlay));
  if (overlay === undefined) {
    throw new FireForgeError(
      'release-overlay-missing',
      `The release overlay ${release.overlay} does not exist`,
      {
        exitCode: ExitCode.CONFIG_ERROR,
        hint: 'Create it, or correct build.release.overlay in fireforge.json.',
      }
    );
  }
  const secrets = await releaseSecrets(workspace, release.secrets);
  const source = await releaseSource(project);
  const objDir = workspace.releaseObjDir;
  const outputDir = options.outputDir ?? join(project.paths.stateDir, 'release-output');
  await requireSeparate(objDir, outputDir);
  const mozconfig = join(dirname(objDir), 'mozconfig');
  await remove(objDir);
  await writeFile(
    mozconfig,
    composeReleaseMozconfig(await renderMozconfig(workspace), overlay, objDir)
  );
  // One build date for both commands, which would otherwise mint different build ids.
  const buildDate = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const env = { MOZCONFIG: mozconfig, MOZ_BUILD_DATE: buildDate, ...secrets };
  const jobs = options.jobs ?? project.config.build?.jobs;

  // A compile holds the quiet lock shared and a slot, as every build does.
  await withCompileLocks(
    project.host,
    { waitMs: options.waitMs, info: { command: 'package', checkout: project.root } },
    async () => {
      for (const args of [['build', ...(jobs === undefined ? [] : [`-j${jobs}`])], ['package']]) {
        step(`Release: mach ${args.join(' ')}`);
        const result = await runMach(workspace, args, { env });
        if (result.exitCode !== 0) throw machFailure(`mach ${args.join(' ')}`, result);
      }
    }
  );

  // Resolved and staged first: the output directory is not touched until every output is ready.
  const collected = await resolveOutputs(objDir, release.outputs ?? []);
  const staging = tempPathFor(outputDir);
  const materialized: MaterializedLink[] = [];
  const stagedAt = (target: string): string | undefined =>
    collected.some((path) => isInside(join(objDir, path), target))
      ? join(staging, relative(objDir, target))
      : undefined;
  try {
    for (const path of collected) {
      const target = join(staging, path);
      await ensureDir(dirname(target));
      await cloneTree(join(objDir, path), target, { allowCopy: true });
      await settleLinks(target, join(objDir, path), { stagedAt, path }, materialized);
    }
    const { product, version, sha256, candidate } = project.config.firefox;
    await writeJson(join(staging, RELEASE_RECORD), {
      ...source,
      fireforge: await cliVersion(),
      pin: { product, version, sha256, candidate },
      overlay: { path: release.overlay, sha256: hash(overlay) },
      buildDate,
      secrets: release.secrets?.files ?? [],
      outputs: collected,
      materialized,
    });
    await publishOutputs(staging, outputDir, [...collected, RELEASE_RECORD]);
  } finally {
    await remove(staging);
  }
  const outputs = collected.map((path) => join(outputDir, path));
  for (const output of outputs) info(`Release output: ${output}`);
  for (const link of materialized) {
    info(`Release output ${link.path} was a symbolic link; it holds a copy of ${link.target}.`);
  }
  return { objDir, outputs, outputDir, materialized };
}

/**
 * Packages the workspace's browser.
 *
 * Plain: runs `mach package` on the development build as it stands; the
 * caller makes sure it matches the source first (`ensureBuilt`). Release: builds from clean with the release overlay
 * in the release object directory, with one build date across build and
 * package and the host's secrets directory in the declared variable, then
 * copies the declared outputs and a `release.json` (what decided the release;
 * secret file names, never their content) into the output directory. A
 * symbolic link among the outputs whose target is not exported with it is
 * replaced by a copy of that target, so the outputs do not depend on the
 * host they were built on. Every
 * declared output is resolved first and the copies are staged beside the
 * output directory, so a missing output leaves the directory as it was and a
 * failed replacement puts the previous files back. An output directory that
 * overlaps the release object directory is refused before the build starts.
 *
 * @param workspace - The workspace
 * @param options - See {@link PackageOptions}
 * @throws `build-missing`, `mach-failed`, `release-secrets-missing`,
 *   `release-output-missing`, `release-output-dangling-link`,
 *   `release-output-link-loop` (exit code 5); `release-not-configured`,
 *   `release-overlay-missing` (exit code 2); `release-output-overlaps-build`
 *   (exit code 8)
 */
export function packageBrowser(
  workspace: Workspace,
  options: PackageOptions = {}
): Promise<PackageResult> {
  return options.release === true
    ? packageRelease(workspace, options)
    : packageDevelopment(workspace);
}
