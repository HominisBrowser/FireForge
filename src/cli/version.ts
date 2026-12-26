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

import { invariant } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { readJsonIfExists } from '../kernel/json.js';
import { run } from '../kernel/process/spawn.js';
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
  /** Hash of the uncommitted content, known only for a stamped build. */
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

async function buildIdentity(packagePath: string): Promise<BuildIdentity | undefined> {
  if (await exists(join(packagePath, '.git'))) {
    const head = await run('git', ['rev-parse', 'HEAD'], { cwd: packagePath });
    const commit = head.stdout.trim();
    if (head.exitCode !== 0 || !/^[0-9a-f]{7,40}$/.test(commit)) return undefined;
    const status = await run('git', ['status', '--porcelain'], { cwd: packagePath });
    if (status.exitCode !== 0) return undefined;
    if (status.stdout.length === 0) return { shortCommit: commit.slice(0, 12), dirty: false };
    const diff = await run('git', ['diff', 'HEAD'], { cwd: packagePath });
    const dirtyHash = hash(`${status.stdout}\0${diff.stdout}`).slice(0, 8);
    return { shortCommit: commit.slice(0, 12), dirty: true, dirtyHash };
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
  cachedIdentity ??= packageRoot()
    .then((path) => buildIdentity(path))
    .catch(() => undefined);
  return cachedIdentity;
}

/**
 * Proof and standing-pass tool tag: `PROOF_SEMANTICS_VERSION` on clean builds,
 * or tagged with the dirty-worktree identity + content hash on local uncommitted
 * dev builds so experimental builds never share proofs or passes with clean releases.
 */
export async function proofSemanticsVersion(): Promise<string> {
  const identity = await resolvedIdentity();
  if (identity?.dirty !== true) return PROOF_SEMANTICS_VERSION;
  return formatVersion(PROOF_SEMANTICS_VERSION, identity);
}

/** The string `fireforge --version` prints. Never throws: it degrades to the plain version. */
export async function cliVersion(): Promise<string> {
  const version = await packageVersion();
  const identity = await resolvedIdentity();
  return formatVersion(version, identity);
}
