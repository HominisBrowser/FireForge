// SPDX-License-Identifier: EUPL-1.2
/**
 * The kind of login session a test ran in. On macOS a remote session reaches
 * neither the login keychain nor all of the screen, so a test that passed on
 * the desktop can be red there without any mutation: its pass is no baseline
 * of a control that runs there, which would read as caught.
 */
import { run } from './spawn.js';

let session: Promise<string | undefined> | undefined;

/**
 * The kind of login session this process runs in, as macOS names it: `Aqua`
 * on the desktop, `Background` over SSH. Elsewhere there is one kind.
 *
 * @returns The name, or undefined when macOS does not say: that equals no session, itself included
 */
export function loginSession(): Promise<string | undefined> {
  session ??= readLoginSession();
  return session;
}

async function readLoginSession(): Promise<string | undefined> {
  if (process.platform !== 'darwin') return process.platform;
  try {
    const { exitCode, stdout } = await run('/bin/launchctl', ['managername'], { timeoutMs: 5_000 });
    return exitCode === 0 && stdout.trim() !== '' ? stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}
