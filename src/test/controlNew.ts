// SPDX-License-Identifier: EUPL-1.2
/**
 * Writing a negative control's diff from the working tree.
 *
 * A control diff cut with `git diff` is cut against HEAD, so a file with
 * uncommitted work gives a diff that holds that work as well as the
 * mutation. Here the mutation is made in memory, on the file as the working
 * tree holds it, and only the difference between the two texts is written.
 * Nothing in the checkout is edited, so an interrupted run leaves nothing to
 * put back, and the diff is judged the way `test --control` judges it before
 * it is kept.
 */
import { isUtf8 } from 'node:buffer';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { applyFileDiff } from '../diff/apply.js';
import { parseLoosePatch } from '../diff/loose.js';
import { gitResult } from '../git/run.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import {
  ensureDir,
  exists,
  isInside,
  makeTempDir,
  readBytesIfExists,
  remove,
  toPosixPath,
  writeFile,
} from '../kernel/fs.js';
import type { Project } from '../project/project.js';
import { type EngineFiles, type MutationRoot, preflightControl } from './controlDiff.js';
import { refusal } from './plan.js';

/** How the neutered text is given: one asserted replacement, or the whole text. */
export type Mutation =
  { readonly replace: string; readonly with: string } | { readonly neutered: Uint8Array };

/** What {@link writeControlDiff} is asked for. */
export interface NewControlRequest {
  /** The file: project-relative, engine-relative, or absolute inside the project. */
  readonly path: string;
  readonly mutation: Mutation;
  /** Where the diff is written; absolute. */
  readonly out: string;
  /** Replace a diff that is already there. */
  readonly force?: boolean | undefined;
  readonly roots: readonly MutationRoot[];
  /** The engine as the checkout builds it, when it can be read without a workspace. */
  readonly engine?: EngineFiles | undefined;
}

/** What was written. */
export interface NewControl {
  /** The path the diff names the file by. */
  readonly path: string;
  readonly out: string;
  readonly hunks: number;
  readonly added: number;
  readonly removed: number;
}

/** The file to mutate: its text as the working tree holds it, and the path the diff names it by. */
interface Subject {
  label: string;
  /** Project-relative path of the file when it is read from the checkout. */
  checkout?: string;
  original: Buffer;
}

const PATH_HINT =
  'Name the file as the checkout holds it (such as "src/browser/base/content/browser.js" or ' +
  '"components/custom/<tag>/<file>") or by its engine path ("browser/base/content/browser.js").';

/** The project-relative form of a path, which may be absolute. */
function projectRelative(project: Pick<Project, 'root' | 'host'>, written: string): string {
  if (!isAbsolute(written)) {
    const clean = toPosixPath(written).replace(/^\.\//, '');
    if (clean.split('/').includes('..')) {
      throw refusal('negative-control', `${written} leaves the project.`, PATH_HINT);
    }
    return clean;
  }
  const engine = resolve(project.root, 'engine');
  for (const [base, prefix] of [
    [project.root, ''],
    [engine, 'engine/'],
  ] as const) {
    if (isInside(base, written)) return `${prefix}${toPosixPath(relative(base, written))}`;
  }
  throw refusal(
    'negative-control',
    `${written} lies outside the project, so no control diff can name it.`,
    PATH_HINT
  );
}

/** Reads the file the way a workspace will hold it for the checkout. */
async function readSubject(
  project: Pick<Project, 'root' | 'host'>,
  request: NewControlRequest
): Promise<Subject> {
  const clean = projectRelative(project, request.path);
  // The longest directory wins: a component directory may lie inside another root.
  const root = [...request.roots]
    .sort((a, b) => b.directory.length - a.directory.length)
    .find((candidate) => clean.startsWith(`${candidate.directory}/`));
  let original: Buffer | undefined;
  let subject: Omit<Subject, 'original'>;
  if (root !== undefined) {
    original = await readBytesIfExists(join(project.root, clean));
    // A component source is named by its place in the checkout; the source root's files by their engine path.
    subject = {
      label: root.component === undefined ? clean.slice(root.directory.length + 1) : clean,
      checkout: clean,
    };
  } else {
    const enginePath = clean.replace(/^engine\//, '');
    if (request.engine === undefined) {
      throw refusal(
        'negative-control',
        `${enginePath} is read from the engine of this checkout, which cannot be read here: ` +
          'the pinned source is missing, or another command holds the engine of a patch-mode project.',
        'Name the file as the checkout holds it, or download the pin first.'
      );
    }
    original = await readReader(request.engine, enginePath);
    subject = { label: enginePath };
  }
  if (original === undefined) {
    throw refusal(
      'negative-control',
      `${request.path} names no file the engine of this checkout holds, so there is no text to change.`,
      PATH_HINT
    );
  }
  if (!isUtf8(original)) {
    throw refusal('negative-control', `${request.path} is not UTF-8 text; a control edits text.`);
  }
  return { ...subject, original };
}

async function readReader(engine: EngineFiles, path: string): Promise<Buffer | undefined> {
  const bytes = await engine.read(path);
  return bytes === undefined ? undefined : Buffer.from(bytes);
}

/** The text the mutation leaves. */
function neuteredText(subject: Subject, mutation: Mutation, written: string): Buffer {
  const original = subject.original.toString('utf8');
  if ('neutered' in mutation) {
    if (!isUtf8(mutation.neutered)) {
      throw refusal('negative-control', 'The neutered text is not UTF-8 text.');
    }
    return Buffer.from(mutation.neutered);
  }
  const { replace, with: replacement } = mutation;
  if (replace === '') throw refusal('negative-control', 'The text to replace is empty.');
  const occurrences = original.split(replace).length - 1;
  if (occurrences !== 1) {
    throw refusal(
      'negative-control',
      occurrences === 0
        ? `The text to replace does not occur in ${written}.`
        : `The text to replace occurs ${occurrences} times in ${written}; a mutation names one place.`,
      occurrences === 0
        ? 'The file is read as the working tree holds it, uncommitted edits included. If the text contains escape sequences or special characters, write the modified copy and pass --neutered <file>.'
        : 'Extend the text with the lines around it until it occurs once.'
    );
  }
  return Buffer.from(original.replace(replace, () => replacement));
}

/** The unified diff of two texts of one file, with `a/` and `b/` labels. */
async function unifiedDiff(label: string, before: Buffer, after: Buffer): Promise<string> {
  const scratch = await makeTempDir('fireforge-control-new-');
  try {
    for (const [side, text] of [
      ['a', before],
      ['b', after],
    ] as const) {
      const file = join(scratch, side, label);
      await ensureDir(join(file, '..'));
      await writeFile(file, text, { durable: false });
    }
    const result = await gitResult(
      [
        'diff',
        '--no-index',
        '--no-color',
        '--no-prefix',
        '--no-ext-diff',
        '--no-textconv',
        '--unified=3',
        '--',
        `a/${label}`,
        `b/${label}`,
      ],
      { cwd: scratch, config: { 'core.quotePath': 'false' } }
    );
    if (result.exitCode > 1) {
      throw refusal('negative-control', `git diff failed: ${result.stderr.trim()}`);
    }
    return result.stdout.toString('utf8');
  } finally {
    await remove(scratch);
  }
}

/**
 * Writes the unified diff of one file and its neutered text, as the working
 * tree holds the file, to `out`; the checkout is never edited. The diff is
 * read back the way `test --control` reads it: it must apply to the file, the
 * text it leaves must be the neutered text byte for byte, and everything
 * {@link preflightControl} judges before the wait for a workspace must hold.
 * The file at `out` is replaced only after all of that, and only with `force`.
 *
 * @param project - The project
 * @param request - See {@link NewControlRequest}
 * @throws `negative-control` when the file cannot be read, the mutation names no single place or changes nothing, the diff would not apply or would leave a script unparseable, or `out` exists
 */
export async function writeControlDiff(
  project: Pick<Project, 'root' | 'host'>,
  request: NewControlRequest
): Promise<NewControl> {
  if (request.force !== true && (await exists(request.out))) {
    throw new FireForgeError('control-diff-exists', `${request.out} already exists.`, {
      exitCode: ExitCode.GENERAL_ERROR,
      hint: 'Pass --force to replace it, or write the diff under another name.',
    });
  }
  const subject = await readSubject(project, request);
  if (subject.checkout !== undefined && resolve(project.root, subject.checkout) === request.out) {
    throw refusal('negative-control', `${request.out} is the file the control would change.`);
  }
  const after = neuteredText(subject, request.mutation, request.path);
  if (after.equals(subject.original)) {
    throw refusal('negative-control', `The mutation leaves ${request.path} as it is.`);
  }
  const text = await unifiedDiff(subject.label, subject.original, after);

  const scratch = await makeTempDir('fireforge-control-new-');
  try {
    const candidate = join(scratch, 'control.diff');
    await writeFile(candidate, text, { durable: false });
    await preflightControl(project, {
      diff: candidate,
      expect: [],
      green: true,
      tests: [],
      roots: request.roots,
      engine: request.engine,
    });
  } finally {
    await remove(scratch);
  }
  const { files } = parseLoosePatch(text);
  let left: Uint8Array | undefined = subject.original;
  try {
    for (const file of files) left = applyFileDiff(file, left);
  } catch (error: unknown) {
    throw refusal(
      'negative-control',
      `The diff written for ${request.path} does not apply to it: ${toError(error).message}`
    );
  }
  if (left === undefined || !after.equals(left)) {
    throw refusal(
      'negative-control',
      `The diff written for ${request.path} does not leave the neutered text.`
    );
  }
  await writeFile(request.out, text);
  const hunks = files.flatMap((file) => file.hunks);
  const count = (marker: '+' | '-'): number =>
    hunks.reduce(
      (sum, hunk) => sum + hunk.lines.filter((line) => line.startsWith(marker)).length,
      0
    );
  return {
    path: subject.label,
    out: request.out,
    hunks: hunks.length,
    added: count('+'),
    removed: count('-'),
  };
}
