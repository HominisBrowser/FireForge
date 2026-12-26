// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate` through the CLI over the stand-in mach, for the lanes that stand on
 * an earlier pass: a lane with `paths` that passed at an ancestor is not run
 * again by the gate of a fix or of a merge commit while nothing it is owed by
 * changed since, and a lane whose output a person looks at stands only with
 * that output brought into the gate of the commit. Which runs write no pass,
 * and what a pass never stands for: a sibling commit, `--all-lanes`, a passes
 * blob a later FireForge wrote.
 */
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { redStore } from '../check/gatePasses.js';
import { ExitCode } from '../kernel/errors.js';
import { cliJson as json, type CliResult } from '../testing/cli.js';
import { makeEngineProject, makeSourceProject, seedPristine } from '../testing/engine.js';
import { type MachScript, readMachLog } from '../testing/firefox.js';
import { entry, refAt, tests, useGateHost, verdict } from '../testing/gate.js';
import { commitAll, git, initRepo } from '../testing/git.js';
import { harnessScript, TEST_ENGINE_FILES, TEST_PATHS } from '../testing/harness.js';
import { paintPng } from '../testing/png.js';
import { writeTree } from '../testing/temp.js';

const { dir, host, cli } = useGateHost();

const { browserA: A, browserB: B } = TEST_PATHS;
const VERIFIED = 'refs/fireforge/verified';
const PASSES = 'refs/fireforge/passes';

type Project = { root: string; engine: string };

const harness = (): MachScript => ({
  byArg: { [A]: harnessScript([A]), [B]: harnessScript([B]) },
});

/**
 * The validator of lane `a`: red while `tools/a/state.txt` says so, and while
 * `.fireforge/flake` is there, as a lane that is red now and then. When
 * `.fireforge/move-verified` names a commit it first moves the verified ref
 * there, as another gate that verified that commit while this one ran would.
 */
const JUDGE = [
  'import { execFileSync } from "node:child_process";',
  'import { existsSync, readFileSync, rmSync } from "node:fs";',
  'const move = ".fireforge/move-verified";',
  'if (existsSync(move)) {',
  `  execFileSync("git", ["update-ref", "${VERIFIED}", readFileSync(move, "utf8").trim()]);`,
  '  rmSync(move);',
  '}',
  'if (existsSync(".fireforge/flake")) process.exit(1);',
  'process.exit(readFileSync("tools/a/state.txt", "utf8").trim() === "red" ? 1 : 0);',
  '',
].join('\n');

const LANES = [
  {
    id: 'a',
    files: [A],
    paths: ['tools/a/**'],
    validate: { command: ['node', 'tools/a/judge.mjs'] },
  },
  { id: 'b', files: [B], paths: ['tools/b/**'] },
  { id: 'c', files: [B] },
];

/** A committed patch-mode project whose lane `a` is red while `tools/a/state.txt` says `red`. */
async function project(
  gate: Record<string, unknown> = { lanes: LANES },
  files: Readonly<Record<string, string | Uint8Array>> = {}
): Promise<Project> {
  await seedPristine(host(), {
    ...TEST_ENGINE_FILES,
    '.mach-state/script-mochitest.json': JSON.stringify(harness()),
  });
  const made = await makeEngineProject(dir(), {
    config: { test: { mochitestPorts: 'auto' }, gate },
    files: {
      '.gitignore': 'engine/\n.fireforge/\n',
      'tools/a/judge.mjs': JUDGE,
      'tools/a/state.txt': 'green\n',
      'tools/b/note.txt': 'one\n',
      ...files,
    },
  });
  expect((await cli(made, 'download')).exitCode).toBe(ExitCode.SUCCESS);
  await initRepo(made.root);
  return { root: made.root, engine: join(made.root, 'engine') };
}

/** Commits a change to `files` and gives the commit. */
async function commit(
  at: Project,
  files: Readonly<Record<string, string | Uint8Array>>
): Promise<string> {
  await writeTree(at.root, files);
  return commitAll(at.root, Object.keys(files).join(', '));
}

/** The tests a command ran, by the calls the stand-in logged while it did. */
async function ranBy(at: Project, run: () => Promise<CliResult>): Promise<[CliResult, string[]]> {
  const before = (await tests(at.engine)).length;
  const result = await run();
  return [result, (await tests(at.engine)).slice(before)];
}

type Entry = Record<string, unknown> & { id: string; status: string };
type Lane = { id: string; state: string; why: string; commit?: string };
const lanes = async (at: Project): Promise<Lane[]> =>
  json(await cli(at, 'gate', 'status', '--json'))['lanes'] as Lane[];

/** Gates a commit on which lane `a` is red and every other lane runs and passes. */
async function redOnA(
  at: Project,
  extra: Readonly<Record<string, string | Uint8Array>> = {}
): Promise<string> {
  const red = await commit(at, {
    'tools/a/state.txt': 'red\n',
    'tools/b/note.txt': `${String(Math.random())}\n`,
    ...extra,
  });
  const gated = await cli(at, 'gate', '--json');
  expect(gated.exitCode).toBe(ExitCode.BUILD_ERROR);
  const lanesOf = (json(gated)['entries'] as Entry[]).filter((e) => e.id.startsWith('lane:'));
  expect(lanesOf.find((e) => e.id === 'lane:a')).toMatchObject({ status: 'fail' });
  for (const other of lanesOf.filter((e) => e.id !== 'lane:a')) {
    expect(other).toMatchObject({ status: 'pass' });
    expect(other['stood']).toBeUndefined();
  }
  return red;
}

/** A content of `tools/a/state.txt` that passes and differs from every earlier one. */
let fixes = 0;
const greenAgain = (): string => `green ${String((fixes += 1))}\n`;

type Passes = { version: number; passes: Record<string, Record<string, unknown>[]> };

const readPasses = async (at: Project): Promise<Passes> =>
  JSON.parse(await git(at.root, ['cat-file', 'blob', PASSES])) as Passes;

/** Points the passes ref at a blob holding `passes`. */
async function writePasses(at: Project, passes: Passes): Promise<void> {
  const file = join(dir(), `passes-${String(Date.now())}.json`);
  await writeFile(file, JSON.stringify(passes));
  const blob = (await git(at.root, ['hash-object', '-w', file])).trim();
  await git(at.root, ['update-ref', PASSES, blob]);
}

describe('fireforge gate and the passes of a lane at an ancestor', () => {
  it('runs only the red lane on the fix, runs a lane the fix touches, and runs every lane after a change that owes all', async () => {
    const at = await project();
    const [gated, firstRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(gated)).toMatchObject({ outcome: 'verified' });
    expect(firstRan).toEqual([A, B, B]);
    const first = { commit: await refAt(at, VERIFIED) };

    const red = await redOnA(at);
    // What the red gate passed is kept for every worktree (including lane:c for exact-tree carry).
    const kept = await readPasses(at);
    expect(Object.keys(kept.passes)).toEqual(['lane:a', 'lane:b', 'lane:c']);
    expect(kept.passes['lane:a']?.map((pass) => pass['commit'])).toEqual([first.commit]);
    expect(kept.passes['lane:b']?.map((pass) => pass['commit'])).toEqual([red, first.commit]);

    // (a) The fix touches only what lane a is owed by.
    const fix = await commit(at, { 'tools/a/state.txt': greenAgain() });
    expect(await lanes(at)).toMatchObject([
      { id: 'lane:a', state: 'owed', why: 'tools/a/state.txt changed since the verified commit' },
      { id: 'lane:b', state: 'stood', commit: red },
      // (f) An entry without paths is always owed.
      { id: 'lane:c', state: 'owed', why: 'it declares no paths' },
    ]);
    const human = await cli(at, 'gate', 'status');
    expect(human.stdout).toContain(
      'A gate of HEAD runs 2 of 3 lane(s): lane:a, lane:c; 1 stands on an earlier pass'
    );
    expect(human.stdout).toMatch(/^stood +lane:b: no path changed since its pass/m);

    const [fixed, fixedRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(fixed.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(fixed)).toMatchObject({ outcome: 'verified', basis: 'run', notRun: [] });
    expect(fixedRan).toEqual([A, B]);
    expect(entry(fixed, 'lane:b')).toMatchObject({
      status: 'pass',
      stood: { commit: red, why: expect.stringContaining('tools/b/**') as string },
    });
    expect(entry(fixed, 'lane:a')?.['stood']).toBeUndefined();
    expect(await refAt(at, VERIFIED)).toBe(fix);
    const recorded = JSON.parse(
      await readFile(join(at.root, '.fireforge', 'gate', fix, 'result.json'), 'utf8')
    ) as { entries: Entry[] };
    expect(recorded.entries.find((e) => e.id === 'lane:b')).toMatchObject({
      stood: { commit: red },
    });

    // The same in words: the line of the lane, the summary and the verdict line.
    const red2 = await redOnA(at);
    await commit(at, { 'tools/a/state.txt': greenAgain() });
    const text = await cli(at, 'gate');
    expect(text.stdout).toMatch(
      new RegExp(`^lane:b +pass .*\\[stood on its pass at ${red2.slice(0, 12)} `, 'm')
    );
    expect(text.stdout).toContain(
      `1 entry stood on an earlier pass, not run again: lane:b (at ${red2.slice(0, 12)}).`
    );
    expect(verdict(text)).toContain(` stood=lane:b@${red2.slice(0, 12)}`);

    // (b) The fix also touches what lane b is owed by: b runs.
    await redOnA(at);
    await commit(at, { 'tools/a/state.txt': greenAgain(), 'tools/b/note.txt': 'fixed too\n' });
    const [touched, touchedRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(touched)).toMatchObject({ outcome: 'verified' });
    expect(touchedRan).toEqual([A, B, B]);
    expect(entry(touched, 'lane:b')?.['stood']).toBeUndefined();

    // (c) The fix changes fireforge.json outside gate.controls, which owes every lane.
    await redOnA(at);
    const path = join(at.root, 'fireforge.json');
    const config = JSON.parse(await readFile(path, 'utf8')) as { gate: Record<string, unknown> };
    config.gate['documents'] = ['docs/**'];
    await commit(at, {
      'fireforge.json': JSON.stringify(config),
      'tools/a/state.txt': greenAgain(),
    });
    expect((await lanes(at)).find((lane) => lane.id === 'lane:b')).toMatchObject({
      state: 'owed',
      why: 'fireforge.json changed outside gate.controls since the verified commit',
    });
    const [wide, wideRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(wide)).toMatchObject({ outcome: 'verified' });
    expect(wideRan).toEqual([A, B, B]);

    // --fresh runs every entry a pass would stand for.
    await redOnA(at);
    await commit(at, { 'tools/a/state.txt': greenAgain() });
    const [fresh, freshRan] = await ranBy(at, () => cli(at, 'gate', '--fresh', '--json'));
    expect(json(fresh)).toMatchObject({ outcome: 'verified' });
    expect(freshRan).toEqual([A, B, B]);
  }, 300_000);

  it('runs on a merge commit only what the merged changes owe, standing on the passes of a gate the moved ref ended', async () => {
    const at = await project();
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    await git(at.root, ['checkout', '--quiet', '-b', 'feature']);
    const red = await redOnA(at);

    // Another branch lands a change that owes neither lane.
    await git(at.root, ['checkout', '--quiet', 'main']);
    const landed = await commit(at, { 'tools/other.mjs': 'export {};\n' });
    await git(at.root, ['checkout', '--quiet', 'feature']);

    // The gate of the fix passes lane a while that landing moves the verified ref: it ends early.
    const fix = await commit(at, { 'tools/a/state.txt': greenAgain() });
    await writeFile(join(at.root, '.fireforge', 'move-verified'), `${landed}\n`);
    const [moved, movedRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(moved.exitCode).toBe(ExitCode.GIT_ERROR);
    expect(moved.stderr).toContain('gate-ref-moved');
    // One lane at a time in the one engine of a patch-mode project: lane c comes after a's validator moved the ref.
    expect(movedRan).toEqual([A]);
    const halted = JSON.parse(
      await readFile(join(at.root, '.fireforge', 'gate', fix, 'result.json'), 'utf8')
    ) as { entries: Entry[] };
    expect(halted.entries.map(({ id, status }) => [id, status])).toEqual([
      ['check', 'pass'],
      ['build', 'pass'],
      ['lane:a', 'pass'],
      ['lane:b', 'pass'],
      ['lane:c', 'skipped'],
    ]);
    expect(halted.entries.at(-1)?.['detail']).toMatch(
      /^not started: refs\/fireforge\/verified moved to /
    );
    expect(await refAt(at, VERIFIED)).toBe(landed);
    expect((await readPasses(at)).passes['lane:a']?.[0]).toMatchObject({ commit: fix });

    // (d) The merge brings in only what owes neither lane: both stand, and only the lane without paths runs.
    await git(at.root, ['merge', '--quiet', '--no-edit', 'main']);
    const merge = await refAt(at, 'HEAD');
    expect(await lanes(at)).toMatchObject([
      { id: 'lane:a', state: 'stood', commit: fix },
      { id: 'lane:b', state: 'stood', commit: red },
      { id: 'lane:c', state: 'owed' },
    ]);
    const [merged, mergedRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(merged)).toMatchObject({ outcome: 'verified' });
    expect(mergedRan).toEqual([B]);
    expect(await refAt(at, VERIFIED)).toBe(merge);

    // A landing that touches what lane b is owed by: on the merge, b runs and a stands.
    await redOnA(at);
    await git(at.root, ['checkout', '--quiet', '-B', 'main', merge]);
    const landed2 = await commit(at, { 'tools/b/landed.txt': 'landed\n' });
    await git(at.root, ['checkout', '--quiet', 'feature']);
    const fix2 = await commit(at, { 'tools/a/state.txt': greenAgain() });
    await writeFile(join(at.root, '.fireforge', 'move-verified'), `${landed2}\n`);
    expect((await cli(at, 'gate')).exitCode).toBe(ExitCode.GIT_ERROR);
    await git(at.root, ['merge', '--quiet', '--no-edit', 'main']);
    const [second, secondRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(second)).toMatchObject({ outcome: 'verified' });
    expect(entry(second, 'lane:a')).toMatchObject({ stood: { commit: fix2 } });
    expect(entry(second, 'lane:b')?.['stood']).toBeUndefined();
    expect(secondRan).toEqual([B, B]);
  }, 300_000);

  it('reports the red of a gate the moved ref ended, naming the move beside it', async () => {
    const at = await project();
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    await git(at.root, ['checkout', '--quiet', '-b', 'feature']);
    const red = await commit(at, { 'tools/a/state.txt': 'red\n' });
    await git(at.root, ['checkout', '--quiet', 'main']);
    const landed = await commit(at, { 'tools/other.mjs': 'export {};\n' });
    await git(at.root, ['checkout', '--quiet', 'feature']);

    // Lane a is red, and its validator moves the verified ref as it judges: the red is the result.
    await writeFile(join(at.root, '.fireforge', 'move-verified'), `${landed}\n`);
    const gated = await cli(at, 'gate', '--json');
    expect(gated.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(json(gated)).toMatchObject({
      outcome: 'failed',
      commit: red,
      refMoved: {
        ref: VERIFIED,
        commit: landed,
        why: `${VERIFIED} moved to ${landed.slice(0, 12)} while this gate ran, and ${red.slice(0, 12)} does not descend from it`,
      },
    });
    expect(entry(gated, 'lane:a')).toMatchObject({ status: 'fail' });
    expect(String(entry(gated, 'lane:c')?.['detail'])).toMatch(/^not started: /);
    expect(await refAt(at, VERIFIED)).toBe(landed);
  }, 300_000);

  it('stands on no pass made by another FireForge build or under another declaration of the lane', async () => {
    const at = await project();
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    const red = await redOnA(at);
    await commit(at, { 'tools/a/state.txt': greenAgain() });
    const kept = await readPasses(at);
    const stateOfB = async (): Promise<Lane | undefined> =>
      (await lanes(at)).find((lane) => lane.id === 'lane:b');
    expect(await stateOfB()).toMatchObject({ state: 'stood', commit: red });

    const altered = (key: string, value: string): Passes => ({
      ...kept,
      passes: {
        ...kept.passes,
        'lane:b': (kept.passes['lane:b'] ?? []).map((pass) => ({ ...pass, [key]: value })),
      },
    });
    await writePasses(at, altered('declaration', 'another-lane-b'));
    expect(await stateOfB()).toMatchObject({ state: 'owed' });
    await writePasses(at, altered('pin', 'firefox 1.0 another'));
    expect(await stateOfB()).toMatchObject({ state: 'owed' });
    // A pass made on another kind of host, or one that does not say on which, stands for nothing.
    expect(kept.passes['lane:b']?.[0]).toMatchObject({
      platform: process.platform,
      arch: process.arch,
    });
    await writePasses(at, altered('platform', process.platform === 'linux' ? 'win32' : 'linux'));
    expect(await stateOfB()).toMatchObject({ state: 'owed' });
    await writePasses(at, altered('arch', process.arch === 'x64' ? 'arm64' : 'x64'));
    expect(await stateOfB()).toMatchObject({ state: 'owed' });
    await writePasses(at, {
      ...kept,
      passes: {
        ...kept.passes,
        'lane:b': (kept.passes['lane:b'] ?? []).map((pass) =>
          Object.fromEntries(
            Object.entries(pass).filter(([key]) => key !== 'platform' && key !== 'arch')
          )
        ),
      },
    });
    expect(await stateOfB()).toMatchObject({ state: 'owed' });
    await writePasses(at, kept);
    expect(await stateOfB()).toMatchObject({ state: 'stood', commit: red });

    // (e) A pass another FireForge build made runs the lane.
    await writePasses(at, altered('tool', '0.0.1 (another build)'));
    expect(await stateOfB()).toMatchObject({ state: 'owed' });
    const [other, otherRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(other)).toMatchObject({ outcome: 'verified' });
    expect(otherRan).toEqual([A, B, B]);
    expect(entry(other, 'lane:b')?.['stood']).toBeUndefined();

    // A record that cannot be read stands for nothing.
    await redOnA(at);
    await commit(at, { 'tools/a/state.txt': greenAgain() });
    expect(await stateOfB()).toMatchObject({ state: 'stood' });
    const file = join(dir(), 'broken.json');
    await writeFile(file, '{ not json');
    await git(at.root, [
      'update-ref',
      PASSES,
      (await git(at.root, ['hash-object', '-w', file])).trim(),
    ]);
    expect(await stateOfB()).toMatchObject({ state: 'owed' });
  }, 300_000);
});

type Pixel = readonly [number, number, number, number];
const GREY: Pixel = [100, 100, 100, 255];
const RED: Pixel = [255, 0, 0, 255];
const shot = (spots: Readonly<Record<string, Pixel>> = {}): Buffer =>
  paintPng(20, 10, (x, y) => spots[`${x},${y}`] ?? GREY);

/** The validator of the scenes lane: it writes the scenes by copying what the commit holds under `shots/`. */
const CAPTURE = [
  'import { cpSync, mkdirSync, readdirSync } from "node:fs";',
  'import { join } from "node:path";',
  'const out = process.argv[2];',
  'mkdirSync(out, { recursive: true });',
  'for (const name of readdirSync("shots")) cpSync(join("shots", name), join(out, name));',
  '',
].join('\n');

describe('fireforge gate and the passes of a lane whose scenes a person looks at', () => {
  it('brings the captures of the pass into the gate of the fix and compares them there, and runs the lane when they are gone', async () => {
    const SHOTS = {
      id: 'shots',
      files: [B],
      paths: ['shots/**', 'tools/capture.mjs'],
      validate: { command: ['node', 'tools/capture.mjs', '{artifacts}/captures'] },
      scenes: { dir: '{artifacts}/captures', acceptance: 'visual' },
    };
    const VISUAL = {
      id: 'visual',
      reason: 'A person looks at the scenes that changed.',
      evidence: ['lane:shots'],
      paths: ['shots/**'],
    };
    const at = await project(
      { lanes: [LANES[0], SHOTS], acceptance: [VISUAL] },
      { 'tools/capture.mjs': CAPTURE, 'shots/menu.png': shot() }
    );
    const first = await cli(at, 'gate', '--json');
    expect(json(first)).toMatchObject({ outcome: 'pending' });
    expect((await cli(at, 'gate', 'accept', 'visual', '--note', 'seen')).exitCode).toBe(0);
    const verified = json(await cli(at, 'gate', '--json'));
    expect(verified).toMatchObject({ outcome: 'verified' });
    const base = await refAt(at, VERIFIED);

    const red = await commit(at, {
      'tools/a/state.txt': 'red\n',
      'shots/menu.png': shot({ '3,3': RED }),
    });
    const gated = await cli(at, 'gate', '--json');
    expect(entry(gated, 'lane:a')).toMatchObject({ status: 'fail' });
    expect(entry(gated, 'lane:shots')).toMatchObject({ status: 'pass' });
    const kept = (await readPasses(at)).passes['lane:shots']?.[0];
    expect(kept).toMatchObject({
      commit: red,
      output: { dir: join(at.root, '.fireforge', 'gate', red, 'lane-shots') },
    });

    const fix = await commit(at, { 'tools/a/state.txt': greenAgain() });
    // The output of the pass is gone: the lane runs.
    const output = join(at.root, '.fireforge', 'gate', red, 'lane-shots');
    await rename(output, `${output}.away`);
    expect((await lanes(at)).find((lane) => lane.id === 'lane:shots')).toMatchObject({
      state: 'owed',
    });
    await rename(`${output}.away`, output);
    expect((await lanes(at)).find((lane) => lane.id === 'lane:shots')).toMatchObject({
      state: 'stood',
      commit: red,
    });

    const [fixed, fixedRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(fixedRan).toEqual([A]);
    // The captures of the pass were compared with the verified commit's for the fix, which owes the look.
    expect(json(fixed)).toMatchObject({ outcome: 'pending', pending: ['visual'] });
    expect(entry(fixed, 'lane:shots')).toMatchObject({
      status: 'pass',
      artifacts: 'lane-shots',
      stood: { commit: red },
      scenes: { baseline: base, differing: 1 },
    });
    const document = JSON.parse(
      await readFile(join(at.root, '.fireforge', 'gate', fix, 'lane-shots', 'scenes.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(document).toMatchObject({ commit: fix, baseline: base, differing: 1 });

    expect(
      (await cli(at, 'gate', 'accept', 'visual', '--note', 'seen the red spot')).exitCode
    ).toBe(0);
    const [accepted, acceptedRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(accepted)).toMatchObject({ outcome: 'verified', basis: 'recorded' });
    expect(acceptedRan).toEqual([]);
    expect(await refAt(at, VERIFIED)).toBe(fix);
    expect(accepted.stderr).toContain('scenes: stored 1 scene(s) of lane:shots');

    // A pass whose output changed after it was recorded stands for nothing: the lane runs.
    await redOnA(at, { 'shots/menu.png': shot({ '4,4': RED }) });
    const red2 = await refAt(at, 'HEAD');
    await commit(at, { 'tools/a/state.txt': greenAgain() });
    await writeFile(
      join(at.root, '.fireforge', 'gate', red2, 'lane-shots', 'captures', 'menu.png'),
      shot()
    );
    expect((await lanes(at)).find((lane) => lane.id === 'lane:shots')).toMatchObject({
      state: 'owed',
    });
    const [changed, changedRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(changedRan).toEqual([A, B]);
    expect(entry(changed, 'lane:shots')?.['stood']).toBeUndefined();
  }, 300_000);

  it('stands, in the status and in the gate alike, on the newest pass whose output is still there', async () => {
    const shots = {
      id: 'shots',
      files: [B],
      paths: ['shots/**', 'tools/capture.mjs'],
      validate: { command: ['node', 'tools/capture.mjs', '{artifacts}/captures'] },
      scenes: { dir: '{artifacts}/captures', acceptance: 'visual' },
    };
    const visual = {
      id: 'visual',
      reason: 'A person looks at the scenes that changed.',
      evidence: ['lane:shots'],
      paths: ['shots/**'],
    };
    const at = await project(
      { lanes: [LANES[0], shots], acceptance: [visual] },
      { 'tools/capture.mjs': CAPTURE, 'shots/menu.png': shot() }
    );
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'pending' });
    expect((await cli(at, 'gate', 'accept', 'visual', '--note', 'seen')).exitCode).toBe(0);
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });

    // Two red gates in which the scenes lane passed: the second, run whole, has the newer pass.
    const older = await commit(at, {
      'tools/a/state.txt': 'red\n',
      'tools/capture.mjs': `${CAPTURE}// once\n`,
    });
    expect(entry(await cli(at, 'gate', '--json'), 'lane:shots')).toMatchObject({ status: 'pass' });
    const newer = await commit(at, { 'tools/a/note.txt': 'still red\n' });
    const fresh = await cli(at, 'gate', '--fresh', '--json');
    expect(entry(fresh, 'lane:shots')).toMatchObject({ status: 'pass' });
    expect(
      (await readPasses(at)).passes['lane:shots']?.slice(0, 2).map((pass) => pass['commit'])
    ).toEqual([newer, older]);

    // The output of the newer pass is gone: both the status and the gate take the older one.
    const gone = join(at.root, '.fireforge', 'gate', newer, 'lane-shots');
    await rename(gone, `${gone}.away`);
    await commit(at, { 'tools/a/state.txt': greenAgain() });
    expect((await lanes(at)).find((lane) => lane.id === 'lane:shots')).toMatchObject({
      state: 'stood',
      commit: older,
    });
    const [fixed, fixedRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(fixedRan).toEqual([A]);
    expect(json(fixed)).toMatchObject({ outcome: 'verified' });
    expect(entry(fixed, 'lane:shots')).toMatchObject({
      status: 'pass',
      artifacts: 'lane-shots',
      stood: { commit: older },
    });
  }, 300_000);
});

/** Two test directories of the project's own, whose manifests both install one helper from a third. */
const OWN = 'browser/base/content/test';
const FA = `${OWN}/fa/browser_a.js`;
const FB = `${OWN}/fb/browser_b.js`;
const SHARED = `src/${OWN}/shared/head_shared.js`;
const JS = '/* SPDX-License-Identifier: EUPL-1.2 */\n';
const TEST_JS = `${JS}Services.scriptloader.loadSubScript("head_shared.js");\n`;
const manifestOf = (test: string): string =>
  `# SPDX-License-Identifier: EUPL-1.2\n[DEFAULT]\nsupport-files = ["../shared/head_shared.js"]\n\n["${test}"]\n`;

describe('fireforge gate and what the tests of a lane that stands on a pass take', () => {
  it('runs a lane whose pass predates a change of a file its tests install, or of its validator, outside its paths', async () => {
    await seedPristine(host(), {
      ...TEST_ENGINE_FILES,
      '.mach-state/script-mochitest.json': JSON.stringify({
        byArg: { [FA]: harnessScript([FA]), [FB]: harnessScript([FB]) },
      }),
    });
    const made = await makeSourceProject(dir(), {
      config: {
        test: { mochitestPorts: 'auto' },
        gate: {
          lanes: [
            { ...LANES[0], files: [FA] },
            {
              id: 'b',
              files: [FB],
              paths: ['tools/b/**'],
              validate: { command: ['node', 'tools/check-b.mjs'] },
            },
          ],
        },
      },
      files: {
        'tools/a/judge.mjs': JUDGE,
        'tools/a/state.txt': 'green\n',
        'tools/b/note.txt': 'one\n',
        'tools/check-b.mjs': 'process.exit(0);\n',
        [`src/${OWN}/fa/browser.toml`]: manifestOf('browser_a.js'),
        [`src/${FA}`]: TEST_JS,
        [`src/${OWN}/fb/browser.toml`]: manifestOf('browser_b.js'),
        [`src/${FB}`]: TEST_JS,
        [SHARED]: `${JS}// one\n`,
      },
    });
    const at = { root: made.root, engine: join(host().workspaces, 'w1', 'engine') };
    const ran = async (run: () => Promise<CliResult>): Promise<[CliResult, string[]]> => {
      const own = async (): Promise<string[]> =>
        (await readMachLog(at.engine).catch(() => [])).flatMap((call) =>
          (call.args[0] === 'mochitest' ? [FA, FB] : []).filter((file) => call.args.includes(file))
        );
      const before = (await own()).length;
      const result = await run();
      return [result, (await own()).slice(before)];
    };
    const stateOfB = async (): Promise<Lane | undefined> =>
      (await lanes(at)).find((lane) => lane.id === 'lane:b');
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });

    // A red gate in which lane b passed, then a fix that changes only the helper both tests install.
    const red = await commit(at, {
      'tools/a/state.txt': 'red\n',
      'tools/b/note.txt': 'two\n',
    });
    expect(entry(await cli(at, 'gate', '--json'), 'lane:b')).toMatchObject({ status: 'pass' });
    expect((await readPasses(at)).passes['lane:b']?.[0]).toMatchObject({ commit: red });
    await commit(at, { 'tools/a/state.txt': greenAgain(), [SHARED]: `${JS}// two\n` });
    expect(await stateOfB()).toMatchObject({ state: 'owed' });
    const [helper, helperRan] = await ran(() => cli(at, 'gate', '--json'));
    expect(json(helper)).toMatchObject({ outcome: 'verified' });
    expect(entry(helper, 'lane:b')?.['stood']).toBeUndefined();
    expect(helperRan).toEqual([FA, FB]);

    // Again, and a fix that changes only the script lane b's validator runs.
    const red2 = await commit(at, {
      'tools/a/state.txt': 'red\n',
      'tools/b/note.txt': 'three\n',
    });
    expect(entry(await cli(at, 'gate', '--json'), 'lane:b')).toMatchObject({ status: 'pass' });
    expect((await readPasses(at)).passes['lane:b']?.[0]).toMatchObject({ commit: red2 });
    await commit(at, {
      'tools/a/state.txt': greenAgain(),
      'tools/check-b.mjs': 'process.exit(0); // again\n',
    });
    expect(await stateOfB()).toMatchObject({ state: 'owed' });
    const [script, scriptRan] = await ran(() => cli(at, 'gate', '--json'));
    expect(json(script)).toMatchObject({ outcome: 'verified' });
    expect(entry(script, 'lane:b')?.['stood']).toBeUndefined();
    expect(scriptRan).toEqual([FA, FB]);

    // Against the verified commit too, the validator's script owes the lane its paths do not name.
    await commit(at, { 'tools/check-b.mjs': 'process.exit(0); // once more\n' });
    expect(await stateOfB()).toMatchObject({
      state: 'owed',
      why: 'tools/check-b.mjs, which its validator or its environment names, changed since the verified commit',
    });
  }, 300_000);
});

/** The validator of lane `b` in the tests below: it leaves a file in the checkout while `tools/b/dirty-on` is committed. */
const DIRTY = [
  'import { existsSync, writeFileSync } from "node:fs";',
  'if (existsSync("tools/b/dirty-on")) writeFileSync("tools/b/dirt.txt", "dirt\\n");',
  '',
].join('\n');

const passesOf = async (at: Project, id: string): Promise<string[]> =>
  ((await readPasses(at)).passes[id] ?? []).map((pass) => String(pass['commit']));

describe('fireforge gate and which runs record a pass', () => {
  it('records none for a documents-only run, a dirty --lane feedback run, or a lane whose checkout moved before it ended', async () => {
    const dirtying = { ...LANES[1], validate: { command: ['node', 'tools/b/judge.mjs'] } };
    const at = await project(
      { lanes: [LANES[0], dirtying, LANES[2]], documents: ['docs/**'] },
      { 'tools/b/judge.mjs': DIRTY }
    );
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    const before = await refAt(at, PASSES);
    expect(before).not.toBe('');

    // Only a document changed: the check alone runs, and no pass is written.
    await commit(at, { 'docs/notes.md': 'words\n' });
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({
      outcome: 'verified',
      basis: 'documents',
    });
    expect(await refAt(at, PASSES)).toBe(before);

    // A dirty feedback run of a lane passes it, and writes no pass.
    await writeFile(join(at.root, 'tools/b/note.txt'), 'uncommitted\n');
    const dirtyFeedback = await cli(at, 'gate', '--lane', 'lane:b', '--json');
    expect(dirtyFeedback.exitCode).toBe(ExitCode.SUCCESS);
    expect(entry(dirtyFeedback, 'lane:b')).toMatchObject({ status: 'pass' });
    expect(await refAt(at, PASSES)).toBe(before);
    await git(at.root, ['checkout', '--', 'tools/b/note.txt']);

    // A clean feedback run records a pass and a landing gate on the same commit reuses it via stood=.
    const cleanCommit = await commit(at, { 'tools/b/note.txt': 'clean-feedback\n' });
    const cleanFeedback = await cli(at, 'gate', '--lane', 'lane:b', '--json');
    expect(cleanFeedback.exitCode).toBe(ExitCode.SUCCESS);
    expect(entry(cleanFeedback, 'lane:b')).toMatchObject({ status: 'pass' });
    expect(await passesOf(at, 'lane:b')).toContain(cleanCommit);

    const [gated, ran] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(gated)).toMatchObject({ outcome: 'verified' });
    expect(entry(gated, 'lane:b')).toMatchObject({
      status: 'pass',
      stood: { commit: cleanCommit },
    });
    // Only lane:c (no paths) ran; lane:a was not-owed and lane:b stood on its feedback pass.
    expect(ran).toEqual([B]);

    // Lane b passes, but its validator leaves the checkout dirty before the lane ends.
    const moved = await commit(at, { 'tools/b/dirty-on': 'on\n', 'tools/b/note.txt': 'two\n' });
    const ended = await cli(at, 'gate', '--json');
    expect(ended.exitCode).toBe(ExitCode.INCONCLUSIVE);
    expect(json(ended)).toMatchObject({ code: 'gate-tree-moved' });
    expect(await passesOf(at, 'lane:b')).not.toContain(moved);
  }, 300_000);
});

describe('fireforge gate and a lane that was red since it passed', () => {
  const flake = (at: Project, red: boolean): Promise<void> => {
    const path = join(at.root, '.fireforge', 'flake');
    return red ? writeFile(path, '') : rm(path);
  };

  it('runs it on the same commit and on later ones until it passes, whatever excused it before', async () => {
    const at = await project({ lanes: LANES, documents: ['docs/**'] });
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    const passedAt = await commit(at, { 'tools/a/state.txt': greenAgain() });
    expect((await cli(at, 'gate', '--lane', 'a')).exitCode).toBe(ExitCode.SUCCESS);

    // A pass at an ancestor whose inputs did not change, and a red of a feedback run after it.
    const redAt = await commit(at, { 'tools/other.mjs': 'export {};\n' });
    expect(await lanes(at)).toContainEqual(
      expect.objectContaining({ id: 'lane:a', state: 'stood', commit: passedAt })
    );
    await flake(at, true);
    expect((await cli(at, 'gate', '--lane', 'a')).exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(await lanes(at)).toContainEqual(
      expect.objectContaining({ id: 'lane:a', state: 'owed' })
    );
    const [red, redRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(red.exitCode).toBe(ExitCode.BUILD_ERROR);
    expect(entry(red, 'lane:a')).toMatchObject({ status: 'fail' });
    expect(redRan).toContain(A);

    // A document on top settles nothing: neither the pass before the red nor the check alone answers.
    await commit(at, { 'docs/notes.md': 'words\n' });
    const [gated, ran] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(gated)).toMatchObject({ outcome: 'failed', basis: 'run' });
    expect(ran).toContain(A);
    await flake(at, false);
    const [fixed, fixedRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(fixed)).toMatchObject({ outcome: 'verified' });
    expect(fixedRan).toContain(A);
    expect(await refAt(at, VERIFIED)).not.toBe(redAt);
  }, 300_000);

  it('runs a lane the change does not owe, and one a resumed run passed, when it was red there since', async () => {
    const judged = { ...LANES[1], validate: { command: ['node', 'tools/b/judge.mjs'] } };
    const at = await project(
      { lanes: [LANES[0], judged] },
      {
        'tools/b/judge.mjs':
          'import { readFileSync } from "node:fs";\n' +
          'process.exit(readFileSync("tools/b/note.txt", "utf8").trim() === "red" ? 1 : 0);\n',
      }
    );
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    await commit(at, { 'tools/b/note.txt': 'two\n' });
    expect(await lanes(at)).toContainEqual(
      expect.objectContaining({ id: 'lane:a', state: 'not-owed' })
    );
    await flake(at, true);
    expect((await cli(at, 'gate', '--lane', 'a')).exitCode).toBe(ExitCode.BUILD_ERROR);
    const head = await refAt(at, 'HEAD');
    expect(await lanes(at)).toContainEqual({
      id: 'lane:a',
      state: 'owed',
      why: `it was red at ${head.slice(0, 12)} and has not passed since`,
    });
    await flake(at, false);
    const [gated, ran] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(gated)).toMatchObject({ outcome: 'verified' });
    expect(ran).toContain(A);

    // Lane a passes in a gate that lane b makes red, and is red itself before that run is resumed.
    await commit(at, { 'tools/a/state.txt': greenAgain(), 'tools/b/note.txt': 'red\n' });
    const failed = await cli(at, 'gate', '--json');
    expect(entry(failed, 'lane:a')).toMatchObject({ status: 'pass' });
    expect(entry(failed, 'lane:b')).toMatchObject({ status: 'fail' });
    expect(entry(await cli(at, 'gate', '--resume', '--json'), 'lane:a')).toMatchObject({
      reused: true,
    });
    await flake(at, true);
    expect((await cli(at, 'gate', '--lane', 'a')).exitCode).toBe(ExitCode.BUILD_ERROR);
    await flake(at, false);
    const resumed = await cli(at, 'gate', '--resume', '--json');
    expect(entry(resumed, 'lane:a')).toMatchObject({ status: 'pass' });
    expect(entry(resumed, 'lane:a')?.['reused']).toBeUndefined();
  }, 300_000);

  it('runs it at a commit that was verified before the red, and after that commit', async () => {
    const at = await project({ lanes: LANES.slice(0, 2), documents: ['docs/**'] });
    const verified = await refAt(at, 'HEAD');
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    await flake(at, true);
    expect((await cli(at, 'gate', '--lane', 'a')).exitCode).toBe(ExitCode.BUILD_ERROR);
    const why = `it was red at ${verified.slice(0, 12)} and has not passed since`;
    expect(await lanes(at)).toContainEqual({ id: 'lane:a', state: 'owed', why });
    expect((await cli(at, 'gate', 'status')).stdout).toContain(
      'A gate of HEAD runs 1 of 2 lane(s): lane:a.'
    );
    const [same, sameRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(same)).toMatchObject({ outcome: 'failed', basis: 'run' });
    expect(same.stderr).toContain(`Owed a run whatever changed: lane:a (${why}).`);
    expect(sameRan).toEqual([A]);
    expect(await refAt(at, VERIFIED)).toBe(verified);

    await commit(at, { 'docs/notes.md': 'words\n' });
    const [later, laterRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(later)).toMatchObject({ outcome: 'failed', basis: 'run' });
    expect(laterRan).toEqual([A]);

    // A pass in a feedback run settles it as well: the check alone decides the documents again.
    await flake(at, false);
    expect((await cli(at, 'gate', '--lane', 'a')).exitCode).toBe(ExitCode.SUCCESS);
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({
      outcome: 'verified',
      basis: 'documents',
    });
  }, 300_000);

  it('runs it after a red of another machine that is older than the verified commit', async () => {
    const at = await project({ lanes: LANES.slice(0, 2) });
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    const redAt = await commit(at, { 'tools/one.mjs': 'export {};\n' });
    const verified = await commit(at, { 'tools/two.mjs': 'export {};\n' });
    const [landed, landedRan] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(landed)).toMatchObject({ outcome: 'verified' });
    expect(landedRan).toEqual([]);
    // As an import brings it: made before the commit that landed, whose gate left the lane out.
    const red = {
      commit: redAt,
      tree: await refAt(at, 'HEAD~1^{tree}'),
      tool: 'other',
      platform: 'other',
      arch: 'other',
      at: new Date(Date.now() - 60_000).toISOString(),
    };
    expect(await redStore.merge(at.root, { 'lane:a': [red] })).toBe(true);
    const [again, ran] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(again)).toMatchObject({ outcome: 'verified', basis: 'run', commit: verified });
    expect(ran).toEqual([A]);
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ basis: 'already-verified' });
  }, 300_000);

  it('runs one that stood in the recorded pass of the commit, when it was red in between since', async () => {
    const at = await project({ lanes: LANES.slice(0, 2) });
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    await commit(at, { 'tools/a/state.txt': greenAgain() });
    expect((await cli(at, 'gate', '--lane', 'a')).exitCode).toBe(ExitCode.SUCCESS);
    const between = await commit(at, { 'tools/one.mjs': 'export {};\n' });
    await commit(at, { 'tools/two.mjs': 'export {};\n' });
    const stood = await cli(at, 'gate', '--json');
    expect(json(stood)).toMatchObject({ outcome: 'verified' });
    expect(entry(stood, 'lane:a')?.['stood']).toBeDefined();

    await git(at.root, ['checkout', '--quiet', between]);
    await flake(at, true);
    expect((await cli(at, 'gate', '--lane', 'a')).exitCode).toBe(ExitCode.BUILD_ERROR);
    await flake(at, false);
    await git(at.root, ['checkout', '--quiet', 'main']);
    const [again, ran] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(again)).toMatchObject({ outcome: 'verified', basis: 'run' });
    expect(again.stderr).toContain('does not answer this gate: lane:a was red since.');
    expect(ran).toEqual([A]);
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ basis: 'already-verified' });
  }, 300_000);

  it('runs it in the next deep run when the red deep run could not record the red of the lane', async () => {
    const at = await project({ lanes: LANES.slice(0, 2) });
    expect((await cli(at, 'gate', '--lane', 'a')).exitCode).toBe(ExitCode.SUCCESS);
    // Git can write no red while another process holds the ref.
    const lock = join(at.root, '.git/refs/fireforge/reds.lock');
    await writeFile(lock, '');
    await flake(at, true);
    const red = await cli(at, 'gate', '--deep', '--all-lanes', '--json');
    expect(json(red)).toMatchObject({ outcome: 'failed' });
    expect(json(red)).not.toHaveProperty('unrecorded');
    expect(red.stderr).toContain('The red of lane:a was not recorded');
    await rm(lock);
    await flake(at, false);
    const [deep, ran] = await ranBy(at, () => cli(at, 'gate', '--deep', '--json'));
    expect(json(deep)).toMatchObject({ outcome: 'verified', basis: 'run' });
    expect(ran).toContain(A);
  }, 300_000);

  it('is recorded as the lane ends, for a feedback run that is stopped after it', async () => {
    const at = await project(
      {
        lanes: [
          LANES[0],
          {
            id: 'b',
            files: [B],
            validate: { command: ['node', 'tools/recorded.mjs'] },
          },
        ],
      },
      {
        'tools/a/state.txt': 'red\n',
        'tools/recorded.mjs':
          'import { execFileSync } from "node:child_process";\n' +
          'execFileSync("git", ["rev-parse", "--verify", "--quiet", "refs/fireforge/reds"]);\n',
      }
    );
    const feedback = await cli(at, 'gate', '--lane', 'a', '--lane', 'b', '--json');
    expect(entry(feedback, 'lane:a')).toMatchObject({ status: 'fail' });
    expect(entry(feedback, 'lane:b')).toMatchObject({ status: 'pass' });
  }, 300_000);
});

/** Switches the checkout to the commit `.fireforge/switch-<name>` names, once. */
const SWITCH = [
  'import { execFileSync } from "node:child_process";',
  'import { existsSync, readFileSync, rmSync } from "node:fs";',
  'const to = `.fireforge/switch-${process.argv[2]}`;',
  'if (existsSync(to)) {',
  '  const commit = readFileSync(to, "utf8").trim();',
  '  rmSync(to);',
  '  execFileSync("git", ["checkout", "--quiet", commit]);',
  '}',
  '',
].join('\n');

describe('fireforge gate --lane and the passes it shares', () => {
  it('withholds the pass of a lane that ended while the checkout was at another commit', async () => {
    const switching = (id: string, file: string): Record<string, unknown> => ({
      id,
      files: [file],
      paths: [`tools/${id}/**`],
      validate: { command: ['node', 'tools/switch.mjs', id] },
    });
    const at = await project(
      { lanes: [switching('a', A), switching('b', B)] },
      { 'tools/switch.mjs': SWITCH }
    );
    const other = await refAt(at, 'HEAD');
    const head = await commit(at, { 'tools/other.mjs': 'export {};\n' });
    // Lane a's validator leaves for the other commit, lane b's comes back.
    await writeFile(join(at.root, '.fireforge', 'switch-a'), other);
    await writeFile(join(at.root, '.fireforge', 'switch-b'), head);
    const feedback = await cli(at, 'gate', '--lane', 'a', '--lane', 'b');
    expect(feedback.exitCode).toBe(ExitCode.SUCCESS);
    expect(feedback.stdout).toMatch(/^lane:a +pass /m);
    expect(feedback.stderr).toContain(
      `The checkout was not found at ${head.slice(0, 12)} when lane:a ended, so its pass was not shared.`
    );
    expect(feedback.stderr).toContain('Shared 1 passing feedback pass(es)');
    expect(Object.keys((await readPasses(at)).passes)).toEqual(['lane:b']);

    // One that never comes back shares nothing, and says where the checkout is.
    await git(at.root, ['update-ref', '-d', PASSES]);
    await git(at.root, ['checkout', '--quiet', 'main']);
    await writeFile(join(at.root, '.fireforge', 'switch-a'), other);
    const gone = await cli(at, 'gate', '--lane', 'a');
    expect(gone.exitCode).toBe(ExitCode.SUCCESS);
    expect(gone.stderr).toContain(`HEAD is at ${other.slice(0, 12)}, not ${head.slice(0, 12)}.`);
    expect(gone.stderr).toContain('No proof or pass of this feedback run was shared.');
    expect(await refAt(at, PASSES)).toBe('');
  }, 300_000);

  it('says how many passes it could not store', async () => {
    const at = await project();
    await writeTree(at.root, { '.git/refs/fireforge/passes.lock': '' });
    const feedback = await cli(at, 'gate', '--lane', 'a');
    expect(feedback.exitCode).toBe(ExitCode.SUCCESS);
    expect(feedback.stderr).toContain('1 passing feedback pass(es) could not be stored');
    expect(feedback.stderr).not.toContain('Shared ');
  }, 300_000);
});

describe('fireforge gate and what a pass stands for', () => {
  it('never stands on a pass of a sibling commit, however little lies between them', async () => {
    const at = await project();
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    const base = await refAt(at, 'HEAD');
    await git(at.root, ['checkout', '--quiet', '-b', 'x']);
    const sibling = await commit(at, { 'tools/a/state.txt': 'red\n', 'tools/b/note.txt': 'two\n' });
    expect(entry(await cli(at, 'gate', '--json'), 'lane:b')).toMatchObject({ status: 'pass' });
    expect(await passesOf(at, 'lane:b')).toContain(sibling);

    // The same change to lane b's paths on a branch beside it: nothing lane b takes differs from the sibling.
    await git(at.root, ['checkout', '--quiet', '-b', 'y', base]);
    await commit(at, { 'tools/a/state.txt': greenAgain(), 'tools/b/note.txt': 'two\n' });
    expect(
      (await git(at.root, ['diff', '--name-only', sibling, 'HEAD', '--', 'tools/b'])).trim()
    ).toBe('');
    expect((await lanes(at)).find((lane) => lane.id === 'lane:b')).toMatchObject({
      state: 'owed',
    });
    const [gated, ran] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(gated)).toMatchObject({ outcome: 'verified' });
    expect(entry(gated, 'lane:b')?.['stood']).toBeUndefined();
    expect(ran).toEqual([A, B, B]);
  }, 300_000);

  it('stands on nothing with --all-lanes', async () => {
    const at = await project();
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    await redOnA(at);
    await commit(at, { 'tools/a/state.txt': greenAgain() });
    expect((await lanes(at)).find((lane) => lane.id === 'lane:b')).toMatchObject({
      state: 'stood',
    });
    const [every, ran] = await ranBy(at, () => cli(at, 'gate', '--all-lanes', '--json'));
    expect(json(every)).toMatchObject({ outcome: 'verified' });
    expect(entry(every, 'lane:b')?.['stood']).toBeUndefined();
    expect(ran).toEqual([A, B, B]);
  }, 300_000);

  it('stands on nothing a passes blob of a later version holds, and leaves that blob as it is', async () => {
    const at = await project();
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    await redOnA(at);
    await commit(at, { 'tools/a/state.txt': greenAgain() });
    const kept = await readPasses(at);
    await writePasses(at, { ...kept, version: kept.version + 1 });
    const later = await refAt(at, PASSES);
    expect((await lanes(at)).find((lane) => lane.id === 'lane:b')).toMatchObject({
      state: 'owed',
    });
    const [gated, ran] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(gated)).toMatchObject({ outcome: 'verified' });
    expect(entry(gated, 'lane:b')?.['stood']).toBeUndefined();
    expect(ran).toEqual([A, B, B]);
    // The passes this gate made are not written over what a later FireForge wrote.
    expect(await refAt(at, PASSES)).toBe(later);
  }, 300_000);

  it('stands a stress run on its pass at an ancestor', async () => {
    const STRESS = { id: 'twice', files: [B], paths: ['tools/b/**'], repeat: 2 };
    const at = await project({ lanes: [LANES[0]], stress: [STRESS] });
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    const red = await redOnA(at);
    expect(await passesOf(at, 'stress:twice')).toContain(red);
    await commit(at, { 'tools/a/state.txt': greenAgain() });
    expect((await lanes(at)).find((lane) => lane.id === 'stress:twice')).toMatchObject({
      state: 'stood',
      commit: red,
    });
    const [fixed, ran] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(json(fixed)).toMatchObject({ outcome: 'verified' });
    expect(entry(fixed, 'stress:twice')).toMatchObject({ status: 'pass', stood: { commit: red } });
    expect(ran).toEqual([A]);
  }, 300_000);

  it('brings in the output of a lane an acceptance names, without scenes, and accepts on it', async () => {
    const REPORT_LANE = {
      id: 'report',
      files: [B],
      paths: ['report/**'],
      validate: { command: ['node', 'tools/report.mjs', '{artifacts}/report.txt'] },
    };
    const READ = {
      id: 'read',
      reason: 'A person reads the report.',
      evidence: ['lane:report'],
      paths: ['report/**'],
    };
    const REPORT = [
      'import { readFileSync, writeFileSync } from "node:fs";',
      'writeFileSync(process.argv[2], readFileSync("report/text.txt"));',
      '',
    ].join('\n');
    const at = await project(
      { lanes: [LANES[0], REPORT_LANE], acceptance: [READ] },
      { 'tools/report.mjs': REPORT, 'report/text.txt': 'first\n' }
    );
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'pending' });
    expect((await cli(at, 'gate', 'accept', 'read', '--note', 'read')).exitCode).toBe(0);
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });

    const red = await commit(at, { 'tools/a/state.txt': 'red\n', 'report/text.txt': 'second\n' });
    expect(entry(await cli(at, 'gate', '--json'), 'lane:report')).toMatchObject({
      status: 'pass',
    });
    expect((await readPasses(at)).passes['lane:report']?.[0]).toMatchObject({
      commit: red,
      output: { dir: join(at.root, '.fireforge', 'gate', red, 'lane-report') },
    });

    const fix = await commit(at, { 'tools/a/state.txt': greenAgain() });
    const [fixed, ran] = await ranBy(at, () => cli(at, 'gate', '--json'));
    expect(ran).toEqual([A]);
    expect(json(fixed)).toMatchObject({ outcome: 'pending', pending: ['read'] });
    expect(entry(fixed, 'lane:report')).toMatchObject({
      status: 'pass',
      artifacts: 'lane-report',
      stood: { commit: red },
    });
    // What the pass produced is in the gate of the fix, where the person reads it.
    expect(
      await readFile(join(at.root, '.fireforge', 'gate', fix, 'lane-report', 'report.txt'), 'utf8')
    ).toBe('second\n');
    const accepted = await cli(at, 'gate', 'accept', 'read', '--note', 'read the second');
    expect(accepted.stderr).toBe('');
    expect(accepted.exitCode).toBe(ExitCode.SUCCESS);
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    expect(await refAt(at, VERIFIED)).toBe(fix);
  }, 300_000);
});
