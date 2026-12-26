// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { backgroundCommand, utilityCommand } from './priority.js';
import { run } from './spawn.js';

describe('backgroundCommand', () => {
  it('wraps the program in the platform tool that lowers its priority', () => {
    expect(backgroundCommand('python3', ['mach', 'mochitest'], 'darwin')).toEqual({
      command: '/usr/sbin/taskpolicy',
      args: ['-b', 'python3', 'mach', 'mochitest'],
    });
    expect(backgroundCommand('python3', ['mach'], 'linux')).toEqual({
      command: 'nice',
      args: ['-n', '19', 'python3', 'mach'],
    });
  });

  it('has no way to on other platforms', () => {
    expect(backgroundCommand('python', ['mach'], 'win32')).toBeUndefined();
  });

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'runs the program itself, with its arguments and its exit status',
    async () => {
      const wrapped = backgroundCommand(process.execPath, [
        '-e',
        'console.log(process.argv[1]); process.exit(3)',
        'given',
      ]);
      if (wrapped === undefined) throw new Error('no wrapper on this platform');
      const result = await run(wrapped.command, wrapped.args);
      expect(result.stdout.trim()).toBe('given');
      expect(result.exitCode).toBe(3);
    }
  );
});

describe('utilityCommand', () => {
  it('wraps the program in the platform tool, one step above background', () => {
    expect(utilityCommand('npx', ['eslint', '.'], 'darwin')).toEqual({
      command: '/usr/sbin/taskpolicy',
      args: ['-c', 'utility', 'npx', 'eslint', '.'],
    });
    expect(utilityCommand('npx', ['eslint'], 'linux')).toEqual({
      command: 'nice',
      args: ['-n', '10', 'npx', 'eslint'],
    });
    expect(utilityCommand('npx', ['eslint'], 'win32')).toBeUndefined();
  });

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'runs the program itself behind what runs at the usual priority',
    async () => {
      const shown = process.platform === 'darwin' ? 'pri' : 'ni';
      const script = `
        const own = require('child_process').execFileSync('ps', ['-o', '${shown}=', '-p', String(process.pid)]);
        console.log(Number(own)); process.exit(3);`;
      const command = utilityCommand(process.execPath, ['-e', script]);
      if (command === undefined) throw new Error('no wrapper on this platform');
      const result = await run(command.command, command.args);
      expect(result.exitCode).toBe(3);
      if (process.platform === 'darwin') expect(Number(result.stdout)).toBeLessThanOrEqual(20);
      else expect(Number(result.stdout)).toBeGreaterThanOrEqual(10);
    }
  );
});
