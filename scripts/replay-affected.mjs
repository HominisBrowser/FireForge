// SPDX-License-Identifier: EUPL-1.2
// Replays a revision range of a project's repository through `test --affected`:
// for each commit of the range (first parents only, so each step is one
// landing) it lists the test files that the change from the parent to the
// commit affects, with the reasons, and how long the listing took. It reads
// git objects and the project's configuration only: no workspace, no record
// and no ref is written, and the working tree is not touched. The
// declarations of controls and `test.affected` are those of the checkout
// the project is loaded from, applied to every commit.
//
//   node --import tsx scripts/replay-affected.mjs <project directory> <from>..<to> [--json]
import { performance } from 'node:perf_hooks';

import { affectedTests, describeReason } from '../src/check/affected.ts';
import { resolveRevision } from '../src/git/repo.ts';
import { git } from '../src/git/run.ts';
import { loadProject } from '../src/project/project.ts';

const [directory, range, ...rest] = process.argv.slice(2);
if (directory === undefined || range === undefined) {
  process.stderr.write('usage: replay-affected.mjs <project directory> <from>..<to> [--json]\n');
  process.exitCode = 8;
} else {
  const project = await loadProject(directory);
  const repository = project.checkout.worktree ?? project.root;
  const commits = (
    await git(['rev-list', '--first-parent', '--reverse', '--end-of-options', range], {
      cwd: repository,
    })
  )
    .split('\n')
    .filter((line) => line !== '');
  const steps = [];
  for (const commit of commits) {
    if ((await resolveRevision(repository, `${commit}^1`, 'commit')) === undefined) continue;
    const started = performance.now();
    const found = await affectedTests(project, { since: `${commit}^1`, until: commit });
    const subject = (await git(['log', '-1', '--format=%s', commit], { cwd: repository })).trim();
    steps.push({
      commit: commit.slice(0, 12),
      subject,
      ms: Math.round(performance.now() - started),
      changed: found.changed,
      tests: found.tests,
      notes: found.notes,
    });
  }
  if (rest.includes('--json')) {
    process.stdout.write(`${JSON.stringify(steps, null, 2)}\n`);
  } else {
    for (const step of steps) {
      process.stdout.write(
        `${step.commit} ${step.subject}: ${step.changed} path(s) changed, ${step.tests.length} test file(s) affected, ${step.ms} ms\n`
      );
      for (const test of step.tests) {
        process.stdout.write(`  ${test.path}  (${test.reasons.map(describeReason).join(', ')})\n`);
      }
    }
    const total = steps.reduce((sum, step) => sum + step.ms, 0);
    process.stdout.write(
      `${steps.length} commit(s), ${total} ms in all, ${steps.length === 0 ? 0 : Math.round(total / steps.length)} ms each on average\n`
    );
  }
}
