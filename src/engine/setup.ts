// SPDX-License-Identifier: EUPL-1.2
/**
 * Workspace setup: what a project declares its engines need before a command
 * works in one, such as the tools a check step reads from the engine's
 * `node_modules`. Each step of `workspace.setup` runs once per workspace, in
 * the engine directory, and again when its declaration or the content of one
 * of its `inputs` changes. The inputs are read from the engine as the
 * checkout's source was materialized into it, before components are
 * deployed, and each step is judged after the steps declared before it ran,
 * so a step that reads what an earlier one writes runs in the same lease.
 * What ran is recorded in the workspace's state, so
 * a clone of a set-up workspace is set up, and a repaired one is not.
 *
 * A step that fails stops the command before its work: the workspace is not
 * ready, which says nothing about the project's source.
 */
import { join } from 'node:path';

import type { WorkspaceSetupStep } from '../config/schema/sections.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { pathInfo, readBytesIfExists } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { COMMAND_WAIT_MS, withLock } from '../kernel/lock.js';
import { info, verbose } from '../kernel/log.js';
import { run } from '../kernel/process/spawn.js';
import { s } from '../kernel/schema.js';
import { formatDuration } from '../kernel/time.js';
import { defineStateSection, readStateIfReadable, updateState } from '../project/state.js';
import type { Workspace } from './workspace.js';

/** The steps that ran in a workspace, by name: what each was run for, and when. */
const setupSection = defineStateSection(
  'setup',
  s.record(s.object({ fingerprint: s.string({ min: 1 }), at: s.string() })),
  'fireforge workspace repair <name>'
);

/** Lines of a failed step's output shown in the refusal. */
const SHOWN_LINES = 20;

/** What a step was run for: its command, and the content of its inputs in this engine. */
async function fingerprint(workspace: Workspace, step: WorkspaceSetupStep): Promise<string> {
  const inputs: [string, string][] = [];
  for (const path of [...(step.inputs ?? [])].sort()) {
    const at = join(workspace.engineDir, path);
    const kind = (await pathInfo(at))?.kind;
    const bytes = kind === 'file' ? await readBytesIfExists(at) : undefined;
    inputs.push([path, bytes === undefined ? (kind ?? 'absent') : hash(bytes)]);
  }
  return hash(JSON.stringify({ command: step.command, inputs }));
}

/**
 * The fingerprint a step is owed a run for, or undefined when its record was
 * made for the command and the inputs the engine holds now.
 */
async function owedRun(
  workspace: Workspace,
  step: WorkspaceSetupStep
): Promise<string | undefined> {
  // A record another FireForge version wrote in a form this one cannot read says nothing: the step runs.
  const recorded =
    (await readStateIfReadable(workspace, setupSection, (reason) => {
      verbose(`The setup record of workspace "${workspace.name}" was not read: ${reason}`);
    })) ?? {};
  const wanted = await fingerprint(workspace, step);
  return recorded[step.name]?.fingerprint === wanted ? undefined : wanted;
}

/** Whether any declared step is owed a run as the engine stands. */
async function owesAny(
  workspace: Workspace,
  steps: readonly WorkspaceSetupStep[]
): Promise<boolean> {
  for (const step of steps) {
    if ((await owedRun(workspace, step)) !== undefined) return true;
  }
  return false;
}

async function runStep(workspace: Workspace, step: WorkspaceSetupStep): Promise<void> {
  const [program, ...args] = step.command;
  if (program === undefined) return;
  info(
    `Workspace "${workspace.name}": running setup step "${step.name}" (${step.command.join(' ')}).`
  );
  const startedAt = Date.now();
  const tail: string[] = [];
  const failed = (why: string): FireForgeError =>
    new FireForgeError(
      'workspace-setup-failed',
      `Setup step "${step.name}" of workspace "${workspace.name}" ${why}` +
        (tail.length === 0 ? '.' : `:\n${tail.map((line) => `  ${line}`).join('\n')}`),
      {
        exitCode: ExitCode.INCONCLUSIVE,
        hint:
          'The workspace is not ready, which says nothing about the project. Fix what the output names and run ' +
          'the command again; "workspace.setup" in fireforge.json declares the step.',
      }
    );
  let result;
  try {
    result = await run(program, args, {
      cwd: workspace.engineDir,
      env: {
        FIREFORGE_ENGINE: workspace.engineDir,
        FIREFORGE_PROJECT_ROOT: workspace.project.root,
      },
      timeoutMs: step.timeout * 1000,
      timeoutIsResult: true,
      processGroup: true,
      onLine: (line) => {
        verbose(line);
        tail.push(line);
        if (tail.length > SHOWN_LINES) tail.shift();
      },
    });
  } catch (error: unknown) {
    // An interrupt ends the command; anything else is the step's failure.
    if (
      error instanceof FireForgeError &&
      (error.exitCode === ExitCode.USER_CANCELLED || error.exitCode === ExitCode.TERMINATED)
    ) {
      throw error;
    }
    throw failed(`could not run (${toError(error).message})`);
  }
  if (result.timedOut) throw failed(`did not finish within ${formatDuration(step.timeout * 1000)}`);
  if (result.exitCode !== 0) throw failed(`exited ${result.exitCode}`);
  verbose(`Setup step "${step.name}" took ${formatDuration(Date.now() - startedAt)}.`);
}

/**
 * Runs the setup steps a workspace still owes, in declared order, judging
 * each one right before it would run. Call it while holding the workspace,
 * after its engine holds the checkout's source and before components are
 * deployed into it: a step's inputs are read from the engine as materialized.
 *
 * @param workspace - The workspace
 * @returns The names of the steps that ran
 * @throws `workspace-setup-failed` (exit code 14) naming the step and the end of its output
 */
export async function setUpWorkspace(workspace: Workspace): Promise<string[]> {
  const steps = workspace.project.config.workspace.setup ?? [];
  // Nothing owed means nothing runs, so no step can change what a later one reads.
  if (steps.length === 0 || !(await owesAny(workspace, steps))) return [];
  // Commands that only read a patch-mode engine share it, and must not set it up twice at once.
  return withLock(
    join(workspace.stateDir, 'locks', 'setup'),
    { label: 'workspace setup', waitMs: COMMAND_WAIT_MS, info: { command: 'workspace setup' } },
    async () => {
      const ran: string[] = [];
      // Each step is judged right before it would run: an earlier step may
      // have written one of its inputs.
      for (const step of steps) {
        if ((await owedRun(workspace, step)) === undefined) continue;
        await runStep(workspace, step);
        // What the step wrote may be one of its own inputs.
        const done = await fingerprint(workspace, step);
        await updateState(
          workspace,
          setupSection,
          (current) => ({
            ...current,
            [step.name]: { fingerprint: done, at: new Date().toISOString() },
          }),
          { replaceUnreadable: true }
        );
        ran.push(step.name);
      }
      return ran;
    }
  );
}
