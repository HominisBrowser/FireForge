// SPDX-License-Identifier: EUPL-1.2
/**
 * Keeps the host from sleeping while a long command works. A host that
 * sleeps freezes the browser under test and drops the network, and a display
 * that sleeps stalls painting, so tests go red for reasons the commit did
 * not cause.
 *
 * On macOS a `caffeinate` child holds the display, the system and the disk
 * awake until it is released, and wakes a display that is already asleep. It
 * watches this process, so it also ends when this process is killed. Other
 * platforms have no such helper here: the host's own power settings decide.
 *
 * A display can still be put to sleep by hand while the host is held.
 * {@link wakeDisplay} wakes it again, and only while a hold is active: a
 * command that does not hold the host awake does not touch its display.
 */
import { spawn } from 'node:child_process';

/** A hold on the host's sleep. */
export interface AwakeHold {
  /** The helper holding the host awake, or undefined when nothing holds it. */
  readonly pid: number | undefined;
  /** Lets the host sleep again. Safe to call more than once. */
  release(): void;
}

/**
 * The program that holds a host of `platform` awake for as long as process
 * `pid` lives, or undefined where there is none.
 *
 * @param platform - `process.platform`
 * @param pid - The process the helper watches
 */
export function awakeCommand(
  platform: NodeJS.Platform,
  pid: number
): { command: string; args: string[] } | undefined {
  if (platform !== 'darwin') return undefined;
  // d: display, i: idle sleep, m: disk, s: system sleep on AC power, u: wake the display now.
  return { command: '/usr/bin/caffeinate', args: ['-dimsu', '-w', String(pid)] };
}

const NOTHING: AwakeHold = { pid: undefined, release: () => undefined };

/** The holds this process has taken and not released. */
let holds = 0;

/**
 * Holds the host awake until the returned hold is released or this process
 * ends. It never throws: a host that cannot be held awake is not held.
 *
 * @param platform - The platform to hold (default this one)
 */
export function holdAwake(platform: NodeJS.Platform = process.platform): AwakeHold {
  const helper = awakeCommand(platform, process.pid);
  if (helper === undefined) return NOTHING;
  try {
    const child = spawn(helper.command, helper.args, { stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
    if (child.pid === undefined) return NOTHING;
    holds += 1;
    let released = false;
    return {
      pid: child.pid,
      release: () => {
        if (released) return;
        released = true;
        holds -= 1;
        child.kill('SIGTERM');
      },
    };
  } catch {
    return NOTHING;
  }
}

/**
 * Wakes a sleeping display, while this process holds the host awake. It
 * never throws.
 *
 * @param platform - The platform (default this one)
 * @returns Whether a helper was started
 */
export function wakeDisplay(platform: NodeJS.Platform = process.platform): boolean {
  if (holds === 0 || platform !== 'darwin') return false;
  try {
    const child = spawn('/usr/bin/caffeinate', ['-u', '-t', '5'], { stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
    return child.pid !== undefined;
  } catch {
    return false;
  }
}
