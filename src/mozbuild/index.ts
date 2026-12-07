// SPDX-License-Identifier: EUPL-1.2
export type { NewJarEntry } from './jar.js';
export { findJarEntries, insertJarEntry, parseJar, updateJarEntries } from './jar.js';
export type { MozBuildList } from './mozbuild.js';
export {
  addToMozBuildList,
  findMozBuildLists,
  mozBuildChangesInstallsOnly,
  mozBuildEntryChanges,
  mozBuildSortViolations,
  mozBuildTestManifests,
  parseMozBuild,
  removeFromMozBuildList,
} from './mozbuild.js';
export type { TestFlavor } from './paths.js';
export {
  manifestKind,
  resolveManifestPath,
  TEST_MANIFEST_VARIABLES,
  testManifestFlavor,
} from './paths.js';
export { manifestReferences, manifestReferencesFile } from './references.js';
export type { NewTest, TestManifest } from './testManifest.js';
export {
  addTest,
  defaultValue,
  FILE_KEYS,
  installedPaths,
  listTests,
  manifestPrefs,
  newTestManifest,
  parseTestManifest,
  removeTest,
  supportUsers,
} from './testManifest.js';
export type { Placement } from './text.js';
export { compareBytes } from './text.js';
