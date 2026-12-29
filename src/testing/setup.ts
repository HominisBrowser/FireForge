// SPDX-License-Identifier: EUPL-1.2
/**
 * Runs before every test. The gate, a negative control and the pool read how
 * much disk space is free before they start work, and the gate reads how
 * fast the host runs git and how loaded it is; the tests must come out the same on a disk that is
 * nearly full and on a host that is slow or busy, so every volume reads as
 * having room and every host as fast and quiet unless a test says otherwise. The engine scanner
 * is compiled into a directory of the tests, not into the user's cache. Only
 * the readers are imported and what they load: the git module, the package's
 * own location and the kernel.
 * `vitest.config.ts` gives the tests a home that does not exist; the variables
 * that lead past it are dropped here.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach } from 'vitest';

import { loadReader } from '../check/hostLoad.js';
import { scannerCache } from '../git/scan.js';
import { speedReader } from '../git/speed.js';
import { diskReader } from '../kernel/disk.js';

const ROOMY = 1024 ** 4;

/** One compiled engine scanner for every test run, not one per test. */
const SCANNER_CACHE = join(tmpdir(), 'fireforge-tests-scanner');

/** A git call on a healthy host, in milliseconds. */
const FAST_CALL_MS = 9;

for (const name of Object.keys(process.env)) {
  if (name.startsWith('FIREFORGE_') || name === 'XDG_CONFIG_HOME' || name === 'GIT_CONFIG_GLOBAL') {
    Reflect.deleteProperty(process.env, name);
  }
}

beforeEach(() => {
  diskReader.free = () => Promise.resolve(ROOMY);
  speedReader.callMs = () => Promise.resolve(FAST_CALL_MS);
  speedReader.pause = () => Promise.resolve();
  loadReader.sample = () => ({ load: 1, cpus: 4 });
  loadReader.busiest = () => Promise.resolve(undefined);
  scannerCache.directory = () => SCANNER_CACHE;
});
