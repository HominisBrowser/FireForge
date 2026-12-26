// SPDX-License-Identifier: EUPL-1.2
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { coverageConfigDefaults, defineConfig } from 'vitest/config';

/** Catches a hang only: a loaded host makes a sound test slow, never red. */
const TIMEOUT_MS = 120_000;

/** A home that does not exist, so no test reads the settings, locks or git configuration of whoever runs it. */
const NO_HOME = join(tmpdir(), 'fireforge-tests-have-no-home');

export default defineConfig({
  test: {
    root: '.',
    include: ['src/**/*.test.ts'],
    // The packaging smoke test builds the package; `npm run pack:verify` runs it.
    exclude: ['**/node_modules/**', '**/*.pack.test.ts'],
    // Gives every volume free space, so no test depends on the disk it runs on.
    setupFiles: ['src/testing/setup.ts'],
    env: { HOME: NO_HOME, USERPROFILE: NO_HOME },
    testTimeout: TIMEOUT_MS,
    hookTimeout: TIMEOUT_MS,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'json-summary'],
      include: ['src/**'],
      exclude: [
        ...coverageConfigDefaults.exclude,
        '**/*.test.ts',
        'src/testing/**',
        'src/**/__fixtures__/**',
      ],
      thresholds: { lines: 85, statements: 85, functions: 85, branches: 75 },
    },
  },
});
