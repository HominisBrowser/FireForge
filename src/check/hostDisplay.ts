// SPDX-License-Identifier: EUPL-1.2
/**
 * Whether a display of this host is awake. A display that sleeps stalls
 * painting, also for a browser without a window, so the host watch reads it
 * beside the network.
 *
 * It is read on macOS from the root power domain (whether graphics are on,
 * and whether the lid is closed) and from the display profile (which
 * displays are online, and which sleep). Other platforms give no answer, and
 * neither does a host whose displays cannot be read: an unknown display is
 * never held against a run.
 */
import { run } from '../kernel/process/index.js';

/** How long one reading may take. */
const READ_TIMEOUT_MS = 5_000;
/** The graphics bit of the root power domain's `System Capabilities`. */
const GRAPHICS_CAPABILITY = 0x2;

const property = (text: string, key: string): string | undefined =>
  new RegExp(`"${key}"\\s*=\\s*([^\\n]+)`).exec(text)?.[1]?.trim();

interface Display {
  asleep: boolean;
  internal: boolean;
}

/** The displays `system_profiler SPDisplaysDataType` lists as online: each is a name line and its rows. */
function onlineDisplays(profile: string): Display[] {
  const entries: (Display & { online: boolean })[] = [];
  for (const line of profile.split('\n')) {
    const row = line.trim();
    if (/^[^:]+:$/.test(row)) entries.push({ online: false, asleep: false, internal: false });
    const entry = entries.at(-1);
    if (entry === undefined) continue;
    if (row === 'Online: Yes') entry.online = true;
    else if (row === 'Display Asleep: Yes') entry.asleep = true;
    else if (row === 'Connection Type: Internal') entry.internal = true;
  }
  return entries.filter((entry) => entry.online);
}

/**
 * Whether a display is awake: graphics on, and a display online that neither
 * sleeps nor sits behind a closed lid. A closed lid takes out only the
 * built-in panel, so a docked laptop keeps its external display.
 *
 * @param rootDomain - `ioreg -r -k AppleClamshellState -d1`, or undefined when it could not be read
 * @param profile - `system_profiler SPDisplaysDataType`, or undefined when it could not be read
 * @returns Undefined when nothing readable says either way
 */
export function displayAwake(
  rootDomain: string | undefined,
  profile: string | undefined
): boolean | undefined {
  const capabilities =
    rootDomain === undefined ? undefined : property(rootDomain, 'System Capabilities');
  if (
    capabilities !== undefined &&
    /^\d+$/.test(capabilities) &&
    (Number(capabilities) & GRAPHICS_CAPABILITY) === 0
  ) {
    return false;
  }
  const lidClosed =
    rootDomain !== undefined && property(rootDomain, 'AppleClamshellState') === 'Yes';
  if (profile === undefined) return undefined;
  const displays = onlineDisplays(profile);
  // A profile that names no online display may be one this reader does not understand.
  if (displays.length === 0) return undefined;
  return displays.some((display) => !display.asleep && !(lidClosed && display.internal));
}

/** A host program's output, or undefined when it failed or took too long. */
async function reading(program: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const result = await run(program, args, { timeoutMs: READ_TIMEOUT_MS, timeoutIsResult: true });
    return result.exitCode === 0 && !result.timedOut && !result.truncated
      ? result.stdout
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a display of this host is awake right now.
 *
 * @param platform - The platform to read (default this one)
 * @returns Undefined off macOS, and when the displays could not be read
 */
export async function readDisplayAwake(
  platform: NodeJS.Platform = process.platform
): Promise<boolean | undefined> {
  if (platform !== 'darwin') return undefined;
  return displayAwake(
    await reading('/usr/sbin/ioreg', ['-r', '-k', 'AppleClamshellState', '-d1']),
    await reading('/usr/sbin/system_profiler', ['SPDisplaysDataType'])
  );
}
