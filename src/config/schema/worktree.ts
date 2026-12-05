// SPDX-License-Identifier: EUPL-1.2
/** `worktree`: when the repository's landed worktrees and merged branches are removed. */
import { s } from '../../kernel/schema.js';

/** The `worktree` section. Every key is optional. */
export const worktreeSection = s
  .object({
    clear: s
      .enum(['manual', 'after-gate'])
      .describe(
        'When landed, clean, idle worktrees and merged branches are removed: "manual" only by "fireforge worktree clear", "after-gate" also as the last step of a full gate that ends verified'
      )
      .default('manual'),
  })
  .describe('Worktree settings');
