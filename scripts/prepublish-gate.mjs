// SPDX-License-Identifier: EUPL-1.2
// The gate before `npm publish`: `npm run release:check`, unless the release
// workflow saw CI pass on this very commit. The workflow names the commit in
// FIREFORGE_RELEASE_VERIFIED; the gate is skipped only when that is HEAD and
// the worktree is clean.
import { spawnSync } from 'node:child_process';

function git(...args) {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

const verified = process.env.FIREFORGE_RELEASE_VERIFIED;
if (verified && git('rev-parse', 'HEAD') === verified && git('status', '--porcelain') === '') {
  console.log(`Release gate: CI passed on ${verified}; not run again.`);
} else {
  if (verified) console.log(`Release gate: run here, the checkout is not a clean ${verified}.`);
  const result = spawnSync('npm', ['run', 'release:check'], { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
}
