// SPDX-License-Identifier: EUPL-1.2
/**
 * The line in which the units of test runs wait for a browser. A unit is the smallest part of a run
 * that keeps what one browser shares: a directory, a file, all xpcshell files. A free browser takes
 * the longest unit waiting, of any run that may have another one at work.
 *
 * A gate has one line for each wave of its entries, over all its workspaces. A test run without a
 * gate has one of its own. A browser counts from the moment its unit is let go until that unit ends:
 * what a run does before its first unit and after its last, such as judging what they wrote, holds
 * none.
 *
 * A run that has begun and has not asked for a browser yet keeps further runs from beginning in its
 * place, but takes no browser from a unit that waits: what it does first can itself wait for another
 * run, for the ports of the harness or for an engine at rest, and that run has to get on. So only
 * units at work hold browsers, and each of them ends.
 *
 * A job that runs alone takes a whole workspace. It starts in one where no unit is at work and no
 * job that started there has still to end, so it meets neither a browser nor a validator there.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import type { Workspace } from '../engine/workspace.js';
import { invariant } from '../kernel/errors.js';
import { interruptedError, isShuttingDown } from '../kernel/signals.js';

/** A browser of a workspace, held for one unit. */
export interface BrowserLease {
  workspace: Workspace;
  /** Whether none was free for it when it was asked for. */
  waited: boolean;
  /** Gives the browser back. Safe to call more than once. */
  release: () => void;
}

/** What a run that is in the line asks for its units. */
export interface UnitBrowsers {
  /** Waits for a browser for one unit; the caller must release it when the unit ends. */
  acquire: (unit: {
    /** How long the unit is expected to take; the longest goes first. */
    weight: number;
    /** It can only run in the workspace its run began in. */
    home: boolean;
  }) => Promise<BrowserLease>;
  /** Keeps a workspace that cannot run units of other workspaces' runs from taking more of them. */
  quarantine: (workspace: Workspace) => void;
}

/** A run that waits to begin. */
export interface LineJob {
  /** How long its longest unit is expected to take, in milliseconds; negative when nothing is known. */
  weight: number;
  /** The most browsers it may have at work at once; undefined for a job that takes a whole workspace. */
  most: number | undefined;
  /** Runs it. An error keeps the line from starting anything more. */
  run: (workspace: Workspace, browsers: UnitBrowsers | undefined) => Promise<void>;
}

/** A workspace and its browsers. */
interface Place {
  workspace: Workspace;
  free: number;
  browsers: number;
  /** How many jobs that began here have not ended. */
  jobs: number;
  /** How many of them have not asked for a browser yet. */
  opening: number;
  /** A job that runs alone is at work here. */
  alone: boolean;
}

/** A run that has begun. */
interface Member {
  place: Place;
  most: number;
  /** What it weighed in the line: a run that is not split does not say how long its unit takes. */
  weight: number;
  atWork: number;
  /** It began because a browser was free, and has not asked for one yet. */
  opening: boolean;
}

interface WaitingUnit {
  member: Member;
  weight: number;
  home: boolean;
  /** It was passed over when it was asked for. */
  waited: boolean;
  grant: (lease: BrowserLease) => void;
  refuse: (error: unknown) => void;
}

/** Puts an item behind every other that weighs as much or more, so equals keep the order they came in. */
function insertByWeight<T extends { weight: number }>(line: T[], item: T): void {
  const at = line.findIndex((other) => other.weight < item.weight);
  line.splice(at < 0 ? line.length : at, 0, item);
}

/** See the head of this file. */
export class UnitLine {
  private readonly places: Place[] = [];
  private readonly jobs: LineJob[] = [];
  private readonly units: WaitingUnit[] = [];
  private readonly quarantined = new Set<Workspace>();
  /** Jobs start here, and not in the run whose end made room for them: its log and its locks are not theirs. */
  private readonly outside = AsyncLocalStorage.snapshot();
  private atWork = 0;
  private opening = 0;
  private running = 0;
  private failure: { error: unknown } | undefined;
  private ended: (() => void) | undefined;

  /** @param mostAtWork - The most browsers at work at once in all workspaces together */
  constructor(private readonly mostAtWork = Number.POSITIVE_INFINITY) {}

  /** Adds a workspace with that many browsers; what waits goes on there at once. */
  addWorkspace(workspace: Workspace, browsers: number): void {
    this.places.push({ workspace, browsers, free: browsers, jobs: 0, opening: 0, alone: false });
    this.serve();
  }

  /**
   * Runs jobs to their end, each in the first workspace with room for it.
   *
   * @throws The first error of a job, or the interrupt that kept one from starting, once every job at work has ended
   */
  async runAll(jobs: readonly LineJob[]): Promise<void> {
    for (const job of jobs) insertByWeight(this.jobs, job);
    const ended = new Promise<void>((resolve) => {
      this.ended = resolve;
    });
    this.serve();
    await ended;
    if (this.failure !== undefined) throw this.failure.error;
  }

  /** Lets a run that has begun in a workspace of the line take browsers for its units. */
  join(workspace: Workspace, most: number): UnitBrowsers {
    const place = this.places.find((one) => one.workspace === workspace);
    invariant(place !== undefined, () => `workspace "${workspace.name}" is not in the line`);
    return this.browsersOf({ place, most, weight: 0, atWork: 0, opening: false });
  }

  private browsersOf(member: Member): UnitBrowsers {
    return {
      acquire: ({ weight: own, home }) =>
        new Promise((grant, refuse) => {
          const weight = home ? Math.max(own, member.weight) : own;
          const unit = { member, weight, home, waited: false, grant, refuse };
          insertByWeight(this.units, unit);
          this.opened(member);
          // Served once every unit its run asks for in this turn stands in the line.
          queueMicrotask(() => {
            this.serve();
            unit.waited = true;
          });
        }),
      quarantine: (workspace) => {
        this.quarantined.add(workspace);
      },
    };
  }

  /** A run asked for a browser, or ended without. */
  private opened(member: Member): void {
    if (!member.opening) return;
    member.opening = false;
    member.place.opening -= 1;
    this.opening -= 1;
  }

  /** Hands out what is free, to the longest first, until nobody who waits can take anything. */
  private serve(): void {
    const interrupted = interruptedError('Interrupted before a test browser started.');
    if (isShuttingDown()) this.failure ??= { error: interrupted };
    if (this.failure !== undefined) {
      this.jobs.length = 0;
      for (const unit of this.units.splice(0)) unit.refuse(interrupted);
    }
    while (this.serveNext());
    if (this.running === 0 && this.jobs.length === 0) this.ended?.();
  }

  /** Where a unit can run now: where its run began, if a browser is free there. */
  private placeOf({ member, home }: WaitingUnit): Place | undefined {
    if (member.atWork >= member.most || this.atWork >= this.mostAtWork) return undefined;
    const open = (place: Place): boolean => place.free > 0 && !place.alone;
    if (open(member.place)) return member.place;
    if (home) return undefined;
    return this.places.find((place) => open(place) && !this.quarantined.has(place.workspace));
  }

  /** Where a job can begin now: the first workspace with room, so that one is left for a job that runs alone. */
  private roomFor(job: LineJob): Place | undefined {
    if (job.most === undefined) {
      return this.places.find((place) => place.free === place.browsers && place.jobs === 0);
    }
    if (this.atWork + this.opening >= this.mostAtWork) return undefined;
    return this.places.find((place) => !place.alone && place.free > place.opening);
  }

  /** Gives one browser to a unit, or a place to a job, whichever is first in line. */
  private serveNext(): boolean {
    for (const unit of this.units) {
      const place = this.placeOf(unit);
      if (place === undefined) continue;
      const job = this.jobs.find((one) => this.roomFor(one) !== undefined);
      if (job !== undefined && job.weight > unit.weight) break;
      this.grant(unit, place);
      return true;
    }
    for (const job of this.jobs) {
      const place = this.roomFor(job);
      if (place === undefined) continue;
      this.begin(job, place);
      return true;
    }
    return false;
  }

  private grant(unit: WaitingUnit, place: Place): void {
    const { member } = unit;
    this.units.splice(this.units.indexOf(unit), 1);
    place.free -= 1;
    member.atWork += 1;
    this.atWork += 1;
    let released = false;
    unit.grant({
      workspace: place.workspace,
      waited: unit.waited,
      release: () => {
        if (released) return;
        released = true;
        place.free += 1;
        member.atWork -= 1;
        this.atWork -= 1;
        this.serve();
      },
    });
  }

  private begin(job: LineJob, place: Place): void {
    this.jobs.splice(this.jobs.indexOf(job), 1);
    const member =
      job.most === undefined
        ? undefined
        : { place, most: Math.max(1, job.most), weight: job.weight, atWork: 0, opening: true };
    if (member === undefined) {
      place.alone = true;
    } else {
      place.opening += 1;
      this.opening += 1;
    }
    place.jobs += 1;
    this.running += 1;
    const browsers = member === undefined ? undefined : this.browsersOf(member);
    void this.outside(() => job.run(place.workspace, browsers))
      .catch((error: unknown) => {
        this.failure ??= { error };
      })
      .finally(() => {
        place.jobs -= 1;
        this.running -= 1;
        if (member === undefined) place.alone = false;
        else this.opened(member);
        this.serve();
      });
  }
}

/** The line of a run that shares the browsers of its workspace with no other. */
export function ownLine(workspace: Workspace, browsers: number): UnitBrowsers {
  const line = new UnitLine();
  line.addWorkspace(workspace, browsers);
  return line.join(workspace, browsers);
}
