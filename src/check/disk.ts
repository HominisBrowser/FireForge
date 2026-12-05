// SPDX-License-Identifier: EUPL-1.2
/**
 * The free disk space a gate needs before it starts work. A volume that
 * fills up while a negative control is applied cannot put the engine back, so
 * the gate stops short of that: an entry is not started while a volume it
 * writes to has less free space than the host's floor.
 */
import { diskReader, GIB, gib } from '../kernel/disk.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';

/**
 * The error for the first of `paths` whose volume has less than `minFreeGb`
 * gigabytes free, or undefined when all have room. A volume whose free space
 * cannot be read is not held against the run.
 *
 * @param paths - Directories the work writes to
 * @param minFreeGb - The floor, from `minFreeGb` of the host configuration
 */
export async function diskLow(
  paths: readonly string[],
  minFreeGb: number
): Promise<FireForgeError | undefined> {
  for (const path of new Set(paths)) {
    const free = await diskReader.free(path).catch(() => undefined);
    if (free === undefined || free >= minFreeGb * GIB) continue;
    return new FireForgeError(
      'disk-low',
      `Only ${gib(free)} GB are free on the volume of ${path}; the gate starts no work below ${minFreeGb} GB ("minFreeGb" in host.json).`,
      {
        exitCode: ExitCode.INCONCLUSIVE,
        hint: 'Free disk space, then run "fireforge gate" again; what passed is not run again.',
      }
    );
  }
  return undefined;
}
