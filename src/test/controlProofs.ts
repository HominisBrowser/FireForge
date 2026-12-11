// SPDX-License-Identifier: EUPL-1.2
/**
 * The proofs of declared negative controls that every worktree of a
 * repository shares: for each control ID, the newest runs that caught its
 * mutation on a clean committed tree, kept as one JSON blob the git ref
 * `refs/fireforge/controls` points at.
 *
 * A proof says what was proven and on what: the diff by content, the test
 * and the expected labels, whether the test ran with a window, the tree, the
 * FireForge build and the pinned Firefox. Whether it still stands for
 * another tree is judged where the gate reads it. A checkout's own record of
 * every run, caught or not, is `controls.json` (`controlRecord.ts`).
 *
 * The ref moves by compare-and-swap. A writer that lost the race reads the
 * winner's proofs and adds its own to them, so two gates that finish
 * together both keep what they proved.
 */
import { readBlobs, writeBlobs } from '../git/objects.js';
import { updateRef } from '../git/refs.js';
import { resolveRevision } from '../git/repo.js';
import { isRecord, parseJson, stringifyJson } from '../kernel/json.js';
import { type Infer, s } from '../kernel/schema.js';

/** The ref holding the shared proofs. */
export const CONTROLS_REF = 'refs/fireforge/controls';

/** Proofs of one control that stay: on different trees, for checkouts that differ. */
const KEPT_PER_CONTROL = 4;
/** Controls the blob holds in all; the ones proven longest ago go first. */
const KEPT_CONTROLS = 2000;
const PROOFS_VERSION = 1;
/** Attempts to move the ref before giving up. */
const ATTEMPTS = 5;

const proofSchema = s.object({
  /** SHA-256 of the diff's bytes. */
  diff: s.string({ min: 1 }),
  /** The engine-relative test that caught the mutation. */
  test: s.string({ min: 1 }),
  /** The labels it went red at. */
  assertions: s.array(s.string()),
  /** The labels of reds it allowed without requiring them; absent reads as none. */
  allowed: s.array(s.string()).optional(),
  /** Whether the control expected a process crash rather than named assertions. */
  expectCrash: s.boolean().optional(),
  /** Whether the test ran with a window. */
  headed: s.boolean(),
  /** What the run took from the lane its control names; absent for a control that names none. */
  lane: s.string().optional(),
  /** The committed tree it was caught on. */
  tree: s.string({ min: 1 }),
  commit: s.string().optional(),
  /** The FireForge build that judged it, as `fireforge version` prints it. */
  tool: s.string(),
  /** The pinned Firefox it ran on. */
  pin: s.string(),
  at: s.string(),
});

/** One run that caught a declared control on a committed tree. */
export type ControlProof = Infer<typeof proofSchema>;

const fileSchema = s.object({ version: s.int(), proofs: s.record(s.array(proofSchema)) });

type Proofs = Record<string, ControlProof[]>;

/** The blob the ref points at and what it holds; `foreign` for a blob another format wrote. */
async function readRef(
  repository: string
): Promise<{ blob: string | undefined; proofs: Proofs; foreign: boolean }> {
  const blob = await resolveRevision(repository, CONTROLS_REF);
  if (blob === undefined) return { blob, proofs: {}, foreign: false };
  try {
    const content = (await readBlobs(repository, [blob])).get(blob);
    const document = parseJson(content?.toString('utf8') ?? '', { source: CONTROLS_REF });
    // A newer format may have changed everything but its version.
    const version = isRecord(document) ? document['version'] : undefined;
    if (typeof version === 'number' && version > PROOFS_VERSION) {
      return { blob, proofs: {}, foreign: true };
    }
    const file = fileSchema.parse(document, { source: CONTROLS_REF });
    return { blob, proofs: file.version === PROOFS_VERSION ? file.proofs : {}, foreign: false };
  } catch {
    // What cannot be read proves nothing, and the next proof replaces it.
    return { blob, proofs: {}, foreign: false };
  }
}

/**
 * The shared proofs by control ID, each list newest first. A missing or
 * unreadable ref reads as none.
 *
 * @param repository - The repository's top directory
 */
export async function readControlProofs(repository: string): Promise<Proofs> {
  try {
    return (await readRef(repository)).proofs;
  } catch {
    return {};
  }
}

/** What makes two proofs the same proof, taken at different times. */
const identity = (proof: ControlProof): string =>
  JSON.stringify([
    proof.diff,
    proof.test,
    [...proof.assertions].sort(),
    [...(proof.allowed ?? [])].sort(),
    proof.expectCrash === true,
    proof.headed,
    proof.tree,
    proof.tool,
    proof.pin,
  ]);

const newestFirst = (a: ControlProof, b: ControlProof): number =>
  a.at < b.at ? 1 : a.at > b.at ? -1 : 0;

/** `held` with `added`, the newest of each proof kept, bounded per control and in all. */
function merged(held: Proofs, added: Readonly<Record<string, readonly ControlProof[]>>): Proofs {
  const all: Proofs = { ...held };
  for (const [id, proofs] of Object.entries(added)) {
    const byIdentity = new Map<string, ControlProof>();
    for (const proof of [...(Object.hasOwn(held, id) ? (held[id] ?? []) : []), ...proofs]
      .sort(newestFirst)
      .reverse()) {
      byIdentity.set(identity(proof), proof);
    }
    all[id] = [...byIdentity.values()].sort(newestFirst).slice(0, KEPT_PER_CONTROL);
  }
  const latest = (id: string): string => all[id]?.[0]?.at ?? '';
  const kept = Object.keys(all)
    .sort((a, b) => (latest(a) < latest(b) ? 1 : latest(a) > latest(b) ? -1 : 0))
    .slice(0, KEPT_CONTROLS)
    .sort();
  return Object.fromEntries(kept.map((id) => [id, all[id] ?? []]));
}

/**
 * Adds proofs to the shared ones.
 *
 * @param repository - The repository's top directory
 * @param added - The proofs, by control ID
 * @returns False when the ref could not be moved: it holds a newer format, or other writers won every attempt
 */
export async function shareControlProofs(
  repository: string,
  added: Readonly<Record<string, readonly ControlProof[]>>
): Promise<boolean> {
  if (Object.keys(added).length === 0) return true;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const { blob, proofs, foreign } = await readRef(repository);
    if (foreign) return false;
    const text = stringifyJson({ version: PROOFS_VERSION, proofs: merged(proofs, added) });
    const [next] = await writeBlobs(repository, [Buffer.from(text)]);
    if (next === undefined) return false;
    if (next === blob) return true;
    if (await updateRef(repository, CONTROLS_REF, next, { expect: blob ?? null })) return true;
  }
  return false;
}
