// SPDX-License-Identifier: EUPL-1.2
// Stamps dist/build-info.json with the source commit and dirty state so a
// tarball's identity is more than its semver: several distinct builds can
// ship under one version, including one from an entirely uncommitted tree
// that no commit can reproduce.
//
// `--loud` (used by prepack) additionally prints a prominent stderr banner
// when the tree is dirty. FIREFORGE_PACK_STRICT=1 turns that banner into a
// refusal for consumers that want the hard gate, and refuses a tree whose
// state cannot be read. Plain builds stay quiet and never fail on git
// problems, because a git-less staging directory must still build.
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const rootUrl = new URL('../', import.meta.url);
// Compiled just before, so a checkout and a package name the same content the same way.
const { checkoutIdentity } = await import(new URL('./dist/src/cli/version.js', rootUrl));
const loud = process.argv.includes('--loud');
const strict = loud && ['1', 'true'].includes(process.env.FIREFORGE_PACK_STRICT);
const { version } = JSON.parse(await readFile(new URL('./package.json', rootUrl), 'utf8'));

let commit = null;
let dirty = null;
let dirtyHash = null;
if (existsSync(new URL('./.git', rootUrl))) {
  try {
    const identity = await checkoutIdentity(fileURLToPath(rootUrl));
    commit = identity.commit;
    dirty = identity.dirtyHash !== undefined;
    dirtyHash = identity.dirtyHash ?? null;
  } catch (error) {
    if (strict) throw error;
  }
}
const shortCommit = commit === null ? null : commit.slice(0, 12);
const buildInfo = {
  schemaVersion: 1,
  version,
  commit,
  shortCommit,
  dirty,
  dirtyHash,
  buildTime: new Date().toISOString(),
};

await writeFile(
  new URL('./dist/build-info.json', rootUrl),
  `${JSON.stringify(buildInfo, null, 2)}\n`
);

if (loud && dirty === true) {
  const identity = `${version}+g${shortCommit}.dirty`;
  const banner = [
    '='.repeat(72),
    `  Packing from a DIRTY working tree: this build is ${identity}`,
    `  (dirty content hash ${dirtyHash}). No commit reproduces these bytes;`,
    '  the identity above is recorded in dist/build-info.json and reported',
    '  by `fireforge --version`.',
    strict ? '  FIREFORGE_PACK_STRICT is set: refusing to pack.' : null,
    '='.repeat(72),
  ].filter((line) => line !== null);
  process.stderr.write(`${banner.join('\n')}\n`);
  if (strict) {
    process.exit(1);
  }
}
