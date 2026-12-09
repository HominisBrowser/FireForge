// SPDX-License-Identifier: EUPL-1.2
/**
 * Runs before every test. The gate, a negative control and the pool read how
 * much disk space is free before they start work, and the gate reads how
 * fast the host runs git; the tests must come out the same on a disk that is
 * nearly full and on a host that is slow, so every volume reads as having
 * room and every host as fast unless a test says otherwise. It imports only
 * the readers and what they load, which is the git module and the kernel.
 */
import { beforeEach } from 'vitest';

import { speedReader } from '../git/speed.js';
import { diskReader } from '../kernel/disk.js';

const ROOMY = 1024 ** 4;

/** A git call on a healthy host, in milliseconds. */
const FAST_CALL_MS = 9;

beforeEach(() => {
  diskReader.free = () => Promise.resolve(ROOMY);
  speedReader.callMs = () => Promise.resolve(FAST_CALL_MS);
  speedReader.pause = () => Promise.resolve();
});
