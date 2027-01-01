// SPDX-License-Identifier: EUPL-1.2
/**
 * Which FireForge this is: the package's root directory, its version, and the
 * build identity `--version` reports as `<semver>+g<commit>[.dirty[.<hash>]]`.
 *
 * In a git checkout the identity comes from git itself, so a stale build stamp
 * never wins. An installed package reads `dist/build-info.json`, stamped at
 * build time. When neither yields an identity the plain version is reported.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { FireForgeError, invariant } from '../kernel/errors.js';
import { exists, pathInfo, readLink } from '../kernel/fs.js';
import { hash, hashFile } from '../kernel/hash.js';
import { readJsonIfExists } from '../kernel/json.js';
import { runBytes } from '../kernel/process/spawn.js';
import { s, type Schema } from '../kernel/schema.js';

const PackageManifest = s.object(
  {
    name: s.string().optional(),
    version: s.string().optional(),
    bin: s.union(s.string(), s.record(s.string())).optional(),
    bugs: s.object({ url: s.string().optional() }, { unknownKeys: 'keep' }).optional(),
  },
  { unknownKeys: 'keep' }
);

const nullable = <T>(schema: Schema<T>): Schema<T | null | undefined, true> =>
  s.union(schema, s.literal(null)).optional();

const BuildInfo = s.object(
  {
    shortCommit: nullable(s.string()),
    dirty: nullable(s.boolean()),
    dirtyHash: nullable(s.string()),
  },
  { unknownKeys: 'keep' }
);

/** The source a build was made from. */
export interface BuildIdentity {
  shortCommit: string;
  dirty: boolean;
  /** Hash of the uncommitted content. */
  dirtyHash?: string;
}

interface PackageInfo {
  path: string;
  name: string;
  version: string;
  issuesUrl: string | undefined;
}

let root: Promise<PackageInfo> | undefined;

async function locate(): Promise<PackageInfo> {
  // Works from the source tree and from the compiled one: the root is the
  // nearest directory whose package.json provides the `fireforge` executable.
  for (let current = dirname(fileURLToPath(import.meta.url)); ; current = dirname(current)) {
    const manifest = await readJsonIfExists(join(current, 'package.json'), PackageManifest);
    if (typeof manifest?.bin === 'object' && manifest.bin['fireforge'] !== undefined) {
      return {
        path: current,
        name: manifest.name ?? 'fireforge',
        version: manifest.version ?? '0.0.0',
        issuesUrl: manifest.bugs?.url,
      };
    }
    invariant(current !== dirname(current), 'the fireforge package root exists');
  }
}

/** The directory FireForge is installed in, which holds `templates/`. */
export async function packageRoot(): Promise<string> {
  root ??= locate();
  return (await root).path;
}

/** The name a project installs the package under. */
export async function packageName(): Promise<string> {
  root ??= locate();
  return (await root).name;
}

/** The package's semantic version. */
export async function packageVersion(): Promise<string> {
  root ??= locate();
  return (await root).version;
}

const LockFile = s.object(
  {
    packages: s
      .record(
        s.object(
          { version: s.string().optional(), link: s.boolean().optional() },
          { unknownKeys: 'keep' }
        )
      )
      .optional(),
  },
  { unknownKeys: 'keep' }
);

const Dependencies = s.object(
  {
    dependencies: s.record(s.string()).optional(),
    devDependencies: s.record(s.string()).optional(),
  },
  { unknownKeys: 'keep' }
);

/** A version, not a range, a tag or a place. */
const EXACT = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;

/**
 * The version of this package a project asks for: what its npm lockfile
 * installs, else what its `package.json` names exactly. Undefined when
 * neither names one version, or when the project links a checkout.
 *
 * @param projectRoot - The directory with the project's `package.json`
 */
export async function pinnedVersion(projectRoot: string): Promise<string | undefined> {
  const name = await packageName();
  const lock = await readJsonIfExists(join(projectRoot, 'package-lock.json'), LockFile);
  const locked = lock?.packages?.[`node_modules/${name}`];
  if (locked !== undefined) return locked.link === true ? undefined : locked.version;
  const manifest = await readJsonIfExists(join(projectRoot, 'package.json'), Dependencies);
  const asked = manifest?.devDependencies?.[name] ?? manifest?.dependencies?.[name];
  return asked !== undefined && EXACT.test(asked) ? asked : undefined;
}

/** Where the package asks for bug reports, when it says. */
export async function issuesUrl(): Promise<string | undefined> {
  root ??= locate();
  return (await root).issuesUrl;
}

/**
 * Formats a version with its build identity. Every segment stays valid
 * semver build metadata.
 *
 * @param version - The semantic version
 * @param identity - The build identity, when known
 */
export function formatVersion(version: string, identity: BuildIdentity | undefined): string {
  if (identity === undefined) return version;
  const base = `${version}+g${identity.shortCommit}`;
  if (!identity.dirty) return base;
  return identity.dirtyHash === undefined ? `${base}.dirty` : `${base}.dirty.${identity.dirtyHash}`;
}

/** What git prints about the checkout at `cwd`, whatever repository the caller's environment names. */
async function gitText(cwd: string, args: readonly string[]): Promise<string> {
  const inherited = Object.keys(process.env).filter((name) => name.startsWith('GIT_'));
  const env = Object.fromEntries(inherited.map((name) => [name, undefined]));
  const { exitCode, stdout, stderr } = await runBytes('git', args, { cwd, env });
  if (exitCode !== 0) {
    throw new FireForgeError(
      'version-unreadable',
      `git ${args[0] ?? ''} failed in ${cwd}, the checkout FireForge runs from: ${stderr.trim()}`
    );
  }
  return stdout.toString('latin1');
}

/**
 * The commit a git checkout is on, and a hash of everything in it that is not
 * committed: the same uncommitted content gives the same hash. The build
 * stamps `dist/build-info.json` with it.
 *
 * @param root - The root of the checkout
 * @throws When git cannot say, so an unknown state never reads as a clean one
 */
export async function checkoutIdentity(
  root: string
): Promise<{ commit: string; dirtyHash: string | undefined }> {
  const commit = (await gitText(root, ['rev-parse', '--verify', 'HEAD'])).trim();
  const status = await gitText(root, ['status', '--porcelain', '-z', '--untracked-files=all']);
  if (status === '') return { commit, dirtyHash: undefined };
  const content = [status, await gitText(root, ['diff', '--no-ext-diff', '--binary', 'HEAD'])];
  const untracked = await gitText(root, ['ls-files', '-z', '--others', '--exclude-standard']);
  for (const name of untracked.split('\0').filter(Boolean)) {
    const path = join(root, Buffer.from(name, 'latin1').toString('utf8'));
    const kind = (await pathInfo(path))?.kind;
    // A directory here is another repository inside this one, of which only the name counts.
    if (kind === 'file') content.push(await hashFile(path));
    else if (kind === 'symlink') content.push(await readLink(path));
  }
  return { commit, dirtyHash: hash(content.join('\0')).slice(0, 8) };
}

async function buildIdentity(packagePath: string): Promise<BuildIdentity | undefined> {
  if (await exists(join(packagePath, '.git'))) {
    const { commit, dirtyHash } = await checkoutIdentity(packagePath);
    const shortCommit = commit.slice(0, 12);
    return dirtyHash === undefined
      ? { shortCommit, dirty: false }
      : { shortCommit, dirty: true, dirtyHash };
  }
  const info = await readJsonIfExists(join(packagePath, 'dist', 'build-info.json'), BuildInfo);
  if (typeof info?.shortCommit !== 'string' || info.shortCommit === '') return undefined;
  return {
    shortCommit: info.shortCommit,
    dirty: info.dirty === true,
    ...(typeof info.dirtyHash === 'string' ? { dirtyHash: info.dirtyHash } : {}),
  };
}

/**
 * Monotonic version of proof and standing-pass semantics. Bump only when test
 * execution, verdict classification, or control-proof invalidation semantics
 * change — not on routine FireForge patch/minor releases.
 */
const PROOF_SEMANTICS_VERSION = '2';

let cachedIdentity: Promise<BuildIdentity | undefined> | undefined;

function resolvedIdentity(): Promise<BuildIdentity | undefined> {
  cachedIdentity ??= packageRoot().then((path) => buildIdentity(path));
  return cachedIdentity;
}

/**
 * Proof and standing-pass tool tag: `PROOF_SEMANTICS_VERSION` on clean builds,
 * or tagged with the dirty-worktree identity + content hash on local uncommitted
 * dev builds so experimental builds never share proofs or passes with clean releases.
 * Throws when the identity cannot be read, for the same reason.
 */
export async function proofSemanticsVersion(): Promise<string> {
  const identity = await resolvedIdentity();
  if (identity?.dirty !== true) return PROOF_SEMANTICS_VERSION;
  return formatVersion(PROOF_SEMANTICS_VERSION, identity);
}

/**
 * The version with its build identity, which holds the uncommitted content of
 * a development checkout. Throws when the identity cannot be read.
 */
export async function buildTag(): Promise<string> {
  return formatVersion(await packageVersion(), await resolvedIdentity());
}

/** The string `fireforge --version` prints. Never throws: it degrades to the plain version. */
export function cliVersion(): Promise<string> {
  return buildTag().catch(packageVersion);
}
