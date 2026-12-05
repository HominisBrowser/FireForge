// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { diskReader } from '../kernel/disk.js';
import { ExitCode } from '../kernel/errors.js';
import { diskLow } from './disk.js';

const GIGABYTE = 1024 ** 3;

describe('diskLow', () => {
  it('names the first volume below the floor, and passes one with room or one that cannot be read', async () => {
    const free: Record<string, number | undefined> = {
      '/roomy': 200 * GIGABYTE,
      '/tight': 2.5 * GIGABYTE,
      '/unknown': undefined,
    };
    const asked: string[] = [];
    diskReader.free = (path) => {
      asked.push(path);
      return Promise.resolve(free[path]);
    };
    expect(await diskLow(['/roomy', '/unknown', '/roomy'], 10)).toBeUndefined();
    expect(asked).toEqual(['/roomy', '/unknown']);
    expect(await diskLow(['/roomy', '/tight'], 10)).toMatchObject({
      code: 'disk-low',
      exitCode: ExitCode.INCONCLUSIVE,
      message:
        'Only 2.5 GB are free on the volume of /tight; the gate starts no work below 10 GB ("minFreeGb" in host.json).',
    });
    expect(await diskLow(['/tight'], 2)).toBeUndefined();
    expect(await diskLow(['/tight'], 0)).toBeUndefined();
  });

  it('does not hold a reading that fails against the run', async () => {
    diskReader.free = () => Promise.reject(new Error('no statfs'));
    expect(await diskLow(['/anywhere'], 10)).toBeUndefined();
  });
});
