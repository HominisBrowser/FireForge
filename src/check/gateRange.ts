// SPDX-License-Identifier: EUPL-1.2
/**
 * What the commits between two revisions changed, as far as the gate asks
 * before it leaves something out on the strength of the paths that changed:
 * the paths, and the three changes that reach everything whatever paths they
 * touch.
 *
 *  - `fireforge.json` outside `gate.controls`: the gate's own declaration,
 *    the patch policy and everything else the build and the tests are run
 *    under. A change inside `gate.controls` is an input of the controls and
 *    of nothing else.
 *  - The pinned Firefox: the `firefox` section and the pristine commit.
 *  - The FireForge the project pins: what a `package.json` asks for under
 *    the package's name, and what a lock file resolves it to. A lock file of
 *    a format that is not read here counts whenever it changed and names the
 *    package.
 *
 * What cannot be read counts as changed, a path with a line break in its name
 * included.
 */
import { posix as posixPath, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { packageName } from '../cli/version.js';
import { changedPaths } from '../git/diff.js';
import { readBlobs } from '../git/objects.js';
import { isRecord, parseJson } from '../kernel/json.js';
import { posix } from './proofMapping.js';

/** What a range of commits changed. */
export interface RangeChange {
  /** The repository paths that differ between the two revisions. */
  paths: string[];
  /** `fireforge.json` differs outside `gate.controls`. */
  config: boolean;
  /** The pinned Firefox differs. */
  pin: boolean;
  /** The file that shows the FireForge the project pins differs, when one does. */
  tool: string | undefined;
  /**
   * Why nothing may be left out on the strength of `paths`: the first of the
   * three changes above that the range holds. Undefined when it holds none.
   */
  wide: string | undefined;
}

/** Where a `package.json` names what it installs. */
const DEPENDENCY_KEYS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'overrides',
  'resolutions',
];
/** Lock files read as JSON, in npm's format. */
const JSON_LOCKS = new Set(['package-lock.json', 'npm-shrinkwrap.json']);
/** Lock files of formats not read here. */
const OTHER_LOCKS = new Set(['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']);

/**
 * `fireforge.json` as a revision holds it: the pin, `gate.controls`, and everything but these
 * controls. An absent `gate` is an empty one. Undefined when it cannot be read.
 */
export function splitConfig(
  bytes: Buffer | undefined
): { rest: unknown; pin: unknown; controls: unknown } | undefined {
  if (bytes === undefined) return undefined;
  let document;
  try {
    document = parseJson(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
  if (!isRecord(document)) return undefined;
  const { gate = {}, ...others } = document;
  // A `gate` that is no object differs from every one that is.
  const { controls, ...gateRest } = isRecord(gate) ? gate : { malformed: gate, controls: null };
  const source = document['source'];
  return {
    rest: { ...others, gate: gateRest },
    controls,
    pin: {
      firefox: document['firefox'],
      commit: isRecord(source) ? source['pristineCommit'] : undefined,
    },
  };
}

/**
 * What a package file says about one package, as a value that differs
 * exactly when that differs: the versions a `package.json` asks for, the
 * entries an npm lock file resolves it to. It is null when the file is absent
 * or does not name the package. A file that does not parse, and a
 * lock file of another format that names the package, is its own content.
 */
function pinnedBy(file: string, bytes: Buffer | undefined, name: string): unknown {
  if (bytes === undefined) return null;
  const base = posixPath.basename(file);
  if (OTHER_LOCKS.has(base)) return bytes.includes(name) ? bytes.toString('base64') : null;
  let document;
  try {
    document = parseJson(bytes.toString('utf8'));
  } catch {
    return bytes.toString('base64');
  }
  if (!isRecord(document)) return null;
  if (!JSON_LOCKS.has(base)) {
    const asked = DEPENDENCY_KEYS.map((key) => {
      const map = document[key];
      return isRecord(map) ? (map[name] ?? null) : null;
    });
    return asked.every((version) => version === null) ? null : asked;
  }
  const packages = document['packages'];
  const dependencies = document['dependencies'];
  const resolved = isRecord(packages)
    ? Object.entries(packages).filter(
        ([key]) => key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`)
      )
    : [];
  const legacy = isRecord(dependencies) ? (dependencies[name] ?? null) : null;
  return resolved.length === 0 && legacy === null ? null : { resolved, legacy };
}

/** Whether a changed path is a file that can pin a package. */
function pinsPackages(path: string): boolean {
  if (path.split('/').includes('node_modules')) return false;
  const base = posixPath.basename(path);
  return base === 'package.json' || JSON_LOCKS.has(base) || OTHER_LOCKS.has(base);
}

/**
 * What the commits between `from` and `to` changed.
 *
 * @param repository - The top directory of the working tree
 * @param configFile - The project's `fireforge.json`
 * @param from - The older revision
 * @param to - The newer revision
 * @throws What git throws when a revision cannot be compared
 */
export async function rangeChange(
  repository: string,
  configFile: string,
  from: string,
  to: string
): Promise<RangeChange> {
  const paths = (await changedPaths(repository, from, to)).map(posix);
  const configPath = posix(relative(repository, configFile));
  const packageFiles = paths.filter(pinsPackages);
  // A path with a line break cannot be asked of git by name: it is read as changed.
  const readable = (path: string): boolean => !path.includes('\n');
  const read = [...(paths.includes(configPath) ? [configPath] : []), ...packageFiles].filter(
    readable
  );
  const blobs = await readBlobs(
    repository,
    read.flatMap((path) => [`${from}:${path}`, `${to}:${path}`])
  );
  let config = false;
  let pin = false;
  if (paths.includes(configPath)) {
    const before = splitConfig(blobs.get(`${from}:${configPath}`));
    const after = splitConfig(blobs.get(`${to}:${configPath}`));
    const unread = before === undefined || after === undefined;
    config = unread || !isDeepStrictEqual(before.rest, after.rest);
    pin = unread || !isDeepStrictEqual(before.pin, after.pin);
  }
  const name = await packageName();
  const tool = packageFiles.find(
    (path) =>
      !readable(path) ||
      !isDeepStrictEqual(
        pinnedBy(path, blobs.get(`${from}:${path}`), name),
        pinnedBy(path, blobs.get(`${to}:${path}`), name)
      )
  );
  const wide = pin
    ? 'the pinned Firefox changed'
    : config
      ? 'fireforge.json changed outside gate.controls'
      : tool === undefined
        ? undefined
        : `the FireForge the project pins changed (${tool})`;
  return { paths, config, pin, tool, wide };
}
