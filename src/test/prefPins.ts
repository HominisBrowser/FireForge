// SPDX-License-Identifier: EUPL-1.2
/**
 * Command-line prefs a manifest overrides. The mochitest harness applies the
 * `prefs` of a test's manifest (its `[DEFAULT]` section and the test's own)
 * over the prefs of the command line, so a `--setpref=<name>=<value>` whose
 * name a selected test's manifest pins to another value never takes effect,
 * and the run says nothing. This reads the manifests the dispatch already
 * reads and names each such pref.
 *
 * Only the mochitest harness is judged. A pin a manifest inherits from the
 * manifest that includes it is not read, so a pref this reports as lost is
 * lost, and one it does not report may still be.
 */
import { join, posix } from 'node:path';

import { listDir, readTextIfExists } from '../kernel/fs.js';
import { testManifestFlavor } from '../mozbuild/paths.js';
import { listTests, manifestPrefs } from '../mozbuild/testManifest.js';

/** How far above a test its manifest may sit, as the planner reads them. */
const MANIFEST_DEPTH = 4;

/** A command-line pref that a manifest overrides. */
export interface LostPref {
  name: string;
  /** The value the command line gave. */
  given: string;
  /** The value the manifest pins. */
  pinned: string;
  manifest: string;
  /** The line of the pin, counted from 1. */
  line: number;
  /** The test whose own section pins it; undefined for a `[DEFAULT]` pin. */
  test: string | undefined;
}

const SETPREF = /^--setpref=([^=]+)=(.*)$/;

/** The prefs `--setpref` arguments give, by name; a later one of the same name wins. */
function givenPrefs(machArgs: readonly string[]): Map<string, string> {
  const given = new Map<string, string>();
  for (const arg of machArgs) {
    const match = SETPREF.exec(arg);
    if (match?.[1] !== undefined) given.set(match[1], match[2] ?? '');
  }
  return given;
}

/**
 * The mochitest manifests in a test's directory and the few above it that list the test.
 *
 * @param engineDir - The workspace's engine
 * @param test - The engine-relative test file
 * @param texts - The manifests read so far, which it adds to
 */
export async function listingManifests(
  engineDir: string,
  test: string,
  texts: Map<string, string | undefined>
): Promise<{ path: string; text: string }[]> {
  const found: { path: string; text: string }[] = [];
  let dir = posix.dirname(test);
  for (let depth = 0; depth < MANIFEST_DEPTH && dir !== '.' && dir !== ''; depth += 1) {
    for (const entry of await listDir(join(engineDir, dir))) {
      const path = `${dir}/${entry.name}`;
      const flavor = testManifestFlavor(path);
      if (entry.kind !== 'file' || flavor === undefined || flavor === 'xpcshell') continue;
      if (!texts.has(path)) texts.set(path, await readTextIfExists(join(engineDir, path)));
      const text = texts.get(path);
      if (text !== undefined && listTests(path, text).includes(test)) found.push({ path, text });
    }
    dir = posix.dirname(dir);
  }
  return found;
}

/**
 * The `--setpref` arguments a selected mochitest's manifest pins to another
 * value. A pin to the value the command line gives is no conflict.
 *
 * @param engineDir - The workspace's engine
 * @param tests - The planned tests with their suites
 * @param machArgs - The caller's mach arguments
 * @returns Each lost pref once per pin, in the order the tests are
 */
export async function lostPrefs(
  engineDir: string,
  tests: readonly { path: string; suite: string }[],
  machArgs: readonly string[]
): Promise<LostPref[]> {
  const given = givenPrefs(machArgs);
  if (given.size === 0) return [];
  const texts = new Map<string, string | undefined>();
  const lost = new Map<string, LostPref>();
  for (const test of tests.filter((entry) => entry.suite === 'mochitest')) {
    for (const manifest of await listingManifests(engineDir, test.path, texts)) {
      for (const pin of manifestPrefs(manifest.path, manifest.text)) {
        const value = given.get(pin.name);
        if (value === undefined || value === pin.value) continue;
        if (pin.test !== undefined && pin.test !== test.path) continue;
        lost.set(`${manifest.path}:${pin.line}`, {
          name: pin.name,
          given: value,
          pinned: pin.value,
          manifest: manifest.path,
          line: pin.line,
          test: pin.test,
        });
      }
    }
  }
  return [...lost.values()];
}

/**
 * What a lost pref says on stderr.
 *
 * @param pref - A pref {@link lostPrefs} found
 */
export function describeLostPref(pref: LostPref): string {
  const scope = pref.test === undefined ? '' : ` for ${pref.test}`;
  return (
    `--setpref=${pref.name}=${pref.given} has no effect: ${pref.manifest}:${pref.line} pins ` +
    `${pref.name}=${pref.pinned}${scope}, and the harness applies the manifest's value.`
  );
}
