// SPDX-License-Identifier: EUPL-1.2
/**
 * Scenes: the screenshots a test lane writes, one PNG per named state of the
 * interface. Two sets of them are compared pixel by pixel, the result is
 * written as a document and as a page with the pictures side by side, and
 * the sets of verified commits are kept per host to compare later ones with.
 */
export {
  compareScenes,
  describeCounts,
  sceneCounts,
  sceneFile,
  sceneNames,
  type ScenesDocument,
  scenesDocument,
} from './compare.js';
export { renderScenesPage } from './page.js';
export { type StoredSet, storedSets, storeScenes } from './store.js';
