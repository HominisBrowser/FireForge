// SPDX-License-Identifier: EUPL-1.2
/** Reading `fireforge.json`: the raw document and the validated configuration. */
import { basename, join } from 'node:path';

import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { listDir, pathInfo, readTextIfExists, resolveContained } from '../kernel/fs.js';
import { isRecord, type JsonObject, parseJson } from '../kernel/json.js';
import { controlSchema } from './schema/gate.js';
import { configSchema, type FireForgeConfig } from './schema/index.js';
import { type FirefoxConfig, firefoxSection, projectPath } from './schema/sections.js';

/** The configuration file's name at the project root. */
export const CONFIG_FILE = 'fireforge.json';

/**
 * Reads `fireforge.json` as a JSON object without validating it, for editing.
 *
 * @param projectRoot - The directory holding the file
 * @returns The document and its text as on disk
 * @throws `config-missing` or `config-invalid` (exit code 2)
 */
export async function readConfigDocument(
  projectRoot: string
): Promise<{ document: JsonObject; text: string }> {
  const path = join(projectRoot, CONFIG_FILE);
  const text = await readTextIfExists(path);
  if (text === undefined) {
    throw new FireForgeError('config-missing', `${path} does not exist`, {
      exitCode: ExitCode.CONFIG_ERROR,
      hint: 'Run "fireforge setup" to create a project.',
    });
  }
  let document;
  try {
    document = parseJson(text, { source: path });
  } catch (error: unknown) {
    throw new FireForgeError('config-invalid', toError(error).message, {
      exitCode: ExitCode.CONFIG_ERROR,
      cause: error,
    });
  }
  if (!isRecord(document)) {
    throw new FireForgeError('config-invalid', `${path} must hold a JSON object`, {
      exitCode: ExitCode.CONFIG_ERROR,
      hint: 'Restore fireforge.json from version control.',
    });
  }
  return { document, text };
}

/**
 * Loads per-control JSON sidecar files from `gate.controlsDir` (when declared)
 * and merges them with inline `gate.controls` before whole-config validation.
 * A missing directory is treated as empty (git does not track empty folders),
 * while symlink escapes, non-directory paths, and unreadable sidecars fail.
 */
export async function withControlsDir(
  projectRoot: string,
  document: JsonObject
): Promise<JsonObject> {
  const gate = document['gate'];
  if (!isRecord(gate)) return document;
  const rawDir = gate['controlsDir'];
  if (typeof rawDir !== 'string' || !projectPath.validate(rawDir).ok) return document;
  const inline = gate['controls'];
  if (inline !== undefined && !Array.isArray(inline)) return document;
  const dir = join(projectRoot, rawDir);
  const info = await pathInfo(dir);
  if (info === undefined) return document;
  if (info.kind !== 'directory') {
    throw new FireForgeError('config-invalid', `gate.controlsDir "${rawDir}" is not a directory`, {
      exitCode: ExitCode.CONFIG_ERROR,
      hint: `Fix gate.controlsDir in ${CONFIG_FILE}.`,
    });
  }
  const containedDir = await resolveContained(projectRoot, rawDir).catch((error: unknown) => {
    throw new FireForgeError(
      'config-invalid',
      `gate.controlsDir "${rawDir}" escapes the project directory: ${toError(error).message}`,
      { exitCode: ExitCode.CONFIG_ERROR, cause: error }
    );
  });
  const names = (await listDir(containedDir))
    .filter((entry) => entry.kind !== 'directory' && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort();
  if (names.length === 0) return document;
  const sidecars: JsonObject[] = [];
  for (const name of names) {
    const relFile = join(rawDir, name);
    const filePath = await resolveContained(projectRoot, relFile).catch((error: unknown) => {
      throw new FireForgeError(
        'config-invalid',
        `Control sidecar "${relFile}" is unreadable or escapes the project directory: ${toError(error).message}`,
        { exitCode: ExitCode.CONFIG_ERROR, cause: error }
      );
    });
    const text = await readTextIfExists(filePath);
    if (text === undefined) {
      throw new FireForgeError('config-invalid', `Control sidecar "${relFile}" could not be read`, {
        exitCode: ExitCode.CONFIG_ERROR,
      });
    }
    let parsed;
    try {
      parsed = parseJson(text, { source: filePath });
    } catch (error: unknown) {
      throw new FireForgeError('config-invalid', toError(error).message, {
        exitCode: ExitCode.CONFIG_ERROR,
        cause: error,
      });
    }
    if (!isRecord(parsed)) {
      throw new FireForgeError('config-invalid', `${filePath} must hold a JSON object`, {
        exitCode: ExitCode.CONFIG_ERROR,
      });
    }
    const candidate: JsonObject =
      parsed['id'] === undefined ? { id: basename(name, '.json'), ...parsed } : parsed;
    controlSchema.parse(candidate, {
      source: filePath,
      code: 'config-invalid',
      exitCode: ExitCode.CONFIG_ERROR,
    });
    sidecars.push(candidate);
  }
  return {
    ...document,
    gate: {
      ...gate,
      controls: [...(Array.isArray(inline) ? inline : []), ...sidecars],
    },
  };
}

/**
 * Loads and validates `fireforge.json`, with defaults applied. Every problem
 * in the file is reported at once, each by its key path; an unknown key names
 * the nearest known one.
 *
 * @param projectRoot - The directory holding the file
 * @throws `config-missing` or `config-invalid` (exit code 2)
 */
export async function loadConfig(projectRoot: string): Promise<FireForgeConfig> {
  const { document } = await readConfigDocument(projectRoot);
  const merged = await withControlsDir(projectRoot, document);
  return configSchema.parse(merged, {
    source: join(projectRoot, CONFIG_FILE),
    code: 'config-invalid',
    exitCode: ExitCode.CONFIG_ERROR,
  });
}

/**
 * The `firefox` section of a checkout's `fireforge.json` alone: which Firefox
 * that checkout builds on, whatever the rest of the file holds. One checkout
 * learns the pin of another this way, since the other may be on a commit
 * whose configuration this FireForge does not accept as a whole.
 *
 * @param projectRoot - The directory holding the file
 * @returns The pin, or undefined when the file is absent or its `firefox` section does not read
 */
export async function readFirefoxPin(projectRoot: string): Promise<FirefoxConfig | undefined> {
  try {
    const { document } = await readConfigDocument(projectRoot);
    const pin = firefoxSection.validate(document['firefox']);
    return pin.ok ? pin.value : undefined;
  } catch {
    return undefined;
  }
}
