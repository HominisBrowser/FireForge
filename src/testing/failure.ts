// SPDX-License-Identifier: EUPL-1.2
/** Readers of the error a promise fails with, for a test that looks at more than one part of it. */
import type { FireForgeError } from '../kernel/errors.js';

/** The error a promise fails with; throws when it does not fail. */
export async function failure(promise: Promise<unknown>): Promise<FireForgeError> {
  return promise.then(
    () => {
      throw new Error('expected a failure');
    },
    (error: unknown) => error as FireForgeError
  );
}

/** The code of the error a promise fails with, or `none` when it does not fail. */
export async function failureCode(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => 'none',
    (error: unknown) => (error as FireForgeError).code
  );
}
