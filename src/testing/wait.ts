// SPDX-License-Identifier: EUPL-1.2
/** Waiting in a test for a state or a signal, not for a time. */
import { sleep } from '../kernel/time.js';

/**
 * Polls until `done` holds, so a test continues the moment a state is reached
 * and fails with a name for the state when it is not reached in time.
 *
 * @param done - Whether the state is reached
 * @param what - The state, for the failure message
 * @param timeoutMs - How long to wait for it
 * @param pollMs - How long to wait between two looks
 * @throws When the state is not reached in `timeoutMs`
 */
export async function waitUntil(
  done: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 60_000,
  pollMs = 50
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(pollMs);
  }
}

/** A promise a test settles by hand. */
export interface Held {
  until: Promise<void>;
  end: () => void;
  fail: (error: Error) => void;
}

/** Makes a {@link Held}. */
export function held(): Held {
  let end!: Held['end'];
  let fail!: Held['fail'];
  const until = new Promise<void>((resolve, reject) => {
    end = resolve;
    fail = reject;
  });
  return { until, end, fail };
}
