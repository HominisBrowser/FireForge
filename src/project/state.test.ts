// SPDX-License-Identifier: EUPL-1.2
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode, type FireForgeError } from '../kernel/errors.js';
import { s } from '../kernel/schema.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { projectPaths } from './project.js';
import { defineStateSection, readState, readStateIfReadable, updateState } from './state.js';

const dir = useTempDir();

const build = defineStateSection(
  'build',
  s.object({ mode: s.enum(['dev', 'debug', 'release']), count: s.int({ min: 0 }) }),
  'fireforge build'
);
const download = defineStateSection(
  'download',
  s.object({ version: s.string() }),
  'fireforge download'
);

const project = (): { paths: ReturnType<typeof projectPaths> } => ({ paths: projectPaths(dir()) });

async function document(): Promise<unknown> {
  return JSON.parse(await readFile(join(dir(), '.fireforge', 'state.json'), 'utf8'));
}

describe('project state', () => {
  it('reads an absent document or section as undefined', async () => {
    expect(await readState(project(), build)).toBeUndefined();
    await updateState(project(), download, () => ({ version: '153.0' }));
    expect(await readState(project(), build)).toBeUndefined();
  });

  it('updates one section and carries the others through untouched', async () => {
    await writeTree(dir(), { '.fireforge/state.json': '{"other":{"kept":[1,2]}}' });
    await updateState(project(), build, () => ({ mode: 'dev', count: 1 }));
    await updateState(project(), build, (current) => ({
      mode: 'debug' as const,
      count: (current?.count ?? 0) + 1,
    }));
    expect(await readState(project(), build)).toEqual({ mode: 'debug', count: 2 });
    expect(await document()).toEqual({
      other: { kept: [1, 2] },
      build: { mode: 'debug', count: 2 },
    });
  });

  it('keeps a __proto__ key of the document and reads only own sections', async () => {
    await writeTree(dir(), {
      '.fireforge/state.json': '{"__proto__":{"kept":true},"other":1}',
    });
    const inherited = defineStateSection('constructor', s.unknown(), 'fireforge doctor');
    expect(await readState(project(), inherited)).toBeUndefined();
    await updateState(project(), download, () => ({ version: '153.0' }));
    const text = await readFile(join(dir(), '.fireforge', 'state.json'), 'utf8');
    expect(JSON.parse(text)).toEqual(
      JSON.parse('{"__proto__":{"kept":true},"other":1,"download":{"version":"153.0"}}')
    );
    expect(Object.keys(JSON.parse(text) as object)).toContain('__proto__');
  });

  it('removes a section when the update returns undefined', async () => {
    await updateState(project(), build, () => ({ mode: 'dev', count: 0 }));
    await updateState(project(), download, () => ({ version: '153.0' }));
    await updateState(project(), build, () => undefined);
    expect(await document()).toEqual({ download: { version: '153.0' } });
  });

  it('reports an invalid section by key path with the command that repairs it', async () => {
    await writeTree(dir(), { '.fireforge/state.json': '{"build":{"mode":"fast","count":1}}' });
    const error = await readState(project(), build).catch(
      (caught: unknown) => caught as FireForgeError
    );
    expect(error).toMatchObject({ code: 'state-invalid', exitCode: ExitCode.CONFIG_ERROR });
    expect((error as FireForgeError).message).toContain(
      '"build.mode" must be one of: dev, debug, release'
    );
    expect((error as FireForgeError).hint).toBe('Run "fireforge build" to repair it.');
    await expect(updateState(project(), build, () => undefined)).rejects.toMatchObject({
      code: 'state-invalid',
    });
    // A section no command repairs says what does.
    const unrepaired = defineStateSection('build', build.schema);
    await expect(readState(project(), unrepaired)).rejects.toMatchObject({
      hint: `Move ${project().paths.state} aside; each command recreates the state it needs.`,
    });
  });

  it('reports a document that is not JSON instead of resetting it', async () => {
    await writeTree(dir(), { '.fireforge/state.json': '{ broken' });
    await expect(readState(project(), download)).rejects.toMatchObject({
      code: 'json-invalid',
      exitCode: ExitCode.CONFIG_ERROR,
    });
  });

  it('refuses to write a section that does not match its own schema', async () => {
    const bad = (): { mode: 'dev'; count: number } => ({ mode: 'dev', count: -1 });
    await expect(updateState(project(), build, bad)).rejects.toMatchObject({ code: 'internal' });
  });

  it('loses no update when several run at once', async () => {
    await Promise.all(
      Array.from({ length: 8 }, () =>
        updateState(project(), build, (current) => ({
          mode: 'dev' as const,
          count: (current?.count ?? 0) + 1,
        }))
      )
    );
    expect(await readState(project(), build)).toEqual({ mode: 'dev', count: 8 });
  });

  it('reads a section it cannot read as nothing when asked to, and replaces it only when told to', async () => {
    await writeTree(dir(), {
      '.fireforge/state.json': '{"build":{"mode":"dev","count":1,"compiler":"newer"},"other":1}',
    });
    const reasons: string[] = [];
    expect(
      await readStateIfReadable(project(), build, (reason) => reasons.push(reason))
    ).toBeUndefined();
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('"build.compiler" is not a known key');
    await expect(readState(project(), build)).rejects.toMatchObject({ code: 'state-invalid' });
    await expect(
      updateState(project(), build, () => ({ mode: 'dev', count: 2 }))
    ).rejects.toMatchObject({ code: 'state-invalid' });

    const seen: unknown[] = [];
    await updateState(
      project(),
      build,
      (current) => {
        seen.push(current);
        return { mode: 'release' as const, count: 2 };
      },
      { replaceUnreadable: true }
    );
    expect(seen).toEqual([undefined]);
    expect(await document()).toEqual({ build: { mode: 'release', count: 2 }, other: 1 });

    // A document that is not JSON reads as nothing the same way, and is never written over.
    await writeTree(dir(), { '.fireforge/state.json': '{ not json' });
    expect(await readStateIfReadable(project(), build)).toBeUndefined();
    await expect(
      updateState(project(), build, () => ({ mode: 'dev', count: 1 }), { replaceUnreadable: true })
    ).rejects.toMatchObject({ code: 'json-invalid' });
  });
});
