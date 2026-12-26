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

/** Whether a wait is over before any timer had to end it: awaiting it alone would also pass at its bound. */
async function isOver(waiting: Promise<void>): Promise<boolean> {
  let over = false;
  void waiting.then(() => (over = true));
  await new Promise((resolve) => setImmediate(resolve));
  return over;
}

describe('drainStdio', () => {
  it('resolves at once when nothing is queued', async () => {
    const stream = new FakeStream(0);
    expect(await isOver(drainStdio(10_000, [stream]))).toBe(true);
    expect(stream.listenerCount('close')).toBe(0);
  });

  it('waits for the queue to empty and removes its listeners', async () => {
    const stream = new FakeStream(100_000);
    const waiting = drainStdio(10_000, [stream]);
    expect(await isOver(waiting)).toBe(false);
    stream.flush();
    expect(await isOver(waiting)).toBe(true);
    expect(stream.listenerCount('error') + stream.listenerCount('close')).toBe(0);
  });

  it('does not wait for a pipe that closed or failed', async () => {
    const closed = new FakeStream(5);
    const failed = new FakeStream(5);
    const waiting = drainStdio(10_000, [closed, failed]);
    closed.emit('close');
    failed.emit('error');
    expect(await isOver(waiting)).toBe(true);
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
