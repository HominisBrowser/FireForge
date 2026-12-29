// SPDX-License-Identifier: EUPL-1.2
/** What the process entry (`bin/fireforge.ts`) does beside running the program. */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { spawnCli } from '../testing/cli.js';
import { sourceUrl } from '../testing/script.js';
import { useTempDir } from '../testing/temp.js';

const dir = useTempDir();

describe.skipIf(process.platform === 'win32')('an unhandled rejection', () => {
  it('leaves the exit to an interrupt that is being handled', async () => {
    // Signals the entry once it listens, and rejects while the first phase works.
    const preload = join(dir(), 'preload.mjs');
    await writeFile(
      preload,
      `process.on('newListener', (event) => {
         if (event !== 'SIGTERM') return;
         setImmediate(async () => {
           const { onShutdown } = await import(${JSON.stringify(sourceUrl('kernel/signals.ts'))});
           onShutdown('stop', async () => {
             void Promise.reject(new Error('late'));
             await new Promise((resolve) => setTimeout(resolve, 500));
             console.log('stopped');
           });
           process.kill(process.pid, 'SIGTERM');
         });
       });`
    );
    const result = await spawnCli(['version'], {
      cwd: dir(),
      env: { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
    });
    expect(result.stderr).toContain('late');
    expect(result.stdout).toContain('stopped');
    expect(result.exitCode).toBe(143);
  });
});
