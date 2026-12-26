// SPDX-License-Identifier: EUPL-1.2
/**
 * The Firefox source archive of a pin: where Mozilla publishes it, the
 * verified copy in the host cache, and its extraction.
 *
 * The archive becomes the commit every owned change is measured against, so
 * its digest is always checked: against `firefox.sha256` when the project
 * pins one, otherwise against the `SHA256SUMS` Mozilla publishes beside it.
 * A digest that cannot be fetched fails the download unless the project
 * opted into `firefox.allowUnverifiedDownload`, and a cached archive records
 * how it was verified, so removing that opt-in re-verifies the cache.
 */
import { basename, dirname, join } from 'node:path';

import { errnoCode, ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import {
  appendFileFromStream,
  ensureDir,
  listDir,
  makeTempDir,
  move,
  pathInfo,
  remove,
} from '../kernel/fs.js';
import { hashFile } from '../kernel/hash.js';
import { readJsonIfExists, writeJson } from '../kernel/json.js';
import { verbose, warn } from '../kernel/log.js';
import { findExecutable, run } from '../kernel/process/spawn.js';
import { type Infer, s } from '../kernel/schema.js';
import { tailLines } from '../kernel/text.js';
import { sleep } from '../kernel/time.js';
import type { HostPaths } from '../project/project.js';
import type { FirefoxPin } from './pin.js';

/** Where a pin's source archive is published and what it is called in the cache. */
export interface SourceArchive {
  /** The archive's URL on archive.mozilla.org. */
  readonly url: string;
  /** Its file name in the host cache. A candidate build never shares one with the release. */
  readonly filename: string;
  /** The `SHA256SUMS` file of the same release directory. */
  readonly checksumsUrl: string;
  /** The archive's path as `SHA256SUMS` lists it. */
  readonly pathInChecksums: string;
}

/**
 * Resolves a pin to its source archive.
 *
 * @param pin - The pin
 */
export function sourceArchive(pin: FirefoxPin): SourceArchive {
  const base =
    pin.product === 'firefox-devedition'
      ? 'https://archive.mozilla.org/pub/devedition'
      : 'https://archive.mozilla.org/pub/firefox';
  const directory =
    pin.candidate === undefined
      ? `${base}/releases/${pin.version}`
      : `${base}/candidates/${pin.version}-candidates/${pin.candidate}`;
  const pathInChecksums = `source/firefox-${pin.version}.source.tar.xz`;
  const candidate = pin.candidate === undefined ? '' : `-${pin.candidate}`;
  return {
    url: `${directory}/${pathInChecksums}`,
    filename: `firefox-${pin.product}-${pin.version}${candidate}.source.tar.xz`,
    checksumsUrl: `${directory}/SHA256SUMS`,
    pathInChecksums,
  };
}

/** What a download can be told. */
export interface DownloadOptions {
  /** The network. Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** Receives one line per phase and per progress step. */
  onProgress?: (message: string) => void;
  /** Delay before the second attempt of a request or a transfer; it grows quadratically (default 1 000). */
  retryDelayMs?: number;
  /** How long without data ends a transfer (default 30 000). */
  stallMs?: number;
}

function downloadError(
  code: string,
  message: string,
  hint?: string,
  cause?: unknown
): FireForgeError {
  return new FireForgeError(code, message, {
    exitCode: ExitCode.DOWNLOAD_ERROR,
    ...(hint === undefined ? {} : { hint }),
    ...(cause === undefined ? {} : { cause }),
  });
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

/** An error's message and that of its cause, which holds what `fetch failed` leaves out. */
function withCause(error: unknown): string {
  const { message, cause } = toError(error);
  if (!(cause instanceof Error)) return message;
  const why = cause.message === '' ? errnoCode(cause) : cause.message;
  return why === undefined || message.includes(why) ? message : `${message} (${why})`;
}

const PROXY_VARIABLES = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];

/** What to do about a connection that failed: Node's `fetch` reads the proxy variables only when told to. */
function connectionHint(env: NodeJS.ProcessEnv = process.env): string {
  const proxy = PROXY_VARIABLES.find((name) => (env[name] ?? '') !== '');
  return proxy === undefined || env['NODE_USE_ENV_PROXY'] === '1'
    ? 'Check the network connection and retry.'
    : `${proxy} is set, but Node uses it only with NODE_USE_ENV_PROXY=1: set that too and retry.`;
}

const ATTEMPTS = 3;

/** Timing of {@link fetchWithRetry}. */
export interface RetryOptions {
  fetch?: typeof fetch | undefined;
  /** Deadline of one attempt, covering the headers and `consume` (default 60 000). */
  timeoutMs?: number;
  /** Delay before the second attempt; it grows quadratically (default 1 000). */
  retryDelayMs?: number;
  /** Headers of every attempt. */
  headers?: Readonly<Record<string, string>>;
}

/**
 * Requests a URL and hands the response to `consume`, with one deadline over
 * both, up to three times. A 429 or 5xx status, a network failure, a failing
 * `consume` and an expired deadline are retried; any other response reaches
 * `consume` on the first attempt. The deadline holds even when the body
 * ignores the abort signal.
 *
 * @param url - What to request
 * @param consume - Reads the response; its result is returned
 * @param options - See {@link RetryOptions}
 * @throws `download-failed` (exit code 3) once every attempt has failed
 */
export async function fetchWithRetry<T>(
  url: string,
  consume: (response: Response) => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const request = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 60_000;
  let failure: unknown;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`the request or its response body timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        deadline,
        (async (): Promise<T> => {
          const response = await request(url, {
            signal: controller.signal,
            ...(options.headers === undefined ? {} : { headers: options.headers }),
          });
          if (RETRYABLE_STATUS.has(response.status)) {
            throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
          }
          return consume(response);
        })(),
      ]);
    } catch (error: unknown) {
      // A refusal `consume` already worded is final: retrying cannot change it.
      if (error instanceof FireForgeError) throw error;
      failure = error;
    } finally {
      clearTimeout(timer);
    }
    if (attempt < ATTEMPTS) await sleep((options.retryDelayMs ?? 1_000) * attempt ** 2);
  }
  throw downloadError(
    'download-failed',
    `Could not fetch ${url}: ${withCause(failure)}`,
    connectionHint(),
    failure
  );
}

/** No data for this long ends a transfer. */
const STALL_MS = 30_000;

/** The body's chunks, failing when none arrives within `stallMs`. */
async function* unstalled(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  url: string,
  stallMs: number,
  onChunk: (bytes: number) => void
): AsyncGenerator<Uint8Array> {
  try {
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      const stalled = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            downloadError(
              'download-failed',
              `The download of ${url} stalled: no data for ${Math.round(stallMs / 1000)} seconds`,
              'Retry the command; the part already received is kept and continued where the server allows.'
            )
          );
        }, stallMs);
      });
      const next = await Promise.race([reader.read(), stalled])
        .catch((error: unknown) => {
          if (error instanceof FireForgeError) throw error;
          throw downloadError(
            'download-failed',
            `The download of ${url} failed: ${toError(error).message}`,
            'Check the network connection and retry; the part already received is kept and continued where the server allows.',
            error
          );
        })
        .finally(() => {
          clearTimeout(timer);
        });
      if (next.done) return;
      onChunk(next.value.byteLength);
      yield next.value;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

/** Transfers of one archive that are tried, each continuing what the one before kept. */
const TRANSFERS = 3;

/** Whose bytes a kept partial archive holds, and the validator the server gave with them. */
const PartRecord = s.object({ url: s.string(), validator: s.string() });

/** What a response offers to `If-Range`: a strong ETag, else Last-Modified. */
function validatorOf(response: Response): string | undefined {
  const etag = response.headers.get('etag');
  if (etag !== null && !etag.startsWith('W/')) return etag;
  return response.headers.get('last-modified') ?? undefined;
}

/**
 * The partial archive a failed transfer kept, when it can be continued: it
 * is this archive's, and the server named a validator that `If-Range` can
 * hold the continuation to.
 */
async function keptPart(
  archive: SourceArchive,
  part: string
): Promise<{ offset: number; validator: string } | undefined> {
  let record: Infer<typeof PartRecord> | undefined;
  try {
    record = await readJsonIfExists(`${part}.json`, PartRecord);
  } catch {
    return undefined;
  }
  const info = await pathInfo(part);
  if (record === undefined || record.url !== archive.url) return undefined;
  if (info?.kind !== 'file' || info.size === 0) return undefined;
  return { offset: info.size, validator: record.validator };
}

async function discardPart(part: string): Promise<void> {
  await remove(part);
  await remove(`${part}.json`);
}

/** The total a `Content-Range: bytes <from>-<to>/<total>` header gives, when it starts at `offset`. */
function rangeTotal(response: Response, offset: number): number | undefined {
  const match = /^bytes (\d+)-\d+\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
  return match?.[1] === String(offset) ? Number(match[2]) : undefined;
}

/** How the server answered a request for the archive or for the rest of it. */
type Answer =
  /** The kept bytes do not belong to the file the server holds now. */
  | { kind: 'unfit' }
  | {
      kind: 'body';
      /**
       * The body, already locked to this reader. A body that nothing reads
       * yet is cancelled by the runtime once its response is collected, and
       * then ends as if the server had sent nothing.
       */
      body: ReadableStreamDefaultReader<Uint8Array>;
      /** Where the body starts in the archive: the kept bytes it continues, or 0. */
      offset: number;
      /** The archive's size when the answer says it, else the body's length, else 0. */
      total: number;
      validator: string | undefined;
    };

/** Requests the archive, or the rest of it after `kept`, and reads the answer. */
async function requestArchive(
  archive: SourceArchive,
  kept: { offset: number; validator: string } | undefined,
  options: DownloadOptions
): Promise<Answer> {
  const response = await fetchWithRetry(archive.url, (reply) => Promise.resolve(reply), {
    ...options,
    ...(kept === undefined
      ? {}
      : { headers: { range: `bytes=${kept.offset}-`, 'if-range': kept.validator } }),
  });
  if (response.status === 404) {
    throw downloadError(
      'version-not-found',
      `Mozilla publishes no source archive at ${archive.url}`,
      'Check firefox.version, firefox.product and firefox.candidate in fireforge.json.'
    );
  }
  const continued =
    kept !== undefined && response.status === 206 ? rangeTotal(response, kept.offset) : undefined;
  const refused = response.status === 416 || (response.status === 206 && continued === undefined);
  if (kept !== undefined && refused) {
    void response.body?.cancel().catch(() => undefined);
    return { kind: 'unfit' };
  }
  if (!response.ok || response.body === null) {
    throw downloadError(
      'download-failed',
      `Could not download ${archive.url}: HTTP ${response.status} ${response.statusText}`.trim()
    );
  }
  return {
    kind: 'body',
    body: response.body.getReader(),
    offset: continued === undefined ? 0 : (kept?.offset ?? 0),
    total: continued ?? Number(response.headers.get('content-length') ?? 0),
    validator: validatorOf(response),
  };
}

/**
 * Downloads the archive to `target`, which appears only once the transfer is
 * complete. What a transfer received before it failed is kept beside the
 * target, and the next transfer asks for the rest with a range request held
 * to the same file by `If-Range`; a server that answers with the whole file
 * instead is read from the start. The digest check that follows decides
 * whether the parts make the archive that was pinned or published.
 */
async function downloadArchive(
  archive: SourceArchive,
  target: string,
  options: DownloadOptions
): Promise<number> {
  const part = `${target}.part`;
  let resumable = true;
  for (let transfer = 1; ; transfer += 1) {
    const kept = resumable ? await keptPart(archive, part) : undefined;
    const answer = await requestArchive(archive, kept, options);
    if (answer.kind === 'unfit') {
      await discardPart(part);
      resumable = false;
      continue;
    }
    const { offset, total, validator } = answer;
    if (offset > 0) options.onProgress?.(`Resuming ${archive.filename} at ${offset} bytes`);
    else if (validator === undefined) await remove(`${part}.json`);
    else await writeJson(`${part}.json`, { url: archive.url, validator });
    let received = offset;
    let reported = 0;
    try {
      await appendFileFromStream(
        part,
        unstalled(answer.body, archive.url, options.stallMs ?? STALL_MS, (bytes) => {
          received += bytes;
          const tenth = total > 0 ? Math.floor((received / total) * 10) : 0;
          if (tenth > reported) {
            reported = tenth;
            options.onProgress?.(`Downloading ${archive.filename}: ${tenth * 10}%`);
          }
        }),
        { restart: offset === 0 }
      );
    } catch (error: unknown) {
      const interrupted = error instanceof FireForgeError && error.code === 'download-failed';
      if (!interrupted || validator === undefined || transfer >= TRANSFERS) throw error;
      warn(
        `${error.message}; continuing from what was received (transfer ${transfer} of ${TRANSFERS}).`
      );
      await sleep((options.retryDelayMs ?? 1_000) * transfer ** 2);
      continue;
    }
    await move(part, target);
    await remove(`${part}.json`);
    return received;
  }
}

type PublishedDigest = { sha256: string } | { sha256: undefined; reason: string };

/** The digest `SHA256SUMS` lists for the archive, or why there is none. */
async function publishedDigest(
  archive: SourceArchive,
  options: DownloadOptions
): Promise<PublishedDigest> {
  let reply: { ok: boolean; status: number; body: string };
  try {
    reply = await fetchWithRetry(
      archive.checksumsUrl,
      async (response) => ({
        ok: response.ok,
        status: response.status,
        body: response.ok ? await response.text() : '',
      }),
      options
    );
  } catch (error: unknown) {
    return { sha256: undefined, reason: toError(error).message };
  }
  if (!reply.ok) return { sha256: undefined, reason: `HTTP ${reply.status} fetching SHA256SUMS` };
  for (const line of reply.body.split('\n')) {
    // `<digest>  <path>` or `<digest> *<path>`.
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] === archive.pathInChecksums) {
      return { sha256: match[1] };
    }
  }
  return {
    sha256: undefined,
    reason: `SHA256SUMS does not list ${archive.pathInChecksums} (the wrong file, or a response that is not Mozilla's)`,
  };
}

function mismatch(
  archive: SourceArchive,
  expected: string,
  actual: string,
  source: string
): FireForgeError {
  return downloadError(
    'checksum-mismatch',
    `${archive.filename} has SHA-256 ${actual}, but ${source} says ${expected}`,
    'The archive is not the one that was pinned or published. Do not build on it; retry the download, and check firefox.sha256.'
  );
}

const VERIFICATIONS = ['pinned', 'published', 'unverified'] as const;

/** How an archive's digest was authenticated. */
type Verification = (typeof VERIFICATIONS)[number];

/** What is known of an archive's bytes: their digest, and how that was authenticated. */
export const ArchiveEvidence = s.object(
  {
    sha256: s.string({ pattern: /^[a-f0-9]{64}$/ }),
    verification: s.enum(VERIFICATIONS).optional(),
  },
  { unknownKeys: 'keep' }
);

/** Holds a digest to the project's pin, or else to the published one. */
async function verifyDigest(
  archive: SourceArchive,
  pin: FirefoxPin,
  actual: string,
  options: DownloadOptions
): Promise<Verification> {
  if (pin.sha256 !== undefined) {
    if (actual !== pin.sha256) throw mismatch(archive, pin.sha256, actual, 'firefox.sha256');
    return 'pinned';
  }
  options.onProgress?.(`Verifying ${archive.filename} against the published SHA256SUMS`);
  const published = await publishedDigest(archive, options);
  if (published.sha256 !== undefined) {
    if (actual !== published.sha256) {
      throw mismatch(archive, published.sha256, actual, archive.checksumsUrl);
    }
    return 'published';
  }
  if (!pin.allowUnverifiedDownload) {
    throw downloadError(
      'checksum-unavailable',
      `Could not verify ${archive.filename}: ${published.reason} (${archive.checksumsUrl})`,
      'Retry when the SHA256SUMS file is reachable, pin firefox.sha256, or set firefox.allowUnverifiedDownload to trust TLS alone.'
    );
  }
  warn(
    `Could not verify ${archive.filename} against the published SHA256SUMS (${published.reason}). ` +
      'firefox.allowUnverifiedDownload is set, so the download is trusted on TLS alone.'
  );
  return 'unverified';
}

const ArchiveRecord = s.object({
  url: s.string(),
  size: s.int({ min: 0 }),
  sha256: s.string({ pattern: /^[a-f0-9]{64}$/ }),
  verification: s.enum(VERIFICATIONS),
  downloadedAt: s.string(),
});
type ArchiveRecord = Infer<typeof ArchiveRecord>;

/** The cached archive's record when the file on disk is the one it describes. */
async function validCacheEntry(
  archive: SourceArchive,
  path: string
): Promise<ArchiveRecord | undefined> {
  let record: ArchiveRecord | undefined;
  try {
    record = await readJsonIfExists(`${path}.json`, ArchiveRecord);
  } catch (error: unknown) {
    verbose(`Ignoring the cache record of ${path}: ${toError(error).message}`);
    return undefined;
  }
  const info = await pathInfo(path);
  if (record === undefined || info?.kind !== 'file') return undefined;
  if (record.url !== archive.url || record.size !== info.size) return undefined;
  return (await hashFile(path)) === record.sha256 ? record : undefined;
}

/** A verified source archive in the host cache. */
export interface CachedArchive {
  path: string;
  sha256: string;
  verification: Verification;
}

/**
 * The pin's source archive in the host cache, downloaded if it is not there
 * and verified either way. Callers serialise per pin; `ensurePristine` does.
 *
 * @param host - The host locations
 * @param pin - The pin
 * @param options - See {@link DownloadOptions}
 * @returns Where it is, its digest, and what that was held to
 * @throws `version-not-found`, `download-failed`, `checksum-mismatch` or
 *   `checksum-unavailable` (exit code 3)
 */
export async function ensureArchive(
  host: Pick<HostPaths, 'cache'>,
  pin: FirefoxPin,
  options: DownloadOptions = {}
): Promise<CachedArchive> {
  const archive = sourceArchive(pin);
  const path = join(host.cache, archive.filename);
  const cached = await validCacheEntry(archive, path);
  if (cached !== undefined) {
    const { sha256 } = cached;
    let { verification } = cached;
    // A pin is checked on every use; a published digest once. An entry that
    // was accepted unverified is held to the current rule again.
    if (pin.sha256 !== undefined || verification !== 'published') {
      verification = await verifyDigest(archive, pin, sha256, options);
      if (verification !== cached.verification) {
        await writeJson(`${path}.json`, { ...cached, verification });
      }
    }
    options.onProgress?.(`Using the cached ${archive.filename}`);
    return { path, sha256, verification };
  }
  await discardArchive(path);
  await ensureDir(host.cache);
  options.onProgress?.(`Downloading ${archive.url}`);
  const size = await downloadArchive(archive, path, options);
  try {
    const sha256 = await hashFile(path);
    const verification = await verifyDigest(archive, pin, sha256, options);
    const record: ArchiveRecord = {
      url: archive.url,
      size,
      sha256,
      verification,
      downloadedAt: new Date().toISOString(),
    };
    await writeJson(`${path}.json`, record);
    return { path, sha256, verification };
  } catch (error: unknown) {
    await discardArchive(path);
    throw error;
  }
}

/**
 * Removes an archive and its record from the cache.
 *
 * @param path - The archive's path
 */
async function discardArchive(path: string): Promise<void> {
  await remove(path);
  await remove(`${path}.json`);
}

/** A `..` or `.git` segment, or the start of an absolute path, anywhere in a line. */
const UNSAFE = /(?:^|[\s/\\])(?:\.\.|\.git)(?:$|[\s/\\])|(?:^|\s)(?:\/|\\\\|[a-z]:[/\\])/i;

/**
 * Whether a line of a `tar -tvf` listing names a member or a link that must
 * not be extracted: one that is absolute or climbs with `..` can land outside
 * the extraction root, and a `.git` segment at any depth would seed
 * configuration or hooks into the repository the tree is about to become.
 *
 * The line is searched whole and not parsed: an archive controls its owner
 * columns too, and what it writes there can only get it refused. No Firefox
 * source archive holds a name this refuses.
 *
 * @param line - One verbose listing line
 */
export function unsafeArchiveLine(line: string): boolean {
  return UNSAFE.test(line);
}

function extractError(archivePath: string, why: string, hint?: string): FireForgeError {
  return downloadError(
    'extract-failed',
    `Could not extract ${basename(archivePath)}: ${why}`,
    hint ?? 'Retry the command; a damaged archive is downloaded again.'
  );
}

const ENVIRONMENTAL = /No space left on device|Permission denied|Disk quota exceeded/i;

/**
 * Runs tar on the archive. A failure that is tar's own verdict removes the
 * archive from the cache. One of the environment, or a tar that a signal
 * ended (its status is then 128 or more), says nothing about the archive.
 */
async function runTar(
  archivePath: string,
  args: readonly string[],
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void
): Promise<void> {
  // The messages are read below, so they are asked for in English.
  const env = { LC_ALL: 'C', LANG: 'C' };
  const result = await run('tar', args, { env, ...(onLine === undefined ? {} : { onLine }) });
  if (result.exitCode === 0) return;
  const why = `tar ${args[0] ?? ''} exited ${result.exitCode}\n${tailLines(result.stderr, 5).join('\n')}`;
  if (ENVIRONMENTAL.test(result.stderr)) {
    throw extractError(
      archivePath,
      why,
      'Free disk space or fix the permissions, then retry; the downloaded archive is kept.'
    );
  }
  if (result.exitCode >= 128) {
    throw extractError(archivePath, why, 'Retry the command; the downloaded archive is kept.');
  }
  await discardArchive(archivePath);
  throw extractError(archivePath, why);
}

/**
 * Extracts a source archive so that `destination` becomes the source tree:
 * the archive's single `firefox-*` directory, or its root when it has none.
 * Every member is checked first, so nothing can be written outside the tree
 * and no `.git` can be planted in it. A failure that indicts the archive
 * removes it from the cache; any other (a full disk, a missing `tar`, an
 * interrupt) keeps it for the retry.
 *
 * @param archivePath - The archive, in the host cache
 * @param destination - The directory to create; must not exist
 * @throws `extract-failed` (exit code 3)
 */
export async function extractArchive(archivePath: string, destination: string): Promise<void> {
  if ((await findExecutable('tar')) === undefined) {
    throw new FireForgeError('command-not-found', 'Extracting the Firefox source needs "tar"', {
      exitCode: ExitCode.MISSING_DEPENDENCY,
      hint: 'Install tar and make sure it is on PATH.',
    });
  }
  const staging = await makeTempDir(`${basename(destination)}.extract-`, dirname(destination));
  try {
    let unsafe: string | undefined;
    await runTar(archivePath, ['-tvf', archivePath], (line, stream) => {
      if (stream === 'stdout' && unsafeArchiveLine(line)) unsafe ??= line;
    });
    if (unsafe !== undefined) {
      await discardArchive(archivePath);
      throw extractError(
        archivePath,
        `the archive is refused: "${unsafe}" leaves the source tree or would seed a .git directory in it`
      );
    }
    await runTar(archivePath, ['-xf', archivePath, '-C', staging]);
    const top = (await listDir(staging)).filter(
      (entry) => entry.kind === 'directory' && entry.name.startsWith('firefox-')
    );
    await move(top.length === 1 ? join(staging, top[0]?.name ?? '') : staging, destination);
  } finally {
    await remove(staging);
  }
}
