// SPDX-License-Identifier: EUPL-1.2
/**
 * Host hygiene. The predicates are tables; leftovers and strays are real
 * processes, started with the command lines and environments harness
 * helpers have, so every assertion is about who really got signalled.
 */
import { execFile, spawn } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { FireForgeError } from '../kernel/errors.js';
import { readLockStatus } from '../kernel/lock.js';
import { isProcessAlive, terminateByIdentity } from '../kernel/process/identity.js';
import { resetShutdown, runShutdown } from '../kernel/signals.js';
import { sleep } from '../kernel/time.js';
import { useMachSandbox } from '../testing/engine.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import {
  carriesMarker,
  ENGINE_MARKER,
  harnessFallsBack,
  isHarnessCommand,
  leaseMarionettePort,
  leaseServerPorts,
  openRunPorts,
  parseLsofPids,
  portIsFree,
  preparePorts,
  reapLeftovers,
  RUN_MARKER,
  startTurn,
  sweepRun,
  validatorFindings,
} from './host.js';

vi.mock('../kernel/process/identity.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../kernel/process/identity.js')>();
  return { ...original, terminateByIdentity: vi.fn(original.terminateByIdentity) };
});

const dir = useTempDir();
const logged = useMachSandbox();
const run = promisify(execFile);
const OBJ = '/Users/u/fork/engine/obj-fireforge';
const started: number[] = [];

afterEach(() => {
  for (const pid of started.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
});

describe('isHarnessCommand', () => {
  it.each([
    `/Users/u/.mozbuild/x/_virtualenvs/common/bin/python ${OBJ}/_tests/testing/mochitest/pywebsocket_wrapper.py -H 0.0.0.0 -p 9988`,
    `/Users/u/.mozbuild/node/bin/node ${OBJ}/_tests/testing/mochitest/xpcshell/moz-http2/moz-http2.js`,
    `${OBJ}/dist/bin/xpcshell -g ${OBJ}/dist/bin -f ${OBJ}/_tests/testing/mochitest/server.js`,
    `${OBJ}/dist/bin/ssltunnel /var/folders/x/ssltunnel.cfg`,
    `python3.12 ${OBJ}/_tests/testing/mochitest/websocketprocessbridge/websocketprocessbridge.py --port 8191`,
    `${OBJ}/dist/bin/http3server /tmp/db`,
    `${OBJ}/dist/Fork.app/Contents/MacOS/fork -marionette -foreground -profile /tmp/x`,
    `${OBJ}/dist/bin/fork -profile /tmp/tmpab12/mochitest-profile`,
  ])('recognizes %s', (command) => {
    expect(isHarnessCommand(command)).toBe(true);
  });

  it.each([
    `/bin/zsh -c python3 -c 'import time; time.sleep(9)' ${OBJ}/_tests/testing/mochitest/server.js &`,
    `vim ${OBJ}/_tests/testing/mochitest/server.js`,
    `grep -rn server.js ${OBJ}/_tests`,
    `/opt/homebrew/bin/python3 -c import time ${OBJ}/_tests/testing/mochitest/server.js`,
    `python3.12 ${OBJ}/../mach mochitest browser/x.js`,
    `${OBJ}/dist/Fork.app/Contents/MacOS/fork`,
  ])('does not take a bystander for one: %s', (command) => {
    expect(isHarnessCommand(command)).toBe(false);
  });
});

describe('carriesMarker', () => {
  it('matches a whole NAME=value token only', () => {
    const listing = `node /x/server.js TERM=xterm ${RUN_MARKER}=abc HOME=/u`;
    expect(carriesMarker(listing, RUN_MARKER, 'abc')).toBe(true);
    expect(carriesMarker(`node x ${RUN_MARKER}=abc`, RUN_MARKER, 'abc')).toBe(true);
    expect(carriesMarker(`node x ${RUN_MARKER}=abcd`, RUN_MARKER, 'abc')).toBe(false);
    expect(carriesMarker(`node x X${RUN_MARKER}=abc`, RUN_MARKER, 'abc')).toBe(false);
    expect(carriesMarker('node x', RUN_MARKER, 'abc')).toBe(false);
  });
});

describe('ports', () => {
  it('reads listener pids from lsof field output', () => {
    expect(parseLsofPids('p123\nf7\np456\np123\n')).toEqual([123, 456]);
    expect(parseLsofPids('')).toEqual([]);
  });

  it("reads whether the engine's harness moves busy ports by itself", () => {
    const source = [
      'log.info("%s port %d already in use, falling back to port %d")',
      'for name, port in (("httpPort", 8888),): if self._port_in_use(port):',
    ].join('\n');
    expect(harnessFallsBack(source)).toBe(true);
    expect(harnessFallsBack('nothing here')).toBe(false);
    expect(harnessFallsBack(undefined)).toBe(false);
  });
});

/** A sleeping helper whose command line names `script`. */
const SLEEPER = 'setInterval(() => {}, 1000);\n';

async function helperScript(root: string, relative: string): Promise<string> {
  await writeTree(root, { [relative]: SLEEPER });
  return join(root, relative);
}

/** Starts `node script` as an orphan: its shell parent exits at once. */
async function startOrphan(script: string, env: Record<string, string> = {}): Promise<number> {
  const { stdout } = await run(
    '/bin/sh',
    ['-c', `"${process.execPath}" "${script}" >/dev/null 2>&1 & echo $!`],
    {
      env: { ...process.env, ...env },
    }
  );
  const pid = Number(stdout.trim());
  started.push(pid);
  return pid;
}

/** Starts `node script` in a session of its own, still a child of this process. */
function startDetached(script: string, env: Record<string, string>): number {
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, ...env },
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  const pid = child.pid ?? 0;
  started.push(pid);
  return pid;
}

const visible = (pid: number): Promise<void> =>
  waitUntil(async () => {
    const { stdout } = await run('/bin/ps', ['-o', 'ppid=,command=', '-p', String(pid)]);
    return stdout.includes('node');
  }, `PID ${pid} to run node`);

describe.skipIf(process.platform === 'win32')('leftovers of earlier runs', () => {
  it("terminates this workspace's orphaned helpers and marked processes, never another workspace's", async () => {
    const mine = join(dir(), 'mine', 'engine');
    const theirs = join(dir(), 'theirs', 'engine');
    const orphan = await startOrphan(
      await helperScript(mine, 'obj-fireforge/_tests/testing/mochitest/server.js')
    );
    const marked = startDetached(await helperScript(dir(), 'elsewhere/tool.js'), {
      [ENGINE_MARKER]: mine,
    });
    const foreign = await startOrphan(
      await helperScript(theirs, 'obj-fireforge/_tests/testing/mochitest/server.js')
    );
    const foreignMarked = startDetached(await helperScript(dir(), 'elsewhere/other.js'), {
      [ENGINE_MARKER]: theirs,
    });
    const bystander = await startOrphan(await helperScript(mine, 'tools/notes.js'));
    for (const pid of [orphan, marked, foreign, foreignMarked, bystander]) await visible(pid);

    const reaped = await reapLeftovers({ engineDir: mine, objDir: join(mine, 'obj-fireforge') });

    // The orphan check needs a parent of 1, which hosts with a subreaper do not give.
    const { stdout } = await run('/bin/ps', ['-o', 'ppid=', '-p', String(orphan)]).catch(() => ({
      stdout: '',
    }));
    const orphanReparentedToInit = stdout.trim() === '1' || !isProcessAlive(orphan);
    expect(reaped).toBe(orphanReparentedToInit ? 2 : 1);
    await waitUntil(() => !isProcessAlive(marked), 'the marked process to end');
    if (orphanReparentedToInit) expect(isProcessAlive(orphan)).toBe(false);
    expect(isProcessAlive(foreign)).toBe(true);
    expect(isProcessAlive(foreignMarked)).toBe(true);
    expect(isProcessAlive(bystander)).toBe(true);
    expect(logged()).toContain('an earlier test run of this workspace left behind');
  });
});

describe.skipIf(process.platform === 'win32')('the sweep after a run', () => {
  it('terminates what this run started that names the workspace or its application, and warns of the rest', async () => {
    const engine = join(dir(), 'engine');
    const helper = await helperScript(
      engine,
      'obj-fireforge/_tests/xpcshell/moz-http2/moz-http2.js'
    );
    const stray = startDetached(helper, { [RUN_MARKER]: 'run-1' });
    const appDir = join(dir(), 'overlays', 'app-1', 'Fork.app');
    const browser = startDetached(await helperScript(appDir, 'Contents/MacOS/browser.js'), {
      [RUN_MARKER]: 'run-1',
    });
    const otherRun = startDetached(helper, { [RUN_MARKER]: 'run-2' });
    const unanchored = startDetached(await helperScript(dir(), 'outside/helper.js'), {
      [RUN_MARKER]: 'run-1',
    });
    for (const pid of [stray, browser, otherRun, unanchored]) await visible(pid);

    const reaped = await sweepRun(
      { engineDir: engine, objDir: join(engine, 'obj-fireforge'), appDir },
      'run-1'
    );

    expect(reaped).toBe(2);
    expect(isProcessAlive(stray)).toBe(false);
    expect(isProcessAlive(browser)).toBe(false);
    expect(isProcessAlive(otherRun)).toBe(true);
    expect(isProcessAlive(unanchored)).toBe(true);
    const warned = logged().match(/A process of this test run is still alive: PID \d+/g);
    expect(warned).toEqual([`A process of this test run is still alive: PID ${unanchored}`]);
  });
});

/** A process listening on a loopback port; its command line names `script`. */
async function startListener(
  script: string,
  port: number,
  env: Record<string, string> = {},
  orphan = false
): Promise<number> {
  const listenEnv = { ...env, LISTEN_PORT: String(port) };
  const pid = orphan ? await startOrphan(script, listenEnv) : startDetached(script, listenEnv);
  await visible(pid);
  await waitUntil(async () => {
    // lsof exits 1 while it finds nothing.
    const found = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp']).catch(
      () => undefined
    );
    return found?.stdout.includes(`p${pid}`) === true;
  }, `PID ${pid} to listen on port ${port}`);
  return pid;
}

const LISTENER =
  "require('node:net').createServer().listen(Number(process.env.LISTEN_PORT), '127.0.0.1');\n" +
  'setInterval(() => {}, 1000);\n';

async function lsofAvailable(): Promise<boolean> {
  try {
    await run('lsof', ['-v']);
    return true;
  } catch (error: unknown) {
    // lsof -v exits non-zero on some systems; only a missing binary rules it out.
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

const hasLsof = await lsofAvailable();

describe.skipIf(process.platform === 'win32' || !hasLsof)('ports held by a process', () => {
  const options = (waitMs: number): Parameters<typeof preparePorts>[2] => ({
    ports: 'fixed',
    waitMs,
  });
  const workspaceOf = (root: string): { engineDir: string; objDir: string } => ({
    engineDir: root,
    objDir: join(root, 'obj-fireforge'),
  });

  async function listenerScript(root: string, relative: string): Promise<string> {
    await writeTree(root, { [relative]: LISTENER });
    return join(root, relative);
  }

  it('terminates a leftover that carries the engine marker and frees the port', async () => {
    const engine = join(dir(), 'engine');
    const port = (await ownRange(1)).first;
    const pid = await startListener(await listenerScript(engine, 'tools/held.js'), port, {
      [ENGINE_MARKER]: engine,
    });

    await expect(preparePorts(workspaceOf(engine), [port], options(0))).resolves.toBeUndefined();

    await waitUntil(() => !isProcessAlive(pid), 'the leftover to end');
  });

  it('does not take a bystander that merely names the workspace for a leftover', async () => {
    const engine = join(dir(), 'engine');
    const port = (await ownRange(1)).first;
    // An orphan on a host without a subreaper, whose command line names the workspace: still not a harness.
    const pid = await startListener(await listenerScript(engine, 'tools/notes.js'), port, {}, true);
    await expect(preparePorts(workspaceOf(engine), [port], options(0))).rejects.toMatchObject({
      code: 'port-busy',
    });

    expect(isProcessAlive(pid)).toBe(true);
  });

  it('takes no port for free once an interrupt keeps it from looking', async () => {
    const port = (await ownRange(1)).first;
    try {
      await runShutdown('SIGTERM');
      await expect(preparePorts(workspaceOf(dir()), [port], options(0))).rejects.toMatchObject({
        code: 'interrupted',
      });
    } finally {
      resetShutdown();
    }
  });

  it('refuses at once when a leftover cannot be terminated, whatever the budget', async () => {
    const engine = join(dir(), 'engine');
    const port = (await ownRange(1)).first;
    const pid = await startListener(await listenerScript(engine, 'tools/held.js'), port, {
      [ENGINE_MARKER]: engine,
    });
    vi.mocked(terminateByIdentity).mockImplementationOnce((targets) =>
      Promise.resolve({ signalled: [...targets], killed: [...targets], survivors: [...targets] })
    );

    const settled = async (): Promise<string | undefined> => {
      try {
        await preparePorts(workspaceOf(engine), [port], options(60_000));
        return 'resolved';
      } catch (error: unknown) {
        return error instanceof FireForgeError ? error.code : 'other';
      }
    };
    const outcome = await Promise.race([settled(), sleep(15_000).then(() => 'still waiting')]);

    expect(outcome).toBe('port-busy');
    expect(isProcessAlive(pid)).toBe(true);
  });
});

/** A range of ports of this test's own, so parallel test files never meet. */
async function ownRange(size: number): Promise<{ first: number; last: number }> {
  for (;;) {
    const first = 20_000 + Math.floor(Math.random() * 8_000);
    const ports = Array.from({ length: size }, (_, index) => first + index);
    if ((await Promise.all(ports.map(portIsFree))).every(Boolean)) {
      return { first, last: first + size - 1 };
    }
  }
}

function listen(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      resolve(server);
    });
  });
}

const closed = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });

describe('leaseMarionettePort', () => {
  it('gives each lease another port, skips a bound one, and gives a released port again', async () => {
    const locks = join(dir(), 'locks');
    const range = await ownRange(3);
    const bound = await listen(range.first);
    try {
      const first = await leaseMarionettePort(locks, { range, holder: { command: 'test' } });
      expect(first.port).toBe(range.first + 1);
      const second = await leaseMarionettePort(locks, { range });
      expect(second.port).toBe(range.first + 2);
      expect((await readLockStatus(join(locks, `port-${first.port}`))).holders).toMatchObject([
        { info: { command: 'test' } },
      ]);
      // Every port is bound or leased.
      await expect(leaseMarionettePort(locks, { range })).rejects.toMatchObject({
        code: 'port-busy',
      });
      await first.release();
      const again = await leaseMarionettePort(locks, { range });
      expect(again.port).toBe(first.port);
      await again.release();
      await second.release();
    } finally {
      await closed(bound);
    }
  });

  it('starts after the port a renewed lease leaves, and wraps around', async () => {
    const locks = join(dir(), 'locks');
    const range = await ownRange(3);
    const next = await leaseMarionettePort(locks, { range, after: range.first });
    expect(next.port).toBe(range.first + 1);
    const wrapped = await leaseMarionettePort(locks, { range, after: range.last });
    expect(wrapped.port).toBe(range.first);
    await next.release();
    await wrapped.release();
  });
});

describe('openRunPorts', () => {
  const workspace = (): { engineDir: string; objDir: string } => ({
    engineDir: join(dir(), 'engine'),
    objDir: join(dir(), 'engine', 'obj-fireforge'),
  });
  const holdersOf = async (locks: string, name: string): Promise<number> =>
    (await readLockStatus(join(locks, name))).holders.length;

  it('gives a mochitest run a Marionette port of its own and lets runs whose harness moves share the server ports', async () => {
    const locks = join(dir(), 'locks');
    const one = await openRunPorts(workspace(), {
      locks,
      ports: 'auto',
      harnessMoves: true,
      waitMs: 0,
      mochitest: true,
      generic: false,
    });
    const two = await openRunPorts(workspace(), {
      locks,
      ports: 'auto',
      harnessMoves: true,
      waitMs: 0,
      mochitest: true,
      generic: false,
    });
    let leased: number | undefined;
    try {
      expect(one.marionette).toBeGreaterThanOrEqual(28_300);
      expect(two.marionette).not.toBe(one.marionette);
      expect(one.marionetteArgs()).toEqual([
        `--setpref=marionette.port=${one.marionette}`,
        `--marionette=127.0.0.1:${one.marionette}`,
      ]);
      // Both hold the default server ports, shared: they overlap each other.
      expect(await readLockStatus(join(locks, 'port-8888'))).toMatchObject({
        holders: [{ mode: 'shared' }, { mode: 'shared' }],
      });
      const before = one.marionette;
      await one.renewMarionette();
      expect(one.marionette).not.toBe(before);
      expect(one.marionette).not.toBe(two.marionette);
    } finally {
      leased = two.marionette;
      await one.release();
      await two.release();
    }
    expect(leased).toBeDefined();
    expect(await holdersOf(locks, `port-${String(leased)}`)).toBe(0);
  });

  it.skipIf(process.platform === 'win32' || !hasLsof)(
    'holds the server ports of a run that keeps them, and the default Marionette port of a mach test run',
    async () => {
      const locks = join(dir(), 'locks');
      // Ports of this test's own stand in for the harness's, which another session may be using.
      const { first } = await ownRange(4);
      const harnessPorts = { marionette: first, servers: [first + 1, first + 2, first + 3] };
      const fixed = await openRunPorts(workspace(), {
        locks,
        ports: 'fixed',
        harnessMoves: true,
        waitMs: 0,
        mochitest: false,
        generic: true,
        harnessPorts,
      });
      try {
        expect(fixed.marionette).toBeUndefined();
        expect(fixed.marionetteArgs()).toEqual([]);
        for (const port of [first, first + 1, first + 2, first + 3]) {
          expect(await holdersOf(locks, `port-${port}`)).toBe(1);
        }
        // Another run that keeps its ports waits for this one, and says who holds them.
        await expect(
          openRunPorts(workspace(), {
            locks,
            ports: 'auto',
            harnessMoves: false,
            waitMs: 0,
            mochitest: true,
            generic: false,
            harnessPorts,
          })
        ).rejects.toMatchObject({ code: 'lock-timeout' });
      } finally {
        await fixed.release();
      }
      expect(await holdersOf(locks, `port-${first + 1}`)).toBe(0);
    }
  );

  it('keeps a run that needs the server ports as they are apart from a run whose harness moves, both ways', async () => {
    const locks = join(dir(), 'locks');
    const { first } = await ownRange(4);
    const harnessPorts = { marionette: first, servers: [first + 1, first + 2, first + 3] };
    const base = { locks, waitMs: 0, mochitest: true, generic: false, harnessPorts };
    const auto = await openRunPorts(workspace(), { ...base, ports: 'auto', harnessMoves: true });
    try {
      // A fixed run does not start beside a moving one, which could bind a default port first.
      await expect(
        openRunPorts(workspace(), { ...base, ports: 'fixed', harnessMoves: true })
      ).rejects.toMatchObject({ code: 'lock-timeout' });
    } finally {
      await auto.release();
    }
    const fixed = await openRunPorts(workspace(), { ...base, ports: 'fixed', harnessMoves: true });
    try {
      // And a moving run waits for a fixed one, instead of taking the ports its tests name.
      await expect(
        openRunPorts(workspace(), { ...base, ports: 'auto', harnessMoves: true })
      ).rejects.toMatchObject({ code: 'lock-timeout' });
    } finally {
      await fixed.release();
    }
    for (const port of harnessPorts.servers) expect(await holdersOf(locks, `port-${port}`)).toBe(0);
  });

  it.skipIf(process.platform === 'win32' || !hasLsof)(
    'looks at the default server ports only for a run that needs them as they are',
    async () => {
      const locks = join(dir(), 'locks');
      const { first } = await ownRange(4);
      const harnessPorts = { marionette: first, servers: [first + 1, first + 2, first + 3] };
      const { engineDir } = workspace();
      const script = join(engineDir, 'tools/held.js');
      await writeTree(engineDir, { 'tools/held.js': LISTENER });
      const pid = await startListener(script, first + 2, { [ENGINE_MARKER]: engineDir });
      const base = { locks, waitMs: 0, mochitest: true, generic: false, harnessPorts };
      const moving = await openRunPorts(workspace(), {
        ...base,
        ports: 'auto',
        harnessMoves: true,
      });
      expect(moving.serverPorts).toBeDefined();
      await moving.release();
      // The run has ports of its own, so whoever holds a default one is left alone.
      expect(isProcessAlive(pid)).toBe(true);
      const staying = await openRunPorts(workspace(), {
        ...base,
        ports: 'auto',
        harnessMoves: false,
      });
      await staying.release();
      await waitUntil(() => !isProcessAlive(pid), 'the leftover to end');
    }
  );

  it.skipIf(process.platform === 'win32' || !hasLsof)(
    'looks at the ports a fixed run needs once more under its start turn, and gives the turn back while it waits',
    async () => {
      const locks = join(dir(), 'locks');
      const { first } = await ownRange(4);
      const harnessPorts = { marionette: first, servers: [first + 1, first + 2, first + 3] };
      const fixed = await openRunPorts(workspace(), {
        locks,
        ports: 'fixed',
        harnessMoves: true,
        waitMs: 0,
        mochitest: true,
        generic: false,
        harnessPorts,
      });
      // A process outside FireForge takes a server port after the run began.
      const foreign = await listen(first + 2);
      try {
        await expect(fixed.guardStart('mochitest')).rejects.toMatchObject({ code: 'port-busy' });
        expect(await holdersOf(locks, 'harness-start')).toBe(0);
      } finally {
        await new Promise((resolve) => foreign.close(resolve));
      }
      const end = await fixed.guardStart('mochitest');
      end();
      await fixed.release();
    }
  );

  it('does not start a harness without its turn', async () => {
    const locks = join(dir(), 'locks');
    const ports = await openRunPorts(workspace(), {
      locks,
      ports: 'auto',
      harnessMoves: true,
      waitMs: 0,
      mochitest: false,
      generic: false,
    });
    const first = await ports.guardStart('mochitest');
    const usual = startTurn.floorMs;
    startTurn.floorMs = 200;
    try {
      await expect(ports.guardStart('mochitest')).rejects.toMatchObject({
        code: 'lock-timeout',
        message: expect.stringContaining('harness start') as unknown,
      });
    } finally {
      startTurn.floorMs = usual;
    }
    first();
    await ports.release();
  });

  it('lets one harness start at a time, until the first says it is up', async () => {
    const locks = join(dir(), 'locks');
    const ports = await openRunPorts(workspace(), {
      locks,
      ports: 'auto',
      harnessMoves: true,
      waitMs: 30_000,
      mochitest: false,
      generic: false,
    });
    const up = await ports.guardStart('mochitest');
    let second: (() => void) | undefined;
    const waiting = ports.guardStart('mochitest').then((end) => {
      second = end;
    });
    await sleep(150);
    expect(second).toBeUndefined();
    up();
    up();
    await waiting;
    expect(second).toBeDefined();
    second?.();
    await waitUntil(
      async () => (await holdersOf(locks, 'harness-start')) === 0,
      'the start turn to be given back'
    );
    await ports.release();
  });

  it('leases distinct dedicated server ports and renews them cleanly', async () => {
    const locks = join(dir(), 'locks');
    const first = await leaseServerPorts(locks, { holder: { command: 'test' } });
    const second = await leaseServerPorts(locks, { holder: { command: 'test' } });
    try {
      const firstSet = new Set([first.ports.http, first.ports.ssl, first.ports.ws]);
      const secondSet = new Set([second.ports.http, second.ports.ssl, second.ports.ws]);
      expect(firstSet.size).toBe(3);
      expect(secondSet.size).toBe(3);
      for (const port of firstSet) expect(secondSet.has(port)).toBe(false);
    } finally {
      await first.release();
      await second.release();
    }

    const ports = await openRunPorts(workspace(), {
      locks,
      ports: 'auto',
      harnessMoves: true,
      waitMs: 5_000,
      mochitest: true,
      generic: false,
    });
    try {
      expect(ports.serverPorts).toBeDefined();
      const initial = ports.serverPorts;
      await ports.renewServerPorts();
      const renewed = ports.serverPorts;
      expect(renewed).toBeDefined();
      expect(renewed).not.toEqual(initial);
      expect(new Set([renewed?.http, renewed?.ssl, renewed?.ws]).size).toBe(3);
    } finally {
      await ports.release();
    }
  });
});

describe('validatorFindings', () => {
  it('picks the lines that name a finding out of the notes', () => {
    expect(
      validatorFindings([
        'note 12 scenes',
        '  red  a.png: blank',
        'Failed: b.png',
        'reduced motion on',
      ])
    ).toEqual(['red  a.png: blank', 'Failed: b.png']);
  });

  it('takes the last lines when none is marked, and counts what it leaves out', () => {
    const plain = Array.from({ length: 14 }, (_, i) => `line ${i}`);
    expect(validatorFindings([...plain, ''])).toEqual(plain.slice(4));
    const many = Array.from({ length: 23 }, (_, i) => `error ${i}`);
    expect(validatorFindings(many)).toEqual([...many.slice(0, 20), 'and 3 more']);
    expect(validatorFindings([`red ${'x'.repeat(500)}`])[0]).toHaveLength(401);
  });
});
