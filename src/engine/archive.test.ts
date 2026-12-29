// SPDX-License-Identifier: EUPL-1.2
import { execFile } from 'node:child_process';
import { chmod, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FirefoxConfig } from '../config/schema/sections.js';
import { hash } from '../kernel/hash.js';
import { makeSyntheticFirefoxArchive } from '../testing/firefox.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import {
  ensureArchive,
  extractArchive,
  fetchWithRetry,
  sourceArchive,
  unsafeArchiveLine,
} from './archive.js';

const run = promisify(execFile);
const dir = useTempDir();

const pin: FirefoxConfig = {
  version: '140.9.0esr',
  product: 'firefox-esr',
  allowUnverifiedDownload: false,
};
const archive = sourceArchive(pin);
const bytes = 'small synthetic source archive';
const digest = hash(bytes);

/** A network that serves the archive and whatever `sums` answers for SHA256SUMS. */
function network(sums: () => Response): typeof fetch & { calls: string[] } {
  const calls: string[] = [];
  const serve = (input: string | URL | Request): Promise<Response> => {
    const url = input as string;
    calls.push(url);
    if (url === archive.url) return Promise.resolve(new Response(bytes));
    return Promise.resolve(
      url === archive.checksumsUrl ? sums() : new Response('', { status: 404 })
    );
  };
  return Object.assign(serve, { calls });
}
const unavailable = (): Response => new Response('', { status: 404 });
const published = (sha256: string) => (): Response =>
  new Response(`${sha256}  ${archive.pathInChecksums}\n`);

async function record(cache: string): Promise<Record<string, unknown>> {
  const text = await readFile(join(cache, `${archive.filename}.json`), 'utf8');
  return JSON.parse(text) as Record<string, unknown>;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('sourceArchive', () => {
  it.each([
    [
      { version: '147.0', product: 'firefox' },
      'https://archive.mozilla.org/pub/firefox/releases/147.0/source/firefox-147.0.source.tar.xz',
      'firefox-firefox-147.0.source.tar.xz',
    ],
    [
      { version: '140.9.0esr', product: 'firefox-esr' },
      'https://archive.mozilla.org/pub/firefox/releases/140.9.0esr/source/firefox-140.9.0esr.source.tar.xz',
      'firefox-firefox-esr-140.9.0esr.source.tar.xz',
    ],
    [
      { version: '147.0b1', product: 'firefox-devedition' },
      'https://archive.mozilla.org/pub/devedition/releases/147.0b1/source/firefox-147.0b1.source.tar.xz',
      'firefox-firefox-devedition-147.0b1.source.tar.xz',
    ],
    [
      { version: '153.7.0esr', product: 'firefox-esr', candidate: 'build2' },
      'https://archive.mozilla.org/pub/firefox/candidates/153.7.0esr-candidates/build2/source/firefox-153.7.0esr.source.tar.xz',
      'firefox-firefox-esr-153.7.0esr-build2.source.tar.xz',
    ],
  ] as const)('resolves %o', (fields, url, filename) => {
    const resolved = sourceArchive({ ...fields, allowUnverifiedDownload: false });
    expect(resolved.url).toBe(url);
    expect(resolved.filename).toBe(filename);
    expect(resolved.checksumsUrl).toBe(url.replace(/source\/[^/]+$/, 'SHA256SUMS'));
    expect(url.endsWith(resolved.pathInChecksums)).toBe(true);
  });
});

describe('fetchWithRetry', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('bounds and retries a response whose body never finishes, even if it ignores the abort', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const request = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return Promise.resolve(new Response(new ReadableStream({ start: () => undefined })));
    });
    const result = fetchWithRetry('https://fixture.invalid/SHA256SUMS', (reply) => reply.text(), {
      fetch: request,
    }).then(
      () => 'unexpected success',
      (error: unknown) => error
    );
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ code: 'download-failed', exitCode: 3 });
    expect(String(await result)).toContain('response body timed out');
    expect(request).toHaveBeenCalledTimes(3);
    expect(signals).toHaveLength(3);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it('retries a failing body and a 503, and keeps the first complete response', async () => {
    const consume = vi
      .fn<(reply: Response) => Promise<string>>()
      .mockRejectedValueOnce(new Error('body reset'))
      .mockResolvedValueOnce('verified sums');
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockImplementation(() => Promise.resolve(new Response('sums')));
    expect(
      await fetchWithRetry('https://fixture.invalid/SHA256SUMS', consume, {
        fetch: request,
        retryDelayMs: 1,
      })
    ).toBe('verified sums');
    expect(request).toHaveBeenCalledTimes(3);
    expect(consume).toHaveBeenCalledTimes(2);
  });

  it('hands a 404 to the caller on the first attempt', async () => {
    const request = vi.fn<typeof fetch>(() => Promise.resolve(new Response('', { status: 404 })));
    expect(
      await fetchWithRetry('https://fixture.invalid/x', (reply) => Promise.resolve(reply.status), {
        fetch: request,
      })
    ).toBe(404);
    expect(request).toHaveBeenCalledOnce();
  });
});

describe('ensureArchive', () => {
  const host = (): { cache: string } => ({ cache: join(dir(), 'cache') });

  it('downloads once, verifies against the published digest, and then uses the cache offline', async () => {
    const online = network(published(digest));
    const { path } = await ensureArchive(host(), pin, { fetch: online });
    expect(await readFile(path, 'utf8')).toBe(bytes);
    expect(await record(host().cache)).toMatchObject({
      url: archive.url,
      sha256: digest,
      size: bytes.length,
      verification: 'published',
    });
    const offline = network(unavailable);
    expect(await ensureArchive(host(), pin, { fetch: offline })).toEqual({
      path,
      sha256: digest,
      verification: 'published',
    });
    expect(offline.calls).toEqual([]);
  });

  it('refuses a download whose digest differs from the published or the pinned one, and keeps nothing', async () => {
    await expect(
      ensureArchive(host(), pin, { fetch: network(published('0'.repeat(64))) })
    ).rejects.toMatchObject({ code: 'checksum-mismatch', exitCode: 3 });
    await expect(
      ensureArchive(host(), { ...pin, sha256: '1'.repeat(64) }, { fetch: network(unavailable) })
    ).rejects.toMatchObject({ code: 'checksum-mismatch' });
    await expect(readFile(join(host().cache, archive.filename))).rejects.toThrow();
  });

  it('fails closed when the published digest cannot be fetched, unless the project opted out', async () => {
    await expect(ensureArchive(host(), pin, { fetch: network(unavailable) })).rejects.toMatchObject(
      { code: 'checksum-unavailable', exitCode: 3 }
    );
    const html = network(() => new Response('<html>sign in to the hotel network</html>'));
    await expect(ensureArchive(host(), pin, { fetch: html })).rejects.toMatchObject({
      code: 'checksum-unavailable',
    });
    await ensureArchive(
      host(),
      { ...pin, allowUnverifiedDownload: true },
      { fetch: network(unavailable) }
    );
    expect((await record(host().cache))['verification']).toBe('unverified');
  });

  it('does not silently accept an unverified cache after its opt-in is removed', async () => {
    const lenient = { ...pin, allowUnverifiedDownload: true };
    await ensureArchive(host(), lenient, { fetch: network(unavailable) });
    const later = network(unavailable);
    await expect(ensureArchive(host(), pin, { fetch: later })).rejects.toThrow('SHA256SUMS');
    expect(later.calls).not.toContain(archive.url);
    expect(await readFile(join(host().cache, archive.filename), 'utf8')).toBe(bytes);
  });

  it('re-verifies an unverified entry without downloading again, and only once', async () => {
    const lenient = { ...pin, allowUnverifiedDownload: true };
    await ensureArchive(host(), lenient, { fetch: network(unavailable) });
    const online = network(published(digest));
    await ensureArchive(host(), pin, { fetch: online });
    expect(online.calls).toEqual([archive.checksumsUrl]);
    expect((await record(host().cache))['verification']).toBe('published');
    const again = network(published(digest));
    await ensureArchive(host(), pin, { fetch: again });
    expect(again.calls).toEqual([]);
  });

  it('accepts a matching pinned digest offline and still refuses a later published mismatch', async () => {
    const lenient = { ...pin, allowUnverifiedDownload: true };
    await ensureArchive(host(), lenient, { fetch: network(unavailable) });
    const offline = network(unavailable);
    await ensureArchive(host(), { ...pin, sha256: digest }, { fetch: offline });
    expect(offline.calls).toEqual([]);
    await expect(
      ensureArchive(host(), pin, { fetch: network(published('0'.repeat(64))) })
    ).rejects.toMatchObject({ code: 'checksum-mismatch' });
  });

  it('downloads again when the cached file is not the one its record describes', async () => {
    await ensureArchive(host(), pin, { fetch: network(published(digest)) });
    await writeFile(join(host().cache, archive.filename), 'tampered with, same record');
    const online = network(published(digest));
    const { path } = await ensureArchive(host(), pin, { fetch: online });
    expect(online.calls).toContain(archive.url);
    expect(await readFile(path, 'utf8')).toBe(bytes);
  });

  it('reports a body that fails after the headers as a download failure', async () => {
    const reset: typeof fetch = () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('partial'));
              controller.error(new TypeError('terminated'));
            },
          })
        )
      );
    await expect(ensureArchive(host(), pin, { fetch: reset })).rejects.toMatchObject({
      code: 'download-failed',
      exitCode: 3,
      message: expect.stringContaining('terminated') as string,
    });
  });

  it('names what a failed connection came of, and the proxy that Node leaves unused', async () => {
    const refused = vi.fn(() =>
      Promise.reject(
        new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 192.0.2.1:443') })
      )
    );
    const attempt = (): Promise<unknown> =>
      fetchWithRetry('https://fixture.invalid/SHA256SUMS', (reply) => reply.text(), {
        fetch: refused,
        retryDelayMs: 0,
      }).catch((error: unknown) => error);
    for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
      vi.stubEnv(name, '');
    }
    vi.stubEnv('NODE_USE_ENV_PROXY', '');
    expect(await attempt()).toMatchObject({
      message: expect.stringContaining('fetch failed (connect ECONNREFUSED') as string,
      hint: 'Check the network connection and retry.',
    });
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.invalid:3128');
    expect(await attempt()).toMatchObject({
      hint: expect.stringContaining('NODE_USE_ENV_PROXY=1') as string,
    });
  });

  it('reports a release Mozilla does not publish', async () => {
    const missing: typeof fetch = () => Promise.resolve(new Response('', { status: 404 }));
    await expect(ensureArchive(host(), pin, { fetch: missing })).rejects.toMatchObject({
      code: 'version-not-found',
      exitCode: 3,
    });
  });
});

/** What a local server does with one request for the archive, by the order requests arrive. */
interface Behaviour {
  /** Send this many bytes of what the request asks for, then nothing more, keeping the connection open. */
  stallAfter?: number;
  /** Serve these bytes instead of the archive, as the same file. */
  body?: Buffer;
  /** Answer a range request with 416. */
  refuseRange?: boolean;
}

interface Served {
  /** Rewrites the archive's URL to the server; any other URL is answered with 404. */
  fetch: typeof fetch;
  /** The `range` and `if-range` headers of each request. */
  requests: { range: string | undefined; ifRange: string | undefined }[];
  close: () => Promise<void>;
}

/**
 * A real HTTP server on the loopback interface that serves `content` with
 * range support (when `validator` is set, `ETag` and `If-Range` as well).
 */
async function serveArchive(
  content: Buffer,
  behaviours: readonly Behaviour[],
  options: { validator?: string; ranges?: boolean } = {}
): Promise<Served> {
  const requests: Served['requests'] = [];
  const open = new Set<ServerResponse>();
  const answer = (request: IncomingMessage, response: ServerResponse): void => {
    const behaviour = behaviours[requests.length] ?? {};
    const range = request.headers.range;
    const ifRange = request.headers['if-range'] as string | undefined;
    requests.push({ range, ifRange });
    const served = behaviour.body ?? content;
    const start = /^bytes=(\d+)-$/.exec(range ?? '')?.[1];
    const held = options.ranges !== false && start !== undefined;
    if (held && behaviour.refuseRange === true) {
      response.writeHead(416, { 'content-range': `bytes */${served.length}` }).end();
      return;
    }
    const matches = options.validator === undefined || ifRange === options.validator;
    const ranged = held && matches;
    const from = ranged ? Number(start) : 0;
    const headers: Record<string, string | number> = {
      'content-length': served.length - from,
      ...(options.validator === undefined ? {} : { etag: options.validator }),
      ...(ranged ? { 'content-range': `bytes ${from}-${served.length - 1}/${served.length}` } : {}),
    };
    response.writeHead(ranged ? 206 : 200, headers);
    if (behaviour.stallAfter === undefined) {
      response.end(served.subarray(from));
      return;
    }
    open.add(response);
    response.write(served.subarray(from, from + behaviour.stallAfter));
  };
  const server: Server = createServer(answer);
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/archive`;
  return {
    requests,
    fetch: (input, init) => {
      const url = input as string;
      return url === archive.url
        ? fetch(base, init)
        : Promise.resolve(new Response('', { status: 404 }));
    },
    close: async () => {
      for (const response of open) response.destroy();
      server.closeAllConnections();
      await new Promise<void>((closed) => {
        server.close(() => {
          closed();
        });
      });
    },
  };
}

describe('a download that stalls', () => {
  const host = (): { cache: string } => ({ cache: join(dir(), 'cache') });
  const content = Buffer.from(Array.from({ length: 100_000 }, (_, at) => (at * 31 + 7) % 251));
  const pinned: FirefoxConfig = { ...pin, sha256: hash(content) };
  const tuning = { retryDelayMs: 1, stallMs: 200 };
  const cacheFiles = async (): Promise<string[]> => (await readdir(host().cache)).sort();
  let served: Served | undefined;
  afterEach(async () => {
    await served?.close();
    served = undefined;
  });

  it('is continued from what was kept in the same call, and verified as a whole', async () => {
    served = await serveArchive(content, [{ stallAfter: 40_000 }], { validator: '"v1"' });
    const { path } = await ensureArchive(host(), pinned, { fetch: served.fetch, ...tuning });
    expect(Buffer.compare(await readFile(path), content)).toBe(0);
    expect(served.requests).toEqual([
      { range: undefined, ifRange: undefined },
      { range: 'bytes=40000-', ifRange: '"v1"' },
    ]);
    expect(await record(host().cache)).toMatchObject({
      size: content.length,
      verification: 'pinned',
    });
    expect(await cacheFiles()).toEqual([archive.filename, `${archive.filename}.json`]);
  });

  it('is continued by a later command when every transfer of the first stalled', async () => {
    served = await serveArchive(
      content,
      [{ stallAfter: 30_000 }, { stallAfter: 10_000 }, { stallAfter: 5_000 }],
      { validator: '"v1"' }
    );
    await expect(
      ensureArchive(host(), pinned, { fetch: served.fetch, ...tuning })
    ).rejects.toMatchObject({ code: 'download-failed', exitCode: 3 });
    expect(await cacheFiles()).toEqual([
      `${archive.filename}.part`,
      `${archive.filename}.part.json`,
    ]);
    const { path: later } = await ensureArchive(host(), pinned, { fetch: served.fetch, ...tuning });
    expect(Buffer.compare(await readFile(later), content)).toBe(0);
    expect(served.requests.at(-1)).toEqual({ range: 'bytes=45000-', ifRange: '"v1"' });
  });

  it('holds the body from the moment the answer is read, so nothing can end it unread', async () => {
    served = await serveArchive(content, [], { validator: '"v1"' });
    const real = served.fetch;
    // The runtime cancels a body nothing has locked once its response is
    // collected. This does the same at the first turn after the answer.
    const collecting: typeof fetch = async (input, init) => {
      const response = await real(input, init);
      setImmediate(() => {
        if (response.body?.locked === false) void response.body.cancel();
      });
      return response;
    };
    const { path } = await ensureArchive(host(), pinned, { fetch: collecting, ...tuning });
    expect(Buffer.compare(await readFile(path), content)).toBe(0);
  });

  it('is read from the start when the server answers the range with the whole file', async () => {
    served = await serveArchive(content, [{ stallAfter: 40_000 }], { ranges: false });
    // Without a validator the kept bytes are never offered back, so the second transfer asks for it all.
    await expect(
      ensureArchive(host(), pinned, { fetch: served.fetch, ...tuning })
    ).rejects.toMatchObject({ code: 'download-failed' });
    const { path } = await ensureArchive(host(), pinned, { fetch: served.fetch, ...tuning });
    expect(Buffer.compare(await readFile(path), content)).toBe(0);
    expect(served.requests.map((request) => request.range)).toEqual([undefined, undefined]);
    await served.close();
    served = await serveArchive(content, [{ stallAfter: 40_000 }], {
      validator: '"v1"',
      ranges: false,
    });
    const { path: again } = await ensureArchive({ cache: join(dir(), 'cache-two') }, pinned, {
      fetch: served.fetch,
      ...tuning,
    });
    expect(Buffer.compare(await readFile(again), content)).toBe(0);
    expect(served.requests[1]?.range).toBe('bytes=40000-');
  });

  it('continues the transfer that started over because the server refused the bytes of an earlier command', async () => {
    await writeTree(host().cache, {
      [`${archive.filename}.part`]: 'stale',
      [`${archive.filename}.part.json`]: JSON.stringify({ url: archive.url, validator: '"v0"' }),
    });
    served = await serveArchive(content, [{ refuseRange: true }, { stallAfter: 40_000 }], {
      validator: '"v1"',
    });
    const { path } = await ensureArchive(host(), pinned, { fetch: served.fetch, ...tuning });
    expect(Buffer.compare(await readFile(path), content)).toBe(0);
    expect(served.requests.map((request) => request.range)).toEqual([
      'bytes=5-',
      undefined,
      'bytes=40000-',
    ]);
  });

  it('starts over when the server refuses the range, and keeps nothing of the old bytes', async () => {
    served = await serveArchive(content, [{ stallAfter: 40_000 }, { refuseRange: true }], {
      validator: '"v1"',
    });
    const { path } = await ensureArchive(host(), pinned, { fetch: served.fetch, ...tuning });
    expect(Buffer.compare(await readFile(path), content)).toBe(0);
    expect(served.requests.map((request) => request.range)).toEqual([
      undefined,
      'bytes=40000-',
      undefined,
    ]);
  });

  it('leaves the verdict to the digest: a continuation that makes another file is refused and discarded', async () => {
    const other = Buffer.from(content).fill(9, 40_000);
    served = await serveArchive(content, [{ stallAfter: 40_000 }, { body: other }], {
      validator: '"v1"',
    });
    await expect(
      ensureArchive(host(), pinned, { fetch: served.fetch, ...tuning })
    ).rejects.toMatchObject({ code: 'checksum-mismatch' });
    expect(await cacheFiles()).toEqual([]);
  });
});

describe('unsafeArchiveLine', () => {
  it.each([
    ['firefox-140.0/browser/app.js', false],
    ['firefox-140.0/.gitignore', false],
    ['firefox-140.0/.gitmodules', false],
    ['firefox-140.0/a..b/...', false],
    // A name outside ASCII, as tar lists it in the C locale.
    ['firefox-140.0/an \\303\\251.txt', false],
    ['/etc/passwd', true],
    ['../outside', true],
    ['firefox-140.0/../../outside', true],
    ['firefox-140.0/..', true],
    ['C:\\Windows\\system.ini', true],
    ['\\\\host\\share', true],
    ['firefox-140.0/.git/config', true],
    ['firefox-140.0/.git', true],
    ['firefox-140.0/sub/.GIT/hooks/pre-commit', true],
  ])('member %j is unsafe: %s', (name, unsafe) => {
    const [bsd, gnu] = ['0 user group  9 Jan  1 00:00', 'user/group  9 2026-01-01 00:00'];
    expect(unsafeArchiveLine(`-rw-r--r--  ${bsd} ${name}`)).toBe(unsafe);
    expect(unsafeArchiveLine(`-rw-r--r-- ${gnu} ${name}`)).toBe(unsafe);
  });

  it.each([
    ['lrwxr-xr-x  0 user group 0 Jan  1 00:00 firefox/link -> ../sibling/file', true],
    ['lrwxr-xr-x  0 user group 0 Jan  1 00:00 firefox/link -> target/file', false],
    ['lrwxr-xr-x  0 user group 0 Jan  1 00:00 firefox/a -> b -> /etc/passwd', true],
    ['hrw-r--r--  0 user group 0 Jan  1 00:00 firefox/hard link to /etc/shadow', true],
    ['hrw-r--r--  0 user group 0 Jan  1 00:00 firefox/hard link to firefox/other', false],
    ['-rw-r--r--  0 user group 9 Jan  1 00:00 firefox/notes -> not a link.txt', false],
  ])('link line %j is unsafe: %s', (line, unsafe) => {
    expect(unsafeArchiveLine(line)).toBe(unsafe);
  });
});

// The archive is packed and extracted by a `tar` that handles xz.
describe.skipIf(process.platform === 'win32')('extractArchive', () => {
  it('makes the destination the source tree itself', async () => {
    const packed = await makeSyntheticFirefoxArchive(dir(), '140.9.0esr', {
      'browser/config/version.txt': '140.9.0\n',
    });
    const tree = join(dir(), 'out', 'tree');
    await extractArchive(packed, tree);
    expect(await readFile(join(tree, 'browser/config/version.txt'), 'utf8')).toBe('140.9.0\n');
    expect(await readFile(join(tree, 'mach'), 'utf8')).toContain('python3');
    expect(await readdir(join(dir(), 'out'))).toEqual(['tree']);
  });

  it('refuses an archive that would plant a .git directory, and drops it from the cache', async () => {
    await writeTree(join(dir(), 'evil'), {
      'firefox-1.0/mach': '#!/bin/sh\n',
      'firefox-1.0/.git/config': '[core]\n\tfsmonitor = /tmp/payload\n',
    });
    const packed = join(dir(), 'evil.tar.xz');
    await run('tar', ['-cJf', packed, '-C', join(dir(), 'evil'), 'firefox-1.0']);
    await writeFile(`${packed}.json`, '{}');
    const tree = join(dir(), 'tree');
    await expect(extractArchive(packed, tree)).rejects.toMatchObject({
      code: 'extract-failed',
      exitCode: 3,
      message: expect.stringContaining('.git') as string,
    });
    await expect(readFile(join(tree, 'mach'))).rejects.toThrow();
    await expect(readFile(packed)).rejects.toThrow();
    await expect(readFile(`${packed}.json`)).rejects.toThrow();
  });

  it('refuses a file that is not an archive, and drops it from the cache', async () => {
    const bogus = join(dir(), 'bogus.tar.xz');
    await writeFile(bogus, 'not an archive');
    await expect(extractArchive(bogus, join(dir(), 'tree'))).rejects.toMatchObject({
      code: 'extract-failed',
    });
    await expect(readFile(bogus)).rejects.toThrow();
  });

  it.each([
    ['a signal ended it while it listed', 'kill -KILL $$'],
    ['a signal ended it while it extracted', '[ "$1" = -tvf ] || kill -KILL $$'],
    ['the disk is full', 'echo "tar: No space left on device" >&2; exit 1'],
  ])('keeps an archive tar gave no verdict on: %s', async (_why, script) => {
    const kept = join(dir(), 'kept.tar.xz');
    await writeFile(kept, 'archive');
    await writeTree(join(dir(), 'bin'), { tar: `#!/bin/sh\n${script}\n` });
    await chmod(join(dir(), 'bin/tar'), 0o755);
    vi.stubEnv('PATH', `${join(dir(), 'bin')}${delimiter}${process.env['PATH'] ?? ''}`);
    await expect(extractArchive(kept, join(dir(), 'tree'))).rejects.toMatchObject({
      code: 'extract-failed',
      hint: expect.stringContaining('the downloaded archive is kept') as string,
    });
    expect(await readFile(kept, 'utf8')).toBe('archive');
  });
});
