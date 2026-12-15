// SPDX-License-Identifier: EUPL-1.2
/**
 * Portable proof export and import across machines (`gate export-proofs` /
 * `gate import-proofs`). Transfers `refs/fireforge/passes`, `refs/fireforge/controls`,
 * `refs/fireforge/accepted/*`, and optionally fast-forwards `refs/fireforge/verified`
 * and `refs/fireforge/deep` via a single JSON archive, avoiding raw git-blob ref
 * pushes that tree-checking pre-push hooks reject.
 */
import { resolve } from 'node:path';

import { updateRef } from '../git/refs.js';
import { isAncestor, resolveRevision } from '../git/repo.js';
import { git } from '../git/run.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { readJsonIfExists, writeJson } from '../kernel/json.js';
import { type Infer, s } from '../kernel/schema.js';
import type { Project } from '../project/project.js';
import {
  type ControlProof,
  controlProofSchema,
  readControlProofs,
  shareControlProofs,
} from '../test/controlProofs.js';
import {
  type EntryPass,
  entryPassSchema,
  mergeStoredPasses,
  readStoredPasses,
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
  schemaVersion: s.literal(1),
  exportedAt: s.string(),
  verified: s.union(s.string(), s.literal(null)),
  deep: s.union(s.string(), s.literal(null)),
  passes: s.record(s.array(entryPassSchema)),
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
  controls: number;
  controlProofCount: number;
  acceptedTrees: number;
}

export interface ImportProofsResult {
  file: string;
  passesImported: number;
  controlsImported: number;
  acceptancesImported: number;
  skippedMissingCommits: number;
  verifiedMoved: string | null;
  deepMoved: string | null;
}

function repoOf(project: Project): string {
  return project.checkout.worktree ?? project.root;
}

/** Lists all `refs/fireforge/accepted/<tree>` entries in `repository`. */
async function readAllAcceptances(
  repository: string
): Promise<Record<string, Record<string, Acceptance>>> {
  const raw = await git(['for-each-ref', '--format=%(refname)', ACCEPTED_REF_PREFIX], {
    cwd: repository,
  }).catch(() => '');
  const result: Record<string, Record<string, Acceptance>> = {};
  for (const line of raw.split(/\r?\n/)) {
    const ref = line.trim();
    if (!ref.startsWith(ACCEPTED_REF_PREFIX)) continue;
    const tree = ref.slice(ACCEPTED_REF_PREFIX.length);
    if (tree === '') continue;
    const accepted = await readAcceptances(repository, tree).catch(() => ({}));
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
  const [verified, deep, passes, controls, accepted] = await Promise.all([
    resolveRevision(repository, VERIFIED_REF, 'commit'),
    resolveRevision(repository, DEEP_REF, 'commit'),
    readStoredPasses(repository),
    readControlProofs(repository),
    readAllAcceptances(repository),
  ]);
  const archive: ProofArchive = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    verified: verified ?? null,
    deep: deep ?? null,
    passes,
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
    controls: Object.keys(controls).length,
    controlProofCount,
    acceptedTrees: Object.keys(accepted).length,
  };
}

/** Fast-forwards a local commit ref when the target exists locally and is absent or a descendant. */
async function maybeAdvanceRef(
  repository: string,
  ref: string,
  target: string | null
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
  const moved = await updateRef(repository, ref, target, { expect: current ?? null });
  return moved ? target : null;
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

/**
 * Merges proofs from a portable archive into this repository's `refs/fireforge/*`
 * stores, keeping only proofs whose commits/trees exist locally.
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
  if (passesImported > 0 && !(await mergeStoredPasses(repository, passesToMerge))) {
    throw new FireForgeError(
      'gate-import-failed',
      'Could not merge imported lane passes into refs/fireforge/passes.',
      { exitCode: ExitCode.GIT_ERROR }
    );
  }
  if (controlsImported > 0 && !(await shareControlProofs(repository, controlsToMerge))) {
    throw new FireForgeError(
      'gate-import-failed',
      'Could not merge imported control proofs into refs/fireforge/controls.',
      { exitCode: ExitCode.GIT_ERROR }
    );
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
  if (options.refs && archive.deep !== null) {
    const effectiveVerified =
      verifiedMoved ??
      (await resolveRevision(repository, VERIFIED_REF, 'commit').catch(() => undefined));
    const deepConsistent =
      effectiveVerified === undefined ||
      archive.deep === effectiveVerified ||
      (await isAncestor(repository, archive.deep, effectiveVerified).catch(() => false));
    if (deepConsistent) {
      deepMoved = await maybeAdvanceRef(repository, DEEP_REF, archive.deep);
    }
  }
  return {
    file,
    passesImported,
    controlsImported,
    acceptancesImported,
    skippedMissingCommits,
    verifiedMoved,
    deepMoved,
  };
}
