// SPDX-License-Identifier: EUPL-1.2
/** `token` through the CLI against a project whose engine is a real git checkout. */
import { join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import { runCli } from '../testing/cli.js';
import { initRepo } from '../testing/git.js';
import { readTree, useTempDir, writeTree } from '../testing/temp.js';
import { TOKENS_CSS } from '../testing/tokens.js';

const dir = useTempDir();
const TOKEN_FILE = 'browser/themes/shared/acme-tokens.css';

const CONFIG = {
  name: 'Acme',
  vendor: 'Example Vendor',
  appId: 'org.example.acme',
  binaryName: 'acme',
  firefox: {
    version: '153.7.0esr',
    product: 'firefox-esr',
    sha256: '7f8715ee7de2cf36a156216a9b1c7f26d1653010e65793bb2fce66e12edb6ea0',
    candidate: 'build1',
  },
};

beforeEach(async () => {
  await writeTree(dir(), { 'fireforge.json': `${JSON.stringify(CONFIG)}\n` });
  await initRepo(join(dir(), 'engine'), { 'browser/base/content/browser.js': '// upstream\n' });
  await writeTree(join(dir(), 'engine'), { [TOKEN_FILE]: TOKENS_CSS });
});

describe('fireforge token lint and coverage', () => {
  it('fails lint on a themed-only token and reports every finding under --json', async () => {
    const clean = await runCli(['token', 'lint'], { cwd: dir() });
    expect(clean.exitCode).toBe(0);
    await writeTree(join(dir(), 'engine'), {
      [TOKEN_FILE]: `${TOKENS_CSS}:root[data-x] {\n  --acme-orphan: 1;\n}\n`,
      'toolkit/a.css': 'a { color: var(--acme-missing); background: #fff; }\n',
    });
    const result = await runCli(['token', 'lint', '--json'], { cwd: dir() });
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout) as { findings: { token: string }[] };
    expect(report.findings.map((f) => f.token).sort()).toEqual(['--acme-missing', '--acme-orphan']);
  });

  it('measures coverage of changed stylesheets and fails below --min', async () => {
    await writeTree(join(dir(), 'engine'), {
      'toolkit/a.css': 'a { color: var(--acme-ink); background: #fff; }\n',
    });
    const result = await runCli(['token', 'coverage'], { cwd: dir() });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      'toolkit/a.css  tokens 1 | allowlisted 0 | unknown 0 | raw colors 1'
    );
    expect(result.stdout).toContain('Token coverage 50%');
    const strict = await runCli(['token', 'coverage', '--min', '80'], { cwd: dir() });
    expect(strict.exitCode).toBe(1);
    expect(strict.stderr).toContain('below 80%');
  });

  it('leaves the engine untouched', async () => {
    const before = await readTree(join(dir(), 'engine'));
    await runCli(['token', 'lint'], { cwd: dir() });
    await runCli(['token', 'coverage'], { cwd: dir() });
    expect(await readTree(join(dir(), 'engine'))).toEqual(before);
  });
});
