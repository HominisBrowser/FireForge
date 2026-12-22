// SPDX-License-Identifier: EUPL-1.2
/**
 * The host around a test run: what a killed earlier run of this workspace
 * left behind, the ports a browser harness binds, and the helpers this run
 * started that escaped its process group.
 *
 * Authority comes from the workspace lease: while a command holds it, no
 * other FireForge run uses this engine, so a harness process of this engine
 * whose parent has died, or that carries this engine's run marker, is a
 * leftover and is terminated by exact identity (pid and birth). Anything
 * else (another workspace's live suite, an unrelated listener) is never
 * signalled: it is waited for under `--wait-lock`, or the run is refused
 * naming it.
 *
 * Ports are shared by the whole host, so they are kept apart by host locks
 * rather than by looking who listens: a harness checks that a port is free
 * and binds it seconds later, and two runs that look in the same moment
 * both see it free ({@link openRunPorts}).
 *
 * Every harness process inherits two environment markers: the run's id, and
 * the engine it runs in. A helper that detaches into a session of its own
 * (xpcshell's `moz-http2.js` server) leaves the process group but keeps its
 * environment, which is how teardown still finds it.
 */
import { createServer } from 'node:net';
import { join } from 'node:path';

import {
  acquireLock,
  type HeldLock,
  PROGRESS_EVERY_MS,
  PROGRESS_FIRST_MS,
  tryAcquireLock,
} from '../kernel/lock.js';
import { info, verbose, warn } from '../kernel/log.js';
import {
  listProcesses,
  type ProcessIdentity,
  snapshotProcesses,
  terminateByIdentity,
} from '../kernel/process/identity.js';
import { commandNamesRoot } from '../kernel/process/listing.js';
import { run } from '../kernel/process/spawn.js';
import { formatDuration, sleep } from '../kernel/time.js';
import type { InTurn } from '../kernel/turns.js';
import { refusal, type Validator } from './plan.js';

/** Environment variable naming the run a harness process belongs to. */
export const RUN_MARKER = 'FIREFORGE_TEST_RUN';
/** Environment variable naming the engine a harness process runs in. */
export const ENGINE_MARKER = 'FIREFORGE_TEST_ENGINE';

const GRACE_MS = 1_500;

/** The workspace directories that identify its processes. */
export interface HostWorkspace {
  engineDir: string;
  objDir: string;
}

/** A process as a decision about it saw it. */
export interface HostProcess extends ProcessIdentity {
  parent: number;
  command: string;
}

const HELPER_BINARY = /^(?:xpcshell|ssltunnel|http3server|moz-http2)(?:\.exe)?$/;
const HELPER_INTERPRETER = /^(?:python[\d.]*|Python|node)(?:\.exe)?$/;
const HELPER_SCRIPT =
  /(?:^|[/\\])(?:pywebsocket\w*\.py|websocket_server\.py|websocketprocessbridge\.py|moz-http2\.js|http2_server\.js|httpd\.js|server\.js|runtests\.py|runxpcshelltests\.py)$/;

const basename = (token: string): string =>
  token.slice(Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\')) + 1);

/**
 * Whether a command line is a harness process: a helper binary, an
 * interpreter running a helper script, or a browser started for a harness.
 *
 * @param command - A process command line
 */
export function isHarnessCommand(command: string): boolean {
  const [exe, first] = command.trim().split(/\s+/);
  if (exe === undefined) return false;
  if (HELPER_BINARY.test(basename(exe))) return true;
  if (first !== undefined && HELPER_INTERPRETER.test(basename(exe)) && HELPER_SCRIPT.test(first)) {
    return true;
  }
  return (
    /\s-marionette(?:\s|$)/.test(command) ||
    /\s-profile(?:\s|=)\S*(?:mochitest|rust_mozprofile|fireforge-)/.test(command)
  );
}

/** Whether a listing row carries `NAME=value` in its environment. */
export function carriesMarker(listing: string, name: string, value: string): boolean {
  const needle = ` ${name}=${value}`;
  for (let at = listing.indexOf(needle); at !== -1; at = listing.indexOf(needle, at + 1)) {
    const after = listing[at + needle.length];
    if (after === undefined || /\s/.test(after)) return true;
  }
  return false;
}

const namesWorkspace = (command: string, workspace: HostWorkspace): boolean =>
  commandNamesRoot(command, workspace.engineDir) || commandNamesRoot(command, workspace.objDir);

/** This process and its ancestors, which are never leftovers. */
function ancestors(parents: ReadonlyMap<number, number>): Set<number> {
  const chain = new Set<number>();
  for (
    let pid: number | undefined = process.pid;
    pid !== undefined && pid > 1 && !chain.has(pid);
  ) {
    chain.add(pid);
    pid = parents.get(pid);
  }
  return chain;
}

/** System daemon prefixes that can never be a test harness, browser, or helper process. */
const SYSTEM_DAEMON_PREFIX =
  /^(?:\/System\/|\/usr\/libexec\/|\/sbin\/|\/usr\/sbin\/|\/Library\/Apple\/)/;

/** Excludes OS system daemons before reading process environments, keeping all user/harness/helper processes. */
function isCandidateProcess(command: string, workspace?: HostWorkspace): boolean {
  if (workspace !== undefined && namesWorkspace(command, workspace)) return true;
  if (isHarnessCommand(command)) return true;
  const trimmed = command.trim();
  return trimmed !== '' && !SYSTEM_DAEMON_PREFIX.test(trimmed);
}

/**
 * The live processes a predicate selects, with exact identities, reading
 * environments only for candidate PIDs instead of every process on the host.
 */
async function selectProcesses(
  select: (entry: { parent: number; command: string; environment: string }) => boolean,
  workspace?: HostWorkspace
): Promise<HostProcess[] | undefined> {
  if (process.platform === 'win32') return [];
  const [snapshot, commandRows] = await Promise.all([
    snapshotProcesses(),
    listProcesses(['pid', 'command']),
  ]);
  if (snapshot === undefined) return undefined;
  const commands = new Map(commandRows.map((row) => [row.pid, row.command]));
  const excluded = ancestors(new Map([...snapshot].map(([pid, entry]) => [pid, entry.parent])));
  const candidatePids: number[] = [];
  for (const [pid] of snapshot) {
    const command = commands.get(pid);
    if (command === undefined || excluded.has(pid)) continue;
    if (isCandidateProcess(command, workspace)) candidatePids.push(pid);
  }
  const envRows =
    candidatePids.length === 0
      ? []
      : await listProcesses(['pid', 'command'], { pids: candidatePids, environment: true });
  const environments = new Map(envRows.map((row) => [row.pid, row.command]));
  const selected: HostProcess[] = [];
  for (const pid of candidatePids) {
    const entry = snapshot.get(pid);
    const command = commands.get(pid);
    if (entry === undefined || command === undefined) continue;
    if (select({ parent: entry.parent, command, environment: environments.get(pid) ?? '' })) {
      selected.push({ pid, start: entry.start, parent: entry.parent, command });
    }
  }
  return selected;
}

/**
 * The runs of this process whose harnesses may be alive, by run marker. The
 * lease keeps every other FireForge process out of the engine, so these are
 * all the live runs an engine can have.
 */
const liveRuns = new Set<string>();

/**
 * Marks a run as live from before its first harness starts until its last
 * has ended, so that another run of this process in the same workspace does
 * not take its processes for leftovers.
 *
 * @param runId - The run's marker value
 * @returns Ends the mark
 */
export function markRunLive(runId: string): () => void {
  liveRuns.add(runId);
  return () => {
    liveRuns.delete(runId);
  };
}

/** Whether a run of this process with that marker is still at work. */
export const isRunLive = (runId: string): boolean => liveRuns.has(runId);

const ofLiveRun = (environment: string): boolean =>
  [...liveRuns].some((runId) => carriesMarker(environment, RUN_MARKER, runId));

/**
 * Whether a process is a leftover of an earlier run of this workspace: it
 * carries this engine's marker, or it is a harness process naming this
 * workspace whose parent has died. A process of a run this process still has
 * at work is neither.
 */
function isLeftover(
  entry: { parent: number; command: string; environment: string },
  workspace: HostWorkspace
): boolean {
  if (ofLiveRun(entry.environment)) return false;
  if (carriesMarker(entry.environment, ENGINE_MARKER, workspace.engineDir)) return true;
  return (
    entry.parent === 1 &&
    isHarnessCommand(entry.command) &&
    namesWorkspace(entry.command, workspace)
  );
}

/**
 * Terminates what killed earlier runs of this workspace left running. Call
 * it only while holding the workspace.
 *
 * @param workspace - The engine and object directory
 * @returns How many processes were terminated
 */
export async function reapLeftovers(workspace: HostWorkspace): Promise<number> {
  const leftovers = await selectProcesses((entry) => isLeftover(entry, workspace), workspace);
  if (leftovers === undefined) {
    verbose('The process table could not be read; leftovers of earlier runs were not looked for.');
    return 0;
  }
  if (leftovers.length === 0) return 0;
  const rows = leftovers.map((entry) => `PID ${entry.pid}: ${entry.command.slice(0, 120)}`);
  info(
    `Terminating ${leftovers.length} process(es) an earlier test run of this workspace left behind:\n  ${rows.join('\n  ')}`
  );
  const { signalled, survivors } = await terminateByIdentity(leftovers, GRACE_MS);
  for (const survivor of survivors)
    warn(`PID ${survivor.pid} survived SIGKILL; inspect it by hand.`);
  return signalled.length - survivors.length;
}

/**
 * Terminates what this run started that outlived its harness: processes
 * carrying the run's marker whose command line names the workspace. Then
 * checks that nothing carrying the marker survives.
 *
 * @param workspace - The engine and object directory
 * @param runId - The run's marker value
 * @returns How many were terminated, and the survivors
 */
export async function sweepRun(
  workspace: HostWorkspace,
  runId: string
): Promise<{ reaped: number; survivors: HostProcess[] }> {
  const ours = (entry: { environment: string }): boolean =>
    carriesMarker(entry.environment, RUN_MARKER, runId);
  const matched = (await selectProcesses(ours, workspace)) ?? [];
  const strays = matched.filter((entry) => namesWorkspace(entry.command, workspace));
  const { signalled, survivors } = await terminateByIdentity(strays, GRACE_MS);
  if (signalled.length > 0) {
    verbose(
      `Terminated ${signalled.length} harness helper(s) that outlived the harness: PID ${signalled.map((entry) => entry.pid).join(', ')}.`
    );
  }
  const left =
    strays.length === 0
      ? matched.filter((entry) => !namesWorkspace(entry.command, workspace))
      : ((await selectProcesses(ours, workspace)) ?? []);
  for (const entry of left) {
    warn(
      `A process of this test run is still alive: PID ${entry.pid} (${entry.command.slice(0, 120)}).`
    );
  }
  return { reaped: signalled.length - survivors.length, survivors: left };
}

/** Marionette's default control port, which a harness FireForge gives no port of its own binds. */
const MARIONETTE_PORT = 2828;
/** The ports desktop mochitest's servers bind: HTTP, ssltunnel, WebSocket. */
const SERVER_PORTS = [8888, 4443, 9988] as const;
/**
 * The Marionette ports FireForge hands to mochitest runs. The range lies
 * below what a kernel gives out for a port it is asked to choose, so a
 * harness that picks a free port by itself never lands in it.
 */
const MARIONETTE_RANGE = { first: 28_300, last: 28_699 } as const;
/**
 * The server ports (HTTP, SSL, WebSocket) FireForge leases for mochitest
 * dispatches when `test.mochitestPorts` is `"auto"`. Disjoint from
 * {@link MARIONETTE_RANGE} and below kernel ephemeral ports so concurrent and
 * multi-manifest runs never race on 8888 / 4443 / 9988.
 */
const SERVER_PORT_RANGE = { first: 28_700, last: 29_899 } as const;
/**
 * How a harness start waits for its turn. `floorMs` is the least it waits,
 * whatever the run's own wait is, so that the lanes one gate runs side by
 * side queue for the turn and do not refuse each other: a turn is held for
 * {@link START_HOLD_MS} at most, so ten minutes are several starts' worth.
 * The tests shorten it.
 */
export const startTurn: { floorMs: number } = { floorMs: 10 * 60_000 };
/** The longest one harness start keeps the others waiting. */
const START_HOLD_MS = 2 * 60_000;

/**
 * Reads the listener pids of `lsof -F p` output.
 *
 * @param output - What lsof printed
 */
export function parseLsofPids(output: string): number[] {
  return [
    ...new Set(
      output
        .split(/\r?\n/)
        .filter((line) => /^p\d+$/.test(line))
        .map((line) => Number(line.slice(1)))
    ),
  ];
}

/** The process listening on a loopback TCP port, or undefined when none is (or lsof is missing). */
async function portHolder(port: number): Promise<HostProcess | undefined> {
  let pids: number[];
  try {
    const result = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'], {
      timeoutMs: 10_000,
    });
    pids = parseLsofPids(result.stdout);
  } catch {
    return undefined;
  }
  const pid = pids[0];
  if (pid === undefined) return undefined;
  const snapshot = await snapshotProcesses();
  const [row] = await listProcesses(['pid', 'ppid', 'command'], { pids: [pid] });
  const start = snapshot?.get(pid)?.start;
  if (row === undefined || start === undefined) return undefined;
  return { pid, start, parent: row.ppid, command: row.command };
}

/** Whether the engine's mochitest harness moves a busy server port to a free one by itself. */
export function harnessFallsBack(runtests: string | undefined): {
  servers: boolean;
  marionette: boolean;
} {
  const fallsBack = runtests !== undefined && /falling back to port/.test(runtests);
  return {
    servers: fallsBack && /\("httpPort",/.test(runtests) && /_port_in_use\(port\)/.test(runtests),
    marionette: fallsBack && /_port_in_use\(marionette_port\)/.test(runtests),
  };
}

/** Whether a loopback TCP port can be bound right now. */
export async function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => {
      resolve(false);
    });
    server.listen(port, '127.0.0.1', () => {
      server.close(() => {
        resolve(true);
      });
    });
  });
}

/** A free loopback TCP port, chosen by the kernel. */
export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

/** How {@link preparePorts} treats a port another process holds. */
export interface PortOptions {
  /** `auto`: step aside for a foreign holder of a server port where the harness can move. */
  ports: 'fixed' | 'auto';
  /** What the engine's harness can move by itself. */
  fallback: { servers: boolean; marionette: boolean };
  /** How long to wait for a foreign holder to let go, in milliseconds. */
  waitMs: number;
  /** The ports to check, in order; the mochitest server ports by default. */
  checkPorts?: readonly number[];
}

/** Terminates a leftover that holds a port; the processes that survived. */
async function terminateLeftover(holder: HostProcess, port: number): Promise<HostProcess[]> {
  info(
    `Port ${port} is held by PID ${holder.pid}, left behind by an earlier run of this workspace; terminating it.`
  );
  const { survivors } = await terminateByIdentity([holder], GRACE_MS);
  return survivors.length === 0 ? [] : [holder];
}

/** Whether a port holder is a leftover of this workspace, by the same test that reaps leftovers. */
async function isOwnedLeftover(holder: HostProcess, workspace: HostWorkspace): Promise<boolean> {
  const leftovers = await selectProcesses((entry) => isLeftover(entry, workspace));
  return (
    leftovers?.some((entry) => entry.pid === holder.pid && entry.start === holder.start) ?? false
  );
}

/**
 * Makes ports a browser harness binds usable: a leftover of this workspace
 * is terminated, and a foreign holder is waited for or, under `auto` where
 * the harness falls back by itself, stepped around.
 *
 * @param workspace - The engine and object directory
 * @param options - See {@link PortOptions}
 * @throws `port-busy` naming the holder when the wait expires, or when a leftover
 *   of this workspace holding a port could not be terminated
 */
export async function preparePorts(workspace: HostWorkspace, options: PortOptions): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + options.waitMs;
  let lastProgress = startedAt;
  for (const port of options.checkPorts ?? SERVER_PORTS) {
    let terminations = 0;
    for (;;) {
      const holder = await portHolder(port);
      if (holder === undefined) break;
      if (await isOwnedLeftover(holder, workspace)) {
        // One termination is always attempted; another only while the wait budget lasts.
        const survivors =
          terminations > 0 && Date.now() >= deadline
            ? [holder]
            : await terminateLeftover(holder, port);
        terminations += 1;
        if (survivors.length === 0) continue;
        throw refusal(
          'port-busy',
          `Port ${port} is held by PID ${holder.pid}, a leftover of this workspace that could not be cleared: ${holder.command.slice(0, 200)}`,
          'Stop it by hand.'
        );
      }
      if (options.ports === 'auto' && options.fallback.servers) {
        info(
          `Port ${port} is held by PID ${holder.pid}; the harness moves this run to a free port.`
        );
        break;
      }
      if (Date.now() >= deadline) {
        throw refusal(
          'port-busy',
          `Port ${port} is held by PID ${holder.pid}, which is not a leftover of this workspace: ${holder.command.slice(0, 200)}`,
          options.ports === 'auto'
            ? 'Stop it, or allow a longer wait with --wait-lock <seconds>.'
            : 'Stop it, allow a longer wait with --wait-lock <seconds>, or set test.mochitestPorts to "auto".'
        );
      }
      if (
        Date.now() - lastProgress >=
        (lastProgress === startedAt ? PROGRESS_FIRST_MS : PROGRESS_EVERY_MS)
      ) {
        lastProgress = Date.now();
        info(
          `Waiting for port ${port}, held by PID ${holder.pid} (${holder.command.slice(0, 120)}): ` +
            `${formatDuration(Date.now() - startedAt)} of up to ${formatDuration(options.waitMs)}.`
        );
      }
      await sleep(Math.min(1_000, Math.max(0, deadline - Date.now())));
    }
  }
}

/** Where the host lock of a port lives: whoever holds it is the one FireForge run using that port. */
const portLock = (locks: string, port: number): string => join(locks, `port-${port}`);

/** A Marionette port no other FireForge run on the host uses while it is held. */
export interface PortLease {
  readonly port: number;
  release(): Promise<void>;
}

/** Dedicated mochitest server ports leased for one run: HTTP, ssltunnel, WebSocket. */
export interface ServerPorts {
  readonly http: number;
  readonly ssl: number;
  readonly ws: number;
}

/** Leased mochitest server ports held until {@link ServerPortLease.release}. */
export interface ServerPortLease {
  readonly ports: ServerPorts;
  release(): Promise<void>;
}

/** How {@link leaseMarionettePort} looks for a port. */
export interface LeaseOptions {
  /** Start after this port, so a renewed lease is another port. */
  after?: number;
  /** The ports to lease from; FireForge's range by default. */
  range?: { first: number; last: number };
  /** Describes the holder to whoever reads the lock. */
  holder?: Readonly<Record<string, string>>;
  /** Human label for error text (defaults to `"Marionette"`). */
  kind?: string;
}

/**
 * Leases a Marionette port: the first of the range whose host lock is free
 * and that nothing is bound to. The lock is what keeps two runs apart, also
 * between two browsers of one run, when the port is bound by nobody.
 *
 * @param locks - The host's lock directory
 * @param options - See {@link LeaseOptions}
 * @throws `port-busy` when every port of the range is leased or bound
 */
export async function leaseMarionettePort(
  locks: string,
  options: LeaseOptions = {}
): Promise<PortLease> {
  const { first, last } = options.range ?? MARIONETTE_RANGE;
  const size = last - first + 1;
  const from =
    options.after !== undefined && options.after >= first && options.after <= last
      ? options.after + 1 - first
      : 0;
  for (let step = 0; step < size; step += 1) {
    const port = first + ((from + step) % size);
    const lock = await tryAcquireLock(portLock(locks, port), {
      label: `port ${port}`,
      ...(options.holder === undefined ? {} : { info: options.holder }),
    });
    if (lock === undefined) continue;
    if (await portIsFree(port)) return { port, release: () => lock.release() };
    await lock.release();
  }
  throw refusal(
    'port-busy',
    `No ${options.kind ?? 'Marionette'} port between ${first} and ${last} is free: each is leased by another FireForge run or bound by another process.`,
    'Wait for other test runs on this host to end; "fireforge workspace list" names them.'
  );
}

/**
 * Leases three distinct server ports (HTTP, ssltunnel, WebSocket) for a
 * mochitest run so concurrent runs and multi-manifest server restarts never
 * collide on the harness's default 8888 / 4443 / 9988 ports.
 *
 * @param locks - The host's lock directory
 * @param options - See {@link LeaseOptions}
 * @throws `port-busy` when fewer than three ports in the range are free
 */
export async function leaseServerPorts(
  locks: string,
  options: LeaseOptions = {}
): Promise<ServerPortLease> {
  const range = options.range ?? SERVER_PORT_RANGE;
  const leased: PortLease[] = [];
  let after = options.after;
  try {
    for (let index = 0; index < 3; index += 1) {
      const next = await leaseMarionettePort(locks, {
        ...options,
        kind: 'server',
        range,
        ...(after === undefined ? {} : { after }),
      });
      leased.push(next);
      after = next.port;
    }
  } catch (error: unknown) {
    for (const held of leased.reverse()) await held.release().catch(() => undefined);
    throw error;
  }
  const [http, ssl, ws] = leased;
  if (http === undefined || ssl === undefined || ws === undefined) {
    throw refusal('port-busy', 'Could not lease three distinct server ports.');
  }
  return {
    ports: { http: http.port, ssl: ssl.port, ws: ws.port },
    async release() {
      for (const held of [ws, ssl, http]) await held.release();
    },
  };
}

/** What a run tells {@link openRunPorts}. */
export interface RunPortOptions extends Omit<PortOptions, 'checkPorts'> {
  /** The host's lock directory. */
  locks: string;
  /** Whether the run has mochitest dispatches, which get a Marionette port of their own. */
  mochitest: boolean;
  /** Whether the run has `mach test` dispatches, whose harness binds Marionette's default port. */
  generic: boolean;
  /** Describes the run to whoever waits on one of its ports. */
  holder?: Readonly<Record<string, string>>;
  /** The ports the harness binds when it is given none; the harness's own by default. */
  harnessPorts?: { marionette: number; servers: readonly number[] };
}

/** The ports of one test run, held until {@link RunPorts.release}. */
export interface RunPorts {
  /** The Marionette port the run's mochitest dispatches use, when it has any. */
  readonly marionette: number | undefined;
  /** Dedicated mochitest server ports leased under `auto` mode, when the run has mochitest dispatches. */
  readonly serverPorts: ServerPorts | undefined;
  /** The mach arguments that put a mochitest dispatch on that port. */
  marionetteArgs(): string[];
  /** Leases another Marionette port, for a browser that could not start on this one. */
  renewMarionette(): Promise<void>;
  /** Leases fresh mochitest server ports, for a server that could not start on the previous ones. */
  renewServerPorts(): Promise<void>;
  /**
   * Takes this run's turn to start a browser harness, and under it checks
   * once more that no process outside FireForge holds a port the harness
   * binds as it is. Call the function it returns when the harness is up or
   * gone; the turn also ends by itself after two minutes.
   *
   * @param suite - The harness about to start: a `mach test` one binds Marionette's default port
   * @throws `lock-timeout` (exit code 15) when the turn does not come within
   *   the run's wait or ten minutes, whichever is longer, and `port-busy`
   *   when a foreign process keeps such a port past the run's wait
   */
  guardStart(suite: 'mochitest' | 'generic'): Promise<() => void>;
  release(): Promise<void>;
}

/**
 * Takes the ports a browser run needs, so that no two FireForge runs on the
 * host bind the same one:
 *
 * - **Marionette.** A mochitest dispatch gets a port leased from FireForge's
 *   range for the whole run. A `mach test` dispatch takes no port argument,
 *   so its run holds the host lock of Marionette's default port instead.
 * - **Server ports.** The run holds the host lock of each default server
 *   port: shared where the harness moves away from a busy port by itself and
 *   the project allows it (`auto`), so such runs overlap and the check and
 *   the bind of each harness start happen under {@link RunPorts.guardStart};
 *   exclusively otherwise, so a run that needs the ports as they are runs
 *   beside no other browser run, moving or not.
 *
 * @param workspace - The engine and object directory
 * @param options - See {@link RunPortOptions}
 * @throws `lock-timeout` (exit code 15) when another run kept a fixed port
 *   past the wait, and what {@link preparePorts} and {@link leaseMarionettePort} throw
 */
export async function openRunPorts(
  workspace: HostWorkspace,
  options: RunPortOptions
): Promise<RunPorts> {
  const described = options.holder === undefined ? {} : { info: options.holder };
  const leasing = options.holder === undefined ? {} : { holder: options.holder };
  const held: HeldLock[] = [];
  let lease: PortLease | undefined;
  let serverLease: ServerPortLease | undefined;
  const release = async (): Promise<void> => {
    await lease?.release();
    lease = undefined;
    await serverLease?.release();
    serverLease = undefined;
    for (const lock of held.splice(0).reverse()) await lock.release();
  };
  const usual = options.harnessPorts ?? { marionette: MARIONETTE_PORT, servers: SERVER_PORTS };
  const moves = options.ports === 'auto' && options.fallback.servers;
  const taken: { port: number; mode: 'exclusive' | 'shared' }[] = [
    ...(options.generic ? [{ port: usual.marionette, mode: 'exclusive' as const }] : []),
    // A run that moves holds the default ports shared: it keeps a run that needs them as they are out, and no other.
    ...usual.servers.map((port) => ({
      port,
      mode: moves ? ('shared' as const) : ('exclusive' as const),
    })),
  ];
  try {
    for (const { port, mode } of taken) {
      held.push(
        await acquireLock(portLock(options.locks, port), {
          label: `port ${port}`,
          mode,
          waitMs: options.waitMs,
          ...described,
        })
      );
    }
    // The Marionette port of a mach test run is waited for whatever the project allows.
    if (options.generic) {
      await preparePorts(workspace, { ...options, ports: 'fixed', checkPorts: [usual.marionette] });
    }
    await preparePorts(workspace, { ...options, checkPorts: usual.servers });
    if (options.mochitest) {
      lease = await leaseMarionettePort(options.locks, leasing);
      if (moves) serverLease = await leaseServerPorts(options.locks, leasing);
    }
  } catch (error: unknown) {
    await release();
    throw error;
  }
  return {
    get marionette() {
      return lease?.port;
    },
    get serverPorts() {
      return serverLease?.ports;
    },
    marionetteArgs: () =>
      lease === undefined
        ? []
        : [`--setpref=marionette.port=${lease.port}`, `--marionette=127.0.0.1:${lease.port}`],
    async renewMarionette() {
      if (lease === undefined) return;
      const previous = lease;
      lease = await leaseMarionettePort(options.locks, { ...leasing, after: previous.port });
      await previous.release();
      info(`This run moves from Marionette port ${previous.port} to ${lease.port}.`);
    },
    async renewServerPorts() {
      if (serverLease === undefined) return;
      const previous = serverLease;
      serverLease = await leaseServerPorts(options.locks, { ...leasing, after: previous.ports.ws });
      await previous.release();
      info(
        `This run moves mochitest server ports from ${previous.ports.http}/${previous.ports.ssl}/${previous.ports.ws} ` +
          `to ${serverLease.ports.http}/${serverLease.ports.ssl}/${serverLease.ports.ws}.`
      );
    },
    guardStart: (suite) =>
      guardStart(workspace, options, [
        ...(suite === 'generic' ? [usual.marionette] : []),
        ...(moves ? [] : usual.servers),
      ]),
    release,
  };
}

/** The first of `ports` that some process listens on. */
async function firstHeld(ports: readonly number[]): Promise<number | undefined> {
  for (const port of ports) {
    if ((await portHolder(port)) !== undefined) return port;
  }
  return undefined;
}

/**
 * Waits for this run's turn to start a browser harness. A harness checks
 * which ports are free and binds them a moment later; two that start in the
 * same moment both find a port free. One start at a time on the host closes
 * that window.
 *
 * Under the turn the ports the harness must bind as they are (`needed`) are
 * looked at once more: a process outside FireForge may have taken one since
 * the run began. It is waited for without the turn, so other runs keep
 * starting, and the turn is taken again afterwards.
 *
 * The wait for the turn is the run's own wait, and at least ten minutes. A
 * start that gets no turn in that time does not go ahead without it.
 *
 * @throws `lock-timeout` when the turn does not come in time, `port-busy`
 *   when a foreign process keeps a needed port past the run's wait
 */
async function guardStart(
  workspace: HostWorkspace,
  options: RunPortOptions,
  needed: readonly number[]
): Promise<() => void> {
  const turnDeadline = Date.now() + Math.max(options.waitMs, startTurn.floorMs);
  const portDeadline = Date.now() + options.waitMs;
  for (;;) {
    const lock = await acquireLock(join(options.locks, 'harness-start'), {
      label: 'harness start',
      waitMs: Math.max(0, turnDeadline - Date.now()),
      ...(options.holder === undefined ? {} : { info: options.holder }),
    });
    if ((await firstHeld(needed)) !== undefined) {
      await lock.release();
      await preparePorts(workspace, {
        ...options,
        ports: 'fixed',
        waitMs: Math.max(0, portDeadline - Date.now()),
        checkPorts: needed,
      });
      continue;
    }
    let done = false;
    const end = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void lock.release().catch(() => undefined);
    };
    const timer = setTimeout(end, START_HOLD_MS);
    timer.unref();
    return end;
  }
}

/** How a validator judged: its exit status, and on one that is not 0 the lines that say why. */
export interface Validated {
  exit: number;
  /** See {@link validatorFindings}; empty when it accepted. */
  findings: string[];
}

/** Most lines of a validator a result keeps, the last lines it keeps when none is marked as a finding, and the longest one. */
const FINDINGS_LIMIT = 20;
const LAST_LINES = 10;
const FINDING_TEXT = 400;

/** How a line that names a finding begins, among the notes a validator prints. */
const FINDING = /^\s*(?:red|fail(?:ed|ure)?|error|not ok)\b/i;

/**
 * The lines of a rejecting validator's output that say what it found: those
 * that begin with `red`, `fail`, `error` or `not ok`, or its last lines when
 * none does.
 *
 * @param lines - Everything it printed
 */
export function validatorFindings(lines: readonly string[]): string[] {
  const marked = lines.filter((line) => FINDING.test(line));
  const picked =
    marked.length > 0 ? marked : lines.filter((line) => line.trim() !== '').slice(-LAST_LINES);
  const shown = picked
    .slice(0, FINDINGS_LIMIT)
    .map((line) => line.trim())
    .map((line) => (line.length <= FINDING_TEXT ? line : `${line.slice(0, FINDING_TEXT)}…`));
  const rest = picked.length - shown.length;
  return rest > 0 ? [...shown, `and ${rest} more`] : shown;
}

/**
 * Runs a validator command against a workspace's harness output, optionally
 * serialized through `validating`, and returns how it judged.
 *
 * @param workspace - The workspace (project root and engine directory)
 * @param validate - The validator command and working directory
 * @param env - Additional environment variables for the validator
 * @param what - Human label describing what is being validated
 * @param validating - Optional turn lock serializing concurrent validators
 */
export async function runValidator(
  workspace: { engineDir: string; project: { root: string } },
  validate: Validator | undefined,
  env: Readonly<Record<string, string>>,
  what: string,
  validating?: InTurn
): Promise<Validated | undefined> {
  if (validate === undefined) return undefined;
  const [program, ...args] = validate.command;
  if (program === undefined) return undefined;
  info(`Validating ${what}: ${validate.command.join(' ')}`);
  const printed: string[] = [];
  const execute = (): Promise<{ exitCode: number }> =>
    run(program, args, {
      cwd: validate.cwd,
      env: {
        ...env,
        FIREFORGE_PROJECT_ROOT: workspace.project.root,
        FIREFORGE_ENGINE: workspace.engineDir,
      },
      onLine: (line) => {
        printed.push(line);
        info(line);
      },
    });
  const { exitCode } = await (validating === undefined ? execute() : validating(execute));
  return { exit: exitCode, findings: exitCode === 0 ? [] : validatorFindings(printed) };
}
