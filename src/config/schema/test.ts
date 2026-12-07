// SPDX-License-Identifier: EUPL-1.2
/** `test`: how `fireforge test` treats the host and reads harness output. */
import { s } from '../../kernel/schema.js';
import { enginePath, text, validRegExp } from './common.js';

/** The `test` section. Every key is optional. */
export const testSection = s
  .object({
    mochitestPorts: s
      .enum(['fixed', 'auto'])
      .describe(
        'auto lets a run use other mochitest server ports while the usual ones are taken, where the harness can move; fixed keeps the usual ports and makes runs that need them take turns'
      )
      .default('auto'),
    browsers: s
      .int({ min: 1 })
      .describe(
        'How many headless browsers "fireforge test" spreads its files over at once in one workspace, each with a chunk of them; 1 runs one harness at a time; --browsers overrides it'
      )
      .default(1),
    affected: s
      .array(
        s.object({
          paths: s
            .array(text, { min: 1 })
            .describe(
              'Globs of project paths (a pattern without a slash matches a file name at any depth): a change to one makes the tests affected'
            ),
          tests: s
            .array(enginePath, { min: 1 })
            .describe(
              'Engine-relative test files, directories, manifests or globs that a change to one of the paths affects'
            ),
        }),
        { min: 1 }
      )
      .describe(
        'Product code that no declared control reaches, mapped to the tests that guard it: "fireforge test --affected" runs those tests when a path changed'
      )
      .optional(),
    harnessFailurePatterns: s
      .array(s.string({ min: 1 }).refine(validRegExp), { min: 1 })
      .describe(
        'Regular expressions of output lines meaning the browser failed before any test ran; such a run reads crash, not no-tests'
      )
      .optional(),
  })
  .describe('Test command settings');
