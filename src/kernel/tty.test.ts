// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { isInteractive } from './tty.js';

describe('tty', () => {
  it('reports non-interactive when no terminal is attached', () => {
    // Test workers have no terminal on stdin.
    expect(isInteractive()).toBe(false);
  });
});
