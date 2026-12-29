// SPDX-License-Identifier: EUPL-1.2
/**
 * Changing what the checkout owns: declaring the first touch of an upstream
 * file (`override`), giving one back (`restore`), and the one way the
 * commands that generate owned files (the typing files) write them. Writers
 * in one checkout take the source lock, so two FireForge commands never
 * interleave a read-check-write of the same file; editors do not take it.
 */
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { readConfigDocument, readFirefoxPin } from '../config/load.js';
import type { Pristine } from '../engine/pristine.js';
import { listTree } from '../git/objects.js';
import { objectFormat, resolveRevision } from '../git/repo.js';
import { defined, ExitCode, FireForgeError } from '../kernel/errors.js';
import { pathInfo, readBytesIfExists, readTextIfExists } from '../kernel/fs.js';
import { recoverJournal, type Transaction, transaction } from '../kernel/journal.js';
import { isRecord, readJsonIfExists } from '../kernel/json.js';
import { withLock } from '../kernel/lock.js';
import { JOURNALS, LOCKS, type Project, type SourceProject } from '../project/project.js';
import { completedAttributes, installMergeDriver } from './merge.js';
import { blobId, readPristineBlobs } from './objects.js';
import {
  assertEnginePath,
  COMPONENT_PATTERN,
  defaultComponent,
  encodeRecord,
  type OverrideRecord,
  overrideRecordSchema,
  type RegularMode,
  unownableReason,
} from './records.js';
import { layoutOf, recordFile, regularMode } from './tree.js';

/**
 * The project as a source-mode project.
 *
 * @param project - A loaded project
 * @throws `source-mode-required` (exit code 8) for a patch-mode project
 */
export function requireSourceMode(project: Project): SourceProject {
  if (project.mode === 'source') return project;
  throw new FireForgeError(
    'source-mode-required',
    'This command works on source-mode projects; this project is configured in patch mode.',
    {
      exitCode: ExitCode.INVALID_ARGUMENT,
      hint: 'Patch mode is for applying and building exported patch queues; author changes in a source-mode project.',
    }
  );
}

/** Whether `fireforge.json` still names the Firefox the project was loaded with. */
async function keepsPin(project: SourceProject): Promise<boolean> {
  const { firefox, source } = project.config;
  const { document } = await readConfigDocument(project.root);
  const now = document['source'];
  return (
    isRecord(now) &&
    now['pristineCommit'] === source.pristineCommit &&
    isDeepStrictEqual(await readFirefoxPin(project.root), firefox)
  );
}

/**
 * Changes owned files and records of a checkout in one transaction, as its
 * only writer. The transaction first undoes what a killed command left half
 * done, so `body` itself reads the files it decides by.
 *
 * @param project - A source-mode project
 * @param change - `label` names the change in messages; `waitMs` is how long to wait for another writer (default: the lock's own)
 * @param body - Reads the files, decides, and writes through the transaction
 * @throws `refresh-pin-mismatch` (exit code 2) when the project is not on the pin it was loaded
 *   with: a rebase has ended meanwhile, or an interrupted one was undone here
 */
export function changeSource<T>(
  project: SourceProject,
  change: { label: string; waitMs?: number | undefined },
  body: (tx: Transaction) => Promise<T>
): Promise<T> {
  const { stateDir } = project.paths;
  const { label, waitMs } = change;
  const lock = { label: 'source', ...(waitMs === undefined ? {} : { waitMs }) };
  return withLock(join(stateDir, LOCKS.sourceEdit), lock, async () => {
    // Nothing writes this journal, but one that is there names owned files too.
    await recoverJournal(join(stateDir, JOURNALS.furnaceEdit));
    return transaction(join(stateDir, JOURNALS.sourceEdit), label, async (tx) => {
      if (!(await keepsPin(project))) {
        throw new FireForgeError(
          'refresh-pin-mismatch',
          'fireforge.json names another Firefox than when this command started: a rebase has ended, or an interrupted one was undone.',
          { exitCode: ExitCode.CONFIG_ERROR, hint: 'Run the command again.' }
        );
      }
      return body(tx);
    });
  });
}

interface Located {
  /** The owned file. */
  file: string;
  /** The override record. */
  record: string;
}

function locate(project: SourceProject, path: string): Located {
  assertEnginePath(path);
  const unownable = unownableReason(path);
  if (unownable !== undefined) {
    throw new FireForgeError('source-unownable-path', `${path} ${unownable}.`, {
      exitCode: ExitCode.INVALID_ARGUMENT,
      hint: 'Keep that change out of the source root, or make it in a file of the fork itself.',
    });
  }
  const layout = layoutOf(project);
  return {
    file: join(project.paths.source, path),
    record: join(layout.worktree, recordFile(layout, path)),
  };
}

/** The bytes of an owned file. A directory there holds owned files of its own and is none. */
async function readOwned(file: string): Promise<Buffer | undefined> {
  return (await pathInfo(file))?.kind === 'directory' ? undefined : readBytesIfExists(file);
}

async function readRecordAt(file: string): Promise<OverrideRecord | undefined> {
  return readJsonIfExists(file, overrideRecordSchema, {
    code: 'source-record-invalid',
    exitCode: ExitCode.CONFIG_ERROR,
    hint: `Correct what is reported in ${file}, or take the record back from version control with "git restore", then run the command again.`,
  });
}

async function upstreamEntry(
  pristine: Pristine,
  path: string
): Promise<{ blob: string; mode: RegularMode } | 'other' | undefined> {
  const [entry] = await listTree(pristine.repo, pristine.commit, {
    paths: [path],
    recursive: false,
  });
  if (entry === undefined) return undefined;
  const mode = regularMode(entry);
  return mode === undefined ? 'other' : { blob: entry.oid, mode };
}

/** How {@link override} declares a touch. */
export interface OverrideOptions {
  /** Declare an upstream deletion (a tombstone) instead of an edit. */
  readonly delete?: boolean;
  /** Default: the path's top directory. */
  readonly component?: string;
  /** Default `registration`. */
  readonly classification?: 'registration' | 'exception';
  /** Project-relative decision record; required for an exception. */
  readonly adr?: string;
  /** Make the writes part of this transaction, which the caller has from {@link changeSource}. */
  readonly tx?: Transaction;
  /** How long to wait for another writer of the checkout's owned files. */
  readonly waitMs?: number;
}

/** What {@link override} declared. */
export interface Declared {
  /** The record, as written or as it already was. */
  readonly record: OverrideRecord;
  /** Whether the merge driver configuration was written into the repository's git config. */
  readonly driverInstalled: boolean;
}

async function checkedOptions(
  project: SourceProject,
  path: string,
  options: OverrideOptions
): Promise<Pick<OverrideRecord, 'component' | 'classification' | 'adr'>> {
  const component = options.component ?? defaultComponent(path);
  if (!COMPONENT_PATTERN.test(component)) {
    throw new FireForgeError(
      'source-invalid-component',
      `"${component}" is not a component name.`,
      {
        exitCode: ExitCode.INVALID_ARGUMENT,
        hint: 'Name one with --component, using letters, digits, ".", "_" and "-", starting with a letter or digit.',
      }
    );
  }
  const classification = options.classification ?? 'registration';
  if (classification === 'exception' && options.adr === undefined) {
    throw new FireForgeError('source-adr-required', 'An exception needs its decision record.', {
      exitCode: ExitCode.INVALID_ARGUMENT,
      hint: 'Pass --adr <path> naming the approved decision record.',
    });
  }
  if (
    options.adr !== undefined &&
    (await pathInfo(join(project.root, options.adr)))?.kind !== 'file'
  ) {
    throw new FireForgeError(
      'source-adr-missing',
      `The decision record ${options.adr} does not exist.`,
      {
        exitCode: ExitCode.INVALID_ARGUMENT,
        hint: 'Write the record first, or name an existing one with --adr.',
      }
    );
  }
  return { component, classification, ...(options.adr === undefined ? {} : { adr: options.adr }) };
}

/**
 * Declares the first touch of an upstream file: writes its override record
 * and, for an edit, seeds the owned file with the pristine bytes to edit.
 * An existing owned file is refused unless it already holds the pristine
 * bytes, so no edit escapes its record. Also installs the merge driver.
 *
 * @param project - A source-mode project
 * @param pristine - The pinned pristine repository
 * @param path - The engine path
 * @param options - See {@link OverrideOptions}
 * @throws `source-not-upstream`, `source-override-exists`, `source-undeclared-edit`,
 *   `source-unownable-path`, `source-invalid-component`, `source-adr-required`,
 *   `source-adr-missing`
 */
export async function override(
  project: SourceProject,
  pristine: Pristine,
  path: string,
  options: OverrideOptions = {}
): Promise<Declared> {
  const located = locate(project, path);
  const declared = await checkedOptions(project, path, options);
  const upstream = await upstreamEntry(pristine, path);
  if (upstream === undefined || upstream === 'other') {
    throw new FireForgeError(
      'source-not-upstream',
      upstream === undefined
        ? `${path} is not an upstream file at the pinned commit.`
        : `${path} is not a regular file upstream, so it cannot be overridden.`,
      {
        exitCode: ExitCode.INVALID_ARGUMENT,
        ...(upstream === undefined
          ? { hint: `To add it, create ${project.config.source.root}/${path} directly.` }
          : {}),
      }
    );
  }
  const record: OverrideRecord = {
    kind: options.delete === true ? 'delete' : 'override',
    base: { commit: pristine.commit, blob: upstream.blob, mode: upstream.mode },
    ...declared,
  };
  const pristineBytes = defined(
    (await readPristineBlobs(pristine, [upstream.blob])).get(upstream.blob),
    () => `the pristine blob of ${path} was read`
  );
  const declare = async (tx: Transaction): Promise<void> => {
    const existing = await readRecordAt(located.record);
    const current = await readOwned(located.file);
    if (existing !== undefined) {
      const same = encodeRecord(existing) === encodeRecord(record);
      if (same && (current !== undefined || record.kind === 'delete')) return;
      throw new FireForgeError(
        'source-override-exists',
        `${path} ${same ? 'has an override record but no owned file' : 'already has an override record'}.`,
        {
          exitCode: ExitCode.INVALID_ARGUMENT,
          hint: same
            ? `Restore the file, or run "fireforge restore ${path}" and declare it again.`
            : `To change its component, classification or decision record, run "fireforge override ${path} --update" with the new values; "fireforge restore" removes it.`,
        }
      );
    }
    const untouched =
      current !== undefined &&
      options.delete !== true &&
      blobId(current, upstream.blob.length === 64 ? 'sha256' : 'sha1') === upstream.blob;
    const occupied = options.delete === true ? current : await pathInfo(located.file);
    if (occupied !== undefined && !untouched) {
      throw new FireForgeError(
        'source-undeclared-edit',
        `${project.config.source.root}/${path} already exists without an override record.`,
        {
          exitCode: ExitCode.INVALID_ARGUMENT,
          hint:
            options.delete === true
              ? 'Delete the owned file first.'
              : `Move it aside, run "fireforge override ${path}", then reapply the edit.`,
        }
      );
    }
    const attributesFile = join(project.paths.source, '.gitattributes');
    const attributes = completedAttributes(await readTextIfExists(attributesFile));
    await tx.write(located.record, encodeRecord(record));
    if (record.kind === 'override' && current === undefined) {
      await tx.write(located.file, pristineBytes, {
        mode: upstream.mode === '100755' ? 0o755 : 0o644,
      });
    }
    if (attributes !== undefined) await tx.write(attributesFile, attributes);
  };
  const { tx, waitMs } = options;
  if (tx !== undefined) await declare(tx);
  else await changeSource(project, { label: `the override of ${path}`, waitMs }, declare);
  const driver = await installMergeDriver(project);
  return { record, driverInstalled: driver.changed };
}

/** What {@link updateOverride} may change of a record; a key left out keeps its value. */
export interface UpdateOptions {
  readonly component?: string;
  readonly classification?: 'registration' | 'exception';
  /** Project-relative decision record. A record made a registration without one drops its own. */
  readonly adr?: string;
  /** How long to wait for another writer of the checkout's owned files. */
  readonly waitMs?: number;
}

/** What {@link updateOverride} changed. */
export interface Updated {
  /** The record as it was. */
  readonly previous: OverrideRecord;
  /** The record as written. */
  readonly record: OverrideRecord;
}

/**
 * Changes what an existing override record says about its change: the
 * component, the classification and the decision record. The upstream
 * identity, the kind and the owned file are not touched. The new values pass
 * the checks a first declaration makes.
 *
 * @param project - A source-mode project
 * @param path - The engine path
 * @param options - See {@link UpdateOptions}
 * @throws `source-not-overridden`, `source-override-unchanged`,
 *   `source-invalid-component`, `source-adr-required`, `source-adr-missing`
 */
export async function updateOverride(
  project: SourceProject,
  path: string,
  options: UpdateOptions
): Promise<Updated> {
  const located = locate(project, path);
  const change = { label: `the update of the override of ${path}`, waitMs: options.waitMs };
  return changeSource(project, change, async (tx) => {
    const previous = await readRecordAt(located.record);
    if (previous === undefined) {
      throw new FireForgeError('source-not-overridden', `${path} has no override record.`, {
        exitCode: ExitCode.INVALID_ARGUMENT,
        hint: `Declare it with "fireforge override ${path}".`,
      });
    }
    const classification = options.classification ?? previous.classification;
    // A record that becomes a registration keeps no decision record unless one is named.
    const adr =
      options.adr ?? (options.classification === 'registration' ? undefined : previous.adr);
    const declared = await checkedOptions(project, path, {
      component: options.component ?? previous.component,
      classification,
      ...(adr === undefined ? {} : { adr }),
    });
    const record: OverrideRecord = { kind: previous.kind, base: previous.base, ...declared };
    if (encodeRecord(record) === encodeRecord(previous)) {
      throw new FireForgeError(
        'source-override-unchanged',
        `The override record of ${path} already says that.`,
        {
          exitCode: ExitCode.INVALID_ARGUMENT,
          hint: 'Name what changes with --component, --classification or --adr.',
        }
      );
    }
    await tx.write(located.record, encodeRecord(record));
    return { previous, record };
  });
}

/** What {@link restore} removed. */
export interface Restored {
  readonly path: string;
  /** The record was a deletion; the upstream file comes back. */
  readonly wasDeletion: boolean;
  /** An owned file was removed. */
  readonly removedFile: boolean;
}

/**
 * Gives an upstream file back: removes its override record and owned file,
 * so the next materialization restores the upstream bytes. Uncommitted
 * edits of the owned file are refused unless `discard`.
 *
 * @param project - A source-mode project
 * @param path - The engine path
 * @param options - `discard` drops uncommitted edits
 * @throws `source-not-overridden`, `source-uncommitted-edit`
 */
export async function restore(
  project: SourceProject,
  path: string,
  options: { discard?: boolean; waitMs?: number } = {}
): Promise<Restored> {
  const located = locate(project, path);
  const layout = layoutOf(project);
  const change = { label: `the restore of ${path}`, waitMs: options.waitMs };
  return changeSource(project, change, async (tx) => {
    const record = await readRecordAt(located.record);
    if (record === undefined) {
      throw new FireForgeError('source-not-overridden', `${path} has no override record.`, {
        exitCode: ExitCode.INVALID_ARGUMENT,
        hint: 'See "fireforge status --json" for the recorded paths.',
      });
    }
    const current = await readOwned(located.file);
    if (current !== undefined && options.discard !== true) {
      const pristineFormat = record.base.blob.length === 64 ? 'sha256' : 'sha1';
      const committed = await resolveRevision(layout.worktree, `HEAD:${layout.source}/${path}`);
      const expendable =
        blobId(current, pristineFormat) === record.base.blob ||
        (committed !== undefined &&
          blobId(current, await objectFormat(layout.worktree)) === committed);
      if (!expendable) {
        throw new FireForgeError(
          'source-uncommitted-edit',
          `${project.config.source.root}/${path} has uncommitted edits a restore would lose.`,
          { exitCode: ExitCode.INVALID_ARGUMENT, hint: 'Commit them, or pass --discard.' }
        );
      }
    }
    if (current !== undefined) await tx.remove(located.file);
    await tx.remove(located.record);
    return { path, wasDeletion: record.kind === 'delete', removedFile: current !== undefined };
  });
}

/**
 * Reads engine paths as the checkout would build them without its
 * components: the owned file, or the pristine bytes of a path that is not
 * owned.
 *
 * @param project - A source-mode project
 * @param pristine - The pinned pristine repository
 * @param paths - The engine paths
 * @returns The bytes by path; one that is absent or deleted by a record is left out
 */
export async function readSourceFiles(
  project: SourceProject,
  pristine: Pristine,
  paths: readonly string[]
): Promise<Map<string, Buffer>> {
  const found = new Map<string, Buffer>();
  const unowned: string[] = [];
  for (const path of new Set(paths)) {
    const located = locate(project, path);
    const owned = await readOwned(located.file);
    if (owned !== undefined) found.set(path, owned);
    else if ((await readRecordAt(located.record))?.kind !== 'delete') unowned.push(path);
  }
  if (unowned.length === 0) return found;
  const entries = (
    await listTree(pristine.repo, pristine.commit, { paths: unowned, recursive: false })
  ).filter((entry) => regularMode(entry) !== undefined);
  const blobs = await readPristineBlobs(
    pristine,
    entries.map((entry) => entry.oid)
  );
  for (const { path, oid } of entries) {
    found.set(
      path,
      defined(blobs.get(oid), () => `the pristine blob of ${path} was read`)
    );
  }
  return found;
}

/**
 * Writes an owned file for a helper that edits engine paths. An upstream
 * path must have a current override record first. An existing file keeps its
 * mode; a new one takes upstream's, else a regular file's.
 *
 * @param project - A source-mode project
 * @param pristine - The pinned pristine repository
 * @param path - The engine path
 * @param content - The new bytes
 * @param tx - The transaction the write joins, from {@link changeSource}
 * @throws `source-override-required`
 */
export async function writeSourceFile(
  project: SourceProject,
  pristine: Pristine,
  path: string,
  content: Uint8Array,
  tx: Transaction
): Promise<void> {
  const located = locate(project, path);
  const upstream = await upstreamEntry(pristine, path);
  if (upstream !== undefined) {
    const record = await readRecordAt(located.record);
    const current =
      upstream !== 'other' &&
      record?.kind === 'override' &&
      record.base.commit === pristine.commit &&
      record.base.blob === upstream.blob;
    if (!current) {
      throw new FireForgeError(
        'source-override-required',
        `${path} is an upstream file without a current override record.`,
        { exitCode: ExitCode.GENERAL_ERROR, hint: `Run "fireforge override ${path}" first.` }
      );
    }
  }
  const mode = upstream?.mode === '100755' ? 0o755 : 0o644;
  const created = (await pathInfo(located.file)) === undefined;
  await tx.write(located.file, content, created ? { mode } : {});
}
