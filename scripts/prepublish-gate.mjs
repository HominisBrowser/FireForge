// SPDX-License-Identifier: EUPL-1.2
// The gate before `npm publish`: `npm run release:check`, unless the release
// workflow already ran that gate, split across jobs, on this exact tree. The
// workflow names the commit it verified in FIREFORGE_RELEASE_VERIFIED; the
// gate is skipped only when HEAD differs from it in nothing but the root
// version a release bump writes to package.json and package-lock.json (the
// lockfile's `version` and `packages[""].version`), with the same file modes,
// and the worktree is clean.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const BUMPED_FILES = new Set(['package.json', 'package-lock.json']);

function git(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

/** A manifest as text, without the version fields a release bump writes. */
function withoutVersions(commit, path, cwd) {
  const manifest = JSON.parse(git(['show', `${commit}:${path}`], cwd));
  delete manifest.version;
  delete manifest.packages?.['']?.version;
  return JSON.stringify(manifest);
}

/**
 * Why HEAD is not the verified tree give or take a version bump, or undefined
 * when it is.
 *
 * @param {string} verified - The commit the workflow verified
 * @param {string} [cwd] - The repository, the current directory by default
 * @returns {string | undefined}
 */
export function differenceFromVerified(verified, cwd = process.cwd()) {
  if (!/^[0-9a-f]{40}$/.test(verified))
    return `FIREFORGE_RELEASE_VERIFIED is not a commit: ${verified}`;
  if (git(['status', '--porcelain'], cwd).trim() !== '')
    return 'the worktree has uncommitted changes';
  const entries = git(['diff', '--raw', '--no-renames', verified, 'HEAD'], cwd)
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [meta = '', path = ''] = line.split('\t');
      const [oldMode, newMode, , , status] = meta.slice(1).split(' ');
      return { path, plain: status === 'M' && oldMode === newMode };
    });
  const other = entries.filter(({ path, plain }) => !BUMPED_FILES.has(path) || !plain);
  if (other.length > 0) {
    return `HEAD changes ${other.map(({ path }) => path).join(', ')} since ${verified}`;
  }
  const unexpected = entries.find(
    ({ path }) => withoutVersions(verified, path, cwd) !== withoutVersions('HEAD', path, cwd)
  );
  return unexpected === undefined
    ? undefined
    : `HEAD changes more than the version of ${unexpected.path} since ${verified}`;
}

function main() {
  const verified = process.env.FIREFORGE_RELEASE_VERIFIED;
  if (verified !== undefined && verified !== '') {
    const difference = differenceFromVerified(verified);
    if (difference === undefined) {
      console.log(`Release gate: verified by the release workflow at ${verified}; not run again.`);
      return;
    }
    console.log(`Release gate: running it here, because ${difference}.`);
  }
  const result = spawnSync('npm', ['run', 'release:check'], { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  main();
