// SPDX-License-Identifier: EUPL-1.2
/**
 * The one way `mach` is run. Every caller (build, test, run, package,
 * bootstrap) gets the same process handling: the interpreter the engine
 * accepts, the resource-monitor guard, a process group that is torn down with
 * the command, and output streamed line by line.
 *
 * The process tree belongs to the workspace for as long as `runMach` runs:
 * a descendant that left mach's process group but runs from the engine or
 * the object directory (a browser that started a session of its own) is
 * still terminated when mach ends, so no process of the run outlives the
 * caller's hold on the workspace.
 *
 * Output has two consumers that must not be confused. `onLine` receives every
 * raw line, for a caller that classifies output. The operator sees every line
 * on stderr: stdout belongs to the command's result.
 */
import { join } from 'node:path';

import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { exists, readTextIfExists, realPath } from '../kernel/fs.js';
import { passthrough, warn } from '../kernel/log.js';
import { backgroundCommand } from '../kernel/process/priority.js';
import { run } from '../kernel/process/spawn.js';
import type { ProcessOwnership } from '../kernel/process/tree.js';
import { disablesBootstrap, machErrorHints } from './machHints.js';
import { machPython } from './python.js';
import { installResourceGuard } from './resourceGuard.js';
import type { Workspace } from './workspace.js';

/** Which of mach's output streams a line came from. */
export type MachStream = 'stdout' | 'stderr';

/** How one `mach` command is run. */
export interface MachOptions {
  /** Merged over this process's environment. An `undefined` value removes the variable. */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Hand mach the terminal (stdin included) instead of streaming its output:
   * for commands that prompt, like `bootstrap`. Nothing is captured, and
   * `onLine` sees nothing.
   */
  terminal?: boolean;
  /** Receives every complete raw output line as it arrives. */
  onLine?: (line: string, stream: MachStream) => void;
  /** Deadline in milliseconds. Past it the process tree is terminated and the result says `timedOut`. */
  timeoutMs?: number;
  /** Teardown the caller owns, awaited after the tree's and before `runMach` settles. */
  afterExit?: () => Promise<void>;
  /**
   * Judges each raw output line; the first one it accepts ends the whole
   * process tree at once (SIGKILL, through the ownership token, so only
   * processes this run owns), and the result says `stopped`. For a caller that
   * knows from the output that the program has given up and will only spend
   * time failing to end its children. No effect where there is no process
   * group (Windows).
   */
  stopWhen?: (line: string) => boolean;
  /**
   * Ends the process tree as `stopWhen` does, for a caller that judges by
   * something other than the output: asked every {@link STOP_POLL_MS} while the
   * command runs, never twice at once. One that throws counts as false.
   */
  stopOnce?: () => Promise<boolean>;
  /** Print the known remedy for a recognised failure (default true). */
  hints?: boolean;
  /** See `RunOptions` in `kernel/process/spawn.ts`. */
  helpersKeepLocks?: boolean;
  /**
   * The application the command starts in place of the built one. A process
   * whose command line names it is the command's own, as one that names the
   * engine is, and ends with it.
   */
  appDir?: string | undefined;
  /** Run mach, and everything it starts, at background priority. */
  background?: boolean;
  /**
   * Put before every line the operator sees, for a command that runs beside
   * others of the same caller. `onLine` still receives the raw line.
   */
  tag?: string;
  /** Direct Python command bypassing `./mach` bootstrap while reusing process-group ownership and teardown. */
  direct?: {
    readonly python: string;
    readonly args: readonly string[];
    readonly env?: Readonly<Record<string, string | undefined>>;
  };
}

async function realPathIfExists(path: string): Promise<string> {
  return (await exists(path)) ? realPath(path) : path;
}

/** How often `stopOnce` of {@link MachOptions} is asked. */
const STOP_POLL_MS = 200;

/**
 * Asks `ready` again and again until it says yes, then calls `stop`.
 *
 * @returns What ends the asking, once an answer under way has come
 */
function pollStop(ready: () => Promise<boolean>, stop: () => void): () => Promise<void> {
  let ended = false;
  let timer: NodeJS.Timeout | undefined;
  let asking: Promise<void> = Promise.resolve();
  const ask = async (): Promise<void> => {
    const yes = await ready().catch(() => false);
    if (ended) return;
    if (yes) stop();
    else arm();
  };
  const arm = (): void => {
    timer = setTimeout(() => {
      asking = ask();
    }, STOP_POLL_MS);
  };
  arm();
  return async () => {
    ended = true;
    clearTimeout(timer);
    await asking;
  };
}

/** How a `mach` command ended. A non-zero exit is a result, not an exception. */
export interface MachResult {
  exitCode: number;
  /** Everything mach wrote, raw. Empty with `terminal`. */
  stdout: string;
  stderr: string;
  /** The deadline passed and mach was terminated for it. */
  timedOut: boolean;
  /** How many processes mach left running that were terminated after it; none when mach itself was ended here. */
  outlived: number;
  /** `stopWhen` accepted a line, or `stopOnce` said yes, and the tree was ended for it. */
  stopped: boolean;
}

/**
 * Runs `mach <args>` in a workspace's engine.
 *
 * @param workspace - The workspace
 * @param args - The mach command and its arguments
 * @param options - See {@link MachOptions}
 * @throws `engine-missing` when the engine has no `mach`, and what
 *   {@link machPython} throws when it finds no Python for it
 */
export async function runMach(
  workspace: Pick<Workspace, 'engineDir' | 'objDir' | 'releaseObjDir' | 'project'>,
  args: readonly string[],
  options: MachOptions = {}
): Promise<MachResult> {
  const { engineDir } = workspace;
  let direct: { command: string; args: string[] };
  let guard: Record<string, string> = {};
  if (options.direct !== undefined) {
    direct = { command: options.direct.python, args: [...options.direct.args] };
  } else {
    const mach = join(engineDir, 'mach');
    if (!(await exists(mach))) {
      throw new FireForgeError('engine-missing', `There is no mach in ${engineDir}`, {
        exitCode: ExitCode.GENERAL_ERROR,
        hint: 'Run "fireforge download", or "fireforge workspace repair <name>" for a pool workspace.',
      });
    }
    const python = await machPython(engineDir);
    guard = await installResourceGuard(engineDir, {
      cache: workspace.project.host.cache,
      objDirs: [workspace.releaseObjDir],
      env: { ...process.env, ...options.env },
    });
    direct = { command: python, args: [mach, ...args] };
  }
  // A command line may name either spelling of a directory behind a symlink.
  const roots = [
    engineDir,
    workspace.objDir,
    workspace.releaseObjDir,
    ...(options.appDir === undefined ? [] : [options.appDir]),
  ];
  const anchors = [...new Set([...roots, ...(await Promise.all(roots.map(realPathIfExists)))])];
  const launch =
    options.background === true ? backgroundCommand(direct.command, direct.args) : direct;
  if (launch === undefined) {
    throw new FireForgeError(
      'throttle-unsupported',
      'This platform has no way to run mach at background priority',
      { exitCode: ExitCode.INVALID_ARGUMENT, hint: 'It is available on macOS and Linux.' }
    );
  }
  const group: { tree?: ProcessOwnership; stopped: boolean } = { stopped: false };
  const stop = (): void => {
    if (group.stopped || group.tree === undefined) return;
    group.stopped = true;
    group.tree.signal('SIGKILL');
  };
  const endPolling = options.stopOnce === undefined ? undefined : pollStop(options.stopOnce, stop);
  const result = await run(launch.command, launch.args, {
    cwd: engineDir,
    env: { ...guard, ...options.direct?.env, ...options.env },
    output: options.terminal === true ? 'inherit' : 'capture',
    processGroup: true,
    helpersKeepLocks: options.helpersKeepLocks ?? true,
    timeoutIsResult: true,
    onLine: (line, stream) => {
      options.onLine?.(line, stream);
      passthrough(options.tag === undefined ? line : `${options.tag}${line}`);
      if (!group.stopped && group.tree !== undefined && options.stopWhen?.(line) === true) stop();
    },
    onProcessGroup: (owner) => {
      group.tree = owner;
      owner.anchorTo(anchors);
    },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.afterExit === undefined ? {} : { afterExit: options.afterExit }),
  }).finally(() => endPolling?.());
  if (result.exitCode !== 0 && options.hints !== false) {
    // mach's wrapper writes a subcommand's errors to either stream.
    const mozconfig = await readTextIfExists(join(engineDir, 'mozconfig'));
    const hints = machErrorHints(`${result.stderr}\n${result.stdout}`, {
      bootstrapDisabled: mozconfig !== undefined && disablesBootstrap(mozconfig),
    });
    for (const hint of hints) warn(`Hint: ${hint}`);
  }
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut,
    outlived: result.outlived,
    stopped: group.stopped,
  };
}

/**
 * The failure of a `mach` command whose success the caller needs.
 *
 * @param command - What ran, such as `mach build`
 * @param result - How it ended
 * @param hint - What to do next
 */
export function machFailure(command: string, result: MachResult, hint?: string): FireForgeError {
  const how = result.timedOut ? 'timed out' : `exited ${result.exitCode}`;
  return new FireForgeError('mach-failed', `${command} ${how}`, {
    exitCode: ExitCode.BUILD_ERROR,
    ...(hint === undefined ? {} : { hint }),
  });
}
