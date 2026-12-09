// SPDX-License-Identifier: EUPL-1.2
/**
 * The `fireforge.json` schema: the sum of the sections, each declared in its
 * own file by the feature it configures. A section whose keys are all
 * optional is filled with its defaults when absent, so a reader never tests
 * for the block before reading a key.
 */
import { type Infer, s, type Schema } from '../../kernel/schema.js';
import { gateSection } from './gate.js';
import { patchLintSection } from './lint.js';
import {
  buildAuditSection,
  buildSection,
  checkSection,
  exportQueueSection,
  firefoxSection,
  identityKeys,
  modeKey,
  modeProblem,
  patchPolicySection,
  sourceSection,
  testSection,
  toolchainsSection,
  typecheckSection,
  wireSection,
  workspaceSection,
  worktreeSection,
} from './sections.js';

/** A section that is filled with its own defaults when absent. */
function filled<T>(section: Schema<T>): Schema<T> {
  return section.default(section.parse({}));
}

/** The whole of `fireforge.json`. */
export const configSchema = s
  .object({
    ...identityKeys,
    mode: modeKey,
    source: sourceSection.optional(),
    firefox: firefoxSection,
    build: buildSection.optional(),
    buildAudit: buildAuditSection.optional(),
    test: filled(testSection),
    patchLint: filled(patchLintSection),
    patchPolicy: patchPolicySection.optional(),
    typecheck: typecheckSection.optional(),
    check: filled(checkSection),
    gate: gateSection.optional(),
    exportQueue: filled(exportQueueSection),
    externalToolchains: toolchainsSection.optional(),
    wire: filled(wireSection),
    workspace: filled(workspaceSection),
    worktree: filled(worktreeSection),
  })
  .refine(modeProblem);

/** A validated `fireforge.json`, defaults applied. */
export type FireForgeConfig = Infer<typeof configSchema>;
