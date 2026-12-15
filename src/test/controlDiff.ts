// SPDX-License-Identifier: EUPL-1.2
/**
 * The mutation of a negative control, read from its diff: which engine files
 * it changes and how, and everything about a control that can be judged
 * before a workspace is leased.
 *
 * A diff is read in whatever form it was written ({@link parseLoosePatch}):
 * with git's prefixes, with them swapped as `git diff -R` writes them, with
 * none, or with no `diff --git` line. A path in it names an engine file:
 * engine-relative, under `engine/`, absolute inside an engine, or as the
 * checkout holds it under one of the mutation roots (the source root, a
 * component directory). Several sections for one file apply one after
 * another.
 *
 * A path under a directory of component sources (a component's own
 * directory, or the shared fragments) names the source, and its hunks are
 * read against the source as the checkout holds it: what the engine gets is
 * what a deployment of the changed source would write, so a hunk may add,
 * drop or change an include directive, and a hunk on a fragment reaches
 * every stylesheet that includes it. A diff of a component file whose hunks
 * fit the deployed copy instead (the fragments inlined) is read against
 * that.
 *
 * A section whose two sides carry the same one-letter prefix (`--- a/x`,
 * `+++ a/x`) names `x` or `a/x`. Whoever can ask which of the two the engine
 * holds settles it; when the engine holds both or neither, the section is
 * refused with both readings.
 */
import { basename, relative, resolve, sep } from 'node:path';

import { applyFileDiff } from '../diff/apply.js';
import { parseLoosePatch } from '../diff/loose.js';
import type { FileDiff } from '../diff/model.js';
import { toError } from '../kernel/errors.js';
import { isInside, readBytes, toPosixPath } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import type { Project } from '../project/project.js';
import { parseJs } from '../syntax/js.js';
import { refusal } from './plan.js';

/** How a file of a directory of component sources reaches the engine. */
export interface ComponentForm {
  /** The file's bytes in the checkout, or undefined when it holds none. */
  read: (file: string) => Promise<Uint8Array | undefined>;
  /** The engine files a text of `file` deploys to, each with its deployed content; none when deployment takes nothing from it. */
  deploy: (
    file: string,
    source: Uint8Array,
    fragmentOverrides?: ReadonlyMap<string, string>
  ) => Promise<readonly { path: string; content: Uint8Array }[]>;
  /** True for the shared fragments root (`components/shared/`). */
  readonly isSharedFragments?: boolean | undefined;
  /** Why `deploy` gave nothing, as the end of a sentence about the file. */
  readonly unused: string;
}

/** A checkout directory and the engine directory its files are found in. */
export interface MutationRoot {
  /** Project-relative directory, such as `src` or `components/custom/moz-card`. */
  readonly directory: string;
  /** Engine-relative directory; empty for the engine's top. */
  readonly engine: string;
  /** Set on a directory of component sources: a file of it is not the engine's file as it stands. */
  readonly component?: ComponentForm | undefined;
}

/** Where a path written in a diff can lie. */
export interface DiffPlaces {
  /** Engine directories an absolute path may name a file in. */
  readonly engineDirs: readonly string[];
  /** The host's workspace pool: an absolute path into `<pool>/<name>/engine/` names an engine file. */
  readonly pool?: string | undefined;
  readonly roots: readonly MutationRoot[];
}

/** One engine file a control changes. */
export interface DiffTarget {
  /** Engine-relative, with forward slashes. */
  readonly path: string;
  /** The path as the diff names it. */
  readonly written: string;
  /** The diff's sections for the file, in order. */
  readonly sections: readonly FileDiff[];
  /**
   * Set when the diff names a component source: the content the engine file
   * gets, which is the deployed form of the changed source and not the
   * sections applied to the engine's file.
   */
  readonly deployed?: { readonly content: Buffer } | undefined;
}

/** Engine files read without a workspace, as the checkout builds them. */
export interface EngineFiles {
  /** The file's bytes, or undefined when the engine has no such file. */
  read(path: string): Promise<Uint8Array | undefined>;
}

const PATH_FORMS =
  'A path in a control diff names an engine file: engine-relative ("browser/base/content/browser.js"), ' +
  'under "engine/", or as the checkout holds it (under the source root, such as "src/browser/...", or a ' +
  'component directory, such as "components/custom/<tag>/<file>"), with or without the a/ and b/ ' +
  'prefixes git writes.';

const SOURCE_FORMS =
  'A diff of a component file is read against its source under the components directory, where an ' +
  'include of a shared fragment is one directive line, or against the file as deployed, with the ' +
  "fragment's text inlined. A diff of a shared fragment is read against the fragment.";

/** Files a component deployment edits in the engine, so the checkout's copy is not what a workspace holds. */
const DEPLOYMENT_EDITED = new Set(['jar.mn', 'customElements.js']);

const quoted = (values: readonly string[]): string =>
  values.map((value) => JSON.stringify(value)).join(', ');

/**
 * The engine file a path written in a diff names. An absolute path loses its
 * leading slash under `a/`; a checkout path starts with a mutation root; a
 * project-relative engine path starts with `engine/`.
 *
 * @param written - The path as the diff names it, without git's prefix
 * @param places - See {@link DiffPlaces}
 */
export function enginePathOf(written: string, places: DiffPlaces): string {
  return placeOf(written, places).path;
}

/** Where a written path lies: the engine file it names, and the component source it is, if it is one. */
function placeOf(
  written: string,
  places: DiffPlaces
): { path: string; source?: { form: ComponentForm; file: string } } {
  const absolute = written.startsWith('/') ? written : `/${written}`;
  for (const engineDir of places.engineDirs) {
    if (isInside(engineDir, absolute)) return { path: toPosixPath(relative(engineDir, absolute)) };
  }
  if (places.pool !== undefined && isInside(places.pool, absolute)) {
    const [, engine, ...rest] = relative(places.pool, absolute).split(sep);
    if (engine === 'engine' && rest.length > 0) return { path: rest.join('/') };
  }
  const clean = written.replace(/^\.\//, '');
  // The longest directory wins: a component directory may lie inside another root.
  const root = [...places.roots]
    .sort((a, b) => b.directory.length - a.directory.length)
    .find((candidate) => clean.startsWith(`${candidate.directory}/`));
  if (root !== undefined) {
    const rest = clean.slice(root.directory.length + 1);
    return {
      path: root.engine === '' ? rest : `${root.engine}/${rest}`,
      ...(root.component === undefined ? {} : { source: { form: root.component, file: rest } }),
    };
  }
  return { path: clean.replace(/^engine\//, '') };
}

/** One section of a control diff with the engine file it names, and the other file it could name. */
interface Section {
  file: FileDiff;
  written: string;
  path: string;
  /** Set when the path names a component source. */
  source?: { form: ComponentForm; file: string };
  /** The reading with the sides' common prefix kept, when the section has one. */
  other?: { written: string; path: string };
}

/**
 * Whether the engine holds a file: true, false, or undefined when the asker
 * cannot tell (a file only a workspace holds as deployed).
 */
export type EngineHolds = (path: string) => Promise<boolean | undefined>;

/** The sections of a control diff, each with the engine file it names. */
function diffSections(diff: string, bytes: Uint8Array, places: DiffPlaces): Section[] {
  const patch = parseLoosePatch(bytes);
  if (patch.files.length === 0) {
    const read =
      patch.named.length === 0
        ? 'it holds no "--- <path>" line followed by a "+++ <path>" line, and no "diff --git" line'
        : `the paths read from it are ${quoted(patch.named)}`;
    throw refusal('negative-control', `${diff} names no file to change: ${read}.`, PATH_FORMS);
  }
  const sections: Section[] = [];
  for (const file of patch.files) {
    if (file.status === 'renamed' || file.status === 'copied' || file.binary !== undefined) {
      throw refusal(
        'negative-control',
        `${diff}: ${file.path} is a rename, copy or binary change; a control edits text in place.`
      );
    }
    if (file.hunks.length === 0) {
      throw refusal(
        'negative-control',
        `${diff}: the section for ${file.path} holds no hunk, so it changes nothing.`
      );
    }
    const written = file.status === 'added' ? file.newPath : file.oldPath;
    const { path, source } = placeOf(written, places);
    const other =
      file.unstripped === undefined
        ? undefined
        : { written: file.unstripped, path: enginePathOf(file.unstripped, places) };
    sections.push({
      file,
      written,
      path,
      ...(source === undefined ? {} : { source }),
      // A component source is named by its place in the checkout, which has one reading.
      ...(other === undefined || other.path === path || source !== undefined ? {} : { other }),
    });
  }
  return sections;
}

/** The sections by the engine file they change, in the diff's order. */
function grouped(sections: readonly Section[]): DiffTarget[] {
  const targets = new Map<string, { written: string; sections: FileDiff[] }>();
  for (const section of sections) {
    const target = targets.get(section.path) ?? { written: section.written, sections: [] };
    target.sections.push(section.file);
    targets.set(section.path, target);
  }
  return [...targets].map(([path, target]) => ({ path, ...target }));
}

/**
 * Settles each section that reads two ways by which file the engine holds:
 * the one reading whose file exists. Without `holds`, or where it cannot
 * tell, the reading without the prefix stands, as for git's own output.
 *
 * @throws `negative-control` when the engine holds both files or neither
 */
async function settled(
  diff: string,
  sections: readonly Section[],
  holds: EngineHolds | undefined
): Promise<Section[]> {
  const result: Section[] = [];
  for (const section of sections) {
    const { other } = section;
    if (other === undefined || holds === undefined) {
      result.push(section);
      continue;
    }
    const [plain, kept] = [await holds(section.path), await holds(other.path)];
    if (plain === undefined || kept === undefined || (plain && !kept)) result.push(section);
    else if (kept && !plain) result.push({ ...section, written: other.written, path: other.path });
    else {
      throw refusal(
        'negative-control',
        `${diff}: both sides of a section are written as ${JSON.stringify(other.written)}, which names ` +
          `${section.path} (with git's prefix dropped) or ${other.path}, and the engine holds ` +
          `${plain ? 'both' : 'neither'}.`,
        'Write the section with the a/ and b/ prefixes "git diff" gives it, or with no prefix on either side.'
      );
    }
  }
  return result;
}

/**
 * The engine files a control diff changes, each with its sections. A section
 * that reads two ways is read without its prefix.
 *
 * @param diff - The diff's path, for messages
 * @param bytes - Its content
 * @param places - See {@link DiffPlaces}
 * @throws `negative-control` when the diff names no file, or holds a rename, a copy, a binary change or a section without a hunk
 */
export function diffTargets(diff: string, bytes: Uint8Array, places: DiffPlaces): DiffTarget[] {
  return grouped(diffSections(diff, bytes, places));
}

/** The sections applied one after another to a text; undefined when they remove it. */
function applied(
  sections: readonly FileDiff[],
  original: Uint8Array | undefined
): Uint8Array | undefined {
  let content = original;
  for (const section of sections) content = applyFileDiff(section, content);
  return content;
}

/** Applies hunks to one component source group before deployment. */
async function prepareSourceEntry(
  diff: string,
  written: string,
  entry: { form: ComponentForm; file: string; sections: FileDiff[] }
): Promise<{
  written: string;
  form: ComponentForm;
  file: string;
  hunks: FileDiff[];
  original: Uint8Array | undefined;
  changed: Uint8Array | undefined;
  misfit: string | undefined;
}> {
  const { form, file, sections: hunks } = entry;
  const original = await form.read(file);
  if (original === undefined && hunks[0]?.status !== 'added') {
    throw refusal(
      'negative-control',
      `${diff} changes ${written}, which the checkout does not hold.`,
      PATH_FORMS
    );
  }
  try {
    const changed = applied(hunks, original);
    if (changed === undefined) {
      throw refusal(
        'negative-control',
        `${diff} removes ${written}; a control changes a component source in place.`,
        SOURCE_FORMS
      );
    }
    return { written, form, file, hunks, original, changed, misfit: undefined };
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'negative-control') throw error;
    return {
      written,
      form,
      file,
      hunks,
      original,
      changed: undefined,
      misfit: toError(error).message,
    };
  }
}

/** Deduplicates a shared-fragment target when identical bytes were already composed for `path`, refusing mismatched results. */
function isDuplicateFragmentTarget(
  composed: Map<string, { written: string; content: Buffer }>,
  diff: string,
  entry: { path: string; written: string; content: Buffer }
): boolean {
  const prior = composed.get(entry.path);
  if (prior === undefined) {
    composed.set(entry.path, { written: entry.written, content: entry.content });
    return false;
  }
  if (Buffer.compare(prior.content, entry.content) !== 0) {
    throw refusal(
      'negative-control',
      `${diff} changes ${entry.path} twice with different results, through ${prior.written} and through ${entry.written}.`,
      SOURCE_FORMS
    );
  }
  return true;
}

/**
 * The engine files the sections on component sources change. The sections
 * of one source apply to the source as the checkout holds it, and each
 * engine file the changed source deploys to is a target with its deployed
 * content. Mutated shared fragments are collected first and passed as
 * in-memory overrides to deployment so a control can mutate several
 * fragments included by the same stylesheet together without colliding.
 * Sections of a component file that fit the deployed copy and not the source
 * are applied to the deployed form of the unchanged source.
 *
 * @throws `negative-control` when a source is missing, the sections fit
 *   neither form, the change removes the source, the changed source cannot be
 *   deployed, or it reaches no engine file
 */
async function sourceTargets(diff: string, sections: readonly Section[]): Promise<DiffTarget[]> {
  const sources = new Map<
    string,
    { written: string; form: ComponentForm; file: string; sections: FileDiff[] }
  >();
  for (const section of sections) {
    if (section.source === undefined) continue;
    const group = sources.get(section.path) ?? {
      written: section.written,
      ...section.source,
      sections: [],
    };
    group.sections.push(section.file);
    sources.set(section.path, group);
  }
  const prepared = [];
  const fragmentOverrides = new Map<string, string>();
  for (const entry of sources.values()) {
    const state = await prepareSourceEntry(diff, entry.written, entry);
    prepared.push(state);
    if (state.form.isSharedFragments === true && state.changed !== undefined) {
      fragmentOverrides.set(toPosixPath(state.file), Buffer.from(state.changed).toString('utf8'));
    }
  }
  const overrides = fragmentOverrides.size > 0 ? fragmentOverrides : undefined;
  const composedFragmentPaths = new Map<string, { written: string; content: Buffer }>();
  const targets: DiffTarget[] = [];
  for (const { written, form, file, hunks, original, changed, misfit } of prepared) {
    const refuse = (message: string, hint = SOURCE_FORMS): never => {
      throw refusal('negative-control', message, hint);
    };
    const deployedAs = async (
      source: Uint8Array,
      withOverrides = overrides
    ): Promise<readonly { path: string; content: Uint8Array }[]> => {
      try {
        return await form.deploy(file, source, withOverrides);
      } catch (error: unknown) {
        return refuse(
          `${diff}: ${written} as the control leaves it cannot be deployed: ${toError(error).message}`
        );
      }
    };
    if (misfit === undefined && changed !== undefined) {
      const reached = await deployedAs(changed);
      if (reached.length === 0)
        refuse(`${diff} changes ${written}, which ${form.unused}, so it changes no engine file.`);
      for (const { path, content } of reached) {
        const deployed = Buffer.from(content);
        if (
          form.isSharedFragments === true &&
          isDuplicateFragmentTarget(composedFragmentPaths, diff, {
            path,
            written,
            content: deployed,
          })
        ) {
          continue;
        }
        targets.push({
          path,
          written,
          sections: hunks,
          deployed: { content: deployed },
        });
      }
      continue;
    }
    // Written against the engine's copy, where the fragments are inlined.
    const now = original === undefined ? [] : await deployedAs(original, undefined);
    const [only] = now;
    if (now.length !== 1 || only === undefined) {
      return refuse(`The control does not apply to ${written}: ${misfit ?? ''}`);
    }
    try {
      const content = applied(hunks, only.content);
      if (content === undefined) {
        return refuse(`${diff} removes ${only.path}; a control changes a component file in place.`);
      }
      targets.push({
        path: only.path,
        written,
        sections: hunks,
        deployed: { content: Buffer.from(content) },
      });
    } catch (error: unknown) {
      if (error instanceof Error && 'code' in error && error.code === 'negative-control')
        throw error;
      refuse(
        `The control does not apply to ${written}: its hunks fit neither the component source (${misfit ?? ''}) ` +
          `nor the file as deployed, ${only.path} (${toError(error).message}).`
      );
    }
  }
  return targets;
}

/** A file the browser loads as JavaScript. */
const JAVASCRIPT = /\.(?:js|mjs|jsm)$/;

/**
 * Refuses a mutation that leaves a JavaScript file unparseable: a browser
 * that cannot load a mutated script starts no test, and the run would end
 * only at the harness's timeout. The mutated text is parsed under each goal,
 * module and script, the unmutated text parses under, and is refused when it
 * parses under none of them; a file that parses under neither is not judged.
 */
function refuseUnparseable(path: string, original: Uint8Array, changed: Uint8Array): void {
  if (!JAVASCRIPT.test(path)) return;
  const failure = (bytes: Uint8Array, goal: 'module' | 'script'): string | undefined => {
    try {
      parseJs(Buffer.from(bytes).toString('utf8'), goal);
      return undefined;
    } catch (error: unknown) {
      return toError(error).message;
    }
  };
  let broken: string | undefined;
  for (const goal of ['module', 'script'] as const) {
    if (failure(original, goal) !== undefined) continue;
    const now = failure(changed, goal);
    if (now === undefined) return;
    broken ??= now;
  }
  if (broken === undefined) return;
  const [, said = broken, line = '?'] = /^(.*) \((\d+):\d+\)$/s.exec(broken) ?? [];
  throw refusal(
    'negative-control',
    `The control leaves ${path} unparseable at line ${line} of the file with the diff applied: ${said}.`,
    'A browser that cannot load the script starts no test. A mutation must leave the file valid JavaScript: a name its scope already declares cannot be declared again.'
  );
}

/**
 * The content a target's sections leave, applied one after another.
 *
 * @param target - The file and its sections
 * @param original - The file's bytes, or undefined when it does not exist
 * @returns The mutated bytes, or undefined when the mutation removes the file
 * @throws `negative-control` when a section does not apply, or leaves a JavaScript file that parsed unparseable
 */
export function mutated(target: DiffTarget, original: Uint8Array | undefined): Buffer | undefined {
  if (target.deployed !== undefined) return target.deployed.content;
  let content: Uint8Array | undefined = original;
  try {
    for (const section of target.sections) content = applyFileDiff(section, content);
  } catch (error: unknown) {
    const named = target.written === target.path ? '' : ` (written as ${target.written})`;
    throw refusal(
      'negative-control',
      `The control does not apply to ${target.path}${named}: ${toError(error).message}`,
      PATH_FORMS
    );
  }
  if (original !== undefined && content !== undefined)
    refuseUnparseable(target.path, original, content);
  return content === undefined ? undefined : Buffer.from(content);
}

/**
 * The engine paths a control diff changes, for a reader that only asks what
 * the diff touches. A section that reads two ways gives both paths.
 *
 * @param bytes - The diff's content
 * @param places - See {@link DiffPlaces}
 * @returns Undefined when the diff cannot be read as a control
 */
export function controlDiffPaths(bytes: Uint8Array, places: DiffPlaces): string[] | undefined {
  try {
    const sections = diffSections('the diff', bytes, places);
    return [
      ...new Set(
        sections.flatMap((section) =>
          section.other === undefined ? [section.path] : [section.path, section.other.path]
        )
      ),
    ];
  } catch {
    return undefined;
  }
}

/**
 * Why a control's two lists of labels contradict each other, or undefined
 * when they do not: a label cannot be both required and merely allowed.
 *
 * @param expected - The labels that must go red
 * @param allowed - The labels a red may also carry
 */
export function labelOverlap(
  expected: readonly string[],
  allowed: readonly string[]
): string | undefined {
  const both = allowed.filter((label) => expected.includes(label));
  return both.length === 0
    ? undefined
    : `A label is either expected or allowed, not both: ${[...new Set(both)].map((label) => JSON.stringify(label)).join(', ')}.`;
}

/** What {@link preflightControl} judges. */
export interface ControlPreflight {
  /** The diff: absolute, or project-relative. */
  diff: string;
  /** Labels of the reds the mutation must produce. */
  expect: readonly string[];
  /** The tests must stay green under the diff instead, so it names no label. */
  green?: boolean | undefined;
  /** The mutation must crash the test process instead of failing named assertions. */
  expectCrash?: boolean | undefined;
  /** Labels of reds the mutation may also produce. */
  allow?: readonly string[] | undefined;
  /** The tests as requested: engine-relative files, directories, manifests or globs. */
  tests: readonly string[];
  roots?: readonly MutationRoot[] | undefined;
  /** The engine as the checkout builds it, when it can be read without a workspace. */
  engine?: EngineFiles | undefined;
  /** Called for each target whose hunks were not verified against the checkout engine (e.g., component-deployed or unreadable files). */
  onSkipped?: ((path: string, why: string) => void) | undefined;
}

/** A function a test file declares by name, which is how it declares a task or a test. */
const NAMED_FUNCTION = /\bfunction\s*\*?\s*([\w$]+)/g;

/**
 * Refuses a label that lists two or more of the functions the tests declare,
 * separated by `;` or `,`: it is read as one label, which no red matches. A
 * message that merely holds a separator does not split into such names.
 */
function refuseListedFunctions(labels: readonly string[], declared: ReadonlySet<string>): void {
  for (const label of labels) {
    const names = label
      .split(/[;,]/)
      .map((part) => part.trim())
      .filter((part) => part !== '');
    if (names.length > 1 && names.every((name) => declared.has(name))) {
      throw refusal(
        'negative-control',
        `The label ${JSON.stringify(label)} lists ${names.length} test functions (${names.join(', ')}) and is read as one label, which no red matches.`,
        'Write one entry per name: a label is one assertion message or one test function name.'
      );
    }
  }
}

/** Whether a requested test path names one file: no glob, and a file extension. */
const namesOneFile = (path: string): boolean => !/[*?[\]{}]/.test(path) && /\.[^./]+$/.test(path);

/** Verifies each non-component target's hunks against the checkout engine, notifying `onSkipped` for targets left to a workspace. */
async function verifyTargetsAgainstEngine(
  diff: string,
  targets: readonly DiffTarget[],
  deployed: (path: string) => boolean,
  read: (path: string) => Promise<{ bytes: Uint8Array | undefined } | undefined>,
  onSkipped?: (path: string, why: string) => void
): Promise<void> {
  for (const target of targets) {
    // A component source was judged where it was read: against the checkout's own text.
    if (target.deployed !== undefined) continue;
    if (deployed(target.path)) {
      onSkipped?.(target.path, 'component-deployed');
      continue;
    }
    const held = await read(target.path);
    if (held === undefined) {
      onSkipped?.(target.path, 'unreadable');
      continue;
    }
    const original = held.bytes;
    if (original === undefined && target.sections[0]?.status !== 'added') {
      const named = target.written === target.path ? '' : `, written as ${target.written},`;
      throw refusal(
        'negative-control',
        `${diff} changes ${target.path}${named} which the engine of this checkout does not hold.`,
        PATH_FORMS
      );
    }
    mutated(target, original);
  }
}

/**
 * Judges everything about a control that needs no workspace, so a control
 * that cannot run is refused before the wait for one: the diff reads, each
 * of its paths names a file the checkout's engine holds, its hunks fit that
 * file and leave a JavaScript file parseable, each test named as a file
 * exists, and no label is a list of the
 * names of functions those files declare, which would be read as one label.
 *
 * A file a component deployment writes or edits in the engine is not judged
 * here: only a workspace holds it as deployed.
 *
 * @param project - The project
 * @param request - See {@link ControlPreflight}
 * @returns The engine paths the control changes
 * @throws `negative-control` or `test-path-missing`
 */
export async function preflightControl(
  project: Pick<Project, 'root' | 'host'>,
  request: ControlPreflight
): Promise<string[]> {
  if (request.expect.length === 0 && request.green !== true && request.expectCrash !== true) {
    throw refusal('negative-control', 'A control names at least one expected assertion.');
  }
  const both = labelOverlap(request.expect, request.allow ?? []);
  if (both !== undefined) throw refusal('negative-control', both);
  const diff = resolve(project.root, request.diff);
  const roots = request.roots ?? [];
  const { engine } = request;
  // A path the reader cannot judge is left to the workspace.
  const read = async (path: string): Promise<{ bytes: Uint8Array | undefined } | undefined> => {
    try {
      return engine === undefined ? undefined : { bytes: await engine.read(path) };
    } catch {
      return undefined;
    }
  };
  const deployed = (path: string): boolean =>
    DEPLOYMENT_EDITED.has(basename(path)) ||
    roots.some((root) => root.engine !== '' && path.startsWith(`${root.engine}/`));
  const { targets } = await readTargets(
    diff,
    { engineDirs: [resolve(project.root, 'engine')], pool: project.host.workspaces, roots },
    async (path) => {
      const held = deployed(path) ? undefined : await read(path);
      return held === undefined ? undefined : held.bytes !== undefined;
    }
  );
  if (engine === undefined) return targets.map((target) => target.path);
  await verifyTargetsAgainstEngine(diff, targets, deployed, read, request.onSkipped);
  const declared = new Set<string>();
  for (const test of request.tests) {
    const path = toPosixPath(test)
      .replace(/^\.\//, '')
      .replace(/^engine\//, '');
    if (!namesOneFile(path) || deployed(path)) continue;
    const held = await read(path);
    if (held !== undefined && held.bytes === undefined) {
      throw refusal(
        'test-path-missing',
        `${path} does not exist in the engine of this checkout`,
        'A test path is engine-relative, such as "browser/base/content/test/sidebar/browser_focus.js".'
      );
    }
    const source = Buffer.from(held?.bytes ?? []).toString('utf8');
    for (const [, name = ''] of source.matchAll(NAMED_FUNCTION)) declared.add(name);
  }
  refuseListedFunctions([...request.expect, ...(request.allow ?? [])], declared);
  return targets.map((target) => target.path);
}

/**
 * Reads a control diff from disk into its targets.
 *
 * @param diff - Absolute path of the diff
 * @param places - See {@link DiffPlaces}
 * @param holds - Which files the engine holds, to settle a section that reads two ways
 * @returns The targets, and the SHA-256 of the bytes they were read from
 * @throws `negative-control` when the diff cannot be read, when a section that
 *   reads two ways cannot be settled, and what {@link diffTargets} throws
 */
export async function readTargets(
  diff: string,
  places: DiffPlaces,
  holds?: EngineHolds
): Promise<{ targets: DiffTarget[]; hash: string }> {
  let bytes: Buffer;
  try {
    bytes = await readBytes(diff);
  } catch (error: unknown) {
    throw refusal(
      'negative-control',
      `Cannot read the control diff ${diff}: ${toError(error).message}`
    );
  }
  const sections = await settled(diff, diffSections(diff, bytes, places), holds);
  const targets = grouped(sections.filter((section) => section.source === undefined));
  for (const target of await sourceTargets(diff, sections)) {
    const twice = targets.find((other) => other.path === target.path);
    if (twice !== undefined) {
      throw refusal(
        'negative-control',
        `${diff} changes ${target.path} twice, through ${twice.written} and through ${target.written}.`,
        'Change each engine file through one path: the component source, the shared fragment, or the engine file.'
      );
    }
    targets.push(target);
  }
  return { targets, hash: hash(bytes) };
}
