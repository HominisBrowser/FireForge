// SPDX-License-Identifier: EUPL-1.2
/**
 * Where a project's checkout files land in the engine: the source root and
 * each component's directory, as `furnace.json` maps them, and which of the
 * files a tree holds there are test manifests. A control's proof and the
 * tests a change affects both read paths through it.
 */
import { basename, relative } from 'node:path';

import { engineDirectory, ftlDir } from '../furnace/config.js';
import { listTree, readBlobs } from '../git/objects.js';
import { toPosixPath } from '../kernel/fs.js';
import { isRecord, parseJson } from '../kernel/json.js';
import { mozBuildTestManifests } from '../mozbuild/mozbuild.js';
import type { Project } from '../project/project.js';
import { DEPLOYMENT_EDITED } from '../test/controlDiff.js';
import { MANIFEST_FILE } from '../test/plan.js';
import { isManifestName } from './testDirectory.js';

/** A path with forward slashes and no leading `./`. */
export const posix = (path: string): string => toPosixPath(path).replace(/^\.\//, '');

/**
 * A path of the project as its repository names it.
 *
 * @param prefix - The project directory inside the repository; empty when it is the top
 * @param path - The project-relative path
 */
export const repositoryPath = (prefix: string, path: string): string =>
  prefix === '' ? posix(path) : `${prefix}/${posix(path)}`;

/** A directory of the checkout that stands for an engine directory, and where it lands. */
export interface Root {
  /** The repository path of the directory. */
  directory: string;
  /** The engine directory its files land in; empty for the source root. */
  engine: string;
}

/** Where a tree's checkout files land in the engine. */
export interface Mapping {
  /** The source root and each component directory, with the engine directory its files are found in. */
  roots: readonly { directory: string; engine: string }[];
  /** The engine directory the components' Fluent files deploy into; undefined without components. */
  fluent: string | undefined;
}

export const componentsDir = (project: Project): string =>
  posix(relative(project.root, project.paths.components));

export const furnaceFile = (project: Project): string =>
  posix(relative(project.root, project.paths.furnace));

/** Whether a component deployment writes or edits an engine path under a mapping. */
export function deploymentWrites(mapping: Mapping, path: string): boolean {
  const under = (directory: string | undefined): boolean =>
    directory !== undefined && directory !== '' && path.startsWith(`${directory}/`);
  return (
    DEPLOYMENT_EDITED.has(basename(path)) ||
    under(mapping.fluent) ||
    mapping.roots.some((root) => under(root.engine))
  );
}

/**
 * Where an engine directory lands in a root's directory of the checkout.
 * Above the root's own engine directory it is the whole root that stands
 * for it, and `engine` then names the root's.
 */
export function landing(
  root: Root,
  engine: string
): { directory: string; engine: string } | undefined {
  if (root.engine === '') {
    return { directory: engine === '.' ? root.directory : `${root.directory}/${engine}`, engine };
  }
  if (engine === root.engine || engine.startsWith(`${root.engine}/`)) {
    return { directory: `${root.directory}${engine.slice(root.engine.length)}`, engine };
  }
  if (engine === '.' || root.engine.startsWith(`${engine}/`)) {
    return { directory: root.directory, engine: root.engine };
  }
  return undefined;
}

/** The key that says where a component entry deploys, by the section of `furnace.json` it is in. */
export const DEPLOYS_TO: Readonly<Record<string, string>> = {
  custom: 'targetPath',
  overrides: 'basePath',
};

/** The mapping a `furnace.json` text gives, read loosely: what it names is all that is asked of it. */
export function mappingOf(project: Project, text: string | undefined): Mapping | undefined {
  const source =
    project.mode === 'source' ? [{ directory: project.config.source.root, engine: '' }] : [];
  if (text === undefined) return { roots: source, fluent: undefined };
  let document: unknown;
  try {
    document = parseJson(text, { source: 'furnace.json' });
  } catch {
    return undefined;
  }
  if (!isRecord(document)) return undefined;
  const components = componentsDir(project);
  const roots = [...source];
  for (const [kind, key] of Object.entries(DEPLOYS_TO)) {
    const entries = document[kind];
    if (entries === undefined) continue;
    if (!isRecord(entries)) return undefined;
    for (const [name, entry] of Object.entries(entries)) {
      const engine = isRecord(entry) ? entry[key] : undefined;
      // An entry that does not say where it deploys could deploy anywhere.
      if (typeof engine !== 'string') return undefined;
      roots.push({ directory: `${components}/${kind}/${name}`, engine: engineDirectory(engine) });
    }
  }
  const fluent = document['ftlBasePath'];
  return {
    roots,
    fluent: ftlDir(typeof fluent === 'string' ? { ftlBasePath: fluent } : {}),
  };
}

/** The repository path a root holds an engine file at; undefined when the file does not land under it. */
export function heldAt(root: Root, engine: string): string | undefined {
  if (root.engine === '') return `${root.directory}/${engine}`;
  return engine.startsWith(`${root.engine}/`)
    ? `${root.directory}${engine.slice(root.engine.length)}`
    : undefined;
}

/** The repository paths an engine file is held at, one per root it lands under. */
export const filesAt = (roots: readonly Root[], engine: string): string[] =>
  roots.flatMap((root) => heldAt(root, engine) ?? []);

/** The engine path of a repository path under a root. */
export const engineOf = (root: Root, path: string): string => {
  const rest = path.slice(root.directory.length + 1);
  return root.engine === '' ? rest : `${root.engine}/${rest}`;
};

/**
 * The files a tree holds below the roots, and which of them are test
 * manifests. The test planner's rule (`plan.ts`) decides: a name that says so,
 * or a `moz.build` in the directory or above that lists the file (`eval.toml`).
 *
 * @param repository - The repository's top directory
 * @param tree - The tree read
 * @param roots - The roots of the checkout, their directories as repository paths
 */
export async function heldFiles(
  repository: string,
  tree: string,
  roots: readonly Root[]
): Promise<{ files: Set<string>; manifests: Set<string> }> {
  const entries = await listTree(repository, tree, { paths: roots.map((root) => root.directory) });
  const files = entries.filter((entry) => entry.type === 'blob').map((entry) => entry.path);
  const possible = files.filter((path) => MANIFEST_FILE.test(path));
  // While every name says that the file is one, no moz.build is read.
  const open = !possible.every((path) => isManifestName(path));
  const builds = entries.filter(({ path }) => open && basename(path) === 'moz.build');
  const oids = builds.map((build) => build.oid);
  const texts = await readBlobs(repository, oids);
  const listed = new Set<string>();
  for (const { path: build, oid } of builds) {
    const root = roots.find((one) => build.startsWith(`${one.directory}/`));
    if (root === undefined) continue;
    const engine = engineOf(root, build);
    const below = engine.slice(0, -'moz.build'.length);
    for (const { path } of mozBuildTestManifests(engine, texts.get(oid)?.toString('utf8') ?? '')) {
      if (path.startsWith(below)) for (const held of filesAt(roots, path)) listed.add(held);
    }
  }
  const manifests = possible.filter((path) => isManifestName(path) || listed.has(path));
  return { files: new Set(files), manifests: new Set(manifests) };
}
