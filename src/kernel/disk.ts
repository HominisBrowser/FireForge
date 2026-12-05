// SPDX-License-Identifier: EUPL-1.2
/**
 * Where commands read how much space a volume has free before they start
 * work that must be able to finish: a gate entry, a negative control's
 * mutation, a workspace's build. It is one object so that tests give every
 * volume room, whatever disk they run on. This module imports nothing of the
 * project, so loading it loads nothing else.
 */
import { statfs } from 'node:fs/promises';

/** Bytes in a gibibyte. */
export const GIB = 1024 ** 3;

/** `bytes` in gibibytes, to one decimal. */
export const gib = (bytes: number): string => (bytes / GIB).toFixed(1);

/** The reader of a volume's free space. */
export const diskReader: {
  /** Bytes an unprivileged process can still write to the volume of `path`; undefined when it cannot be read. */
  free: (path: string) => Promise<number | undefined>;
} = {
  free: async (path) => {
    try {
      const stats = await statfs(path);
      return stats.bavail * stats.bsize;
    } catch {
      return undefined;
    }
  },
};
