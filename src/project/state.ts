// SPDX-License-Identifier: EUPL-1.2
/**
 * The project state document, `.fireforge/state.json`. It is one JSON object
 * of named sections; each module that keeps state declares its section with
 * {@link defineStateSection} and its own schema, and reads and updates only
 * that section. Sections it does not know are carried through untouched.
 *
 * A section that fails its schema is an error naming the section, the key
 * path and the command that repairs it; it is never silently reset. Updates
 * are serialised by a lock, and the file is replaced atomically, so a reader
 * never sees a half-written document and no update is lost.
 *
 * A state document that several checkouts share (a pool workspace's) may
 * have been written by another FireForge version, with a key this one does
 * not know. A module whose section is safe to lose reads it with
 * {@link readStateIfReadable}, which gives nothing for a section it cannot
 * read, and replaces it with `replaceUnreadable` when it writes.
 */
import { join } from 'node:path';

import { ExitCode, FireForgeError, invariant } from '../kernel/errors.js';
import { writeFile } from '../kernel/fs.js';
import type { Transaction } from '../kernel/journal.js';
import { readJsonIfExists, stringifyJson } from '../kernel/json.js';
import { withLock } from '../kernel/lock.js';
import { s, type Schema } from '../kernel/schema.js';
import type { ProjectPaths } from './project.js';

/** One module's part of the state document. */
export interface StateSection<T> {
  /** Top-level key of the section. */
  readonly key: string;
  readonly schema: Schema<T>;
  /** What to run when the section is invalid, such as `fireforge doctor`, when a command repairs it. */
  readonly repair: string | undefined;
}

/**
 * Declares a section of the state document.
 *
 * @param key - Top-level key, unique across modules
 * @param schema - What the section holds
 * @param repair - The command that repairs an invalid section; without one the document has to go
 */
export function defineStateSection<T>(
  key: string,
  schema: Schema<T>,
  repair?: string
): StateSection<T> {
  return { key, schema, repair };
}

type StatePaths = Pick<ProjectPaths, 'state' | 'stateDir'>;

const StateDocument = s.record(s.unknown());

const moveAside = (paths: StatePaths): string =>
  `Move ${paths.state} aside; each command recreates the state it needs.`;

async function readDocument(paths: StatePaths): Promise<Record<string, unknown>> {
  const document = await readJsonIfExists(paths.state, StateDocument, {
    code: 'state-invalid',
    exitCode: ExitCode.CONFIG_ERROR,
    hint: moveAside(paths),
  });
  return document ?? {};
}

function sectionOf<T>(
  paths: StatePaths,
  document: Record<string, unknown>,
  section: StateSection<T>
): T | undefined {
  const raw = Object.hasOwn(document, section.key) ? document[section.key] : undefined;
  if (raw === undefined) return undefined;
  const result = section.schema.validate(raw);
  if (result.ok) return result.value;
  const lines = result.issues.map((issue) => {
    const at = issue.path === '' ? '' : issue.path.startsWith('[') ? issue.path : `.${issue.path}`;
    return `"${section.key}${at}" ${issue.message}`;
  });
  throw new FireForgeError('state-invalid', `${paths.state}: ${lines.join('; ')}`, {
    exitCode: ExitCode.CONFIG_ERROR,
    hint: section.repair === undefined ? moveAside(paths) : `Run "${section.repair}" to repair it.`,
  });
}

/**
 * Reads one section of the state document.
 *
 * @param project - The project whose state to read
 * @param section - The section
 * @returns The section, or undefined when the document or the section is absent
 * @throws `state-invalid` (exit code 2) when the document or the section is malformed
 */
export async function readState<T>(
  project: { readonly paths: StatePaths },
  section: StateSection<T>
): Promise<T | undefined> {
  return sectionOf(project.paths, await readDocument(project.paths), section);
}

/**
 * Whether an error is a state document, or a section of one, that could not
 * be read: damaged JSON, or content that fails its schema.
 *
 * @param error - What a read of the state threw
 */
export const isUnreadableState = (error: unknown): error is FireForgeError =>
  error instanceof FireForgeError &&
  (error.code === 'state-invalid' || error.code === 'json-invalid');

/**
 * Reads one section of the state document, giving nothing for a document or
 * a section this FireForge cannot read. It is for a section that is safe to
 * lose, in a document another FireForge version may write: the caller goes
 * on as if nothing were recorded.
 *
 * @param project - The project whose state to read
 * @param section - The section
 * @param unreadable - Told why, when the section could not be read
 * @returns The section, or undefined when it is absent or cannot be read
 */
export async function readStateIfReadable<T>(
  project: { readonly paths: StatePaths },
  section: StateSection<T>,
  unreadable?: (reason: string) => void
): Promise<T | undefined> {
  try {
    return await readState(project, section);
  } catch (error: unknown) {
    if (!isUnreadableState(error)) throw error;
    unreadable?.(error.message);
    return undefined;
  }
}

/** How {@link updateState} treats the section it replaces. */
export interface UpdateStateOptions {
  /** Treat a current section that fails its schema as absent, and replace it, instead of refusing. */
  replaceUnreadable?: boolean;
  /** Make the write part of this transaction, which records the document only once no other update is under way. */
  tx?: Transaction;
}

/**
 * Replaces one section of the state document with what `update` returns,
 * under the state lock. Returning undefined removes the section.
 *
 * @param project - The project whose state to update
 * @param section - The section
 * @param update - Receives the current section (undefined when absent) and returns the next
 * @param options - See {@link UpdateStateOptions}
 * @returns The section as written
 * @throws `state-invalid` (exit code 2) when the current document is malformed, or the current section is and `replaceUnreadable` is off
 */
export async function updateState<T>(
  project: { readonly paths: StatePaths },
  section: StateSection<T>,
  update: (current: T | undefined) => T | undefined,
  options: UpdateStateOptions = {}
): Promise<T | undefined> {
  const { paths } = project;
  const lock = join(paths.stateDir, 'state.lock');
  return withLock(lock, { label: 'project state' }, async () => {
    const document = await readDocument(paths);
    let current: T | undefined;
    try {
      current = sectionOf(paths, document, section);
    } catch (error: unknown) {
      if (options.replaceUnreadable !== true || !isUnreadableState(error)) throw error;
    }
    const next = update(current);
    invariant(
      next === undefined || section.schema.validate(next).ok,
      () => `the update of state section "${section.key}" does not match its schema`
    );
    // An undefined value is dropped by serialisation, which removes the section.
    const text = stringifyJson({ ...document, [section.key]: next });
    const { tx } = options;
    await (tx === undefined ? writeFile(paths.state, text) : tx.write(paths.state, text));
    return next;
  });
}
