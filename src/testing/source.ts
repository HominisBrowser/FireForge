// SPDX-License-Identifier: EUPL-1.2
/**
 * A source-mode project in a real git repository beside a real pristine
 * repository: what source-mode tests start from. The pristine repository
 * holds a few upstream files (text, executable, binary); the project's
 * `fireforge.json` pins its commit.
 */
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { Pristine } from '../engine/pristine.js';
import { type Workspace } from '../engine/workspace.js';
import { transaction } from '../kernel/journal.js';
import {
  hostPaths,
  JOURNALS,
  loadProject,
  type ProjectPaths,
  type SourceProject,
} from '../project/project.js';
import { MINIMAL_CONFIG } from './config.js';
import { storePristine } from './engine.js';
import { commitAll, git, initRepo } from './git.js';
import { sourceUrl, startScript } from './script.js';
import { type FileTree, writeTree } from './temp.js';

/** The upstream files of the pristine repository. */
const PRISTINE_FILES: FileTree = {
  'browser/manifest.txt': 'first\nsecond\nthird\nfourth\nfifth\n',
  'browser/run.sh': '#!/bin/sh\nexit 0\n',
  'browser/blob.dat': Buffer.from([0, 1, 2, 3]),
  'browser/base/jar.mn': 'browser.jar:\n  content/browser/browser.js (content/browser.js)\n',
  'toolkit/modules/Service.sys.mjs': 'export const version = 1;\n',
};

/** Upstream files that are executable. */
const EXECUTABLE = ['browser/run.sh'];

/** A source-mode project and its pristine repository. */
export interface SourceFixture {
  /** The project directory, a git repository's top level. */
  readonly root: string;
  /** The pristine repository at the pinned commit. */
  readonly pristine: Pristine;
  /** Loads the project as commands do. */
  load(): Promise<SourceProject>;
  /** Writes project files (relative to the project root); `executable` sets the x bits. */
  write(files: FileTree, options?: { executable?: readonly string[] }): Promise<void>;
  /** Removes project files or directories. */
  remove(...paths: string[]): Promise<void>;
  /** Commits everything in the project and returns the commit. */
  commit(message?: string): Promise<string>;
  /**
   * Commits a new upstream version in the pristine repository: `files`
   * written over the current ones, `removed` deleted. The pin is unchanged.
   */
  advance(files: FileTree, removed?: readonly string[]): Promise<Pristine>;
  /** A git checkout of a pristine commit (default: the pinned one), as an engine to materialize. */
  engine(directory: string, commit?: string): Promise<string>;
  /**
   * An environment whose `FIREFORGE_HOME` holds the pristine repository as
   * the host pristine store keeps a downloaded pin.
   */
  hostEnv(): Promise<Record<string, string>>;
}

/**
 * Leaves a checkout as a command does that was killed while it changed owned
 * files: with these steps taken, and with the journal that undoes them.
 *
 * @param project - The project
 * @param steps - The new content by project-relative path, or null for a file that was removed
 * @param journal - The name of the journal the command kept
 */
export async function leaveHalfDone(
  project: { readonly paths: Pick<ProjectPaths, 'root' | 'stateDir'> },
  steps: Readonly<Record<string, string | null>>,
  journal: string = JOURNALS.sourceEdit
): Promise<void> {
  const { root, stateDir } = project.paths;
  const taken = Object.entries(steps).map(([path, content]) => {
    const file = JSON.stringify(join(root, path));
    return content === null
      ? `await tx.remove(${file});`
      : `await tx.write(${file}, ${JSON.stringify(content)});`;
  });
  const script = `import { transaction } from '${sourceUrl('kernel/journal.ts')}';
await transaction(${JSON.stringify(join(stateDir, journal))}, 'a killed command', async (tx) => {
  ${taken.join('\n  ')}
  process.kill(process.pid, 'SIGKILL');
});
`;
  await writeTree(stateDir, { 'killed.mts': script });
  await startScript(join(stateDir, 'killed.mts'), [], { cwd: root }).result;
}

/** The journal a negative control keeps in a workspace's state directory while its mutation is applied. */
export const CONTROL_JOURNAL = { file: 'journals/negative-control', label: 'a negative control' };

/**
 * Leaves a workspace as a command does that was killed after it changed one
 * file of the engine: with the change, and with the journal that undoes it.
 *
 * @param workspace - The workspace's directories
 * @param path - The engine-relative path of the file
 * @param mutated - What the command wrote into it
 * @param kind - The journal the command kept, and what it calls the change
 */
export async function leaveMutation(
  workspace: Pick<Workspace, 'engineDir' | 'stateDir'>,
  path: string,
  mutated: string,
  kind = CONTROL_JOURNAL
): Promise<void> {
  const journal = join(workspace.stateDir, kind.file);
  const file = join(workspace.engineDir, path);
  let snapshot = '';
  const copies: Record<string, Buffer> = {};
  await transaction(journal, kind.label, async (tx) => {
    await tx.write(file, mutated);
    snapshot = await readFile(journal, 'utf8');
    for (const name of await readdir(`${journal}.d`).catch(() => [])) {
      copies[name] = await readFile(join(`${journal}.d`, name));
    }
  });
  await writeTree(`${journal}.d`, copies);
  await writeFile(journal, snapshot);
  await writeFile(file, mutated);
}

async function chmodAll(root: string, paths: readonly string[]): Promise<void> {
  for (const path of paths) await chmod(join(root, path), 0o755);
}

/**
 * Creates a source-mode project and its pristine repository under `directory`.
 *
 * @param directory - An empty temporary directory
 * @param options - `config` merges into `fireforge.json`; `pristine` replaces the upstream files
 */
export async function createSourceFixture(
  directory: string,
  options: { config?: Record<string, unknown>; pristine?: FileTree } = {}
): Promise<SourceFixture> {
  const repo = join(directory, 'pristine');
  await writeTree(repo, options.pristine ?? PRISTINE_FILES);
  const executable = EXECUTABLE.filter(
    (path) => (options.pristine ?? PRISTINE_FILES)[path] !== undefined
  );
  await chmodAll(repo, executable);
  const commit = await initRepo(repo, {}, { executable });
  const pristine = { repo, commit };
  const root = join(directory, 'project');
  // Project files written as executable, committed as such on a host whose files carry no bit.
  const executables = new Set<string>();
  const config = {
    ...MINIMAL_CONFIG,
    mode: 'source',
    source: { root: 'src', metadataRoot: '.fireforge-sources', pristineCommit: commit },
    ...options.config,
  };
  await initRepo(root, {
    'fireforge.json': `${JSON.stringify(config, null, 2)}\n`,
    '.gitignore': '.fireforge/\nengine/\n',
    'src/.gitattributes': '* -text\n* merge=fireforge\n',
  });
  return {
    root,
    pristine,
    load: async () => {
      const project = await loadProject(root, { FIREFORGE_HOME: join(directory, 'home') });
      if (project.mode !== 'source') throw new Error('the fixture is a source-mode project');
      return project;
    },
    write: async (files, writeOptions = {}) => {
      await writeTree(root, files);
      await chmodAll(root, writeOptions.executable ?? []);
      for (const path of writeOptions.executable ?? []) executables.add(path);
    },
    remove: async (...paths) => {
      for (const path of paths) await rm(join(root, path), { recursive: true, force: true });
    },
    commit: (message = 'change') => commitAll(root, message, { executable: [...executables] }),
    advance: async (files, removed = []) => {
      await writeTree(repo, files);
      for (const path of removed) await rm(join(repo, path), { recursive: true, force: true });
      return { repo, commit: await commitAll(repo, 'upstream') };
    },
    engine: async (target, at = commit) => {
      await mkdir(dirname(target), { recursive: true });
      await git(dirname(target), ['clone', '--quiet', '--no-checkout', repo, target]);
      await git(target, ['checkout', '--quiet', '--detach', at]);
      return target;
    },
    hostEnv: async () => {
      const home = join(directory, 'home');
      await storePristine(hostPaths({ FIREFORGE_HOME: home }), config.firefox, repo, commit);
      return { FIREFORGE_HOME: home };
    },
  };
}
