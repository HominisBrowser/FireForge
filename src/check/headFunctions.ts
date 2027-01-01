// SPDX-License-Identifier: EUPL-1.2
/**
 * Which tests a change inside a function of a loaded script reaches. A head
 * lands in the scope of the test that loads it, where the test and the other
 * heads use its functions by name. So a change inside one top-level function
 * can reach a test only when the test, or a file it reads, mentions the
 * function's name, or that of a function of its heads that mentions it, and
 * so on.
 *
 * What counts as a mention is in `scriptNames.ts`. Everything that could reach a
 * function without writing its name makes the change count as a whole:
 *
 * - code outside the top-level functions changed, or mentions one that the
 *   change reaches, and so runs or passes it on while the head loads;
 * - the function shares its name with one of another head, with a global or
 *   with what the test harness calls;
 * - a script uses its scope other than by a written name (`this[name]`,
 *   `init(this)`), or runs code from text;
 * - a script is loaded into an object that is neither the scope nor written
 *   out and used by written names alone, the name of the changed one is
 *   written outside a load, or one the test loads is not held here.
 */
import { basename, dirname } from 'node:path/posix';

import { asText, blobsAt, type Context, type Narrow, readingOf } from './proofContext.js';
import { partCode, type ScriptNames, scriptNames, wordsOf } from './scriptNames.js';

/**
 * Names the harness of a mochitest or an xpcshell test calls in the scope of
 * a test, or puts there for its own use: a head that declares one changes
 * what runs without a mention of it.
 */
const HARNESS = new Set(
  (
    'test generatorTest finish info ok is isnot isfuzzy record executeSoon registerCleanupFunction ' +
    'waitForExplicitFinish waitForFocus waitForClipboard requestLongerTimeout requestCompleteLog ' +
    'expectAssertions expectUncaughtException ignoreAllUncaughtExceptions add_task add_test add_setup ' +
    'export_assertions legible_exception schedulePreciseGCAndForceCC load print dump quit gc'
  ).split(' ')
);
const isHarness = (name: string): boolean =>
  HARNESS.has(name) || /^(?:_|do_|run_|todo)/.test(name) || name in globalThis;

/**
 * Whether a script can reach a function of its scope unwritten, given the
 * relays of every head and the objects they load into: it hands its scope to something else, or uses a
 * relay other than by handing it the scope, which may load into any object.
 */
function opaqueAmong(
  names: ScriptNames,
  relays: ReadonlyMap<string, number>,
  targets: ReadonlySet<string>
): boolean {
  if (names.opaque) return true;
  // An object one script loads into can be read by a computed name, or handed on, in any other.
  if ([...targets].some((target) => names.loose.has(target))) return true;
  if (names.handed.some(([name, place]) => relays.get(name) !== place)) return true;
  return [...relays.keys()].some((relay) => {
    const handed = names.handed.filter(([name]) => name === relay).length;
    const declared = names.functions.has(relay) ? 1 : 0;
    return (names.mentions.get(relay) ?? 0) !== handed + declared;
  });
}

/** Whether a text writes a file's name as an address or a part of markup does, not as a word of a sentence. */
function addresses(text: string, name: string): boolean {
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    const before = text.charAt(at - 1);
    const after = text.charAt(at + name.length);
    if (/^["'`=(/\\]?$/.test(before) && /^["'`)?#>]?$/.test(after)) return true;
  }
  return false;
}

/** What a change of one head reaches among the heads loaded with it. */
interface HeadReach {
  /** The relays of the heads. */
  relays: Map<string, number>;
  /** The objects the heads load scripts into. */
  targets: Set<string>;
  /** The names the heads use other than by a name written after them. */
  loose: Set<string>;
  /** The strings of the heads, and what is known of the file names in them. */
  strings: string;
  named: Map<string, boolean>;
  /** By changed function, the functions of the heads that reach it, itself included. */
  reach: Map<string, Set<string>>;
}

/** The top-level functions that differ between two versions of a script; undefined when anything else does. */
function changedFunctions(before: ScriptNames, after: ScriptNames): string[] | undefined {
  if (partCode(before.rest) !== partCode(after.rest)) return undefined;
  return [...new Set([...before.functions.keys(), ...after.functions.keys()])].filter(
    (name) => partCode(before.functions.get(name)) !== partCode(after.functions.get(name))
  );
}

/** What a changed head reaches among the heads loaded with it; undefined when it counts whole. */
function headReach(
  versions: ReadonlyMap<string, readonly ScriptNames[]>,
  path: string
): HeadReach | undefined {
  const [before, after] = versions.get(path) ?? [];
  const changed = before && after && changedFunctions(before, after);
  if (changed === undefined) return undefined;
  const heads = [...versions.values()].flat();
  const relays = new Map<string, number>();
  for (const [name, place] of heads.flatMap((head) => [...head.relays])) {
    if ((relays.get(name) ?? place) !== place) return undefined;
    relays.set(name, place);
  }
  const name = basename(path);
  const targets = new Set(heads.flatMap((head) => [...head.targets]));
  if (heads.some((head) => opaqueAmong(head, relays, targets))) return undefined;
  if (heads.some((head) => head.strings.some((text) => addresses(text, name)))) return undefined;
  const others = [...versions].flatMap(([other, names]) => (other === path ? [] : names));
  const reach = new Map<string, Set<string>>();
  for (const start of changed) {
    if (others.some((head) => head.functions.has(start))) return undefined;
    const reached = new Set([start]);
    // A set yields what is added to it while it is read.
    for (const callee of reached) {
      if (isHarness(callee) || heads.some((head) => head.rest.mentions.has(callee))) {
        return undefined;
      }
      for (const { functions } of heads) {
        for (const [caller, { mentions }] of functions) {
          if (mentions.has(callee)) reached.add(caller);
        }
      }
    }
    reach.set(start, reached);
  }
  const strings = heads.flatMap((head) => head.strings).join('\n');
  const loose = new Set(heads.flatMap((head) => [...head.loose]));
  return { relays, targets, loose, strings, named: new Map(), reach };
}

/** Each script as both trees hold it, one reading when they agree; undefined when one does not parse or is on neither tree. */
async function versionsOf(
  context: Context,
  trees: { proof: string; head: string },
  paths: readonly string[]
): Promise<Map<string, ScriptNames[]> | undefined> {
  const versions = new Map<string, ScriptNames[]>();
  for (const tree of [trees.proof, trees.head]) {
    for (const [path, bytes] of await blobsAt(context, tree, paths)) {
      if (bytes === undefined) continue;
      const text = asText(bytes);
      const reading = text === null ? undefined : readingOf(context, text);
      if (reading === undefined) return undefined;
      reading.names ??= scriptNames(reading.script);
      versions.set(path, [...(versions.get(path) ?? []), reading.names]);
    }
  }
  return paths.every((path) => versions.has(path)) ? versions : undefined;
}

/**
 * The changed functions of a script that a test reaches, by name and sorted:
 * none when it reaches no change. Undefined when the change counts whole.
 *
 * @param context - The judgement's context
 * @param trees - The tree the change starts from and the tree it ends in
 * @param narrow - What the test reaches on both
 * @param of - The repository paths of the test and of the changed file
 */
export async function functionsReached(
  context: Context,
  trees: { proof: string; head: string },
  narrow: Narrow,
  of: { test: string; path: string }
): Promise<string[] | undefined> {
  const { test, path } = of;
  if (path === test || narrow.unread || !narrow.scripts.has(path)) return undefined;
  // The harness loads `head.js` from beside a mochitest: one not held here comes with Firefox, and is not read.
  if (!narrow.scripts.has(`${dirname(test)}/head.js`)) return undefined;
  const heads = [...narrow.scripts].filter((script) => script !== test).sort();
  const key = ['functions', trees.proof, trees.head, path, ...heads].join('\0');
  let reading = context.changes.get(key) as Promise<HeadReach | undefined> | undefined;
  if (reading === undefined) {
    reading = versionsOf(context, trees, heads).then(
      (versions) => versions && headReach(versions, path)
    );
    context.changes.set(key, reading);
  }
  const head = await reading;
  const own = (await versionsOf(context, trees, [test]))?.get(test);
  if (head === undefined || own === undefined) return undefined;
  const name = basename(path);
  const unclear = own.some(
    (names) =>
      names.relays.size > 0 ||
      [...names.targets].some((target) => head.loose.has(target)) ||
      opaqueAmong(names, head.relays, head.targets) ||
      names.strings.some((text) => addresses(text, name))
  );
  if (unclear) return undefined;
  const mentioned = new Set(own.flatMap((names) => [...names.mentions.keys()]));
  // What the test or a head names but does not load into its scope is read as plain text.
  const ownStrings = own.flatMap((names) => names.strings).join('\n');
  const inCode = (file: string): boolean => {
    const wanted = basename(file);
    const known = head.named.get(wanted) ?? head.strings.includes(wanted);
    head.named.set(wanted, known);
    return known || ownStrings.includes(wanted);
  };
  const others = [...narrow.files].filter((file) => !narrow.scripts.has(file));
  for (let round = others.filter(inCode); round.length > 0;) {
    const left = others.filter((file) => !round.includes(file));
    const found = new Set<string>();
    for (const tree of [trees.proof, trees.head]) {
      for (const bytes of (await blobsAt(context, tree, round)).values()) {
        const text = bytes === undefined ? null : asText(bytes);
        if (text === null) continue;
        if (addresses(text, name)) return undefined;
        for (const word of wordsOf(text)) mentioned.add(word);
        for (const file of left) if (text.includes(basename(file))) found.add(file);
      }
    }
    others.splice(0, others.length, ...left);
    round = [...found];
  }
  return [...head.reach]
    .filter(([, reached]) => [...reached].some((one) => mentioned.has(one)))
    .map(([changed]) => changed)
    .sort();
}
