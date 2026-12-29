// SPDX-License-Identifier: EUPL-1.2
import { symlink } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDir, writeTree } from '../testing/temp.js';
import { requireThrottle, resolveProfileFiles } from './options.js';

const dir = useTempDir();

describe('requireThrottle', () => {
  it('accepts the platforms that can lower a priority and refuses the rest', () => {
    expect(() => {
      requireThrottle('darwin');
      requireThrottle('linux');
    }).not.toThrow();
    expect(() => {
      requireThrottle('win32');
    }).toThrow(expect.objectContaining({ code: 'invalid-argument' }) as Error);
  });
});

describe('resolveProfileFiles', () => {
  /** What resolving the paths against the project comes to: "accepted", or the message of the refusal. */
  const outcome = (root: string, paths: string[]): Promise<unknown> =>
    resolveProfileFiles(root, root, paths).then(
      () => 'accepted',
      (error: unknown) => (error as { message?: string }).message
    );

  it('resolves files and directories inside the project against the working directory', async () => {
    const root = join(dir(), 'project');
    await writeTree(root, { 'perf/chrome/userChrome.css': ':root {}\n', 'perf/user.js': '' });
    expect(await resolveProfileFiles(root, join(root, 'perf'), ['chrome', 'user.js'])).toEqual([
      join(root, 'perf/chrome'),
      join(root, 'perf/user.js'),
    ]);
    expect(await resolveProfileFiles(root, root, [])).toEqual([]);
  });

  it('refuses a path outside the project, a missing one, a link, and a repeated base name', async () => {
    const root = join(dir(), 'project');
    await writeTree(root, { 'a/chrome/x.css': '', 'b/chrome/y.css': '' });
    await writeTree(dir(), { 'outside.css': '' });
    await symlink(join(dir(), 'outside.css'), join(root, 'link.css'));
    expect(await outcome(root, ['../outside.css'])).toContain('not inside the project');
    expect(await outcome(root, ['.'])).toContain('not inside the project');
    expect(await outcome(root, ['a/absent'])).toContain('not a file or a directory');
    expect(await outcome(root, ['link.css'])).toContain('not a file or a directory');
    expect(await outcome(root, ['a/chrome', 'b/chrome'])).toContain('"chrome" twice');
  });

  it('judges inside on the physical path: a linked parent directory does not lead out', async () => {
    const root = join(dir(), 'project');
    await writeTree(root, { 'fixtures/chrome/x.css': '' });
    await writeTree(dir(), { 'elsewhere/settings.json': '{}', 'elsewhere/chrome/y.css': '' });
    await symlink(join(dir(), 'elsewhere'), join(root, 'fixtures/link'));
    await symlink(join(dir(), 'elsewhere/settings.json'), join(root, 'fixtures/chrome/s.json'));
    // Lexically inside, physically outside.
    expect(await outcome(root, ['fixtures/link/settings.json'])).toContain(
      'not inside the project'
    );
    expect(await outcome(root, ['fixtures/link/chrome'])).toContain('not inside the project');
    // A directory that holds a link out is refused too.
    expect(await outcome(root, ['fixtures/chrome'])).toContain('holds the symbolic link s.json');
  });

  it('accepts a path through a link that stays inside the project', async () => {
    const root = join(dir(), 'project');
    await writeTree(root, { 'fixtures/user.js': '' });
    await symlink(join(root, 'fixtures'), join(root, 'inner'));
    expect(await resolveProfileFiles(root, root, ['inner/user.js'])).toEqual([
      join(root, 'inner/user.js'),
    ]);
  });
});
