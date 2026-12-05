// SPDX-License-Identifier: EUPL-1.2
/** `test`: how `fireforge test` treats the host and reads harness output. */
import { s } from '../../kernel/schema.js';
import { validRegExp } from './common.js';

/** The `test` section. Every key is optional. */
export const testSection = s
  .object({
    mochitestPorts: s
      .enum(['fixed', 'auto'])
      .describe(
        'auto lets a run use other mochitest server ports while the usual ones are taken, where the harness can move; fixed keeps the usual ports and makes runs that need them take turns'
      )
      .default('auto'),
    harnessFailurePatterns: s
      .array(s.string({ min: 1 }).refine(validRegExp), { min: 1 })
      .describe(
        'Regular expressions of output lines meaning the browser failed before any test ran; such a run reads crash, not no-tests'
      )
      .optional(),
  })
  .describe('Test command settings');
