// SPDX-License-Identifier: EUPL-1.2
/**
 * Portable proof export and import across machines (`gate export-proofs` /
 * `gate import-proofs`). Transfers `refs/fireforge/passes` with the reds that
 * outweigh them (`refs/fireforge/reds`), `refs/fireforge/controls`,
 * `refs/fireforge/accepted/*` and the red deep runs (`refs/fireforge/deep-state`),
 * and optionally fast-forwards `refs/fireforge/verified` and `refs/fireforge/deep`
 * via a single JSON archive, avoiding raw git-blob ref pushes that tree-checking
 * pre-push hooks reject.
 */
import { resolve } from 'node:path';

import { listRefs, updateRef } from '../git/refs.js';
import { isAncestor, resolveRevision } from '../git/repo.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { readJsonIfExists, writeJson } from '../kernel/json.js';
import { info } from '../kernel/log.js';
import { type Infer, s } from '../kernel/schema.js';
import { mapLimit } from '../kernel/time.js';
import type { Project } from '../project/project.js';
import {
  type ControlProof,
  controlProofSchema,
  readControlProofs,
  shareControlProofs,
} from '../test/controlProofs.js';
import { deepStateSchema, mergeDeepReds, readDeepState, recordDeepPass } from './gateDeep.js';
import {
  type EntryPass,
  entryPassSchema,
  type EntryRed,
  entryRedSchema,
  passStore,
  readStoredReds,
  redStore,
} from './gatePasses.js';
import {
  type Acceptance,
  acceptancesSchema,
  ACCEPTED_REF_PREFIX,
  DEEP_REF,
  readAcceptances,
  recordAcceptance,
  VERIFIED_REF,
} from './record.js';

const proofArchiveSchema = s.object({
  schemaVersion: s.literal(3),
  exportedAt: s.string(),
  verified: s.union(s.string(), s.literal(null)),
  deep: s.union(s.string(), s.literal(null)),
  /** When the deep run of `deep` passed, and the red ones no pass followed. */
  deepState: deepStateSchema,
  passes: s.record(s.array(entryPassSchema)),
  /** The reds that outweigh earlier passes of the same entries. */
  reds: s.record(s.array(entryRedSchema)),
  controls: s.record(s.array(controlProofSchema)),
  accepted: s.record(acceptancesSchema),
});

export type ProofArchive = Infer<typeof proofArchiveSchema>;

export interface ExportProofsResult {
  file: string;
  verified: string | null;
  deep: string | null;
  lanes: number;
  passCount: number;
  redCount: number;
  controls: number;
  controlProofCount: number;
  acceptedTrees: number;
}

export interface ImportProofsResult {
  file: string;
  passesImported: number;
  redsImported: number;
  controlsImported: number;
  acceptancesImported: number;
  skippedMissingCommits: number;
  verifiedMoved: string | null;
  deepMoved: string | null;
}

function repoOf(project: Project): string {
  return project.checkout.worktree ?? project.root;
}

/** Reads stored passes; none, with a line that says so, when they cannot be read. */
async function readStoredPasses(repository: string): Promise<Record<string, EntryPass[]>> {
  try {
    const { entries, foreign } = await passStore.read(repository);
    if (foreign) {
      info(
        'refs/fireforge/passes was written by a newer FireForge version; skipping export of passes.'
      );
    }
    return entries;
  } catch (error: unknown) {
    info(
      `refs/fireforge/passes could not be read (${toError(error).message}); exporting no passes.`
    );
    return {};
  }
}

/** The acceptances of every `refs/fireforge/accepted/<tree>`; one that cannot be read fails the export. */
async function readAllAcceptances(
  repository: string
): Promise<Record<string, Record<string, Acceptance>>> {
  const result: Record<string, Record<string, Acceptance>> = {};
  for (const { ref } of await listRefs(repository, ACCEPTED_REF_PREFIX)) {
    const tree = ref.slice(ACCEPTED_REF_PREFIX.length);
    if (tree === '') continue;
    const accepted = await readAcceptances(repository, tree);
    if (Object.keys(accepted).length > 0) result[tree] = accepted;
  }
  return result;
}

/** Exports all FireForge proof refs of this repository to a portable JSON archive file. */
export async function exportGateProofs(
  project: Project,
  outPath: string
): Promise<ExportProofsResult> {
  const repository = repoOf(project);
  const file = resolve(project.root, outPath);
  const [verified, deep, deepState, passes, reds, controls, accepted] = await Promise.all([
    resolveRevision(repository, VERIFIED_REF, 'commit'),
    resolveRevision(repository, DEEP_REF, 'commit'),
    readDeepState(repository),
    readStoredPasses(repository),
    readStoredReds(repository),
    readControlProofs(repository),
    readAllAcceptances(repository),
  ]);
  const archive: ProofArchive = {
    schemaVersion: 3,
    exportedAt: new Date().toISOString(),
    verified: verified ?? null,
    deep: deep ?? null,
    deepState,
    passes,
    reds,
    controls,
    accepted,
  };
  await writeJson(file, archive);
  const passCount = Object.values(passes).reduce((sum, list) => sum + list.length, 0);
  const controlProofCount = Object.values(controls).reduce((sum, list) => sum + list.length, 0);
  return {
    file,
    verified: archive.verified,
    deep: archive.deep,
    lanes: Object.keys(passes).length,
    passCount,
    redCount: Object.values(reds).flat().length,
    controls: Object.keys(controls).length,
    controlProofCount,
    acceptedTrees: Object.keys(accepted).length,
  };
}

/** Fast-forwards a local commit ref when the target exists locally and is absent or a descendant. */
async function maybeAdvanceRef(
  repository: string,
  ref: string,
  target: string | null,
  move = (before: string | undefined): Promise<boolean> =>
    updateRef(repository, ref, target, { expect: before ?? null })
): Promise<string | null> {
  if (target === null) return null;
  if ((await resolveRevision(repository, target, 'commit')) !== target) return null;
  const current = await resolveRevision(repository, ref, 'commit');
  if (current === target) return null;
  if (
    current !== undefined &&
    !(await isAncestor(repository, current, target).catch(() => false))
  ) {
    return null;
  }
  return (await move(current)) ? target : null;
}

/** Resolves and caches the tree SHA of a local commit (undefined if commit does not exist locally). */
function createCommitTreeResolver(
  repository: string
): (commit: string) => Promise<string | undefined> {
  const cache = new Map<string, Promise<string | undefined>>();
  return (commit: string): Promise<string | undefined> => {
    let pending = cache.get(commit);
    if (pending === undefined) {
      pending = resolveRevision(repository, commit, 'commit').then(
        (resolved) =>
          resolved === commit
            ? resolveRevision(repository, commit, 'tree').catch(() => undefined)
            : undefined,
        () => undefined
      );
      cache.set(commit, pending);
    }
    return pending;
  };
}

/** Filters archived passes and control proofs to entries whose commits and trees exist and match locally. */
async function filterPortableProofs(
  repository: string,
  archive: ProofArchive,
  commitTree: (commit: string) => Promise<string | undefined>
): Promise<{
  passesToMerge: Record<string, EntryPass[]>;
  passesImported: number;
  controlsToMerge: Record<string, ControlProof[]>;
  controlsImported: number;
  skippedMissingCommits: number;
}> {
  let skippedMissingCommits = 0;
  const passesToMerge: Record<string, EntryPass[]> = {};
  let passesImported = 0;
  for (const [id, list] of Object.entries(archive.passes)) {
    const kept: EntryPass[] = [];
    for (const entry of list) {
      // Skip output-bearing passes: host-local output directories cannot transfer, and stripping them could clobber a valid local pass.
      if (entry.output !== undefined) continue;
      if ((await commitTree(entry.commit)) !== entry.tree) {
        skippedMissingCommits += 1;
        continue;
      }
      kept.push(entry);
    }
    if (kept.length > 0) {
      passesToMerge[id] = kept;
      passesImported += kept.length;
    }
  }
  const controlsToMerge: Record<string, ControlProof[]> = {};
  let controlsImported = 0;
  for (const [id, list] of Object.entries(archive.controls)) {
    const kept: ControlProof[] = [];
    for (const entry of list) {
      const valid =
        entry.commit !== undefined
          ? (await commitTree(entry.commit)) === entry.tree
          : (await resolveRevision(repository, entry.tree, 'tree').catch(() => undefined)) ===
            entry.tree;
      if (!valid) {
        skippedMissingCommits += 1;
        continue;
      }
      kept.push(entry);
    }
    if (kept.length > 0) {
      controlsToMerge[id] = kept;
      controlsImported += kept.length;
    }
  }
  return {
    passesToMerge,
    passesImported,
    controlsToMerge,
    controlsImported,
    skippedMissingCommits,
  };
}

/** Ends the import when a store did not take what the archive holds. */
function taken(merged: boolean, what: string, ref: string): void {
  if (merged) return;
  throw new FireForgeError(
    'gate-import-failed',
    `Could not merge the imported ${what} into refs/fireforge/${ref}.`,
    { exitCode: ExitCode.GIT_ERROR }
  );
}

/**
 * Merges proofs from a portable archive into this repository's `refs/fireforge/*`
 * stores, keeping only proofs whose commits/trees exist locally, and every
 * red but one whose commit has another tree here.
 */
export async function importGateProofs(
  project: Project,
  inPath: string,
  options: { refs?: boolean } = {}
): Promise<ImportProofsResult> {
  const repository = repoOf(project);
  const file = resolve(project.root, inPath);
  const archive = await readJsonIfExists(file, proofArchiveSchema);
  if (archive === undefined) {
    throw new FireForgeError('invalid-argument', `Proof archive not found: ${file}.`, {
      exitCode: ExitCode.INVALID_ARGUMENT,
    });
  }
  const commitTree = createCommitTreeResolver(repository);
  const filtered = await filterPortableProofs(repository, archive, commitTree);
  let { skippedMissingCommits } = filtered;
  const { passesToMerge, passesImported, controlsToMerge, controlsImported } = filtered;
  // Before the passes: no pass may stand here for a moment without the red that outweighs it.
  taken(await mergeDeepReds(repository, archive.deepState), 'red deep runs', 'deep-state');
  const reds: Record<string, EntryRed[]> = {};
  for (const [id, list] of Object.entries(archive.reds)) {
    // One whose commit is missing here still counts for its tree.
    const counts = await mapLimit(
      list,
      8,
      async (red) => ((await commitTree(red.commit)) ?? red.tree) === red.tree
    );
    // Without the passes it names: what answers a red here is a run on this kind of host.
    const kept = list.flatMap(({ commit, tree, tool, platform, arch, at }, index) =>
      counts[index] === true ? [{ commit, tree, tool, platform, arch, at }] : []
    );
    if (kept.length > 0) reds[id] = kept;
  }
  if (Object.keys(reds).length > 0) taken(await redStore.merge(repository, reds), 'reds', 'reds');
  if (passesImported > 0) {
    taken(await passStore.merge(repository, passesToMerge), 'lane passes', 'passes');
  }
  if (controlsImported > 0) {
    taken(await shareControlProofs(repository, controlsToMerge), 'control proofs', 'controls');
  }
  let acceptancesImported = 0;
  for (const [tree, incoming] of Object.entries(archive.accepted)) {
    if ((await resolveRevision(repository, tree, 'tree').catch(() => undefined)) !== tree) continue;
    for (const [id, acceptance] of Object.entries(incoming)) {
      if ((await commitTree(acceptance.commit)) !== tree) {
        skippedMissingCommits += 1;
        continue;
      }
      if (await recordAcceptance(repository, tree, id, acceptance, { ifAbsent: true })) {
        acceptancesImported += 1;
      }
    }
  }
  const verifiedMoved = options.refs
    ? await maybeAdvanceRef(repository, VERIFIED_REF, archive.verified)
    : null;
  let deepMoved: string | null = null;
  const { deep, deepState } = archive;
  if (options.refs && deep !== null) {
    const effectiveVerified =
      verifiedMoved ??
      (await resolveRevision(repository, VERIFIED_REF, 'commit').catch(() => undefined));
    // The deep ref never names a commit that is not verified.
    const deepConsistent =
      effectiveVerified !== undefined &&
      (deep === effectiveVerified ||
        (await isAncestor(repository, deep, effectiveVerified).catch(() => false)));
    if (deepConsistent) {
      const { passed } = deepState;
      const withItsTime = (before: string | undefined): Promise<boolean> =>
        recordDeepPass({ repository, commit: deep }, before, passed?.at);
      deepMoved = await maybeAdvanceRef(
        repository,
        DEEP_REF,
        deep,
        passed?.commit === deep ? withItsTime : undefined
      );
    }
  }
  return {
    file,
    passesImported,
    redsImported: Object.values(reds).flat().length,
    controlsImported,
    acceptancesImported,
    skippedMissingCommits,
    verifiedMoved,
    deepMoved,
  };
}
