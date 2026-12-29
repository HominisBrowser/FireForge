// SPDX-License-Identifier: EUPL-1.2
import { basename, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTempDir, writeTree } from '../testing/temp.js';
import { forgetApps, forgetBuild, registerHelpers } from './appRecords.js';

const ran = vi.hoisted(() => ({ calls: [] as string[][], fails: false }));

vi.mock('../kernel/process/spawn.js', async (original) => ({
  ...(await original<typeof import('../kernel/process/spawn.js')>()),
  run: (program: string, args: string[]) => {
    ran.calls.push([basename(program), ...args]);
    return ran.fails
      ? Promise.reject(new Error('no such program'))
      : Promise.resolve({ exitCode: 1, stdout: '', stderr: 'failed to scan' });
  },
}));

const dir = useTempDir();
const platform = process.platform;
const onPlatform = (value: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', { value });
};

beforeEach(async () => {
  ran.calls = [];
  ran.fails = false;
  onPlatform('darwin');
  await writeTree(dir(), {
    'App.app/Contents/Info.plist': '',
    'App.app/Contents/MacOS/helper.app/Contents/Info.plist': '',
    'App.app/Contents/MacOS/bare.app/file': '',
    'App.app/Contents/MacOS/app': '',
    'bin/helper.app/Contents/Info.plist': '',
  });
});
afterEach(() => {
  onPlatform(platform);
});

const helper = (): string => join(dir(), 'App.app/Contents/MacOS/helper.app');

describe('the application records of macOS', () => {
  it('registers the helpers of an application, and forgets it with them', async () => {
    await registerHelpers(dir());
    await forgetApps(dir());
    expect(ran.calls).toEqual([
      ['lsregister', helper()],
      ['lsregister', '-u', join(dir(), 'App.app'), helper()],
    ]);
  });

  it('forgets the helpers of the flat folder of a build with its applications', async () => {
    await forgetBuild(dir());
    expect(ran.calls).toEqual([
      ['lsregister', '-u', join(dir(), 'App.app'), helper()],
      ['lsregister', '-u', join(dir(), 'bin/helper.app')],
    ]);
  });

  it('never fails its caller, and starts nothing without an application or on another system', async () => {
    ran.fails = true;
    await registerHelpers(dir());
    expect(ran.calls).toHaveLength(1);
    await registerHelpers(join(dir(), 'missing'));
    onPlatform('linux');
    await forgetApps(dir());
    expect(ran.calls).toHaveLength(1);
  });
});
