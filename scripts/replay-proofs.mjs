// SPDX-License-Identifier: EUPL-1.2
// Replays a revision range of a project's repository through the two rules
// that bound what a negative control's proof depends on, and prints, per
// commit, the controls owed under each and those the narrower rule carries.
// It reads git objects only: no workspace, no record and no ref is written.
//
//   node --import tsx scripts/replay-proofs.mjs <project directory> <from>..<to> [--json]
import { renderReplay, replayProofs } from '../src/check/proofReplay.ts';
import { loadProject } from '../src/project/project.ts';

const [directory, range, ...rest] = process.argv.slice(2);
if (directory === undefined || range === undefined) {
  process.stderr.write('usage: replay-proofs.mjs <project directory> <from>..<to> [--json]\n');
  process.exitCode = 8;
} else {
  const steps = await replayProofs(await loadProject(directory), range);
  process.stdout.write(
    rest.includes('--json')
      ? `${JSON.stringify(steps, null, 2)}\n`
      : `${renderReplay(steps).join('\n')}\n`
  );
}
