// SPDX-License-Identifier: EUPL-1.2
import { execFile } from 'node:child_process';
import { appendFile, chmod, cp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { gitProgram } from '../git/run.js';
import { type FileTree, makeTemplateDir, writeTree } from './temp.js';

const execFileAsync = promisify(execFile);

/**
 * Runs git in a repository and returns its stdout. A non-zero exit rejects.
 *
 * @param cwd - The repository
 * @param args - Arguments after `git`
 */
export async function git(cwd: string, args: readonly string[]): Promise<string> {
  return (await gitBytes(cwd, args)).toString('utf8');
}

/**
 * Runs git in a repository and returns its stdout as raw bytes, for output
 * that need not be UTF-8 (diffs of Latin-1 files, blobs). A non-zero exit rejects.
 *
 * @param cwd - The repository
 * @param args - Arguments after `git`
 * @param input - Written to stdin
 */
export async function gitBytes(
  cwd: string,
  args: readonly string[],
  input?: string | Uint8Array
): Promise<Buffer> {
  const pending = execFileAsync(await gitProgram(), [...args], {
    cwd,
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
    // A test repository must not pick up the developer's or the host's git configuration.
    env: {
      ...process.env,
      // Git's own name for the empty file; Git for Windows refuses the native one.
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      // With no configuration to read, a commit needs its identity from here.
      GIT_AUTHOR_NAME: 'FireForge Tests',
      GIT_AUTHOR_EMAIL: 'fireforge@example.test',
      GIT_COMMITTER_NAME: 'FireForge Tests',
      GIT_COMMITTER_EMAIL: 'fireforge@example.test',
    },
  });
  if (input !== undefined) pending.child.stdin?.end(input);
  return (await pending).stdout;
}

/** What a commit records beyond the files' own modes. */
export interface CommitOptions {
  /**
   * Paths committed as executable whatever the file system says: a Windows
   * file carries no executable bit for git to read.
   */
  executable?: readonly string[];
}

/**
 * Stages everything and commits it.
 *
 * @param cwd - The repository
 * @param message - The commit message
 * @param options - See {@link CommitOptions}
 * @returns The new commit's hash
 */
export async function commitAll(
  cwd: string,
  message: string,
  options: CommitOptions = {}
): Promise<string> {
  await git(cwd, ['add', '-A']);
  if (options.executable !== undefined && options.executable.length > 0) {
    // A path a later change removed is no longer in the index, and git refuses to name it.
    const tracked = (await git(cwd, ['ls-files', '-z', '--', ...options.executable]))
      .split('\0')
      .filter((path) => path !== '');
    if (tracked.length > 0) await git(cwd, ['update-index', '--chmod=+x', '--', ...tracked]);
  }
  await git(cwd, ['commit', '--allow-empty', '-m', message]);
  return (await git(cwd, ['rev-parse', 'HEAD'])).trim();
}

const PINNED_GIT_CONFIG = [
  '[user]',
  '\temail = fireforge@example.test',
  '\tname = FireForge Tests',
  '[core]',
  '\tautocrlf = false',
  '\teol = lf',
  '[commit]',
  '\tgpgsign = false',
  '',
].join('\n');

let emptyGitTemplate: Promise<string> | undefined;

/** Returns a cached, pre-initialized `.git` directory template to avoid spawning `git init` + 5× `git config` per test repo. */
function getEmptyGitTemplate(): Promise<string> {
  if (emptyGitTemplate !== undefined) return emptyGitTemplate;
  emptyGitTemplate = (async () => {
    const dir = await makeTemplateDir();
    await git(dir, ['init', '--initial-branch', 'main']);
    await appendFile(join(dir, '.git', 'config'), PINNED_GIT_CONFIG);
    return join(dir, '.git');
  })();
  return emptyGitTemplate;
}

/**
 * Turns a directory into a real git repository with one commit holding
 * `files`. Identity and line endings are pinned, so hashes and patch bytes
 * are the same on every host.
 *
 * @param directory - The directory; created if absent
 * @param files - Contents of the first commit
 * @param options - See {@link CommitOptions}
 * @returns The first commit's hash
 */
export async function initRepo(
  directory: string,
  files: FileTree = {},
  options: CommitOptions = {}
): Promise<string> {
  await writeTree(directory, files);
  const template = await getEmptyGitTemplate();
  await cp(template, join(directory, '.git'), { recursive: true });
  return commitAll(directory, 'initial', options);
}

/**
 * Damages a loose object, so git finds it and cannot read it.
 *
 * @param cwd - The repository
 * @param revision - What names the object
 * @returns A function that puts the object's file back
 */
export async function damageObject(cwd: string, revision: string): Promise<() => Promise<void>> {
  const id = (await git(cwd, ['rev-parse', revision])).trim();
  const file = join(cwd, '.git', 'objects', id.slice(0, 2), id.slice(2));
  const content = await readFile(file);
  await chmod(file, 0o644);
  await writeFile(file, 'damaged');
  return () => writeFile(file, content);
}

/** The commit a repository stands at, and its tree. */
export const headOf = async (cwd: string): Promise<{ commit: string; tree: string }> => ({
  commit: (await git(cwd, ['rev-parse', 'HEAD'])).trim(),
  tree: (await git(cwd, ['rev-parse', 'HEAD^{tree}'])).trim(),
});

/** A diff that changes the one line of a file. */
export const lineDiff = (path: string, before: string, after: string): string =>
  [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1 +1 @@',
    `-${before}`,
    `+${after}`,
    '',
  ].join('\n');
