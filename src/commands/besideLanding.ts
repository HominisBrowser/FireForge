// SPDX-License-Identifier: EUPL-1.2
/**
 * Commands that step back while a landing gate is at work on the host, so
 * that its browsers get the cores first. Such a command is started once more
 * as a whole at utility priority, which covers everything it starts and
 * cannot be given back.
 *
 * Only a command that takes no lock a gate may wait for is started that way:
 * the gate would wait for a holder that gets few of the cores the gate itself
 * uses. `typecheck` and `check` lease a workspace, and in patch mode every
 * reading command holds the engine's lock.
 */
import { landingAtWork } from '../check/hostBackpressure.js';
import type { ProgramIo } from '../cli/program.js';
import { info } from '../kernel/log.js';
import { utilityCommand } from '../kernel/process/priority.js';
import { run } from '../kernel/process/spawn.js';
import { loadProjectIfAny } from '../project/project.js';

const LOCK_FREE = new Set(['lint', 'verify']);

/** Set for the process that was started again, which then does the work itself. */
const LOWERED_ENV = 'FIREFORGE_LOWERED';

/**
 * Runs the command line at utility priority when it names a command that can
 * give way and a landing gate is at work (`yieldToGate` in `host.json`).
 *
 * @param program - What starts this program: the runtime, its own arguments and the script
 * @param io - The invocation
 * @returns The exit code, or undefined when the command is to run here as it is
 */
export async function runBesideLanding(
  program: readonly string[],
  io: Pick<ProgramIo, 'argv' | 'cwd' | 'env'>
): Promise<number | undefined> {
  const name = io.argv.find((token) => !token.startsWith('-'));
  if (name === undefined || !LOCK_FREE.has(name) || io.env[LOWERED_ENV] !== undefined) {
    return undefined;
  }
  // A project that does not load, or a host that cannot be read, is the command's own to report.
  const gives = await loadProjectIfAny(io.cwd, io.env)
    .then(async (project) => project?.mode === 'source' && (await landingAtWork(project)))
    .catch(() => false);
  const [runtime = '', ...before] = program;
  const lowered = gives ? utilityCommand(runtime, [...before, ...io.argv]) : undefined;
  if (lowered === undefined) return undefined;
  info(`A landing gate is at work, so ${name} runs at a lower priority (host.json yieldToGate).`);
  const { exitCode } = await run(lowered.command, lowered.args, {
    cwd: io.cwd,
    env: { ...io.env, [LOWERED_ENV]: '1' },
    output: 'inherit',
  });
  return exitCode;
}
