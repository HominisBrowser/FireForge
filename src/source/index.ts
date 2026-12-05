// SPDX-License-Identifier: EUPL-1.2
/**
 * Source mode: the project's owned files are tracked files under the source
 * root (`<source>/<path>` supplies engine file `<path>`), an upstream file
 * is touched only after its override record captures its upstream identity,
 * and the patch queue is generated output.
 *
 * Every function reads the checkout's working files directly (tracked files
 * and untracked files git does not ignore) and judges them against the
 * pristine repository it is handed (the engine's `Pristine`), which it only
 * reads.
 */
export { type Adopted, adoptTrees } from './adopt.js';
export { sourceChanges, type SourceStatus, sourceStatus, verifySource } from './changes.js';
export { materializedFromCommit } from './consumed.js';
export {
  override,
  readSourceFile,
  requireSourceMode,
  restore,
  updateOverride,
  writeSourceFile,
} from './edit.js';
export { planQueueExport, type QueueExportPlan } from './export.js';
export { exportedPatchName } from './groups.js';
export {
  materialize,
  type MaterializeResult,
  recordDeployment,
  unaccountedByLedger,
} from './materialize.js';
export {
  completedAttributes,
  installMergeDriver,
  JUDGED_MARKER,
  MERGE_DRIVER,
  mergeDriverCommand,
  missingDriverProgram,
  runMergeDriver,
  staleMergeDrivers,
} from './merge.js';
export {
  parsePreviousWaivers,
  parseScopeDecisions,
  PREVIOUS_MERGE_DRIVER,
  PREVIOUS_METADATA_FILES,
  type PreviousWaiver,
  upgradeAttributes,
  upgradeRecord,
} from './previous.js';
export { ancestorsOf } from './records.js';
export { refreshPin } from './refresh.js';
