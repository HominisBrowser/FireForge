// SPDX-License-Identifier: EUPL-1.2
/** How a lint run asks the `typecheck.projects` about the owned test files. */
import { join } from 'node:path';

import { FireForgeError } from '../kernel/errors.js';
import type { LintOptions } from '../lint/run.js';
import type { LintSubject } from '../mode/changes.js';
import { requireCurrentTyping } from '../mode/workspace.js';
import type { Project } from '../project/project.js';
import { checkTestTypes } from '../typecheck/typecheck.js';

/**
 * The question {@link LintOptions.testTypes} asks, without a workspace: a
 * source-mode engine is served to the compiler from the checkout and the
 * pristine repository.
 *
 * @param project - The project
 * @param subject - What the run judges. The projects read a patch-mode `engine/` itself, so a run
 *   over the stored queue has nothing to ask.
 */
export function testTypes(project: Project, subject: LintSubject): LintOptions['testTypes'] {
  if (project.config.typecheck === undefined) return undefined;
  return async (tests) => {
    try {
      await requireCurrentTyping(project);
    } catch (error: unknown) {
      if (!(error instanceof FireForgeError) || error.code !== 'furnace-typing-drift') throw error;
      return [{ message: `${error.message} ${error.hint ?? ''}`.trimEnd() }];
    }
    const { config, root } = project;
    const request = { config, projectRoot: root, engineDir: join(root, 'engine') };
    return checkTestTypes({ ...request, engine: subject.engine }, tests);
  };
}
