// SPDX-License-Identifier: EUPL-1.2
/**
 * Where a project's checkout files land in the engine: the source root and
 * each component's directory, as `furnace.json` maps them. A control's proof
 * and the tests a change affects both read paths through it.
 */
import { basename, relative } from 'node:path';

import { ftlDir } from '../furnace/config.js';
import { toPosixPath } from '../kernel/fs.js';
import { isRecord, parseJson } from '../kernel/json.js';
import type { Project } from '../project/project.js';

/** A path with forward slashes and no leading `./`. */
export const posix = (path: string): string => toPosixPath(path).replace(/^\.\//, '');

/** A directory of the checkout that stands for an engine directory, and where it lands. */
export interface Root {
  /** The repository path of the directory. */
  directory: string;
  /** The engine directory its files land in; empty for the source root. */
  engine: string;
}

/** Registration files a component deployment edits in the engine, by file name. */
const DEPLOYMENT_EDITED = new Set(['jar.mn', 'customElements.js']);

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
  for (const [kind, key] of [
    ['custom', 'targetPath'],
    ['overrides', 'basePath'],
  ] as const) {
    const entries = document[kind];
    if (entries === undefined) continue;
    if (!isRecord(entries)) return undefined;
    for (const [name, entry] of Object.entries(entries)) {
      const engine = isRecord(entry) ? entry[key] : undefined;
      // An entry that does not say where it deploys could deploy anywhere.
      if (typeof engine !== 'string') return undefined;
      roots.push({ directory: `${components}/${kind}/${name}`, engine: posix(engine) });
    }
  }
  const fluent = document['ftlBasePath'];
  return {
    roots,
    fluent: posix(ftlDir(typeof fluent === 'string' ? { ftlBasePath: fluent } : {})),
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
