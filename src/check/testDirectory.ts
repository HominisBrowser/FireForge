// SPDX-License-Identifier: EUPL-1.2
/**
 * What a control's proof reads of the directory its test lives in: how the
 * declared `test` selects tests, which files of the directory are tests,
 * whether a test names another file, and where a path a manifest installs
 * points. The files themselves are read in `proofReach.ts`.
 */
import { posix } from 'node:path';

import { testManifestFlavor } from '../mozbuild/paths.js';
import { globBase, isGlob, normalizeRequest } from '../test/plan.js';

/** A test file by its name: one the harness runs on its own, as opposed to a helper script, a manifest or a support file. */
const TEST_FILE = /^(?:browser|test)_.+\.(?:js|mjs|html|xhtml)$/;

/** Whether a base name is a test's. */
export const isTestFile = (name: string): boolean => TEST_FILE.test(name);

/** Whether a path is a test manifest by its name. */
export const isManifestName = (path: string): boolean => testManifestFlavor(path) !== undefined;

/** What a declared `test` selects, as engine paths. */
export type Selection =
  /** One regular test file. */
  | { kind: 'file'; file: string }
  /** Every test below a directory: a directory, a manifest's directory, or the fixed prefix of a glob. `.` is the engine's top. */
  | { kind: 'under'; directory: string };

/**
 * What a control's declared `test` selects, read the way the planner reads
 * it: its normalization, a glob by its wildcards, a directory by having no
 * extension, a manifest by its name. A path named like a test file may still
 * be a directory, so the proof counts what is beneath it too.
 *
 * @throws `invalid-argument` for a path outside the engine
 */
export function selectionOf(test: string): Selection {
  const path = normalizeRequest(test);
  const top = (directory: string): string => (directory === '' ? '.' : directory);
  if (isGlob(path)) return { kind: 'under', directory: top(globBase(path)) };
  const name = posix.basename(path);
  if (!/\.[^./]+$/.test(name)) return { kind: 'under', directory: path };
  if (isTestFile(name)) return { kind: 'file', file: path };
  return { kind: 'under', directory: posix.dirname(path) };
}

/**
 * A manifest's text without its table headers and its comment lines: a test
 * is listed in a header by its name, and a comment explains, but neither
 * says that another test reads the file.
 */
export const withoutHeaders = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !/^\s*[[#]/.test(line))
    .join('\n');

/** Where the paths a manifest installs point, as engine paths. */
export interface Installed {
  /** The directories and files whose whole content counts. Everything beneath one counts. */
  prefixes: string[];
  /** Whether the manifest installs from somewhere that cannot be bounded: every file of the source root counts. */
  everything: boolean;
}

/**
 * Where the paths a manifest installs (`support-files`, `head` and `tail`)
 * point. A path is read relative to the manifest's directory, or from the
 * engine's top when it starts with `/` or `!/`. A glob counts as the fixed
 * directory before its first wildcard, and a path with a substitution as the
 * directory before it. A path that climbs out of the engine, and a value that
 * could not be read, cannot be bounded.
 *
 * @param manifest - Engine path of the manifest
 * @param paths - The paths as written
 * @param unread - Whether a value that should have named paths was not read
 */
export function installedFrom(
  manifest: string,
  paths: readonly string[],
  unread: boolean
): Installed {
  const prefixes = new Set<string>();
  let everything = unread;
  for (const written of paths) {
    const rooted = /^!?\//.test(written);
    const bare = rooted ? written.replace(/^!?\/+/, '') : written.replace(/^!/, '');
    const joined = posix.normalize(rooted ? bare : posix.join(posix.dirname(manifest), bare));
    if (joined === '..' || joined.startsWith('../')) {
      everything = true;
      continue;
    }
    const segments = joined.split('/').filter((segment) => segment !== '' && segment !== '.');
    const fixed = segments.findIndex((segment) => /[*?@[\]{}]/.test(segment));
    prefixes.add((fixed === -1 ? segments : segments.slice(0, fixed)).join('/'));
  }
  return { prefixes: [...prefixes], everything };
}
