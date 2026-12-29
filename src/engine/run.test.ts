// SPDX-License-Identifier: EUPL-1.2
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { resetShutdown, runShutdown } from '../kernel/signals.js';
import { makeEngineProject, makeProjectEngine, useMachSandbox } from '../testing/engine.js';
import { HOST_PYTHON, readMachLog, scriptMach } from '../testing/firefox.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { waitUntil } from '../testing/wait.js';
import { runBrowser } from './run.js';
import type { Workspace } from './workspace.js';

const run = promisify(execFile);
const dir = useTempDir();
useMachSandbox();

/** A patch-mode project whose synthetic engine has been built once by the stand-in mach. */
async function builtWorkspace(): Promise<Workspace> {
  const workspace = await makeProjectEngine(await makeEngineProject(dir()));
  await run(HOST_PYTHON, ['mach', 'build'], { cwd: workspace.engineDir });
  return workspace;
}

/** The line mach logs as it starts the browser. */
const LAUNCH = ' 0:00.10 /obj/dist/bin/testbrowser -no-remote -profile /tmp/p';

const lastRun = async (workspace: Workspace): Promise<string[]> =>
  (await readMachLog(workspace.engineDir)).filter((call) => call.args[0] === 'run').at(-1)?.args ??
  [];

/**
 * The temporary profile a run was started in. A test judges that one profile
 * and never the listing of the shared temporary directory, which other
 * processes of the host change while it runs.
 */
function temporaryProfile(args: readonly string[]): string {
  const profile = args[args.indexOf('-profile') + 1] ?? '';
  expect(basename(profile)).toMatch(/^fireforge-run-profile-/);
  expect(dirname(profile)).toBe(tmpdir());
  return profile;
}

describe('runBrowser', () => {
  it('refuses when nothing is built', async () => {
    const workspace = await builtWorkspace();
    const unbuilt = { ...workspace, objDir: join(workspace.engineDir, 'obj-absent') };
    await expect(runBrowser(unbuilt, { headless: true })).rejects.toMatchObject({
      code: 'build-missing',
    });
  });

  it('launches the default profile with -purgecaches and passes arguments through', async () => {
    const workspace = await builtWorkspace();
    const capture = join(dir(), 'console.log');
    const result = await runBrowser(workspace, {
      headless: true,
      args: ['-marionette'],
      captureConsole: capture,
    });
    expect(result.exitCode).toBe(0);
    expect(await lastRun(workspace)).toEqual(['run', '--headless', '-purgecaches', '-marionette']);
    expect(await readFile(capture, 'utf8')).toBe('run complete\n');
  });

  it('keeps a named profile and reports it; a headed launch takes the display', async () => {
    const workspace = await builtWorkspace();
    const profile = join(dir(), 'profile');
    const result = await runBrowser(workspace, { profile, captureConsole: join(dir(), 'c.log') });
    expect(result.profile).toBe(profile);
    expect(await lastRun(workspace)).toEqual(['run', '-profile', profile, '-purgecaches']);
    await expect(runBrowser(workspace, { profile, tempProfile: true })).rejects.toMatchObject({
      code: 'invalid-argument',
    });
  });

  it('fails when a plain launch exits abnormally', async () => {
    const workspace = await builtWorkspace();
    await scriptMach(workspace.engineDir, 'run', { stderr: ['crashed'], exit: 11 });
    await expect(
      runBrowser(workspace, { headless: true, captureConsole: join(dir(), 'c.log') })
    ).rejects.toMatchObject({ code: 'browser-exited', exitCode: ExitCode.BUILD_ERROR });
  });

  it('takes a screenshot headless in a temporary profile, of about:blank when no page is named', async () => {
    const workspace = await builtWorkspace();
    const shot = join(dir(), 'shot.png');
    await scriptMach(workspace.engineDir, 'run', { writes: { [shot]: 'picture' } });
    const result = await runBrowser(workspace, { screenshot: shot });
    expect(result.screenshot).toBe(shot);
    const args = await lastRun(workspace);
    expect(args.slice(0, 3)).toEqual(['run', '--headless', '-profile']);
    // The file is joined to the flag: the headless shell reads a bare flag's next argument as the page.
    expect(args.slice(4)).toEqual([`--screenshot=${shot}`, 'about:blank']);
    expect(existsSync(temporaryProfile(args))).toBe(false);
  });

  it('takes the screenshot of the page named after "--", and adds none of its own', async () => {
    const workspace = await builtWorkspace();
    const shot = join(dir(), 'shot.png');
    await scriptMach(workspace.engineDir, 'run', { writes: { [shot]: 'picture' } });
    await runBrowser(workspace, {
      screenshot: shot,
      args: ['--window-size', '800,600', 'https://example.org/'],
    });
    expect((await lastRun(workspace)).slice(4)).toEqual([
      `--screenshot=${shot}`,
      '--window-size',
      '800,600',
      'https://example.org/',
    ]);
    // The value of an option is no page.
    await runBrowser(workspace, { screenshot: shot, args: ['--window-size', '800,600'] });
    expect((await lastRun(workspace)).slice(4)).toEqual([
      `--screenshot=${shot}`,
      'about:blank',
      '--window-size',
      '800,600',
    ]);
  });

  it('fails when the browser ends without writing the screenshot, and never takes an earlier file for it', async () => {
    const workspace = await builtWorkspace();
    const shot = join(dir(), 'shot.png');
    await writeTree(dir(), { 'shot.png': 'an earlier picture' });
    await scriptMach(workspace.engineDir, 'run', {
      stderr: ['Invalid URL passed to loadContentWindow()'],
      exit: 0,
    });
    await expect(runBrowser(workspace, { screenshot: shot })).rejects.toMatchObject({
      code: 'screenshot-missing',
      exitCode: ExitCode.BUILD_ERROR,
      message: `The browser exited 0 without writing the screenshot ${shot}`,
    });
    expect(existsSync(shot)).toBe(false);
    // A browser that aborts is reported the same way: no picture is what the caller asked about.
    await scriptMach(workspace.engineDir, 'run', { exit: 245 });
    await expect(runBrowser(workspace, { screenshot: shot })).rejects.toMatchObject({
      code: 'screenshot-missing',
      message: `The browser exited 245 without writing the screenshot ${shot}`,
    });
  });

  it('refuses a screenshot path that is a directory, and leaves it', async () => {
    const workspace = await builtWorkspace();
    await writeTree(dir(), { 'shots/kept.txt': 'kept' });
    await expect(runBrowser(workspace, { screenshot: join(dir(), 'shots') })).rejects.toMatchObject(
      { code: 'invalid-argument', exitCode: ExitCode.INVALID_ARGUMENT }
    );
    expect(await readFile(join(dir(), 'shots', 'kept.txt'), 'utf8')).toBe('kept');
  });
});

// A smoke start ends the browser through its process group, which Windows does not have.
describe.skipIf(process.platform === 'win32')('a smoke start', () => {
  it('passes when the browser is still running at the deadline, in a removed temporary profile', async () => {
    const workspace = await builtWorkspace();
    await scriptMach(workspace.engineDir, 'run', {
      stdout: [LAUNCH, 'console.log: started', 'console.warn: harmless'],
      sleep: 60,
    });
    // The stand-in must print within the window and outlive it.
    const result = await runBrowser(workspace, { smokeExit: 10, headless: true });
    expect(result.smoke).toMatchObject({ timedOut: true, errors: [], browserLines: 2 });
    const args = await lastRun(workspace);
    expect(args[2]).toBe('-profile');
    expect(args).not.toContain('-purgecaches');
    expect(existsSync(temporaryProfile(args))).toBe(false);
  });

  it('does not take a launcher warning for the browser having started', async () => {
    const workspace = await builtWorkspace();
    await scriptMach(workspace.engineDir, 'run', {
      stdout: ['/opt/mach/x.py:3: DeprecationWarning: imp is deprecated', 'preparing'],
      sleep: 60,
    });
    await expect(runBrowser(workspace, { smokeExit: 1, headless: true })).rejects.toMatchObject({
      code: 'smoke-launch-failed',
      exitCode: ExitCode.SMOKE_LAUNCH_FAILURE,
    });
  });

  it('exits 12 on a console error unless a pattern allows it', async () => {
    const workspace = await builtWorkspace();
    await scriptMach(workspace.engineDir, 'run', {
      stdout: [LAUNCH, 'console.log: started'],
      stderr: ['JavaScript error: chrome://browser/content/x.js, line 3: TypeError: boom'],
    });
    await expect(runBrowser(workspace, { smokeExit: 20, headless: true })).rejects.toMatchObject({
      code: 'smoke-console-errors',
      exitCode: ExitCode.SMOKE_EXIT_FAILURE,
    });
    const allowFile = join(dir(), 'allow.txt');
    await writeTree(dir(), { 'allow.txt': '# known\nTypeError: boom\n' });
    const allowed = await runBrowser(workspace, {
      smokeExit: 20,
      headless: true,
      consoleAllowFile: allowFile,
    });
    expect(allowed.smoke).toMatchObject({ allowedErrors: 1, timedOut: false });
    await expect(
      runBrowser(workspace, { smokeExit: 20, headless: true, consoleAllow: ['('] })
    ).rejects.toMatchObject({ code: 'invalid-argument' });
  });

  it('is no failed launch when an interrupt ended it', async () => {
    const workspace = await builtWorkspace();
    await scriptMach(workspace.engineDir, 'run', { stdout: [LAUNCH], sleep: 60 });
    const smoke = expect(
      runBrowser(workspace, { smokeExit: 50, headless: true })
    ).rejects.toMatchObject({ code: 'interrupted' });
    await waitUntil(async () => (await lastRun(workspace)).length > 0, 'the browser start');
    await runShutdown('SIGTERM').finally(resetShutdown);
    await smoke;
  });

  it('exits 13 when the browser leaves early, crashed or silent', async () => {
    const workspace = await builtWorkspace();
    await scriptMach(workspace.engineDir, 'run', { stdout: [LAUNCH, 'console.log: up'], exit: 1 });
    await expect(runBrowser(workspace, { smokeExit: 20, headless: true })).rejects.toMatchObject({
      code: 'smoke-launch-failed',
      exitCode: ExitCode.SMOKE_LAUNCH_FAILURE,
    });
    await scriptMach(workspace.engineDir, 'run', { stdout: [LAUNCH] });
    await expect(runBrowser(workspace, { smokeExit: 20, headless: true })).rejects.toMatchObject({
      exitCode: ExitCode.SMOKE_LAUNCH_FAILURE,
    });
    await expect(runBrowser(workspace, { smokeExit: 0, headless: true })).rejects.toMatchObject({
      code: 'invalid-argument',
    });
  });
});
