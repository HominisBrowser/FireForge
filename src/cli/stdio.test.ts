// SPDX-License-Identifier: EUPL-1.2
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { type DrainableStream, drainStdio } from './stdio.js';

class FakeStream extends EventEmitter implements DrainableStream {
  destroyed = false;
  writableFinished = false;
  private readonly callbacks: (() => void)[] = [];
  constructor(public writableLength: number) {
    super();
  }

  write(_chunk: string, callback: () => void): boolean {
    this.callbacks.push(callback);
    return true;
  }

  /** The operating system took everything queued. */
  flush(): void {
    this.writableLength = 0;
    for (const callback of this.callbacks.splice(0)) callback();
  }
}

describe('drainStdio', () => {
  it('resolves at once when nothing is queued', async () => {
    const stream = new FakeStream(0);
    await drainStdio(10_000, [stream]);
    expect(stream.listenerCount('close')).toBe(0);
  });

  it('waits for the queue to empty and removes its listeners', async () => {
    const stream = new FakeStream(100_000);
    let drained = false;
    const waiting = drainStdio(10_000, [stream]).then(() => (drained = true));
    await Promise.resolve();
    expect(drained).toBe(false);
    stream.flush();
    await waiting;
    expect(stream.listenerCount('error') + stream.listenerCount('close')).toBe(0);
  });

  it('does not wait for a pipe that closed or failed', async () => {
    const closed = new FakeStream(5);
    const failed = new FakeStream(5);
    const waiting = drainStdio(10_000, [closed, failed]);
    closed.emit('close');
    failed.emit('error');
    await waiting;
  });

  it('finishes when a pending write stays below the high-water mark, so no drain is emitted', async () => {
    const stream = new Writable({
      highWaterMark: 1_000,
      write: (_chunk, _encoding, done) => {
        setTimeout(done, 20);
      },
    });
    expect(stream.write('x')).toBe(true);
    expect(stream.writableLength).toBe(1);
    const startedAt = Date.now();
    await drainStdio(10_000, [stream]);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(stream.writableLength).toBe(0);
  });

  it('gives up at the bound so a stalled reader cannot wedge the exit', async () => {
    const startedAt = Date.now();
    await drainStdio(30, [new FakeStream(5)]);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });
});
