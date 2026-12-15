// SPDX-License-Identifier: EUPL-1.2
/**
 * Gates of one repository that run from several worktrees.
 * `refs/fireforge/verified` and `refs/fireforge/deep` are shared by every
 * worktree, so a gate takes the repository's turn of each ref it can move
 * before it judges anything: a lock per ref in the git directory the
 * worktrees share, granted in arrival order. A gate that can move both takes
 * the turn of the verified ref first and then that of the deep ref, so two
 * gates never each hold one and wait for the other. A gate that finds a turn
 * held names the gate holding it and waits; once it has its turns it reads
 * the refs afresh, so a commit the other gate's move left behind is refused
 * before any work.
 *
 * Which turns a gate takes follows what it can move: a landing gate, a
 * documents-only and a controls-only one take the verified turn; one that
 * runs the deep entries, asked for or for the grace, takes both; a deep run
 * of the commit the verified ref is at moves only the deep ref and takes only
 * its turn. Such a run depends on the verified ref only in that its commit
 * stays in the ref's history: a landing gate may advance the ref past it
 * while it runs. A gate of the verified commit that runs no deep entry moves
 * nothing and takes no turn.
 *
 * A running gate also watches the refs it may move, at each entry boundary.
 * A ref that advanced to an ancestor of the gated commit is no conflict: the
 * gate goes on and its compare-and-swap expects the newer value. A ref that
 * moved anywhere else stops the gate from starting further entries; the
 * entries that ended stay recorded, and the gate ends `gate-ref-moved`.
 *
 * Who runs where is read from each worktree's own gate locks and records, as
 * `worktree list` reads them ({@link gatesElsewhere}); the turn only orders.
 */
import { join } from 'node:path';

import { isAncestor, resolveRevision } from '../git/repo.js';
import { ExitCode, FireForgeError, invariant, toError } from '../kernel/errors.js';
import { realPath } from '../kernel/fs.js';
import {
  acquireLock,
  COMMAND_WAIT_MS,
  type LockHolder,
  readLockStatus,
  tryAcquireLock,
} from '../kernel/lock.js';
import { info, verbose } from '../kernel/log.js';
import type { Project } from '../project/project.js';
import type { Head } from './gateHead.js';
import { DEEP_REF, describeRunning, VERIFIED_REF } from './record.js';
import { gatesElsewhere, type WorktreeGate } from './worktrees.js';

type Environment = Readonly<Record<string, string | undefined>>;

const short = (commit: string | undefined): string => commit?.slice(0, 12) ?? '(none)';

/** The refs a gate may move. */
export type GateRef = typeof VERIFIED_REF | typeof DEEP_REF;

/** Names the lock in the lines of a wait: "the repository's gate turn lock". */
const turnLabel = (ref: GateRef): string =>
  ref === VERIFIED_REF ? "repository's gate turn" : "repository's deep gate turn";

/** A turn's lock directory, in the git directory every worktree of the repository shares. */
function turnPath(project: Project, ref: GateRef): string {
  const common = project.checkout.commonDir;
  invariant(common !== undefined, () => 'a gate runs in a git repository');
  return join(common, 'fireforge', ref === VERIFIED_REF ? 'gate-turn' : 'gate-turn-deep');
}

/** Environment variable holding the PID of an ancestor gate process so child commands (e.g. `check.extraSteps`) never yield to themselves. */
const ACTIVE_GATE_PID_ENV = 'FIREFORGE_ACTIVE_GATE_PID';

/** Whether another process currently holds the repository's landing or deep gate turn. */
export async function hasActiveFullGate(project: Project): Promise<boolean> {
  if (project.checkout.commonDir === undefined) return false;
  const ancestorGatePid = Number(process.env[ACTIVE_GATE_PID_ENV]);
  for (const ref of [VERIFIED_REF, DEEP_REF] as const) {
    try {
      const status = await readLockStatus(turnPath(project, ref));
      if (
        status.unidentified > 0 ||
        status.holders.some(
          (holder) => holder.pid !== process.pid && holder.pid !== ancestorGatePid
        )
      ) {
        return true;
      }
    } catch {
      // Unreadable turn state never blocks a feedback run.
    }
  }
  return false;
}

/** How the gate holding the turn reads in a line: where it runs from, its commit, its process and what it is at. */
async function describeHolder(
  project: Project,
  ref: GateRef,
  holder: LockHolder | undefined,
  env: Environment
): Promise<string> {
  if (holder === undefined) return 'A gate that cannot be identified holds the turn';
  const checkout = holder.info['checkout'];
  const commit = holder.info['commit'];
  const found = (await gatesElsewhere(project, env).catch(() => [])).find(
    (gate) => gate.pid === holder.pid && gate.checkout === checkout && gate.commit === commit
  );
  const where = describeRunning(
    holder.pid,
    found?.since ?? holder.requestedAt,
    found?.entries ?? []
  );
  return `A gate that can move ${ref} is running from ${checkout ?? 'another checkout'}: commit ${short(commit)}, ${where}`;
}

/**
 * Runs `body` holding the repository's turn of each ref in `refs`, the
 * verified ref's first. A gate that finds a turn held says which gate holds
 * it and waits, in arrival order behind any other waiting gate. With
 * `concurrent`, a gate takes a turn when it is free and otherwise goes ahead
 * at once beside the holder.
 *
 * @param project - The project
 * @param head - The commit about to be gated
 * @param refs - The refs the gate can move
 * @param options - `waitMs`, how long to wait (default as long as a run
 *   takes); `concurrent`, go ahead without waiting; `env`, the environment
 *   the project was loaded with
 * @param body - The gate's judgement
 * @throws `lock-timeout` (exit code 15) when a turn did not come free in time
 */
export async function withGateTurn<T>(
  project: Project,
  head: Head,
  refs: readonly GateRef[],
  options: {
    waitMs?: number | undefined;
    concurrent?: boolean | undefined;
    env?: Environment | undefined;
  },
  body: () => Promise<T>
): Promise<T> {
  const order: readonly GateRef[] = [VERIFIED_REF, DEEP_REF];
  const ordered = order.filter((ref) => refs.includes(ref));
  const nest = (index: number): Promise<T> => {
    const ref = ordered[index];
    return ref === undefined
      ? body()
      : withOneTurn(project, head, ref, options, () => nest(index + 1));
  };
  return nest(0);
}

/** Runs `body` holding the turn of one ref; see {@link withGateTurn}. */
async function withOneTurn<T>(
  project: Project,
  head: Head,
  ref: GateRef,
  options: {
    waitMs?: number | undefined;
    concurrent?: boolean | undefined;
    env?: Environment | undefined;
  },
  body: () => Promise<T>
): Promise<T> {
  const path = turnPath(project, ref);
  const label = turnLabel(ref);
  const env = options.env ?? process.env;
  // The path as the other worktrees' listing gives it, so the holder is found there.
  const top = project.checkout.worktree ?? project.root;
  const lockInfo = {
    command: 'gate',
    checkout: await realPath(top).catch(() => top),
    commit: head.commit,
  };
  if (options.concurrent === true) {
    const taken = await tryAcquireLock(path, { label, info: lockInfo });
    if (taken === undefined) {
      const status = await readLockStatus(path).catch(() => undefined);
      info(
        `${await describeHolder(project, ref, status?.holders[0], env)}. --allow-concurrent: this gate ` +
          'goes ahead beside it, and starts no further entry once a ref it would move leaves its commit behind.'
      );
    }
    try {
      return await body();
    } finally {
      await taken?.release();
    }
  }
  const status = await readLockStatus(path).catch(() => undefined);
  if (status !== undefined && (status.holders.length > 0 || status.unidentified > 0)) {
    const queue =
      status.waiting > 0 ? `, behind ${status.waiting} other waiting gate(s) in arrival order` : '';
    info(
      `${await describeHolder(project, ref, status.holders[0], env)}. This gate waits for it to end${queue}, ` +
        `then judges again whether its commit descends from ${ref}; --allow-concurrent goes ahead at once.`
    );
  }
  const lock = await acquireLock(path, {
    label,
    waitMs: options.waitMs ?? COMMAND_WAIT_MS,
    info: lockInfo,
  });
  const prevGatePid = process.env['FIREFORGE_ACTIVE_GATE_PID'];
  process.env['FIREFORGE_ACTIVE_GATE_PID'] = String(process.pid);
  try {
    return await body();
  } finally {
    if (prevGatePid === undefined) delete process.env['FIREFORGE_ACTIVE_GATE_PID'];
    else process.env['FIREFORGE_ACTIVE_GATE_PID'] = prevGatePid;
    await lock.release();
  }
}

/** What a gate knows about the refs it may move while it runs. */
export interface RefWatch {
  /**
   * Reads the watched refs: undefined while each is where the gate found it
   * or advanced to an ancestor of the gated commit; once one moved anywhere
   * else, why no further entry starts. It says so once, when it first sees
   * the move. A ref that cannot be read stops nothing: the compare-and-swap
   * at the end decides.
   */
  check(): Promise<string | undefined>;
  /** What the compare-and-swap of `ref` expects: its value at the start, or the ancestor of the commit it advanced to. */
  expected(ref: GateRef): string | undefined;
  /** The ref that left the commit behind, once {@link check} has seen it do so: where it is now, and why the gate ended. */
  moved(): RefMove | undefined;
  /**
   * Reads the refs once more.
   *
   * @throws `gate-ref-moved` (exit code 4) when one moved to a commit the gated one does not descend from
   */
  require(): Promise<void>;
}

/** A watched ref that moved to a commit the gated one does not descend from, or was deleted. */
interface Moved {
  ref: GateRef;
  now: string | undefined;
  /** The ref left the gated commit out of its history, which a deep run of the verified commit needs it to keep. */
  dropped?: boolean;
}

/** A watched ref that left the gated commit behind, as a report names it. */
export interface RefMove {
  ref: GateRef;
  /** The commit it is at now; undefined when it was deleted. */
  now: string | undefined;
  /** One sentence: what it did. */
  why: string;
}

const movedReason = (moved: Moved, commit: string): string =>
  moved.now === undefined
    ? `${moved.ref} was deleted while this gate ran`
    : moved.dropped === true
      ? `${moved.ref} moved to ${short(moved.now)} while this gate ran, which does not descend from ${short(commit)}`
      : `${moved.ref} moved to ${short(moved.now)} while this gate ran, and ${short(commit)} does not descend from it`;

/**
 * Watches the refs a gate may move: the verified ref always, the deep ref
 * when the gate runs the deep entries. A deep run of a commit the verified
 * ref was at when it began (`deepOnly`) moves only the deep ref: of the
 * verified ref it asks only that the commit stays in its history, so a
 * landing gate that advances the ref past the commit stops nothing.
 *
 * @param head - The gated commit
 * @param start - What each ref held when the gate read it before its run
 * @param deep - Whether the gate may move the deep ref
 * @param deepOnly - Whether it moves the deep ref alone
 */
export function watchRefs(
  head: Head,
  start: { verified: string | undefined; deep: string | undefined },
  deep: boolean,
  deepOnly = false
): RefWatch {
  const expected = new Map<GateRef, string | undefined>([
    [VERIFIED_REF, start.verified],
    [DEEP_REF, start.deep],
  ]);
  const watched: GateRef[] = deep ? [VERIFIED_REF, DEEP_REF] : [VERIFIED_REF];
  let moved: Moved | undefined;
  /** Whether `now` is a fast-forward of `before` on the way to the gated commit. */
  const onTheWay = async (
    ref: GateRef,
    before: string | undefined,
    now: string
  ): Promise<boolean> =>
    deepOnly && ref === VERIFIED_REF
      ? await isAncestor(head.repository, head.commit, now)
      : (await isAncestor(head.repository, now, head.commit)) &&
        (before === undefined || (await isAncestor(head.repository, before, now)));
  const look = async (): Promise<string | undefined> => {
    for (const ref of watched) {
      if (moved !== undefined) break;
      const before = expected.get(ref);
      try {
        const now = await resolveRevision(head.repository, ref, 'commit');
        if (now === before) continue;
        if (now !== undefined && (await onTheWay(ref, before, now))) {
          expected.set(ref, now);
          continue;
        }
        moved = { ref, now, ...(deepOnly && ref === VERIFIED_REF ? { dropped: true } : {}) };
        info(
          `${movedReason(moved, head.commit)}: no further entry starts, and the entries that ended stay recorded for a later run.`
        );
      } catch (error: unknown) {
        verbose(`${ref} was not read at an entry boundary: ${toError(error).message}`);
      }
    }
    return moved === undefined ? undefined : movedReason(moved, head.commit);
  };
  // Entries end side by side: one look at a time, so a move is said once.
  let last: Promise<string | undefined> = Promise.resolve(undefined);
  const check = (): Promise<string | undefined> => {
    last = last.then(look, look);
    return last;
  };
  return {
    check,
    expected: (ref) => expected.get(ref),
    moved: () =>
      moved === undefined ? undefined : { ...moved, why: movedReason(moved, head.commit) },
    async require() {
      const reason = await check();
      if (reason === undefined || moved === undefined) return;
      const where =
        moved.now === undefined
          ? 'it was deleted'
          : moved.dropped === true
            ? `it is at ${moved.now}, which does not descend from ${head.commit}`
            : `it is at ${moved.now}, which ${head.commit} does not descend from`;
      throw new FireForgeError(
        'gate-ref-moved',
        `${moved.ref} moved while the gate ran: ${where}. It was left where the other gate put it.`,
        {
          exitCode: ExitCode.GIT_ERROR,
          hint:
            moved.now === undefined || moved.dropped === true
              ? 'Run "fireforge gate" again.'
              : `Gate a commit that descends from ${short(moved.now)}: merge it into this branch. The entries that ended are recorded for ${short(head.commit)}.`,
        }
      );
    },
  };
}

/** A gate of another worktree that a move of the verified ref reached. */
export interface ReachedGate extends WorktreeGate {
  /** Whether its commit descends from the commit the ref moved to; null when it does not say its commit. */
  descends: boolean | null;
}

/**
 * The gates running or waiting in the other worktrees of the repository once
 * this gate has moved the verified ref to its commit, each with whether its
 * commit still descends from it. A deep run of a commit the ref moved past,
 * which holds the deep turn alone, is not reached and is left out. Read
 * fails open: it only informs.
 *
 * @param project - The project
 * @param head - The commit the ref moved to
 * @param env - The environment the project was loaded with
 */
export async function reachedGates(
  project: Project,
  head: Head,
  env: Environment | undefined
): Promise<ReachedGate[]> {
  // fail-open-ok: the list only names who a landing reached; the ref has moved already.
  const others = await gatesElsewhere(project, env).catch(() => []);
  const holders = async (ref: GateRef): Promise<LockHolder[]> =>
    // fail-open-ok: an unread turn leaves every gate in the list.
    (await readLockStatus(turnPath(project, ref)).catch(() => undefined))?.holders ?? [];
  const holds = (list: readonly LockHolder[], gate: WorktreeGate): boolean =>
    list.some(
      (holder) =>
        holder.pid === gate.pid &&
        holder.info['checkout'] === gate.checkout &&
        holder.info['commit'] === gate.commit
    );
  const [verifiedTurn, deepTurn] = await Promise.all([holders(VERIFIED_REF), holders(DEEP_REF)]);
  const reached = await Promise.all(
    others.map(async (gate) => {
      const commit = gate.commit;
      // A deep run of a verified commit the ref moved past keeps it in history: the move did not reach it.
      const passed =
        commit !== undefined &&
        holds(deepTurn, gate) &&
        !holds(verifiedTurn, gate) &&
        (await isAncestor(head.repository, commit, head.commit).catch(() => false));
      if (passed) return undefined;
      return {
        ...gate,
        descends:
          commit === undefined
            ? null
            : await isAncestor(head.repository, head.commit, commit).catch(() => null),
      };
    })
  );
  return reached.filter((gate) => gate !== undefined);
}

/**
 * The closing lines that name the gates a move of the verified ref reached.
 *
 * @param gates - From {@link reachedGates}
 * @param commit - The commit the ref moved to
 */
export function renderReached(gates: readonly ReachedGate[], commit: string): string[] {
  if (gates.length === 0) return [];
  return [
    `${gates.length} other gate(s) of this repository were running or waiting as ${VERIFIED_REF} moved to ${short(commit)}:`,
    ...gates.map((gate) => {
      const what =
        gate.kind === 'feedback'
          ? 'a feedback run of "gate --lane"'
          : `the gate of ${short(gate.commit)}`;
      const fate =
        gate.kind === 'feedback' || gate.descends === null
          ? ''
          : gate.descends
            ? '; its commit descends from the new verified commit'
            : '; its commit does not descend from the new verified commit, so it cannot be verified without a merge';
      return `  ${gate.checkout}: ${what}, ${describeRunning(gate.pid, gate.since, gate.entries)}${fate}`;
    }),
  ];
}
