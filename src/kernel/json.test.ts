// SPDX-License-Identifier: EUPL-1.2
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDir, writeTree } from '../testing/temp.js';
import { ExitCode } from './errors.js';
import { readText } from './fs.js';
import { isRecord, parseJson, readJsonIfExists, stringifyJson, writeJson } from './json.js';
import { s } from './schema.js';

const dir = useTempDir();
const State = s.object({ version: s.literal(1), files: s.array(s.string()) });

describe('parseJson and stringifyJson', () => {
  it('names the source of a syntax error', () => {
    expect(parseJson('{"a": [1, null]}')).toEqual({ a: [1, null] });
    expect(() =>
      parseJson('{oops', { source: 'state.json', exitCode: ExitCode.CONFIG_ERROR })
    ).toThrow(
      expect.objectContaining({
        code: 'json-invalid',
        exitCode: ExitCode.CONFIG_ERROR,
        message: expect.stringContaining('state.json is not valid JSON') as string,
      }) as Error
    );
  });

  it('writes indented text ending in a newline, with sorted keys on request', () => {
    expect(stringifyJson({ b: 1, a: { d: 1, c: [{ z: 1, y: 2 }] } })).toBe(
      '{\n  "b": 1,\n  "a": {\n    "d": 1,\n    "c": [\n      {\n        "z": 1,\n        "y": 2\n      }\n    ]\n  }\n}\n'
    );
    expect(stringifyJson({ b: 1, a: { d: 1, c: 2 } }, { sortKeys: true })).toBe(
      '{\n  "a": {\n    "c": 2,\n    "d": 1\n  },\n  "b": 1\n}\n'
    );
    expect(stringifyJson({ a: undefined, b: 1 })).toBe('{\n  "b": 1\n}\n');
  });

  it('keeps a __proto__ key when sorting keys', () => {
    const value = JSON.parse('{"b":1,"__proto__":{"z":1,"y":2}}') as unknown;
    expect(stringifyJson(value, { sortKeys: true })).toBe(
      '{\n  "__proto__": {\n    "y": 2,\n    "z": 1\n  },\n  "b": 1\n}\n'
    );
  });

  it('narrows plain objects only', () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
  });
});

describe('documents', () => {
  it('round-trips a document through its schema', async () => {
    const path = join(dir(), '.fireforge/state.json');
    await writeJson(path, { version: 1, files: ['a'] });
    expect(await readText(path)).toBe('{\n  "version": 1,\n  "files": [\n    "a"\n  ]\n}\n');
    expect(await readJsonIfExists(path, State)).toEqual({ version: 1, files: ['a'] });
  });

  it('reads a missing document as undefined', async () => {
    expect(await readJsonIfExists(join(dir(), 'missing.json'), State)).toBeUndefined();
  });

  it('never resets a document that fails its schema: it names the file, the key and the repair', async () => {
    await writeTree(dir(), {
      'state.json': '{"version": 2, "files": []}',
      'torn.json': '{"version": 1, "fil',
    });
    const options = {
      code: 'invalid-state',
      exitCode: ExitCode.CONFIG_ERROR,
      hint: 'Run fireforge doctor',
    };
    await expect(readJsonIfExists(join(dir(), 'state.json'), State, options)).rejects.toMatchObject(
      {
        ...options,
        message: `${join(dir(), 'state.json')}: "version" must be 1 (got 2)`,
      }
    );
    await expect(readJsonIfExists(join(dir(), 'torn.json'), State, options)).rejects.toMatchObject({
      code: 'json-invalid',
      exitCode: ExitCode.CONFIG_ERROR,
      hint: 'Run fireforge doctor',
    });
  });
});
