// SPDX-License-Identifier: EUPL-1.2
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDir } from '../../testing/temp.js';
import { waitUntil } from '../../testing/wait.js';
import { startDetached } from './detach.js';
import { isProcessAlive, listProcesses } from './identity.js';

const dir = useTempDir();

describe('startDetached', () => {
  it.skipIf(process.platform === 'win32')(
    'starts a program as the leader of a group of its own, with nothing to read and its output appended to the file',
    async () => {
      const output = join(dir(), 'out.log');
      await writeFile(output, 'before\n');
      // It reads its stdin to the end, says so on both streams, and stays.
      const script =
        'process.stdin.resume().on("end", () => { console.log("stdin ended"); ' +
        'console.error("on stderr"); setInterval(() => {}, 1000); });';
      const pid = await startDetached(process.execPath, ['-e', script], { cwd: dir(), output });
      try {
        await waitUntil(
          async () => (await readFile(output, 'utf8')).includes('on stderr'),
          'the detached program to print'
        );
        expect(await readFile(output, 'utf8')).toBe('before\nstdin ended\non stderr\n');
        const [row] = await listProcesses(['pid', 'pgid'], { pids: [pid] });
        expect(row?.pgid).toBe(pid);
        expect(row?.pgid).not.toBe(process.pid);
      } finally {
        process.kill(pid, 'SIGKILL');
      }
      await waitUntil(() => !isProcessAlive(pid), 'the detached program to end');
    }
  );
});
