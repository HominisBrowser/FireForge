// SPDX-License-Identifier: EUPL-1.2
/**
 * What the judgement of the declared controls' proofs shares (`proofs.ts`):
 * the inputs of a control and why each is one, where the checkout's files
 * land in the engine, and the blobs read from the trees a proof is weighed
 * between.
 */
import { isUtf8 } from 'node:buffer';

import { readBlobs } from '../git/objects.js';
import type { Project } from '../project/project.js';
import { type Mapping, posix, type Root } from './proofMapping.js';
import type { Load, Script } from './testLoads.js';

export type { Mapping, Root } from './proofMapping.js';
export { componentsDir, filesAt, landing } from './proofMapping.js';

/** An input of a control that changed. */
export interface InputChange {
  /** The repository path. */
  path: string;
}

/** A script read once, with what it loads and binds by the constants of other scripts it uses. */
export interface ScriptReading {
  script: Script;
  /** By the known constants among the script's unbound names. */
  loads: Map<string, Load[]>;
  /** By the known constants among the script's unbound names. */
  constants: Map<string, Map<string, string>>;
  /** The files a script names, of a test directory or by harness address, by both trees and the directory. */
  named: Map<string, string[]>;
}

/**
 * Which of a control's inputs a changed path is: its test, its diff, a file
 * the diff patches, the part of a manifest that applies to the test (its own
 * table, or the keys every test of the manifest shares), a script the test
 * loads, a file it names, what its manifest installs for it, the `moz.build`
 * of its directory or one above, a manifest above, `furnace.json`, a
 * component the diff reaches, every component, the patch queue, the
 * directory a `test` that is no one file selects, or, where what the test
 * takes could not be read, the directory-wide reach and why it was taken.
 */
export type InputCause =
  | 'test'
  | 'diff'
  | 'patched'
  | 'manifest-own'
  | 'manifest-shared'
  | 'loaded'
  | 'named'
  | 'support'
  | 'moz.build'
  | 'moz.build-above'
  | 'manifest-above'
  | 'furnace.json'
  | 'component'
  | 'components-all'
  | 'patch-queue'
  | 'test-directory'
  | 'directory'
  | `fallback:${string}`;

/** A changed input with which of the inputs it is. */
export interface CausedChange extends InputChange {
  cause: InputCause;
}

/**
 * A directory a control's tests are in, as the repository holds it. Its
 * manifests are read, to see what they install from outside it and, for a
 * test that runs alone, which other tests they mention.
 */
export interface TestPlace {
  /** The repository path of the directory. */
  directory: string;
  /** Its engine path; empty at the engine's top. */
  engine: string;
  /** The root it lies in: where it counts whole when it cannot be read. */
  root: string;
  /** The repository path of the one test the control runs there; undefined when it runs every test beneath the directory. */
  test: string | undefined;
}

/**
 * The repository paths a control's proof depends on: single files, whole
 * directories, the test manifests of directories, and the directories its
 * test lives in, where the content decides what else counts.
 */
export interface Inputs {
  /** Single files, each with which input it is. */
  files: Map<string, InputCause>;
  /** Directories that count whole, each with which input it is. */
  directories: Map<string, InputCause>;
  /** Directories whose test manifests count whole: those above a test's directory. */
  manifestDirectories: string[];
  places: TestPlace[];
  /** Where the checkout's files land in the engine. */
  roots: Root[];
  /** The component directories the diff patches, as sources or as what they deploy; their reach counts. */
  components: Set<string>;
}

export const under = (directories: Iterable<string>, path: string): boolean =>
  [...directories].some((directory) => path === directory || path.startsWith(`${directory}/`));

/** Adds an input with its cause; an input already there keeps the cause it was added with. */
export const add = (into: Map<string, InputCause>, path: string, cause: InputCause): void => {
  if (!into.has(path)) into.set(path, cause);
};

/** The head a proof is weighed against. */
export interface StandingHead {
  tree: string;
  /** The checked-out commit; without it only a proof made on this very tree stands. */
  commit?: string | undefined;
}

/** What a tree holds below a directory: every file, and the text of its test manifests (null for one that is no text). */
export interface Listing {
  files: string[];
  manifests: Map<string, string | null>;
}

/** What the judgement of every control of a project shares. */
export interface Context {
  project: Project;
  /** The repository's top directory; undefined outside a repository. */
  repository: string | undefined;
  /** The project directory inside the repository; empty when it is the top. */
  prefix: string;
  mapping: Mapping;
  tool: string;
  pin: string;
  head: StandingHead | undefined;
  /** Paths that differ between a proof's tree and the head's, by proof tree; undefined when git could not say. */
  changed: Map<string, Promise<string[] | undefined>>;
  /** Whether a commit can have made a proof for the head, by `commit:tree`. */
  provenance: Map<string, Promise<boolean>>;
  /** The mapping a tree's `furnace.json` gives, by tree; undefined when it cannot be read. */
  mappings: Map<string, Promise<Mapping | undefined>>;
  /** A place on a proof's tree and on the head's, by proof tree, directory and test; undefined when git could not read it. */
  places: Map<string, Promise<[Side, Side] | undefined>>;
  /** What a regular test reaches, by proof tree, directory and test, or why it cannot be bounded. */
  reaches: Map<string, Promise<Narrow | Unbounded>>;
  /** Blobs read by `tree:path`; undefined for a path the tree does not hold. */
  blobs: Map<string, Promise<Buffer | undefined>>;
  /** Each script text read, by the text; undefined for one that does not parse. */
  scripts: Map<string, ScriptReading | undefined>;
  /** The files and test manifests below a directory, by tree and directory. */
  listings: Map<string, Promise<Listing>>;
  /** What patched components reach, by proof tree and components; undefined when it cannot be read. */
  componentReaches: Map<string, Promise<string[] | undefined>>;
  /** What changed in one file between a proof's tree and the head's, by both trees, the kind of reading and the path. */
  changes: Map<string, Promise<unknown>>;
  /** The rule that bounds what a regular test and a patched component reach. */
  rule: ReachRule;
}

/**
 * What bounds the reach of a regular test and of a patched component:
 * `loads`, what the test loads and what the component includes or names;
 * `directory`, every file beside the test and every component. The gate
 * judges by `loads`; `directory` is kept for the replay that compares the
 * two over a repository's history.
 */
export type ReachRule = 'loads' | 'directory';

export const inRepository = (context: Pick<Context, 'prefix'>, path: string): string =>
  context.prefix === '' ? posix(path) : `${context.prefix}/${posix(path)}`;

/** A blob as text; null for one that is not. */
export const asText = (bytes: Buffer): string | null =>
  bytes.includes(0) || !isUtf8(bytes) ? null : bytes.toString('utf8');

/** What one tree holds of a place that is read: the text of its manifests, and of its test. */
export interface Side {
  /** Every file below the directory, by repository path. */
  files: string[];
  /** Each test manifest below the directory, by repository path; null for one that is not text. */
  manifests: Map<string, string | null>;
  /** The text of the one test; null when it is not text, undefined when the tree does not hold it or the place has none. */
  test: string | null | undefined;
}

/** What a regular test reaches, judged on both trees, when that can be bounded. */
export interface Narrow {
  /** Files that count: what it loads and what it or what it loads names. */
  files: Map<string, 'loaded' | 'named'>;
  /** Repository paths that count with everything beneath them: what the manifests install for it. */
  prefixes: string[];
  /** Manifests whose part that applies to the test differs between the trees, by which part differs. */
  manifests: Map<string, 'manifest-own' | 'manifest-shared'>;
}

/** Why what a regular test reaches could not be bounded, so the directory counts. */
export interface Unbounded {
  fallback: string;
}

/** Blobs of a tree by repository path, each read once per judgement; undefined for a path the tree does not hold. */
export async function blobsAt(
  context: Context,
  tree: string,
  paths: readonly string[]
): Promise<Map<string, Buffer | undefined>> {
  const repository = context.repository ?? context.project.root;
  const missing = paths.filter((path) => !context.blobs.has(`${tree}:${path}`));
  if (missing.length > 0) {
    const reading = readBlobs(
      repository,
      missing.map((path) => `${tree}:${path}`)
    );
    for (const path of missing) {
      const spec = `${tree}:${path}`;
      context.blobs.set(
        spec,
        reading.then((blobs) => blobs.get(spec))
      );
    }
  }
  const read = await Promise.all(
    paths.map(async (path) => [path, await context.blobs.get(`${tree}:${path}`)] as const)
  );
  return new Map(read);
}
