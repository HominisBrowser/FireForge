// SPDX-License-Identifier: EUPL-1.2
/**
 * Diagnostics. Every line goes to stderr: stdout belongs to a command's
 * result and is written only through `cli/output.ts`, so nothing logged here
 * can corrupt a `--json` document or displace a verdict line.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import picocolors from 'picocolors';

/**
 * Colour is for a person reading a terminal. A pipe or a log file gets plain
 * text, so output reads the same in a script, in CI and under test. `NO_COLOR`
 * turns colour off on a terminal; `FORCE_COLOR` turns it on for a pipe.
 */
function colourEnabled(): boolean {
  if (process.env['NO_COLOR'] !== undefined) return false;
  const forced = process.env['FORCE_COLOR'];
  if (forced !== undefined) return forced !== '0';
  return (process.stderr.isTTY as boolean | undefined) === true;
}

const pc = picocolors.createColors(colourEnabled());

/** Where diagnostics go, and how much of them. */
export interface LogConfig {
  /** Receives each complete line (with its newline). Unset means `process.stderr`. */
  write?: ((text: string) => void) | undefined;
  /** Show `verbose` lines. */
  verbose?: boolean;
  /** Drop `info` and `step`; warnings and failures still print. */
  quiet?: boolean;
}

let config: LogConfig = {};

/**
 * Replaces the logging configuration and returns the previous one, so an
 * in-process CLI run can restore it.
 *
 * @param next - The configuration to install
 */
export function configureLog(next: LogConfig): LogConfig {
  const previous = config;
  config = next;
  return previous;
}

/** Whether `verbose` lines are shown. */
export function isVerbose(): boolean {
  return config.verbose === true;
}

/** The lines held back for one unit of work that {@link logWhole} runs. */
interface Block {
  /** The lines in the order logged; `passed` marks one a child process printed. */
  lines: { text: string; passed: boolean }[];
  /** Characters of the lines a child process printed that are held. */
  size: number;
  /** The most such characters the block holds; beyond it those lines are let go. */
  limit: number;
  /** How many lines a child process printed were let go. */
  dropped: number;
  /** Where the lines let go are kept, when the block was given a file for them. */
  keep?: Keep;
}

/** The file that keeps the child-process output a {@link Block} lets go of. */
interface Keep {
  path: string;
  /** Lines not yet written. */
  pending: string[];
  /** Characters of the lines not yet written. */
  size: number;
  /** Whether a write failed, so that the file does not hold everything let go. */
  failed: boolean;
}

/** The most characters kept in memory before they are written to the file. */
const KEEP_CHUNK = 64 * 1024;

/** Writes what is pending to the file; a failed write is remembered. */
function flushKept(keep: Keep): void {
  if (keep.pending.length === 0) return;
  const text = keep.pending.join('');
  keep.pending = [];
  keep.size = 0;
  try {
    mkdirSync(dirname(keep.path), { recursive: true });
    appendFileSync(keep.path, text);
  } catch {
    keep.failed = true;
  }
}

/** Adds a line that is let go to the file of the block, when it has one. */
function keepLine(block: Block, text: string): void {
  const { keep } = block;
  if (keep === undefined) return;
  keep.pending.push(text);
  keep.size += text.length;
  if (keep.size >= KEEP_CHUNK) flushKept(keep);
}

const held = new AsyncLocalStorage<Block>();

function write(text: string): void {
  if (config.write !== undefined) config.write(text);
  else process.stderr.write(text);
}

/** Adds a line to a block, letting go of what a child process printed once that is past the block's limit. */
function hold(block: Block, text: string, passed: boolean): void {
  if (!passed) {
    block.lines.push({ text, passed });
    return;
  }
  if (block.dropped > 0) {
    block.dropped += 1;
    keepLine(block, text);
    return;
  }
  block.lines.push({ text, passed });
  block.size += text.length;
  if (block.size <= block.limit) return;
  // Everything the child process printed since the block began goes to the file, then what follows.
  for (const line of block.lines) if (line.passed) keepLine(block, line.text);
  const kept = block.lines.filter((line) => !line.passed);
  block.dropped = block.lines.length - kept.length;
  block.lines = kept;
  block.size = 0;
}

function emit(prefix: string, message: string, passed = false): void {
  const text = `${prefix}${message}\n`;
  const block = held.getStore();
  if (block === undefined) write(text);
  else hold(block, text, passed);
}

/** How {@link logWhole} holds the lines of its work. */
export interface WholeOptions {
  /**
   * The most characters of child-process output ({@link passthrough}) held.
   * Work that prints more keeps only what FireForge itself logged, and
   * `dropped` says, in a line at the end of the block, where the rest is.
   * Unset holds everything.
   */
  limit?: number;
  /**
   * A file that keeps the child-process output let go of: every line that
   * process printed since the work began, written once the limit is passed.
   */
  keep?: string;
  /**
   * The line that stands for the child-process output let go, given how many
   * lines that was and the file that holds them, or undefined when none does.
   */
  dropped?: (lines: number, kept: string | undefined) => string;
}

/**
 * Runs `body` with its diagnostics held back, and writes them as one block
 * when it ends, however it ends. Work that runs beside other work logs
 * through this, so the lines of two units never interleave: each block
 * appears whole, in the order the units ended. A block inside a block joins
 * the outer one. Lines held when the process is ended by a signal are lost.
 *
 * @param body - The work
 * @param options - See {@link WholeOptions}
 */
export async function logWhole<T>(body: () => Promise<T>, options: WholeOptions = {}): Promise<T> {
  const block: Block = {
    lines: [],
    size: 0,
    limit: options.limit ?? Number.POSITIVE_INFINITY,
    dropped: 0,
    ...(options.keep === undefined
      ? {}
      : { keep: { path: options.keep, pending: [], size: 0, failed: false } }),
  };
  const outer = held.getStore();
  try {
    return await held.run(block, body);
  } finally {
    if (block.dropped > 0) {
      if (block.keep !== undefined) flushKept(block.keep);
      const kept = block.keep === undefined || block.keep.failed ? undefined : block.keep.path;
      const note =
        options.dropped?.(block.dropped, kept) ??
        `${block.dropped} line(s) of output are not shown here.`;
      block.lines.push({ text: `${note}\n`, passed: false });
    }
    for (const line of block.lines) {
      if (outer === undefined) write(line.text);
      else hold(outer, line.text, line.passed);
    }
  }
}

/**
 * Logs progress or context the operator may want.
 *
 * @param message - The line
 */
export function info(message: string): void {
  if (config.quiet !== true) emit('', message);
}

/**
 * Logs a line a child process printed, shown as {@link info} shows one. Work
 * held back by {@link logWhole} with a limit lets go of these lines first.
 *
 * @param message - The line
 */
export function passthrough(message: string): void {
  if (config.quiet !== true) emit('', message, true);
}

/**
 * Logs the start of a unit of work.
 *
 * @param message - The line
 */
export function step(message: string): void {
  if (config.quiet !== true) emit(pc.cyan('> '), message);
}

/**
 * Logs something the operator should look at that did not stop the command.
 *
 * @param message - The line
 */
export function warn(message: string): void {
  emit(pc.yellow('warning: '), message);
}

/**
 * Reports the failure a command ended with, the one form every failure takes
 * for a person: `error[<code>]: <message>`, then `hint: <hint>` when the
 * failure carries one.
 *
 * @param code - The failure's stable code
 * @param message - What failed
 * @param hint - What to do next
 */
export function failure(code: string, message: string, hint?: string): void {
  emit(pc.red(`error[${code}]: `), message);
  if (hint !== undefined) emit(pc.cyan('hint: '), hint);
}

/**
 * Logs detail shown only under `--verbose`.
 *
 * @param message - The line
 */
export function verbose(message: string): void {
  if (config.verbose === true) emit(pc.dim('debug: '), message);
}
