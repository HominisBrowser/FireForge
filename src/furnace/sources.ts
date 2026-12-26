// SPDX-License-Identifier: EUPL-1.2
/**
 * What a component source deploys as, asked for one file at a time and for a
 * text that need not be the one on disk. A caller that changes a component
 * source in memory (a negative control written against `components/`) learns
 * from this which engine files that change reaches and what each would hold,
 * by the rules deployment itself follows: a stylesheet has its fragments
 * inlined, a module is copied as it is, a Fluent file goes to the Fluent
 * directory, and a shared fragment reaches every stylesheet that includes it.
 */
import { join, posix } from 'node:path';

import {
  listDir,
  pathInfo,
  readBytesIfExists,
  readTextIfExists,
  toPosixPath,
} from '../kernel/fs.js';
import {
  componentDir,
  engineDirectory,
  fragmentsDir,
  ftlDir,
  type FurnaceConfig,
  type FurnaceProject,
} from './config.js';
import { customDeploys, overrideDeploys } from './deploy.js';
import { deployedContent, expandFragments, reachedFragments } from './fragments.js';

/** An engine file with the content a source deploys there. */
export interface DeployedFile {
  /** Engine-relative, with forward slashes. */
  path: string;
  content: Uint8Array;
}

/** A directory of component sources, and how a file of it reaches the engine. */
export interface ComponentSources {
  /** The directory, relative to the components directory: `custom/<tag>`, `overrides/<name>` or `shared`. */
  directory: string;
  /**
   * The engine directory the directory's modules and stylesheets deploy
   * into; undefined for the shared fragments, which have no directory of
   * their own in the engine.
   */
  engine: string | undefined;
  /** The file's bytes in the checkout, or undefined when it holds none. */
  read: (file: string) => Promise<Uint8Array | undefined>;
  /**
   * The engine files a text of `file` deploys to, each with its deployed
   * content. Empty when deployment takes nothing from the file. Optional
   * `fragmentOverrides` supplies in-memory mutated shared fragments so multi-
   * fragment controls compose into every including stylesheet once.
   *
   * @throws `furnace-fragment-missing` when a stylesheet text includes a fragment that does not exist
   */
  deploy: (
    file: string,
    source: Uint8Array,
    fragmentOverrides?: ReadonlyMap<string, string>
  ) => Promise<DeployedFile[]>;
  /** True for the shared fragments root (`components/shared/`). */
  isSharedFragments?: boolean;
  /** Why {@link deploy} gave nothing, as the end of a sentence about the file. */
  unused: string;
}

const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString('utf8');

/**
 * The stylesheets of the components that include a fragment, directly or
 * through another fragment, each with its engine path.
 */
async function includers(
  project: FurnaceProject,
  config: FurnaceConfig,
  fragment: string,
  instead: ReadonlyMap<string, string>
): Promise<{ path: string; source: string }[]> {
  const found: { path: string; source: string }[] = [];
  const directories = [
    ...Object.entries(config.custom).map(([name, { targetPath }]) => ({
      dir: componentDir(project, 'custom', name),
      engine: targetPath,
    })),
    ...Object.entries(config.overrides).map(([name, { basePath }]) => ({
      dir: componentDir(project, 'override', name),
      engine: basePath,
    })),
  ];
  for (const { dir, engine } of directories) {
    if ((await pathInfo(dir))?.kind !== 'directory') continue;
    for (const file of await listDir(dir)) {
      if (file.kind !== 'file' || !file.name.endsWith('.css')) continue;
      const source = await readTextIfExists(join(dir, file.name));
      if (
        source !== undefined &&
        (await reachedFragments(source, fragmentsDir(project), instead)).has(fragment)
      ) {
        found.push({ path: posix.join(engine, file.name), source });
      }
    }
  }
  return found;
}

/**
 * Every directory of component sources a project has, each with how its
 * files deploy: the custom components, the overrides, and the shared
 * fragments.
 *
 * @param project - The project
 * @param config - Its component configuration
 */
export function componentSources(
  project: FurnaceProject,
  config: FurnaceConfig
): ComponentSources[] {
  const shared = fragmentsDir(project);
  const custom = Object.entries(config.custom).map(([name, entry]): ComponentSources => {
    const dir = componentDir(project, 'custom', name);
    return {
      directory: `custom/${name}`,
      engine: engineDirectory(entry.targetPath),
      read: (file) => readBytesIfExists(join(dir, file)),
      unused: 'deployment does not copy into the engine',
      deploy: async (file, source, fragmentOverrides) => {
        if (file.includes('/') || !customDeploys(name, entry, file)) return [];
        if (file.endsWith('.ftl'))
          return [{ path: posix.join(ftlDir(config), file), content: source }];
        const content = await deployedContent(file, source, shared, fragmentOverrides);
        return [{ path: posix.join(entry.targetPath, file), content }];
      },
    };
  });
  const overrides = Object.entries(config.overrides).map(([name, entry]): ComponentSources => {
    const dir = componentDir(project, 'override', name);
    return {
      directory: `overrides/${name}`,
      engine: engineDirectory(entry.basePath),
      read: (file) => readBytesIfExists(join(dir, file)),
      unused: 'deployment does not copy into the engine',
      deploy: async (file, source, fragmentOverrides) => {
        if (file.includes('/') || !overrideDeploys(entry.type, file)) return [];
        const target = file.endsWith('.ftl') ? ftlDir(config) : entry.basePath;
        const content = await deployedContent(file, source, shared, fragmentOverrides);
        return [{ path: posix.join(target, file), content }];
      },
    };
  });
  const fragments: ComponentSources = {
    directory: 'shared',
    engine: undefined,
    isSharedFragments: true,
    read: (file) => readBytesIfExists(join(shared, file)),
    unused: 'no component stylesheet includes',
    deploy: async (file, source, fragmentOverrides) => {
      const fragment = toPosixPath(file);
      const instead = new Map<string, string>(fragmentOverrides);
      instead.set(fragment, text(source));
      const reached: DeployedFile[] = [];
      for (const includer of await includers(project, config, fragment, instead)) {
        reached.push({
          path: includer.path,
          content: Buffer.from(await expandFragments(includer.source, shared, instead)),
        });
      }
      return reached;
    },
  };
  return [...custom, ...overrides, fragments];
}
