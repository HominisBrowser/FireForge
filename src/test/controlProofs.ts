// SPDX-License-Identifier: EUPL-1.2
/**
 * The proofs of declared negative controls that every worktree of a
 * repository shares: for each control ID, the newest runs that caught its
 * mutation on a clean committed tree, kept as one JSON blob the git ref
 * `refs/fireforge/controls` points at.
 *
 * A proof says what was proven and on what: the diff by content, the test
 * and the expected labels, whether the test ran with a window, the tree, the
 * rules it was judged by and the pinned Firefox. Whether it still stands for
 * another tree is judged where the gate reads it. A checkout's own record of
 * every run, caught or not, is `controls.json` (`controlRecord.ts`).
 *
 * The ref moves by compare-and-swap. A writer that lost the race reads the
 * winner's proofs and adds its own to them, so two gates that finish
 * together both keep what they proved.
 */
import { createRefStore } from '../git/refStore.js';
import { toError } from '../kernel/errors.js';
import { warn } from '../kernel/log.js';
import { type Infer, s } from '../kernel/schema.js';

/** The ref holding the shared proofs. */
export const CONTROLS_REF = 'refs/fireforge/controls';

export const controlProofSchema = s.object({
  /** SHA-256 of the diff's bytes. */
  diff: s.string({ min: 1 }),
  /** The engine-relative test that caught the mutation. */
  test: s.string({ min: 1 }),
  /** The labels it went red at. */
  assertions: s.array(s.string()),
  /** The labels of reds it allowed without requiring them; absent reads as none. */
  allowed: s.array(s.string()).optional(),
  /** Whether the test ran with a window. */
  headed: s.boolean(),
  /** What the run took from the lane its control names; absent for a control that names none. */
  lane: s.string().optional(),
  /** The committed tree it was caught on. */
  tree: s.string({ min: 1 }),
  commit: s.string().optional(),
  /** The rules it was judged by: what `proofSemanticsVersion` returned. */
  tool: s.string(),
  /** The pinned Firefox it ran on. */
  pin: s.string(),
  at: s.string(),
});

/** One run that caught a declared control on a committed tree. */
export type ControlProof = Infer<typeof controlProofSchema>;

type Proofs = Record<string, ControlProof[]>;

const proofStore = createRefStore<ControlProof>({
  ref: CONTROLS_REF,
  field: 'proofs',
  version: 1,
  itemSchema: controlProofSchema,
  maxPerKey: 4,
  maxKeys: 2000,
  identity: (proof) =>
    JSON.stringify([
      proof.diff,
      proof.test,
      [...proof.assertions].sort(),
      [...(proof.allowed ?? [])].sort(),
      proof.headed,
      proof.lane ?? null,
      proof.tree,
      proof.commit ?? null,
      proof.tool,
      proof.pin,
    ]),
});

/**
 * The shared proofs by control ID, each list newest first. A missing ref
 * reads as none, and so does one that cannot be read, with a warning.
 *
 * @param repository - The repository's top directory
 */
export async function readControlProofs(repository: string): Promise<Proofs> {
  try {
    return (await proofStore.read(repository)).entries;
  } catch (error: unknown) {
    warn(`${CONTROLS_REF} was not read, so no shared proof stands: ${toError(error).message}`);
    return {};
  }
}

/**
 * Adds proofs to the shared ones.
 *
 * @param repository - The repository's top directory
 * @param added - The proofs, by control ID
 * @returns False when the ref could not be moved: it holds a newer format, or other writers won every attempt
 */
export function shareControlProofs(
  repository: string,
  added: Readonly<Record<string, readonly ControlProof[]>>
): Promise<boolean> {
  return proofStore.merge(repository, added);
}
