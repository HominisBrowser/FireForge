// SPDX-License-Identifier: EUPL-1.2
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ExitCode, type FireForgeError } from '../kernel/errors.js';
import { acquireLock } from '../kernel/lock.js';
import { failure } from '../testing/failure.js';
import { useTempDir } from '../testing/temp.js';
import { coerceConfigValue, getConfigValue, setConfigValue } from './edit.js';
import { loadConfig } from './load.js';

const dir = useTempDir();

const DOCUMENT = `{
  "name": "Mine",
  "vendor": "Example",
  "appId": "org.example.mine",
  "binaryName": "mine",
  "firefox": { "version": "153.4.0esr", "product": "firefox-esr" },
  "patchLint": { "rawColorAllowlist": ["a.css", "b.css"], "fileSizeMetric": "code" },
  "typecheck": {
    "projects": ["engine/browser/jsconfig.json"]
  }
}
`;

async function project(text = DOCUMENT): Promise<string> {
  await writeFile(join(dir(), 'fireforge.json'), text);
  return dir();
}

const read = (): Promise<string> => readFile(join(dir(), 'fireforge.json'), 'utf8');

describe('loadConfig', () => {
  it('returns the validated configuration with defaults applied', async () => {
    const config = await loadConfig(await project());
    expect(config.firefox.version).toBe('153.4.0esr');
    expect(config.patchLint.fileSizeMetric).toBe('code');
    expect(config.patchLint.checkJs).toBe(false);
    expect(config.typecheck?.undefinedIdentifiers).toBe('warning');
  });

  it('refuses a missing file with exit code 2 and the setup hint', async () => {
    const error = await failure(loadConfig(dir()));
    expect(error.code).toBe('config-missing');
    expect(error.exitCode).toBe(ExitCode.CONFIG_ERROR);
    expect(error.hint).toContain('fireforge setup');
  });

  it('refuses text that is not JSON, comments included, naming the file', async () => {
    const error = await failure(loadConfig(await project('{ // no comments\n}')));
    expect(error.code).toBe('config-invalid');
    expect(error.exitCode).toBe(ExitCode.CONFIG_ERROR);
    expect(error.message).toContain(join(dir(), 'fireforge.json'));
  });

  it('refuses a document that is not an object', async () => {
    const error = await failure(loadConfig(await project('[]')));
    expect(error.code).toBe('config-invalid');
  });

  it('reports every problem at once, by key path, with the nearest key', async () => {
    const broken = DOCUMENT.replace('"fileSizeMetric"', '"fileSizeMetrik"').replace(
      '"mine"',
      '"Mine Browser"'
    );
    const error = await failure(loadConfig(await project(broken)));
    expect(error.code).toBe('config-invalid');
    expect(error.exitCode).toBe(ExitCode.CONFIG_ERROR);
    expect(error.message).toContain('"binaryName" must be a lowercase letter');
    expect(error.message).toContain(
      '"patchLint.fileSizeMetrik" is not a known key. Did you mean "fileSizeMetric"?'
    );
  });
});

describe('getConfigValue', () => {
  it('reads a value as written, with the key type, documentation and default', async () => {
    const root = await project();
    const version = await getConfigValue(root, 'firefox.version');
    expect(version.value).toBe('153.4.0esr');
    expect(version.doc).toContain('Firefox release');
    const ports = await getConfigValue(root, 'test.mochitestPorts');
    expect(ports.value).toBeUndefined();
    expect(ports.defaultValue).toBe('auto');
    expect((await getConfigValue(root, 'patchLint.rawColorAllowlist[1]')).value).toBe('b.css');
    expect((await getConfigValue(root, 'patchLint.rawColorAllowlist.0')).value).toBe('a.css');
  });

  it('refuses a key the schema does not declare, naming the nearest one', async () => {
    const error = await failure(getConfigValue(await project(), 'firefox.verison'));
    expect(error.code).toBe('config-unknown-key');
    expect(error.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(error.hint).toBe('Did you mean "firefox.version"?');
    // A list holds indices only.
    expect((await failure(getConfigValue(dir(), 'gate.lanes.files'))).code).toBe(
      'config-unknown-key'
    );
  });
});

describe('coerceConfigValue', () => {
  it.each([
    ['build.jobs', '8', 8],
    ['firefox.version', '153.5.0esr', '153.5.0esr'],
    ['firefox.allowUnverifiedDownload', 'true', true],
    ['patchLint.fileSizeMetric', 'code', 'code'],
    ['patchLint.rawColorAllowlist', '["x.css"]', ['x.css']],
    ['name', '128', '128'],
    ['name', '"quoted"', 'quoted'],
    ['typecheck.projectOverrides["a/jsconfig.json"]', 'null', null],
  ])('reads %s %s as %j', (key, text, expected) => {
    expect(coerceConfigValue(key, text)).toEqual(expected);
  });

  it.each([
    ['build.jobs', 'four', '"build.jobs" must be an integer of at least 1 (got "four")'],
    ['build.jobs', '0', '"build.jobs" must be an integer of at least 1 (got 0)'],
    ['firefox.version', 'latest', '"firefox.version" must be a Firefox version'],
  ])('refuses %s %s', (key, text, expected) => {
    let caught: unknown;
    try {
      coerceConfigValue(key, text);
    } catch (error: unknown) {
      caught = error;
    }
    expect((caught as FireForgeError).code).toBe('config-invalid-value');
    expect((caught as FireForgeError).message).toContain(expected);
  });

  it.each(['__proto__.polluted', 'patchLint.constructor', 'gate..lanes', 'gate[x]'])(
    'refuses the key path %s',
    (key) => {
      expect(() => coerceConfigValue(key, '1')).toThrow(
        expect.objectContaining({ code: 'config-unknown-key' }) as Error
      );
    }
  );
});

describe('setConfigValue', () => {
  it('waits for another edit no longer than it is told to', async () => {
    const root = await project();
    const other = await acquireLock(join(root, '.fireforge', 'config.lock'));
    try {
      await expect(setConfigValue(root, 'build.jobs', '12', 0)).rejects.toMatchObject({
        code: 'lock-timeout',
      });
    } finally {
      await other.release();
    }
    expect(await read()).toBe(DOCUMENT);
  });

  it('rewrites only the changed value, keeping one-line objects and key order', async () => {
    const root = await project();
    const edit = await setConfigValue(root, 'firefox.version', '153.5.0esr');
    expect(edit).toEqual({ path: 'firefox.version', value: '153.5.0esr', changed: true });
    expect(await read()).toBe(DOCUMENT.replace('153.4.0esr', '153.5.0esr'));
  });

  it('inserts a missing key and creates the objects and lists on its way', async () => {
    const root = await project();
    await setConfigValue(root, 'test.runAlone[0]', 'browser/a.js');
    expect((await loadConfig(root)).test.runAlone).toEqual(['browser/a.js']);
    await setConfigValue(root, 'build.jobs', '12');
    await setConfigValue(root, 'patchLint.rawColorAllowlist[2]', 'c.css');
    const text = await read();
    expect(text).toContain('"rawColorAllowlist": ["a.css", "b.css", "c.css"]');
    expect(text).toContain('"build": {\n    "jobs": 12\n  }');
    expect((await loadConfig(root)).build?.jobs).toBe(12);
  });

  it('sets a dictionary key that holds dots through the bracket form', async () => {
    const root = await project();
    await setConfigValue(
      root,
      'typecheck.projectOverrides["engine/browser/jsconfig.json"]',
      'x.d.ts'
    );
    expect((await loadConfig(root)).typecheck?.projectOverrides).toEqual({
      'engine/browser/jsconfig.json': 'x.d.ts',
    });
  });

  it('leaves the file untouched when it already holds the value', async () => {
    const root = await project();
    const edit = await setConfigValue(root, 'patchLint.fileSizeMetric', 'code');
    expect(edit.changed).toBe(false);
    expect(await read()).toBe(DOCUMENT);
  });

  it('validates the whole document, refusing a value a cross-field rule rejects', async () => {
    const root = await project();
    const error = await failure(setConfigValue(root, 'patchLint.checkJsStrict', 'true'));
    expect(error.code).toBe('config-invalid-value');
    expect(error.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(error.message).toBe('"patchLint" sets checkJsStrict, which needs checkJs: true');
    const source = { root: 'src', metadataRoot: 'meta', pristineCommit: 'a'.repeat(40) };
    expect((await failure(setConfigValue(root, 'source', JSON.stringify(source)))).message).toBe(
      'The document has a "source" block, which applies only when "mode" is "source"'
    );
    expect(await read()).toBe(DOCUMENT);
  });

  it('refuses to change the mode, naming the command that does it in each direction', async () => {
    const root = await project();
    const toSource = await failure(setConfigValue(root, 'mode', 'source'));
    expect(toSource.code).toBe('config-mode-switch');
    expect(toSource.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(toSource.message).toContain('"mode" cannot be set to "source" with "config set"');
    expect(toSource.hint).toContain('fireforge setup --mode source');
    expect((await failure(setConfigValue(root, '["mode"]', 'source'))).code).toBe(
      'config-mode-switch'
    );
    expect(await read()).toBe(DOCUMENT);
    expect(await setConfigValue(root, 'mode', 'patches')).toMatchObject({ changed: true });

    const source = { root: 'src', metadataRoot: 'upstream', pristineCommit: 'a'.repeat(40) };
    const sourceRoot = await project(
      JSON.stringify({ ...(JSON.parse(DOCUMENT) as object), mode: 'source', source })
    );
    const back = await failure(setConfigValue(sourceRoot, 'mode', 'patches'));
    expect(back.code).toBe('config-mode-switch');
    expect(back.hint).toMatch(/fireforge export.*set "mode" to "patches" and remove "source"/);
    expect(await setConfigValue(sourceRoot, 'mode', 'source')).toMatchObject({ changed: false });
  });

  it('refuses an index past the end of a list', async () => {
    const error = await failure(
      setConfigValue(await project(), 'patchLint.rawColorAllowlist[5]', 'x')
    );
    expect(error.code).toBe('config-unknown-key');
    expect(await read()).toBe(DOCUMENT);
  });

  it('loses no edit when several run at once', async () => {
    const root = await project();
    await Promise.all([
      setConfigValue(root, 'build.jobs', '6'),
      setConfigValue(root, 'license', 'MPL-2.0'),
      setConfigValue(root, 'markerComment', 'MINE'),
    ]);
    const config = await loadConfig(root);
    expect([config.build?.jobs, config.license, config.markerComment]).toEqual([
      6,
      'MPL-2.0',
      'MINE',
    ]);
  });

  it('merges per-control JSON sidecars from gate.controlsDir with inline controls and refuses duplicate IDs', async () => {
    const base = JSON.parse(DOCUMENT) as Record<string, unknown>;
    base['gate'] = {
      controlsDir: 'controls',
      controls: [{ id: 'inline', diff: 'controls/inline.diff', test: 'a.js', assertions: ['a'] }],
    };
    const root = await project(JSON.stringify(base, null, 2));
    await mkdir(join(root, 'controls'), { recursive: true });
    await writeFile(
      join(root, 'controls', 'from-stem.json'),
      JSON.stringify({ diff: 'controls/from-stem.diff', test: 'b.js', assertions: ['b'] })
    );
    await writeFile(
      join(root, 'controls', 'explicit.json'),
      JSON.stringify({
        id: 'named',
        diff: 'controls/named.diff',
        test: 'c.js',
        assertions: ['c'],
      })
    );
    await writeFile(join(root, 'controls', 'from-stem.diff'), 'ignored non-json\n');

    const loaded = await loadConfig(root);
    expect(loaded.gate?.controls?.map((c) => c.id)).toEqual(['inline', 'named', 'from-stem']);

    await writeFile(
      join(root, 'controls', 'dup.json'),
      JSON.stringify({
        id: 'inline',
        diff: 'controls/dup.diff',
        test: 'd.js',
        assertions: ['d'],
      })
    );
    const err = await failure(loadConfig(root));
    expect(err.code).toBe('config-invalid');
    expect(err.message).toContain('inline');
  });

  it('treats a missing gate.controlsDir as empty and refuses a non-directory path or invalid sidecar file', async () => {
    const base = JSON.parse(DOCUMENT) as Record<string, unknown>;
    base['gate'] = { controlsDir: 'controls' };
    const root = await project(JSON.stringify(base, null, 2));
    // Missing directory is allowed (git does not track empty folders).
    const empty = await loadConfig(root);
    expect(empty.gate?.controls).toBeUndefined();

    // Non-directory path at controlsDir is refused.
    await writeFile(join(root, 'controls'), 'not a directory');
    const notDir = await failure(loadConfig(root));
    expect(notDir.code).toBe('config-invalid');
    expect(notDir.message).toContain('controlsDir');

    // Invalid sidecar JSON schema points to the sidecar file.
    await writeFile(
      join(root, 'fireforge.json'),
      JSON.stringify({ ...base, gate: { controlsDir: 'sidecars' } }, null, 2)
    );
    await mkdir(join(root, 'sidecars'), { recursive: true });
    await writeFile(
      join(root, 'sidecars', 'bad.json'),
      JSON.stringify({ diff: 'sidecars/bad.diff', test: 'a.js', assertions: [] })
    );
    const bad = await failure(loadConfig(root));
    expect(bad.code).toBe('config-invalid');
    expect(bad.message).toContain('bad.json');
  });

  it('names every wrong sidecar at once, a shared problem in one line, beside what is wrong in fireforge.json', async () => {
    const base = JSON.parse(DOCUMENT) as Record<string, unknown>;
    base['gate'] = { controlsDir: 'controls', gone: true };
    const root = await project(JSON.stringify(base, null, 2));
    await mkdir(join(root, 'controls'), { recursive: true });
    const sidecar = async (name: string, extra: object): Promise<void> => {
      const control = { diff: `controls/${name}.diff`, test: 'a.js', assertions: ['a'], ...extra };
      await writeFile(join(root, 'controls', `${name}.json`), JSON.stringify(control));
    };
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) await sidecar(name, { slow: true });
    await sidecar('h', { assertions: 'a' });
    await sidecar('sound', {});

    const refused = await failure(loadConfig(root));
    expect(refused.code).toBe('config-invalid');
    expect(refused.message.split('\n')).toEqual([
      `8 control file(s) in ${join(root, 'controls')} are refused:`,
      '  a.json, b.json, c.json, d.json, e.json and 2 more: "slow" is not a known key.',
      '  h.json: "assertions" must be an array of a non-empty string (got "a")',
      '  fireforge.json: "gate.gone" is not a known key.',
    ]);
    expect(refused.hint).toContain('docs/configuration.md');
  });

  it('still counts the control of a refused sidecar as declared, and the sound ones beside it', async () => {
    const root = await project();
    await mkdir(join(root, 'controls'), { recursive: true });
    const sidecar = (name: string, extra: object): Promise<void> =>
      writeFile(
        join(root, 'controls', `${name}.json`),
        JSON.stringify({ diff: 'a.diff', test: 'a.js', assertions: ['a'], ...extra })
      );
    await sidecar('refused', { slow: true });
    await sidecar('sound', {});
    await sidecar('Bad name', {});
    const naming = async (...evidence: string[]): Promise<string[]> => {
      const base = JSON.parse(DOCUMENT) as Record<string, unknown>;
      base['gate'] = {
        controlsDir: 'controls',
        acceptance: [{ id: 'looks', reason: 'A person looks', evidence }],
      };
      await writeFile(join(root, 'fireforge.json'), JSON.stringify(base));
      return (await failure(loadConfig(root))).message.split('\n').slice(1);
    };
    const ownFaults = await naming('control:refused', 'control:sound');
    expect(ownFaults).toHaveLength(2);
    expect(ownFaults[0]).toMatch(/^ {2}Bad name\.json: "id" /);
    expect(ownFaults[1]).toBe('  refused.json: "slow" is not a known key.');
    expect(await naming('control:refused', 'control:lost')).toEqual([
      ...ownFaults,
      '  fireforge.json: "gate" has acceptance "looks" naming control:lost, which the gate does not declare',
    ]);
  });
});
