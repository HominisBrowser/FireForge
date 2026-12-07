// SPDX-License-Identifier: EUPL-1.2
/**
 * The two composed judgements. `check` is the static one: status, verify,
 * lint, typecheck, component validation, design tokens and the project's
 * own steps, as one result. `gate` is `check` plus a build and the declared
 * tests on a clean committed tree; a pass moves `refs/fireforge/verified`.
 */
export { type Affected, affectedJson, affectedTests, renderAffected } from './affected.js';
export { checkJson, renderCheck, renderCheckSummary, runCheck } from './check.js';
export { runGate } from './gate.js';
export { acceptGate } from './gateAccept.js';
export {
  gateFailure,
  gateVerdict,
  owedJson,
  renderDeep,
  renderGate,
  renderLanes,
  renderOwed,
} from './gateReport.js';
export { diffScenes, renderScenes } from './gateScenes.js';
export { detachGate, type GateStatus, gateStatus } from './gateStatus.js';
export type { RefMove } from './gateTurn.js';
export { readCallMs } from './hostSpeed.js';
export { DEEP_REF, runningEntryJson, VERIFIED_REF } from './record.js';
export { clearAfterGate, clearingJson, clearWorktrees, renderClearing } from './worktreeClear.js';
export {
  listProjectWorktrees,
  type WorktreeCommand,
  type WorktreeGate,
  type WorktreeRow,
} from './worktrees.js';
