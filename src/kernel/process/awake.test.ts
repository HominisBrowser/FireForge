// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { sleep } from '../time.js';
import { awakeCommand, holdAwake, wakeDisplay } from './awake.js';
import { isProcessAlive } from './identity.js';

describe('awakeCommand', () => {
  it('holds the display, the system and the disk of a macOS host for as long as the process lives', () => {
    expect(awakeCommand('darwin', 4242)).toEqual({
      command: '/usr/bin/caffeinate',
      args: ['-dimsu', '-w', '4242'],
    });
  });

  it('has no helper elsewhere', () => {
    expect(awakeCommand('linux', 4242)).toBeUndefined();
    expect(awakeCommand('win32', 4242)).toBeUndefined();
  });
});

describe('holdAwake', () => {
  it('holds nothing where there is no helper, and releasing is harmless', () => {
    const hold = holdAwake('linux');
    expect(hold.pid).toBeUndefined();
    hold.release();
    hold.release();
  });

  it.runIf(process.platform === 'darwin')('starts a helper and ends it on release', async () => {
    const hold = holdAwake();
    expect(hold.pid).toBeGreaterThan(0);
    const pid = hold.pid ?? 0;
    expect(isProcessAlive(pid)).toBe(true);
    // A display is woken only while a hold is active.
    expect(wakeDisplay('linux')).toBe(false);
    expect(wakeDisplay()).toBe(true);
    hold.release();
    hold.release();
    expect(wakeDisplay()).toBe(false);
    for (let waited = 0; waited < 50 && isProcessAlive(pid); waited += 1) await sleep(100);
    expect(isProcessAlive(pid)).toBe(false);
  });
});
