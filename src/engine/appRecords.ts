// SPDX-License-Identifier: EUPL-1.2
/**
 * What macOS keeps about application bundles. It records every bundle that is
 * started or registered by its path, and keeps the record when the bundle is
 * deleted. A browser starts its page processes from a helper bundle inside its
 * own, and each such start takes over 100 ms longer while the helper has no
 * record. So the helpers of a bundle FireForge makes are registered, and the
 * records of one it deletes are dropped.
 *
 * All of it only saves time: a record that cannot be written fails nothing.
 */
import { join } from 'node:path';

import { toError } from '../kernel/errors.js';
import { exists, listDir } from '../kernel/fs.js';
import { verbose } from '../kernel/log.js';
import { run } from '../kernel/process/spawn.js';

const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
/** How long the tool may take: it answers within milliseconds or hangs with the service behind it. */
const TIMEOUT_MS = 10_000;

/** The bundles with an `Info.plist` directly in a directory; macOS records no other. */
async function bundlesIn(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const { name, kind } of await listDir(dir)) {
    const bundle = join(dir, name);
    if (kind === 'directory' && name.endsWith('.app') && (await exists(infoOf(bundle)))) {
      found.push(bundle);
    }
  }
  return found;
}

const infoOf = (bundle: string): string => join(bundle, 'Contents', 'Info.plist');

/** The helper bundles of an application, which it starts its other processes from. */
const helpersOf = (app: string): Promise<string[]> => bundlesIn(join(app, 'Contents', 'MacOS'));

async function lsregister(args: readonly string[], bundles: readonly string[]): Promise<void> {
  if (bundles.length === 0) return;
  const ran = await run(LSREGISTER, [...args, ...bundles], { timeoutMs: TIMEOUT_MS });
  if (ran.exitCode !== 0) {
    verbose(`lsregister ended with ${ran.exitCode}: ${ran.stderr.trim().split('\n')[0] ?? ''}`);
  }
}

async function onMac(body: () => Promise<void>): Promise<void> {
  if (process.platform !== 'darwin') return;
  try {
    await body();
  } catch (error: unknown) {
    verbose(`The application records of macOS stay as they are: ${toError(error).message}`);
  }
}

/**
 * Registers the helpers of every application in a directory. It never throws.
 *
 * @param dir - The directory that holds the bundles, such as `dist` of an object directory
 */
export const registerHelpers = (dir: string): Promise<void> =>
  onMac(async () => {
    const helpers: string[] = [];
    for (const app of await bundlesIn(dir)) helpers.push(...(await helpersOf(app)));
    await lsregister([], helpers);
  });

/**
 * Drops the records of every application in a directory and of their helpers.
 * Call it before the bundles are deleted. It never throws.
 *
 * @param dir - The directory that holds the bundles
 */
export const forgetApps = (dir: string): Promise<void> =>
  onMac(async () => {
    const apps = await bundlesIn(dir);
    const all: string[] = [];
    for (const app of apps) all.push(app, ...(await helpersOf(app)));
    await lsregister(['-u'], all);
  });

/**
 * Drops the records of everything a build holds, as {@link forgetApps} does:
 * the applications, and the helpers of the flat folder beside them.
 *
 * @param dist - The `dist` of an object directory
 */
export async function forgetBuild(dist: string): Promise<void> {
  await forgetApps(dist);
  await forgetApps(join(dist, 'bin'));
}
