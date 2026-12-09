// SPDX-License-Identifier: EUPL-1.2
/**
 * Moving a source-mode project to a new Firefox pin: merges every owned path
 * three ways against the new pristine commit and leaves conflicts as markers.
 */
import {
  type FirefoxConfig,
  type FirefoxProduct,
  inferFirefoxProduct,
} from '../config/schema/sections.js';
import { ensurePristine } from '../engine/pristine.js';
import { ExitCode, FireForgeError } from '../kernel/errors.js';
import type { Project } from '../project/project.js';
import { requireSourceMode } from '../source/edit.js';
import { refreshPin } from '../source/refresh.js';
import { pinnedPristine } from './pristine.js';

/** How {@link rebase} runs. */
export interface RebaseOptions {
  /** The Firefox version to move to. */
  to: string;
  /** The new version's product; default the current one when the version fits it, else by the version's shape. */
  product?: FirefoxProduct | undefined;
  /** Pinned digest of the new source archive. */
  sha256?: string | undefined;
  /** Release-candidate build directory of the new version, such as `build1`. */
  candidate?: string | undefined;
  /** Receives download and merge progress. */
  onProgress?: ((message: string) => void) | undefined;
}

/** What a rebase did. */
export type RebaseReport = {
  status: 'complete' | 'conflicts';
  /** The pin the project is on afterwards. */
  pin: { version: string; product: FirefoxProduct };
  /** Per owned path, what happened to it. */
  entries: { subject: string; outcome: string }[];
  /** Paths left with conflict markers. */
  conflicts: string[];
};

function newPin(project: Project, options: RebaseOptions): FirefoxConfig {
  const current = project.config.firefox;
  const inferred = inferFirefoxProduct(options.to);
  const product =
    options.product ??
    (inferred === 'firefox-beta' && current.product === 'firefox-devedition'
      ? current.product
      : inferred);
  return {
    version: options.to,
    product,
    allowUnverifiedDownload: current.allowUnverifiedDownload,
    ...(options.sha256 === undefined ? {} : { sha256: options.sha256 }),
    ...(options.candidate === undefined ? {} : { candidate: options.candidate }),
  };
}

function pinDocument(pin: FirefoxConfig): Record<string, unknown> {
  const { allowUnverifiedDownload, ...rest } = pin;
  return { ...rest, ...(allowUnverifiedDownload ? { allowUnverifiedDownload } : {}) };
}

/** Moves a source-mode project to a new Firefox pin. */
export async function rebase(project: Project, options: RebaseOptions): Promise<RebaseReport> {
  const source = requireSourceMode(project);
  if (options.to === source.config.firefox.version && options.product === undefined) {
    throw new FireForgeError(
      'invalid-argument',
      `The project is already on Firefox ${options.to}.`,
      { exitCode: ExitCode.INVALID_ARGUMENT }
    );
  }
  const pin = newPin(source, options);
  const current = await pinnedPristine(source);
  const next = await ensurePristine(
    source.host,
    pin,
    options.onProgress === undefined ? {} : { onProgress: options.onProgress }
  );
  const result = await refreshPin(source, current, next, pinDocument(pin) as FirefoxConfig);
  return {
    status: result.conflicts.length > 0 ? 'conflicts' : 'complete',
    pin: { version: pin.version, product: pin.product },
    entries: result.paths.map((path) => ({
      subject: path.path,
      outcome: path.reason === undefined ? path.outcome : `${path.outcome} (${path.reason})`,
    })),
    conflicts: [...result.conflicts],
  };
}
