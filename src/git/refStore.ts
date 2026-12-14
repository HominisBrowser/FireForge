// SPDX-License-Identifier: EUPL-1.2
/**
 * Shared versioned JSON record store backed by one Git ref pointing at a single
 * JSON blob, updated by compare-and-swap. Used by cross-worktree stores such as
 * `refs/fireforge/passes` and `refs/fireforge/controls`.
 */
import { isRecord, parseJson, stringifyJson } from '../kernel/json.js';
import { s, type Schema } from '../kernel/schema.js';
import { readBlobs, writeBlobs } from './objects.js';
import { updateRef } from './refs.js';
import { resolveRevision } from './repo.js';

/** Attempts to move a CAS ref before giving up. */
const DEFAULT_ATTEMPTS = 5;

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
  /** Maximum compare-and-swap retries (defaults to 5). */
  readonly attempts?: number;
}

/** Result of reading a versioned Git-ref JSON blob store. */
export interface RefStoreSnapshot<T> {
  /** Object ID of the current blob, or undefined when the ref does not exist. */
  readonly blob: string | undefined;
  /** Decoded records by key (empty on missing, corrupt, or foreign-version blobs). */
  readonly entries: Record<string, T[]>;
  /** True when the ref holds a newer format version that this build must not overwrite. */
  readonly foreign: boolean;
}

/** Compare-and-swap reader and writer for a versioned Git-ref JSON store. */
export interface RefStore<T extends { at: string }> {
  /** Reads the current blob and entries; sets `foreign` when a newer format wrote it. */
  read(repository: string): Promise<RefStoreSnapshot<T>>;
  /** Merges `added` into the ref by compare-and-swap; returns false on foreign format or lost race. */
  merge(repository: string, added: Readonly<Record<string, readonly T[]>>): Promise<boolean>;
}

const newestFirst = <T extends { at: string }>(a: T, b: T): number =>
  a.at < b.at ? 1 : a.at > b.at ? -1 : 0;

/**
 * Creates a compare-and-swap Git-ref JSON store for timestamped records grouped by key.
 *
 * @param spec - See {@link RefStoreSpec}
 */
export function createRefStore<T extends { at: string }>(spec: RefStoreSpec<T>): RefStore<T> {
  const mapSchema = s.record(s.array(spec.itemSchema));
  const attempts = spec.attempts ?? DEFAULT_ATTEMPTS;

  const read = async (repository: string): Promise<RefStoreSnapshot<T>> => {
    const blob = await resolveRevision(repository, spec.ref);
    if (blob === undefined) return { blob, entries: {}, foreign: false };
    try {
      const content = (await readBlobs(repository, [blob])).get(blob);
      const document = parseJson(content?.toString('utf8') ?? '', { source: spec.ref });
      const version = isRecord(document) ? document['version'] : undefined;
      if (typeof version === 'number' && version > spec.version) {
        return { blob, entries: {}, foreign: true };
      }
      if (!isRecord(document) || version !== spec.version) {
        return { blob, entries: {}, foreign: false };
      }
      const entries = mapSchema.parse(document[spec.field], { source: spec.ref });
      return { blob, entries, foreign: false };
    } catch {
      return { blob, entries: {}, foreign: false };
    }
  };

  const merged = (
    held: Record<string, T[]>,
    added: Readonly<Record<string, readonly T[]>>
  ): Record<string, T[]> => {
    const all: Record<string, T[]> = { ...held };
    for (const [id, items] of Object.entries(added)) {
      const byIdentity = new Map<string, T>();
      const known = Object.hasOwn(held, id) ? (held[id] ?? []) : [];
      for (const item of [...known, ...items].sort(newestFirst).reverse()) {
        byIdentity.set(spec.identity(item), item);
      }
      all[id] = [...byIdentity.values()].sort(newestFirst).slice(0, spec.maxPerKey);
    }
    const latest = (id: string): string => all[id]?.[0]?.at ?? '';
    const kept = Object.keys(all)
      .sort((a, b) => (latest(a) < latest(b) ? 1 : latest(a) > latest(b) ? -1 : 0))
      .slice(0, spec.maxKeys)
      .sort();
    return Object.fromEntries(kept.map((id) => [id, all[id] ?? []]));
  };

  const merge = async (
    repository: string,
    added: Readonly<Record<string, readonly T[]>>
  ): Promise<boolean> => {
    if (Object.keys(added).length === 0) return true;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const { blob, entries, foreign } = await read(repository);
      if (foreign) return false;
      const text = stringifyJson({ version: spec.version, [spec.field]: merged(entries, added) });
      const [next] = await writeBlobs(repository, [Buffer.from(text)]);
      if (next === undefined) return false;
      if (next === blob) return true;
      if (await updateRef(repository, spec.ref, next, { expect: blob ?? null })) return true;
    }
    return false;
  };

  return { read, merge };
}
