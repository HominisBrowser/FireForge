// SPDX-License-Identifier: EUPL-1.2
/**
 * Processes: running programs, identifying them exactly, listing them, and
 * owning the tree a program starts.
 */
export { holdAwake, wakeDisplay } from './awake.js';
export { startDetached } from './detach.js';
export {
  isIdentityAlive,
  isProcessAlive,
  isProcessGroupAlive,
  listProcesses,
  ownIdentity,
  processHasExited,
  type ProcessIdentity,
  snapshotProcesses,
  terminateByIdentity,
} from './identity.js';
export { commandNamesRoot } from './listing.js';
export { backgroundCommand } from './priority.js';
export { findExecutable, onProcessGroup, run, runBytes } from './spawn.js';
export type { ProcessOwnership } from './tree.js';
