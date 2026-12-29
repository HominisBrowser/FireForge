// SPDX-License-Identifier: EUPL-1.2
/**
 * `status` and `verify` as one report shape, whichever storage the project
 * keeps its owned changes in.
 */
import type { ProjectMode } from '../config/schema/sections.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import type { Project } from '../project/project.js';
import { DOES_NOT_APPLY_HINT } from '../queue/apply.js';
import type { EnginePath } from '../queue/baseline.js';
import { queueStatus, verifyQueue } from '../queue/status.js';
import { sourceStatus, verifySource } from '../source/changes.js';
import { deployedComponents } from './changes.js';
import { pinnedPristine } from './pristine.js';

/** One thing that is not as it should be. */
export type Problem = {
  /** Stable identifier: `unexported`, `unmanaged`, `stale-record`, `does-not-apply`, … */
  code: string;
  /** The engine path or patch it is about, when it is about one. */
  subject?: string;
  message: string;
  /** What to do about it. */
  hint?: string;
};

/** A problem as a line of output. */
export const problemLine = ({ code, subject, message }: Problem): string =>
  `${code}  ${subject === undefined ? '' : `${subject}: `}${message}`;

/** One owned path the storage accounts for. */
export type OwnedEntry = {
  path: string;
  /** The ID of the group that owns it; of several patches, the first that changes it. */
  group: string;
};

/**
 * One group of owned paths, by the ID that `patchLint.waivers`,
 * `patchPolicy.scopeRules` and `patchPolicy.reservedRanges` name it by: a
 * patch's file name, a component of upstream changes, a group of created
 * files, or the files a Furnace component deploys.
 */
export type GroupEntry = {
  id: string;
  kind: 'patch' | 'component' | 'created' | 'furnace';
  /** How many owned paths it holds. Patches that change one path each count it. */
  paths: number;
};

/** What `status` reports. */
export type StatusReport = {
  mode: ProjectMode;
  owned: OwnedEntry[];
  /** The groups of the owned paths, in application order. */
  groups: GroupEntry[];
  /** Everything unaccounted for. Empty when the project is clean. */
  pending: Problem[];
};

const PENDING: Readonly<Partial<Record<EnginePath['state'], Omit<Problem, 'subject'>>>> = {
  modified: {
    code: 'unexported',
    message: 'edited since the patch queue was imported',
    hint: 'fireforge import --force',
  },
  unmanaged: {
    code: 'unmanaged',
    message: 'changed, and no patch holds it',
    hint: 'Remove the edit in engine/, or author it in source mode and export the queue again.',
  },
  unapplied: {
    code: 'unapplied',
    message: 'the queue changes it, and the engine holds the upstream state',
    hint: 'fireforge import',
  },
  outdated: {
    code: 'outdated',
    message: 'the engine still holds what an earlier import wrote, and the queue has moved on',
    hint: 'fireforge import',
  },
  missing: {
    code: 'missing',
    message: 'absent from the engine, where the queue leaves a file',
    hint: 'fireforge import --force',
  },
};

/**
 * The owned changes and anything unaccounted for: in patch mode edits no
 * patch holds and a queue that is not applied; in source mode undeclared
 * upstream edits and stale records.
 */
export async function status(project: Project): Promise<StatusReport> {
  if (project.mode === 'source') {
    const report = await sourceStatus(project, await pinnedPristine(project));
    return {
      mode: 'source',
      owned: report.owned.map((entry) => ({ path: entry.path, group: entry.group })),
      groups: [
        ...report.groups.map((group) => ({ ...group })),
        ...(await deployedComponents(project)).map(({ name, files }) => ({
          id: name,
          kind: 'furnace' as const,
          paths: files.size,
        })),
      ],
      pending: report.problems.map((problem) => ({
        code: problem.kind,
        subject: problem.path,
        message: problem.message,
        hint: problem.hint,
      })),
    };
  }
  const report = await queueStatus(project);
  const pending: Problem[] = [];
  if (report.failure !== undefined) {
    pending.push({
      code: 'does-not-apply',
      subject: report.failure.patch,
      message: report.failure.message,
      hint: DOES_NOT_APPLY_HINT,
    });
  }
  for (const entry of report.paths) {
    const problem = PENDING[entry.state];
    if (problem !== undefined) pending.push({ subject: entry.path, ...problem });
  }
  const owned = report.paths.flatMap((entry) =>
    entry.owners[0] === undefined ? [] : [{ path: entry.path, group: entry.owners[0] }]
  );
  const sizes = new Map<string, number>();
  for (const id of report.paths.flatMap((entry) => entry.owners)) {
    sizes.set(id, (sizes.get(id) ?? 0) + 1);
  }
  return {
    mode: 'patches',
    owned,
    groups: [...sizes]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([id, paths]) => ({ id, kind: 'patch', paths })),
    pending,
  };
}

/** What `verify` reports. */
export type VerifyReport = {
  mode: ProjectMode;
  /** Empty when the storage is sound. */
  problems: Problem[];
};

/**
 * The integrity of the storage: the manifest and queue in patch mode, the
 * override records and owned files against the pristine repository in
 * source mode.
 */
export async function verify(project: Project): Promise<VerifyReport> {
  if (project.mode === 'source') {
    const problems = await verifySource(project, await pinnedPristine(project));
    return {
      mode: 'source',
      problems: problems.map((problem) => ({
        code: problem.kind,
        subject: problem.path,
        message: problem.message,
        hint: problem.hint,
      })),
    };
  }
  const problems = await verifyQueue(project);
  return {
    mode: 'patches',
    problems: problems.map((problem) => ({
      code: problem.code,
      ...(problem.patch === undefined ? {} : { subject: problem.patch }),
      message: problem.message,
    })),
  };
}

const STORAGE = {
  patches: {
    sound: 'The patch queue is sound.',
    name: 'patch queue',
    exitCode: ExitCode.PATCH_ERROR,
  },
  source: {
    sound: 'The owned files and records are sound.',
    name: 'owned files and records',
    exitCode: ExitCode.CONFIG_ERROR,
  },
} as const;

/**
 * How a verify report ends: the line for a sound storage, or the failure.
 */
export function verifyOutcome(
  report: VerifyReport
): { sound: string } | { failure: FireForgeError } {
  const storage = STORAGE[report.mode];
  if (report.problems.length === 0) return { sound: storage.sound };
  return {
    failure: new FireForgeError(
      'verify-failed',
      `${report.problems.length} problem(s) in the ${storage.name}.`,
      {
        exitCode: storage.exitCode,
        hint: 'Fix each problem listed above, then run "fireforge verify" again.',
      }
    ),
  };
}
