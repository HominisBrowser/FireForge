// SPDX-License-Identifier: EUPL-1.2
/**
 * `workspace`: what a workspace's engine needs before a command works in it,
 * and what happens to the pool's workspaces on a Firefox the project left.
 */
import { type Infer, s } from '../../kernel/schema.js';
import { enginePath, positive, text, uniqueBy } from './common.js';

const setupStep = s.object({
  name: s
    .string({
      pattern: /^[a-z0-9][a-z0-9-]*$/,
      format: 'lowercase letters, digits and dashes, such as "engine-npm"',
    })
    .describe('Step name shown while it runs and in a failure'),
  command: s
    .array(text, { min: 1 })
    .describe('Argument vector run in the engine directory; the step is done on exit 0'),
  inputs: s
    .array(enginePath)
    .describe('Engine files whose content the step depends on; it runs again when one changes')
    .optional(),
  timeout: positive.describe('Seconds before the step is killed and fails').default(1800),
});

/** One declared setup step. */
export type WorkspaceSetupStep = Infer<typeof setupStep>;

const unique = uniqueBy((step: WorkspaceSetupStep) => step.name, 'step name');

/** The `workspace` section. Every key is optional. */
export const workspaceSection = s
  .object({
    setup: s
      .array(setupStep)
      .refine(unique)
      .describe(
        'Steps run once in the engine of each workspace before a command works in it, such as installing the tools a check step reads'
      )
      .optional(),
    renew: s
      .enum(['auto', 'manual'])
      .describe(
        'Who replaces the pool workspaces left on a Firefox no checkout builds on: "auto" lets a command that needs a build and finds no workspace on the pin remove them first, "manual" leaves them to "fireforge workspace renew"'
      )
      .default('auto'),
  })
  .describe('Workspace settings');
