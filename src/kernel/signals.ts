// SPDX-License-Identifier: EUPL-1.2
/**
 * What happens between SIGINT, SIGTERM or SIGHUP and the exit. `finally` blocks do not run across
 * `process.exit`, so whatever must happen on an interrupt registers here for a phase
 * ({@link ShutdownPhase}).
 *
 * A phase starts once every handler of the one before has finished. When one does not finish within
 * its bound, the later phases are skipped: a child may still be writing, so no further undo starts
 * and no lock is released. The journal stays for the next run. A failing handler is logged and
 * never keeps the process from exiting. A second signal exits at once, unless it is the first one
 * arriving twice.
 *
 * From the first signal on `run` starts no child and a transaction makes no further change. A
 * handler cannot start a child either.
 */
import { constants } from 'node:os';

import { ExitCode, FireForgeError, toError } from './errors.js';
import { warn } from './log.js';
import { settlesWithin } from './time.js';

/**
 * A signal by its number on this host.
 *
 * @param number - Such as 11, which gives `SIGSEGV`
 */
export const signalName = (number: number): string =>
  Object.entries(constants.signals).find(([, value]) => value === number)?.[0] ??
  `signal ${number}`;

/** The signals the pipeline reacts to. */
export type ShutdownSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';

/**
 * When a handler runs. The phases follow each other in this order:
 *
 *  - `announce`: synchronously, in the signal's own tick, before anything that
 *    can stall. The final line that says the run was interrupted.
 *  - `stop`: forward the signal to the children and wait for them.
 *  - `rollback`: undo journaled changes, once no child writes the files.
 *  - `restore`: put back temporary alterations while the locks are held, so
 *    the next holder never sees them.
 *  - `release`: release locks.
 */
export type ShutdownPhase = 'announce' | 'stop' | 'rollback' | 'restore' | 'release';

type Handler = (signal: ShutdownSignal) => void | Promise<void>;

interface Registration {
  handler: Handler;
  timeoutMs: number;
}

/** The phases that run in order after `announce`, each only if the one before finished. */
const PHASES: readonly ShutdownPhase[] = ['stop', 'rollback', 'restore', 'release'];

/** Default bound on one handler. */
const HANDLER_TIMEOUT_MS = 15_000;

/**
 * How long the first signal, arriving again, counts as the same one. A
 * terminal sends Ctrl+C to every process in the foreground, and `npx` and
 * `npm run` forward what they get as well, so one key press arrives twice.
 */
const REPEAT_MS = 1_000;

const handlers = new Map<ShutdownPhase, Set<Registration>>();
const forceHandlers = new Set<() => void>();
let running: Promise<void> | undefined;

/**
 * Registers work for one phase of an interrupt.
 *
 * @param phase - When to run; `announce` handlers must be synchronous
 * @param handler - The work. May reject; the rejection is logged
 * @param options - `timeoutMs` bounds the handler (default 15 s)
 * @returns A function that removes the registration
 */
export function onShutdown(
  phase: ShutdownPhase,
  handler: Handler,
  options: { timeoutMs?: number } = {}
): () => void {
  const registration = { handler, timeoutMs: options.timeoutMs ?? HANDLER_TIMEOUT_MS };
  let set = handlers.get(phase);
  if (set === undefined) {
    set = new Set();
    handlers.set(phase, set);
  }
  set.add(registration);
  return () => {
    handlers.get(phase)?.delete(registration);
  };
}

/**
 * Registers synchronous work for the moment a second signal forces the exit:
 * the last chance to kill a child outright.
 *
 * @param handler - Must not throw and cannot wait
 * @returns A function that removes the registration
 */
export function onForceExit(handler: () => void): () => void {
  forceHandlers.add(handler);
  return () => {
    forceHandlers.delete(handler);
  };
}

/** Whether an interrupt is being handled. */
export function isShuttingDown(): boolean {
  return running !== undefined;
}

/** The error of work an interrupt ended or kept from starting. */
export function interruptedError(message: string): FireForgeError {
  return new FireForgeError('interrupted', message, { exitCode: ExitCode.TERMINATED });
}

/** Whether an error is an interrupt: it ends the command and says nothing about the work it ended. */
export function isInterrupt(error: unknown): boolean {
  return (
    error instanceof FireForgeError &&
    (error.exitCode === ExitCode.USER_CANCELLED || error.exitCode === ExitCode.TERMINATED)
  );
}

/** Runs one handler within its bound. Returns false when it did not finish in time. */
async function runBounded(
  phase: ShutdownPhase,
  registration: Registration,
  signal: ShutdownSignal
): Promise<boolean> {
  let failure: unknown;
  const work = Promise.resolve()
    .then(() => registration.handler(signal))
    .catch((error: unknown) => {
      failure = error;
    });
  if (!(await settlesWithin(work, registration.timeoutMs))) {
    warn(`A ${phase} step did not finish within ${registration.timeoutMs} ms of ${signal}.`);
    return false;
  }
  if (failure !== undefined) {
    warn(`A ${phase} step failed after ${signal}: ${toError(failure).message}`);
  }
  return true;
}

async function runPhase(phase: ShutdownPhase, signal: ShutdownSignal): Promise<boolean> {
  const work = [...(handlers.get(phase) ?? [])].map((registration) =>
    runBounded(phase, registration, signal)
  );
  return (await Promise.all(work)).every(Boolean);
}

async function pipeline(signal: ShutdownSignal): Promise<void> {
  for (const registration of handlers.get('announce') ?? []) {
    try {
      void registration.handler(signal);
    } catch {
      // A diagnostic never keeps the process from exiting.
    }
  }
  for (const phase of PHASES) {
    if (!(await runPhase(phase, signal))) {
      warn('Leaving the remaining undo and lock release to the next run.');
      return;
    }
  }
}

/** Runs the interrupt pipeline. Never rejects. A second call joins the first. */
export function runShutdown(signal: ShutdownSignal): Promise<void> {
  running ??= pipeline(signal);
  return running;
}

/**
 * Forgets a finished pipeline, so one process can exercise it more than once.
 * Registrations are kept.
 *
 * @testonly
 */
export function resetShutdown(): void {
  running = undefined;
}

/** How the process entry ends the process. Only it may call `process.exit`. */
export interface ExitHooks {
  /** Ends the process once the pipeline has run. May flush output first. */
  exit: (code: number) => void;
  /** Ends the process immediately, for a second signal. */
  forceExit: (code: number) => void;
}

const EXIT_CODES: Record<ShutdownSignal, number> = {
  SIGINT: ExitCode.USER_CANCELLED,
  SIGTERM: ExitCode.TERMINATED,
  // A closed terminal ends the command the way a request to stop does.
  SIGHUP: ExitCode.TERMINATED,
};

/**
 * Installs the SIGINT, SIGTERM and SIGHUP listeners. The first signal runs
 * the pipeline and then exits with 130 (SIGINT) or 143. A signal that arrives while the
 * pipeline is running runs the force handlers and exits at once; only the
 * first signal arriving again within {@link REPEAT_MS} changes nothing.
 *
 * @returns A function that removes the listeners
 */
export function installSignalHandlers(hooks: ExitHooks): () => void {
  let first: { signal: ShutdownSignal; at: number } | undefined;
  const listeners = (Object.keys(EXIT_CODES) as ShutdownSignal[]).map((signal) => {
    const listener = (): void => {
      if (isShuttingDown()) {
        if (first?.signal === signal && performance.now() - first.at < REPEAT_MS) return;
        for (const handler of forceHandlers) {
          try {
            handler();
          } catch {
            // The exit below is what the user asked for.
          }
        }
        hooks.forceExit(EXIT_CODES[signal]);
        return;
      }
      first = { signal, at: performance.now() };
      void runShutdown(signal).finally(() => {
        hooks.exit(EXIT_CODES[signal]);
      });
    };
    process.on(signal, listener);
    return { signal, listener };
  });
  return () => {
    for (const { signal, listener } of listeners) process.off(signal, listener);
  };
}
