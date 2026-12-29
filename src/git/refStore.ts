// SPDX-License-Identifier: EUPL-1.2
/**
 * Shared versioned JSON record store backed by one Git ref pointing at a single
 * JSON blob, updated by compare-and-swap. Used by cross-worktree stores such as
 * `refs/fireforge/passes` and `refs/fireforge/controls`.
 *
 * A merge writes the whole document again, so it must know what it writes
 * over. A git call that fails, or an object git cannot give back, therefore
 * ends a read with an error instead of an empty store, and a record this
 * build cannot read, such as one with a field a later build added, is held
 * back from the reader but kept by a merge. Only a blob that is no document
 * of this store at all is replaced. A snapshot names both, for the reader
 * whom a missing record misleads.
 */
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { isRecord, parseJson, stringifyJson } from '../kernel/json.js';
import { s, type Schema } from '../kernel/schema.js';
import { readBlobs, writeBlobs } from './objects.js';
import { updateRef } from './refs.js';
import { resolveRevision } from './repo.js';

/** Attempts to move a CAS ref before giving up. */
const MAX_ATTEMPTS = 5;

/** Configuration for a versioned Git-ref JSON blob store of timestamped records keyed by ID. */
export interface RefStoreSpec<T extends { at: string }> {
  /** Full ref name, e.g. `refs/fireforge/passes`. */
  readonly ref: string;
  /** Top-level JSON property holding the `Record<string, T[]>` map (e.g. `'passes'` or `'proofs'`). */
  readonly field: string;
  /** Format version written and read by this store. */
  readonly version: number;
  /** Schema validating each item in the map. */
  readonly itemSchema: Schema<T>;
  /** Maximum records kept per key (newest first). */
  readonly maxPerKey: number;
  /** Maximum keys kept in the store (most recently updated first). */
  readonly maxKeys: number;
  /** Deduplication identity for two records under the same key. */
  readonly identity: (item: T) => string;
}

/** Result of reading a versioned Git-ref JSON blob store. */
export interface RefStoreSnapshot<T> {
  /** Object ID of the current blob, or undefined when the ref does not exist. */
  readonly blob: string | undefined;
  /** Decoded records by key; empty without a ref, and for a blob of another format. */
  readonly entries: Record<string, T[]>;
  /** The records of the document that do not match the item schema, by key, as stored. */
  readonly unreadable: ReadonlyMap<string, readonly unknown[]>;
  /** True when the ref holds a newer format version that this build must not overwrite. */
  readonly foreign: boolean;
  /** True when the ref holds a blob that is no document of this store, which a merge replaces. */
  readonly malformed: boolean;
}

/** Compare-and-swap reader and writer for a versioned Git-ref JSON store. */
export interface RefStore<T extends { at: string }> {
  /** Reads the current blob and entries; sets `foreign` when a newer format wrote it. Throws when git cannot say what it holds. */
  read(repository: string): Promise<RefStoreSnapshot<T>>;
  /**
   * Merges `added` into the ref by compare-and-swap; returns false on foreign
   * format or lost race. Throws as {@link read} does, with the ref left as it was.
   */
  merge(repository: string, added: Readonly<Record<string, readonly T[]>>): Promise<boolean>;
  /**
   * Replaces the records under `id` by what `change` makes of them, by compare-and-swap: at each
   * try it is given those that are there then. Returns and throws as {@link merge} does.
   */
  revise(
    repository: string,
    id: string,
    change: (items: readonly T[]) => Promise<T[]>
  ): Promise<boolean>;
}

const newestFirst = <T extends { at: string }>(a: T, b: T): number =>
  a.at < b.at ? 1 : a.at > b.at ? -1 : 0;

/** The shape of the map in a document, before its records are judged one by one. */
const storedMap = s.record(s.array(s.unknown()));

/** When a stored record was made; a record that does not say counts as the oldest. */
const dateOf = (item: unknown): string =>
  isRecord(item) && typeof item['at'] === 'string' ? item['at'] : '';

/**
 * The blob behind a ref, or undefined when there is no such ref.
 *
 * @param repository - The repository's top directory
 * @param ref - A ref that points at a blob
 * @throws `git-object-unreadable` when git cannot give the object back. Git calls a
 *   damaged one missing as well, so nothing says that what it holds is lost
 */
export async function readRefBlob(
  repository: string,
  ref: string
): Promise<{ id: string; content: Buffer } | undefined> {
  const id = await resolveRevision(repository, ref);
  if (id === undefined) return undefined;
  const content = (await readBlobs(repository, [id])).get(id);
  if (content !== undefined) return { id, content };
  throw new FireForgeError(
    'git-object-unreadable',
    `${ref} names ${id}, which git cannot read. "git fsck" says what is wrong with it; ` +
      `if it is lost, "git update-ref -d ${ref}" starts anew without what it recorded.`,
    { exitCode: ExitCode.GIT_ERROR }
  );
}

/** The document a blob holds, or undefined when it is not JSON. */
function decode(content: Buffer): unknown {
  try {
    return parseJson(content.toString('utf8'));
  } catch {
    return undefined;
  }
}

/** Creates a compare-and-swap Git-ref JSON store for timestamped records grouped by key. */
export function createRefStore<T extends { at: string }>(spec: RefStoreSpec<T>): RefStore<T> {
  const read = async (repository: string): Promise<RefStoreSnapshot<T>> => {
    const held = await readRefBlob(repository, spec.ref);
    const empty = {
      blob: held?.id,
      entries: {},
      unreadable: new Map<string, unknown[]>(),
      foreign: false,
      malformed: false,
    };
    if (held === undefined) return empty;
    const document = decode(held.content);
    if (!isRecord(document)) return { ...empty, malformed: true };
    const { version } = document;
    if (typeof version === 'number' && version > spec.version) return { ...empty, foreign: true };
    const stored = storedMap.validate(document[spec.field]);
    if (version !== spec.version || !stored.ok) return { ...empty, malformed: true };
    const entries = new Map<string, T[]>();
    const unreadable = new Map<string, unknown[]>();
    for (const [id, items] of Object.entries(stored.value)) {
      const known: T[] = [];
      const unknown: unknown[] = [];
      for (const item of items) {
        const checked = spec.itemSchema.validate(item);
        if (checked.ok) known.push(checked.value);
        else unknown.push(item);
      }
      if (known.length > 0) entries.set(id, known);
      if (unknown.length > 0) unreadable.set(id, unknown);
    }
    // fromEntries defines own properties, so a key such as `__proto__` stays data.
    return { ...empty, entries: Object.fromEntries(entries), unreadable };
  };

  /** The map a merge stores: the readable records bounded per key, and the unreadable ones as they are. */
  const merged = (
    { entries, unreadable }: RefStoreSnapshot<T>,
    added: Readonly<Record<string, readonly T[]>>
  ): Record<string, unknown[]> => {
    const all = new Map<string, unknown[]>(Object.entries(entries));
    for (const [id, items] of Object.entries(added)) {
      const byIdentity = new Map<string, T>();
      const known = Object.hasOwn(entries, id) ? (entries[id] ?? []) : [];
      // Of two with one date the stored one stays: it may say more, such as what answered a red since.
      for (const item of [...known, ...items].sort(newestFirst).reverse()) {
        byIdentity.set(spec.identity(item), item);
      }
      all.set(id, [...byIdentity.values()].sort(newestFirst).slice(0, spec.maxPerKey));
    }
    for (const [id, items] of unreadable) all.set(id, [...(all.get(id) ?? []), ...items]);
    const latest = (items: readonly unknown[]): string =>
      items.map(dateOf).reduce((a, b) => (a < b ? b : a), '');
    const kept = [...all]
      .filter(([, items]) => items.length > 0)
      .map(([id, items]) => ({ id, items, at: latest(items) }))
      .sort(newestFirst)
      .slice(0, spec.maxKeys)
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    return Object.fromEntries(kept.map(({ id, items }) => [id, items]));
  };

  /** Stores the map `change` makes of what is held, or nothing when it makes none. */
  const write = async (
    repository: string,
    change: (held: RefStoreSnapshot<T>) => Promise<Record<string, unknown[]> | undefined>
  ): Promise<boolean> => {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const held = await read(repository);
      const { blob } = held;
      if (held.foreign) return false;
      const map = await change(held);
      if (map === undefined) return true;
      const text = stringifyJson({ version: spec.version, [spec.field]: map });
      const [next] = await writeBlobs(repository, [Buffer.from(text)]);
      if (next === undefined) return false;
      if (next === blob) return true;
      if (await updateRef(repository, spec.ref, next, { expect: blob ?? null })) return true;
    }
    return false;
  };

  return {
    read,
    merge: async (repository, added) =>
      Object.keys(added).length === 0 ||
      write(repository, (held) => Promise.resolve(merged(held, added))),
    revise: (repository, id, change) =>
      write(repository, async (held) => {
        const items = Object.hasOwn(held.entries, id) ? (held.entries[id] ?? []) : [];
        if (items.length === 0) return undefined;
        return merged({ ...held, entries: { ...held.entries, [id]: await change(items) } }, {});
      }),
  };
}
