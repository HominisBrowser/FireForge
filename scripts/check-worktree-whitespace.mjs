#!/usr/bin/env node
// SPDX-License-Identifier: EUPL-1.2
/**
 * Fails on what `git diff --check` reports: trailing whitespace, a space
 * before a tab, conflict markers, blank lines at the end of a file.
 *
 * What is judged:
 *   - `WHITESPACE_CHECK_BASE` names a commit of the clone (CI sets the base of
 *     a pull request, or what main was before a push)  → `<base>...HEAD`
 *   - otherwise, with local changes → worktree, index and untracked files
 *   - otherwise                     → the tip commit against its first parent
 */
import { spawnSync } from 'node:child_process';

// Fixtures are upstream files copied byte for byte, trailing whitespace included.
const pathspecs = ['--', '.', ':(exclude,glob)**/__fixtures__/**'];

function read(...args) {
  const { error, status, stdout, stderr } = spawnSync('git', args, { encoding: 'utf8' });
  if (error || status !== 0) throw error ?? new Error(`git ${args.join(' ')}: ${stderr}`);
  return stdout;
}

/** Shows what one diff has against it. Status 1 says only that two files differ; 2 and up is an offence or an error of git. */
function offends(...args) {
  const command = ['--no-pager', 'diff', '--check', ...args];
  const { status } = spawnSync('git', command, { stdio: 'inherit' });
  return status === null || status > 1;
}

/** Whether the clone holds a commit. A push names none for a new branch, and one that is gone for a forced one. */
const inClone = (commit) =>
  spawnSync('git', ['cat-file', '-e', `${commit}^{commit}`], { stdio: 'ignore' }).status === 0;

const base = process.env.WHITESPACE_CHECK_BASE;
let scope = 'tip commit';
let failed;
if (base && inClone(base)) {
  scope = `${base}...HEAD`;
  failed = offends(scope, ...pathspecs);
} else if (read('status', '--porcelain') !== '') {
  scope = 'worktree and index';
  // A name that ends in a slash is another repository inside this one.
  const untracked = read('ls-files', '-z', '--others', '--exclude-standard', ...pathspecs)
    .split('\0')
    .filter((path) => path !== '' && !path.endsWith('/'));
  failed = [
    offends(...pathspecs),
    offends('--cached', ...pathspecs),
    ...untracked.map((path) => offends('--no-index', '--', '/dev/null', path)),
  ].includes(true);
} else {
  failed = offends('HEAD^', 'HEAD', ...pathspecs);
}

console.log(`Whitespace check ${failed ? 'failed' : 'passed'} (${scope}).`);
if (failed) process.exitCode = 1;
