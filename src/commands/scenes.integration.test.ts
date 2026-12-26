// SPDX-License-Identifier: EUPL-1.2
/**
 * Scenes through the CLI over the stand-in mach: a gate lane whose validator
 * writes PNG files, compared with the set of the verified commit, deciding
 * an acceptance, stored when the gate ends verified; and `scenes diff`.
 */
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ExitCode } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { cliJson as json, type CliResult, runCli } from '../testing/cli.js';
import { makeEngineProject, seedPristine } from '../testing/engine.js';
import { head, refAt, useGateHost, verdict } from '../testing/gate.js';
import { commitAll, git, initRepo } from '../testing/git.js';
import { harnessScript, TEST_ENGINE_FILES, TEST_PATHS } from '../testing/harness.js';
import { paintPng } from '../testing/png.js';
import { writeTree } from '../testing/temp.js';

const { dir, host, cli } = useGateHost();

const { browserA: A } = TEST_PATHS;

type Pixel = readonly [number, number, number, number];
const GREY: Pixel = [100, 100, 100, 255];
const RED: Pixel = [255, 0, 0, 255];

/** A 20x10 grey picture with other colours at the places named `x,y`. */
const shot = (spots: Readonly<Record<string, Pixel>> = {}): Buffer =>
  paintPng(20, 10, (x, y) => spots[`${x},${y}`] ?? GREY);

/**
 * The validator of the lane: it writes the scenes, by copying what the commit holds under `shots/`,
 * and the files a test leaves in a directory outside the repository, over them.
 */
const capture = (): string =>
  [
    'import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";',
    'import { join } from "node:path";',
    'const out = process.argv[2];',
    'mkdirSync(out, { recursive: true });',
    'for (const name of readdirSync("shots")) cpSync(join("shots", name), join(out, name));',
    `const tweak = ${JSON.stringify(join(dir(), 'tweak'))};`,
    'if (existsSync(tweak)) for (const name of readdirSync(tweak)) cpSync(join(tweak, name), join(out, name));',
    // A validator that wrote its captures and then judged them red.
    `if (existsSync(${JSON.stringify(join(dir(), 'red'))})) process.exit(1);`,
    '',
  ].join('\n');

const LANE = {
  id: 'captures',
  files: [A],
  validate: { command: ['node', 'tools/capture.mjs', '{artifacts}/captures'] },
  scenes: {
    dir: '{artifacts}/captures',
    acceptance: 'visual',
    masks: [{ scene: 'clock', rect: [18, 0, 2, 1] }],
    volatile: ['about-*'],
  },
};

/** The lane with a declared variant: `about-1` is a look of `about`. */
const LOOKS = { ...LANE, scenes: { ...LANE.scenes, variants: ['1'] } };

const VISUAL = {
  id: 'visual',
  reason: 'A person looks at the scenes that changed.',
  evidence: ['lane:captures'],
  paths: ['shots/**'],
};

/** A committed patch-mode project whose lane writes the scenes under `shots/`. */
async function project(
  shots: Readonly<Record<string, Uint8Array | string>>,
  gate: Record<string, unknown> = {}
): Promise<{ root: string }> {
  await seedPristine(host(), {
    ...TEST_ENGINE_FILES,
    '.mach-state/script-mochitest.json': JSON.stringify({ byArg: { [A]: harnessScript([A]) } }),
  });
  const made = await makeEngineProject(dir(), {
    config: {
      test: { mochitestPorts: 'auto' },
      gate: { lanes: [LANE], acceptance: [VISUAL], ...gate },
    },
    files: {
      '.gitignore': 'engine/\n.fireforge/\n',
      'tools/capture.mjs': capture(),
      ...Object.fromEntries(Object.entries(shots).map(([name, bytes]) => [`shots/${name}`, bytes])),
    },
  });
  expect((await cli(made, 'download')).exitCode).toBe(ExitCode.SUCCESS);
  await initRepo(made.root);
  return { root: made.root };
}

/** Commits new contents of `shots/` (and other files), and returns the commit. */
async function commit(
  at: { root: string },
  files: Readonly<Record<string, Uint8Array | string>>,
  removed: readonly string[] = []
): Promise<string> {
  await writeTree(at.root, files);
  for (const path of removed) await rm(join(at.root, path));
  return commitAll(at.root, 'next');
}

/** Gates the commit and records the acceptance when it is owed; the commit ends verified. */
async function verify(at: { root: string }): Promise<void> {
  const first = await cli(at, 'gate', '--json');
  if (json(first)['outcome'] === 'pending') {
    expect((await cli(at, 'gate', 'accept', 'visual', '--note', 'seen')).exitCode).toBe(0);
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
  } else {
    expect(json(first)).toMatchObject({ outcome: 'verified' });
  }
  expect(await refAt(at)).toBe(await head(at));
}

/** The directories of the commits the host stores a set for (a pruned commit leaves an empty one), and the scenes of one. */
async function stored(): Promise<string[]> {
  const [repository] = await readdir(host().scenes).catch(() => []);
  if (repository === undefined) return [];
  const root = join(host().scenes, repository);
  const commits = await Promise.all(
    (await readdir(root)).map(async (name) =>
      (await readdir(join(root, name))).length > 0 ? name : ''
    )
  );
  return commits.filter((name) => name !== '').sort();
}

async function storedScenes(commitId: string): Promise<string[]> {
  const [repository = ''] = await readdir(host().scenes);
  return (await readdir(join(host().scenes, repository, commitId, 'captures'))).sort();
}

const BASE = {
  'home.png': shot(),
  'menu.png': shot(),
  'clock.png': shot(),
  'about-1.png': shot(),
};

describe('scenes in the gate', () => {
  it('stores the first verified set, then lets a changed scene owe the acceptance', async () => {
    const at = await project(BASE);
    const first = await head(at);

    // Nothing is stored yet: the comparison says so, and the acceptance is owed as its paths say.
    const early = await cli(at, 'gate');
    expect(early.exitCode).toBe(ExitCode.SUCCESS);
    expect(early.stderr).toMatch(
      /scenes: 4 scene\(s\) and no baseline to compare them with; gallery .*scenes\.html; this run's set becomes the baseline once its commit is verified/
    );
    expect(early.stdout).toMatch(/^lane:captures +pass .*1 test file\(s\), no scene baseline$/m);
    expect(verdict(early)).toBe(
      `FIREFORGE-VERDICT: PASS result=pending commit=${first} accept=visual`
    );
    expect(await stored()).toEqual([]);
    const blank = json(await cli(at, 'gate', 'accept', 'visual', '--note', 'first look', '--json'));
    expect(blank).toMatchObject({
      acceptance: {
        scenes: [
          { lane: 'captures', baseline: null, changed: [], resized: [], added: [], removed: [] },
        ],
      },
    });
    const verified = await cli(at, 'gate');
    expect(verdict(verified)).toBe(`FIREFORGE-VERDICT: PASS result=verified commit=${first}`);
    expect(verified.stderr).toContain('scenes: stored 4 scene(s) of lane:captures');
    expect(await stored()).toEqual([first]);
    expect(await storedScenes(first)).toEqual([
      'about-1.png',
      'clock.png',
      'home.png',
      'menu.png',
      'set.json',
    ]);

    // One scene changed; the clock differs inside its mask and the volatile scene differs as a whole.
    const second = await commit(at, {
      'shots/menu.png': shot({ '3,3': RED, '4,3': RED }),
      'shots/clock.png': shot({ '18,0': RED, '19,0': RED }),
      'shots/about-1.png': shot({ '0,0': RED }),
    });
    const pending = await cli(at, 'gate', '--json');
    const run = join(at.root, '.fireforge', 'gate', second);
    const page = join(run, 'lane-captures', 'scenes.html');
    expect(pending.stderr).toContain(
      `scenes: 4 compared with ${first.slice(0, 12)}: 1 changed, 0 resized, 0 added, 0 removed, 0 renamed, 0 small, 1 volatile; page ${page}`
    );
    expect(json(pending)).toMatchObject({
      outcome: 'pending',
      pending: ['visual'],
      entries: [
        { id: 'check' },
        { id: 'build' },
        {
          id: 'lane:captures',
          status: 'pass',
          detail: '1 test file(s), scenes-changed=1',
          scenes: {
            baseline: first,
            differing: 1,
            counts: { before: 4, after: 4, same: 2, changed: 1, volatile: 1 },
            page: 'lane-captures/scenes.html',
          },
        },
      ],
    });
    expect(await refAt(at)).toBe(first);

    const document = JSON.parse(
      await readFile(join(run, 'lane-captures', 'scenes.json'), 'utf8')
    ) as unknown;
    expect(document).toMatchObject({
      schemaVersion: 1,
      lane: 'captures',
      commit: second,
      baseline: first,
      after: join(run, 'lane-captures', 'captures'),
      tolerance: { channel: 24, ratio: 0.0005 },
      differing: 1,
      changed: [{ name: 'menu', ratio: 0.01, pixels: 2, box: [3, 3, 2, 1], size: [20, 10] }],
      resized: [],
      added: [],
      removed: [],
      volatile: [{ name: 'about-1', kind: 'changed' }],
      page,
    });
    const html = await readFile(page, 'utf8');
    expect(html).toContain('<h3>menu</h3>');
    expect(html).toContain('src="captures/menu.png"');
    const [repository = ''] = await readdir(host().scenes);
    expect(html).toContain(
      `src="${pathToFileURL(join(host().scenes, repository, first, 'captures', 'menu.png')).href}"`
    );
    expect(html).not.toContain('<h3>clock</h3>');
    expect(html.indexOf('<h3>about-1</h3>')).toBeGreaterThan(html.indexOf('<details'));

    // The recorded pass stands; the summary, the verdict line and the status name the scenes.
    const again = await cli(at, 'gate');
    expect(again.stdout).toContain(
      `Scenes of lane:captures: 1 of 4 differ from ${first.slice(0, 12)}: ${page}`
    );
    expect(verdict(again)).toBe(
      `FIREFORGE-VERDICT: PASS result=pending commit=${second} accept=visual scenes-changed=1`
    );
    const status = await cli(at, 'gate', 'status');
    expect(status.stdout).toContain(
      `pending   visual  1 scene(s) of lane:captures differ from ${first.slice(0, 12)}, page ${page}`
    );
    expect(json(await cli(at, 'gate', 'status', '--json'))).toMatchObject({
      pending: ['visual'],
      scenes: [{ lane: 'captures', acceptance: 'visual', baseline: first, differing: 1, page }],
    });

    // The acceptance records what was accepted, and the next gate verifies and stores the set.
    const accepted = await cli(at, 'gate', 'accept', 'visual', '--note', 'the menu', '--json');
    expect(json(accepted)).toMatchObject({
      id: 'visual',
      commit: second,
      pending: [],
      acceptance: {
        note: 'the menu',
        scenes: [
          {
            lane: 'captures',
            baseline: first,
            changed: ['menu'],
            resized: [],
            added: [],
            removed: [],
          },
        ],
      },
    });
    expect(json(await cli(at, 'gate', 'status', '--json'))).toMatchObject({
      accepted: { visual: { scenes: [{ lane: 'captures', changed: ['menu'] }] } },
    });
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({
      outcome: 'verified',
      basis: 'recorded',
    });
    expect(await stored()).toEqual([first, second].sort());
  });

  it('owes nothing for a commit whose scenes did not change, whatever its paths say', async () => {
    const at = await project(BASE);
    await verify(at);
    const first = await head(at);

    // The change matches the acceptance's paths; the pictures differ only where that never counts.
    const second = await commit(at, {
      'shots/clock.png': shot({ '18,0': RED }),
      'shots/about-1.png': shot({ '5,5': RED }),
      'shots/notes.txt': 'a path the acceptance names\n',
    });
    const quiet = await cli(at, 'gate');
    expect(quiet.stdout).toMatch(/^lane:captures +pass .*scenes-changed=0$/m);
    expect(quiet.stdout).toContain(
      `Acceptance "visual" is not owed: the scene comparison of lane:captures with ${first.slice(0, 12)} found no scene that changed.`
    );
    expect(verdict(quiet)).toBe(
      `FIREFORGE-VERDICT: PASS result=verified commit=${second} scenes-changed=0`
    );
    expect(await refAt(at)).toBe(second);

    // A picture that stands under another name is one renamed scene: it owes nothing, and the stored set takes the name.
    const moved = await commit(at, { 'shots/start.png': shot({ '7,7': RED }) });
    await verify(at);
    const renamed = await commit(at, { 'shots/landing.png': shot({ '7,7': RED }) }, [
      'shots/start.png',
    ]);
    const named = await cli(at, 'gate', '--json');
    expect(json(named)).toMatchObject({ outcome: 'verified', pending: [] });
    expect((json(named)['entries'] as Record<string, unknown>[])[2]).toMatchObject({
      detail: '1 test file(s), scenes-changed=0, scenes-renamed=1',
      scenes: { baseline: moved, differing: 0, counts: { added: 0, removed: 0, renamed: 1 } },
    });
    const pairs = JSON.parse(
      await readFile(
        join(at.root, '.fireforge', 'gate', renamed, 'lane-captures', 'scenes.json'),
        'utf8'
      )
    ) as unknown;
    expect(pairs).toMatchObject({
      added: [],
      removed: [],
      renamed: [{ from: 'start', to: 'landing' }],
    });
    expect(await storedScenes(renamed)).toContain('landing.png');
    expect(await storedScenes(renamed)).not.toContain('start.png');

    // A scene added, one removed and one resized are each a change a person is owed.
    const third = await commit(
      at,
      { 'shots/new.png': shot({ '9,9': RED }), 'shots/menu.png': paintPng(20, 12, () => GREY) },
      ['shots/home.png']
    );
    const owed = json(await cli(at, 'gate', '--json'));
    expect(owed).toMatchObject({ outcome: 'pending', pending: ['visual'] });
    expect((owed['entries'] as Record<string, unknown>[])[2]).toMatchObject({
      detail: '1 test file(s), scenes-changed=3',
      scenes: { baseline: renamed, differing: 3, counts: { added: 1, removed: 1, resized: 1 } },
    });
    const accepted = json(await cli(at, 'gate', 'accept', 'visual', '--note', 'ok', '--json'));
    expect(accepted).toMatchObject({
      acceptance: {
        scenes: [
          { baseline: renamed, changed: [], resized: ['menu'], added: ['new'], removed: ['home'] },
        ],
      },
    });
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    expect(await refAt(at)).toBe(third);
  });

  it('keeps the sets of the six commits verified last', async () => {
    const at = await project(BASE);
    const commits = [await head(at)];
    await verify(at);
    for (const shade of [1, 2, 3, 4, 5, 6]) {
      commits.push(await commit(at, { 'shots/home.png': shot({ '0,0': [shade, 0, 0, 255] }) }));
      await verify(at);
    }
    expect(await stored()).toEqual(commits.slice(1).sort());
    expect(await exists(join(at.root, '.fireforge', 'gate', commits[0] ?? ''))).toBe(true);
  }, 180_000);

  it('verifies all the same when the set cannot be stored', async () => {
    const at = await project(BASE, {
      acceptance: [],
      lanes: [{ ...LANE, scenes: { dir: LANE.scenes.dir } }],
    });
    // A file is where the store would go.
    await writeTree(host().root, { scenes: 'in the way' });
    const first = await head(at);
    const verified = await cli(at, 'gate');
    expect(verified.exitCode).toBe(ExitCode.SUCCESS);
    expect(verified.stderr).toContain(
      'scenes: the scenes of lane:captures were not stored, so later commits are compared with an older set:'
    );
    expect(verdict(verified)).toBe(`FIREFORGE-VERDICT: PASS result=verified commit=${first}`);
    expect(await refAt(at)).toBe(first);

    // And a set that cannot be read back is no baseline.
    const second = await commit(at, { 'shots/home.png': shot({ '1,1': RED }) });
    const next = await cli(at, 'gate');
    expect(next.stderr).toContain('no baseline to compare them with');
    expect(verdict(next)).toBe(`FIREFORGE-VERDICT: PASS result=verified commit=${second}`);
  });

  it.skipIf(process.platform === 'win32')(
    'owes the acceptance of a comparison that failed, refuses it, and compares the kept captures again',
    async () => {
      // The paths of the acceptance match nothing this change touches: only the failure owes it.
      const at = await project(BASE, { acceptance: [{ ...VISUAL, paths: ['docs/**'] }] });
      await verify(at);
      const first = await head(at);
      const [repository = ''] = await readdir(host().scenes);
      const unreadable = join(host().scenes, repository, first, 'captures', 'home.png');
      await chmod(unreadable, 0o000);
      try {
        const second = await commit(at, { 'shots/home.png': shot({ '1,1': RED }) });
        const failed = await cli(at, 'gate', '--json');
        expect(failed.stderr).toContain('scenes: the scenes of lane:captures were not compared:');
        // The lane is green, and the failure owes the acceptance whatever its paths say.
        expect(json(failed)).toMatchObject({
          outcome: 'pending',
          pending: ['visual'],
          entries: [
            {},
            {},
            { id: 'lane:captures', status: 'pass', detail: '1 test file(s), scenes not compared' },
          ],
        });
        const run = join(at.root, '.fireforge', 'gate', second, 'lane-captures');
        expect(JSON.parse(await readFile(join(run, 'scenes.json'), 'utf8'))).toMatchObject({
          baseline: null,
          differing: 0,
          error: expect.stringContaining('home.png') as string,
        });
        expect(await exists(join(run, 'scenes.html'))).toBe(false);
        // There is nothing to have looked at.
        const refused = await cli(at, 'gate', 'accept', 'visual', '--note', 'ok');
        expect(refused.exitCode).toBe(ExitCode.GENERAL_ERROR);
        expect(refused.stderr).toContain('error[gate-scenes-failed]');
        expect(refused.stderr).toContain('home.png');
        expect(await refAt(at)).toBe(first);
        // Once the baseline can be read, the recorded pass is compared again from its kept captures.
        await chmod(unreadable, 0o644);
        const again = await cli(at, 'gate', '--json');
        expect(again.stderr).toContain('comparing the kept captures again');
        expect(json(again)).toMatchObject({
          outcome: 'pending',
          basis: 'recorded',
          pending: ['visual'],
          entries: [
            {},
            {},
            {
              id: 'lane:captures',
              detail: '1 test file(s), scenes-changed=1',
              scenes: { baseline: first, differing: 1 },
            },
          ],
        });
        expect(JSON.parse(await readFile(join(run, 'scenes.json'), 'utf8'))).toMatchObject({
          baseline: first,
          differing: 1,
          changed: [{ name: 'home' }],
        });
        expect(await exists(join(run, 'scenes.html'))).toBe(true);
        expect((await cli(at, 'gate', 'accept', 'visual', '--note', 'ok')).exitCode).toBe(0);
        expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
      } finally {
        await chmod(unreadable, 0o644);
      }
    },
    180_000
  );

  it('binds a scene named __proto__ to the capture that was looked at', async () => {
    const at = await project(BASE);
    await verify(at);
    const second = await commit(at, { 'shots/__proto__.png': shot({ '3,3': RED }) });
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({
      outcome: 'pending',
      entries: [{}, {}, { scenes: { differing: 1, counts: { added: 1 } } }],
    });
    const accepted = json(await cli(at, 'gate', 'accept', 'visual', '--note', 'odd', '--json'));
    const [reviewed] = (
      accepted['acceptance'] as { scenes: { digests: object; added: string[] }[] }
    ).scenes;
    expect(reviewed?.added).toEqual(['__proto__']);
    expect(Object.hasOwn(reviewed?.digests ?? {}, '__proto__')).toBe(true);
    expect(json(await cli(at, 'gate', 'status', '--json'))).toMatchObject({ reopened: [] });

    // The lane runs again on the same tree and writes another picture of it: it is not the one that was looked at.
    await writeTree(join(dir(), 'tweak'), { '__proto__.png': shot({ '3,3': RED, '9,9': RED }) });
    await rm(join(at.root, '.fireforge', 'gate', second), { recursive: true, force: true });
    const again = await cli(at, 'gate', '--json');
    expect(json(again)).toMatchObject({ outcome: 'pending', pending: ['visual'] });
    expect(again.stderr).toContain(
      'lane:captures: the capture file of __proto__ is not the one that was looked at'
    );
  }, 180_000);

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'does not end verified on a comparison made again that cannot be saved, and judges what it shows',
    async () => {
      const at = await project(BASE, {
        acceptance: [VISUAL, { id: 'other', reason: 'A person reads the notes.' }],
      });
      // The first commit: both acceptances are owed and recorded, and it is verified.
      expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'pending' });
      for (const id of ['visual', 'other']) {
        expect((await cli(at, 'gate', 'accept', id, '--note', 'seen')).exitCode).toBe(0);
      }
      expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
      const main = (await git(at.root, ['branch', '--show-current'])).trim();
      const middle = await commit(at, { 'shots/menu.png': shot({ '3,3': RED }) });
      // The commit after it puts the menu back: against the first commit nothing differs.
      const last = await commit(at, { 'shots/menu.png': shot(), 'docs/notes.md': '# Notes\n' });
      const early = await cli(at, 'gate', '--json');
      expect(json(early)).toMatchObject({
        outcome: 'pending',
        pending: ['other'],
        entries: [{}, {}, { scenes: { differing: 0 } }],
      });

      // The middle commit is verified meanwhile, with the menu as it was then.
      await git(at.root, ['checkout', '--quiet', '-b', 'meanwhile', middle]);
      expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'pending' });
      for (const id of ['visual', 'other']) {
        expect((await cli(at, 'gate', 'accept', id, '--note', 'seen')).exitCode).toBe(0);
      }
      expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
      await git(at.root, ['checkout', '--quiet', main]);
      expect(await head(at)).toBe(last);
      expect((await cli(at, 'gate', 'accept', 'other', '--note', 'read')).exitCode).toBe(0);

      // The comparison with the middle commit shows the menu again, and cannot be written.
      const run = join(at.root, '.fireforge', 'gate', last, 'lane-captures');
      await chmod(run, 0o500);
      try {
        const next = await cli(at, 'gate', '--json');
        expect(next.stderr).toContain('comparing the kept captures again');
        expect(next.stderr).toContain('could not be saved');
        expect(next.stderr).toContain(
          'Acceptance "visual" is owed: the scene comparison of lane:captures could not be saved'
        );
        expect(json(next)).toMatchObject({
          outcome: 'pending',
          basis: 'recorded',
          pending: ['visual'],
          entries: [{}, {}, { scenes: { baseline: middle, differing: 1 } }],
        });
        expect(await refAt(at)).toBe(middle);
      } finally {
        await chmod(run, 0o755);
      }

      // Once it can be saved, a person looks at what it shows.
      const saved = await cli(at, 'gate', '--json');
      expect(json(saved)).toMatchObject({ outcome: 'pending', pending: ['visual'] });
      expect(saved.stderr).not.toContain('could not be saved');
      expect((await cli(at, 'gate', 'accept', 'visual', '--note', 'menu')).exitCode).toBe(0);
      expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    },
    240_000
  );

  it('compares a kept lane pass again when another commit was verified in the meantime', async () => {
    const at = await project(BASE);
    await verify(at);
    const first = await head(at);
    const main = (await git(at.root, ['branch', '--show-current'])).trim();
    const middle = await commit(at, { 'shots/menu.png': shot({ '3,3': RED }) });
    // The commit after it puts the menu back and changes the home scene: the same menu as the first.
    const last = await commit(at, {
      'shots/menu.png': shot(),
      'shots/home.png': shot({ '1,1': RED }),
    });
    const early = await cli(at, 'gate', '--json');
    expect(json(early)).toMatchObject({
      outcome: 'pending',
      entries: [{}, {}, { scenes: { baseline: first, differing: 1 } }],
    });

    // The commit before it is verified meanwhile, with other screenshots.
    await git(at.root, ['checkout', '--quiet', '-b', 'meanwhile', middle]);
    await verify(at);
    await git(at.root, ['checkout', '--quiet', main]);
    expect(await head(at)).toBe(last);

    // Nobody saw the last commit against the middle one, and nothing is accepted before they do.
    const next = await cli(at, 'gate', '--json');
    expect(next.stderr).toContain(
      `the comparison of lane:captures named ${first.slice(0, 12)}; comparing the kept captures again`
    );
    expect(json(next)).toMatchObject({
      outcome: 'pending',
      basis: 'recorded',
      pending: ['visual'],
      entries: [
        {},
        {},
        {
          detail: '1 test file(s), scenes-changed=2',
          scenes: { baseline: middle, differing: 2, counts: { changed: 2 } },
        },
      ],
    });
    const run = join(at.root, '.fireforge', 'gate', last, 'lane-captures');
    expect(JSON.parse(await readFile(join(run, 'scenes.json'), 'utf8'))).toMatchObject({
      baseline: middle,
      differing: 2,
      changed: [{ name: expect.any(String) as string }, { name: expect.any(String) as string }],
    });
    expect(json(await cli(at, 'gate', 'status', '--json'))).toMatchObject({
      scenes: [{ lane: 'captures', baseline: middle, differing: 2 }],
    });
    expect(await refAt(at)).toBe(middle);
  }, 180_000);

  it('binds an accepted scene to the capture that was looked at', async () => {
    const at = await project(BASE);
    await verify(at);
    const first = await head(at);
    const second = await commit(at, { 'shots/menu.png': shot({ '3,3': RED }) });
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'pending' });
    const accepted = json(await cli(at, 'gate', 'accept', 'visual', '--note', 'menu', '--json'));
    const digest = /^[0-9a-f]{64}$/;
    expect(json(await cli(at, 'gate', 'status', '--json'))).toMatchObject({ reopened: [] });
    expect(accepted).toMatchObject({
      acceptance: {
        scenes: [
          {
            baseline: first,
            changed: ['menu'],
            digests: { menu: expect.stringMatching(digest) as string },
          },
        ],
      },
    });

    // The lane runs again on the same tree (the record of its gate is gone) and writes another menu:
    // what was accepted is not what it shows.
    await writeTree(join(dir(), 'tweak'), { 'menu.png': shot({ '3,3': RED, '9,9': RED }) });
    await rm(join(at.root, '.fireforge', 'gate', second), { recursive: true, force: true });
    const again = await cli(at, 'gate', '--json');
    expect(json(again)).toMatchObject({ outcome: 'pending', pending: ['visual'], commit: second });
    expect(again.stderr).toContain(
      'Acceptance "visual" was recorded for this tree and is owed again: lane:captures: the capture file of menu is not the one that was looked at'
    );
    expect(await refAt(at)).toBe(first);
    // The status says that what stands under `accepted` is owed again, and why.
    const owed = await cli(at, 'gate', 'status', '--json');
    expect(json(owed)).toMatchObject({
      pending: ['visual'],
      accepted: { visual: { note: 'menu' } },
      reopened: [
        {
          id: 'visual',
          why: 'lane:captures: the capture file of menu is not the one that was looked at',
        },
      ],
    });
    expect((await cli(at, 'gate', 'status')).stdout).toContain(
      'owed again  visual: lane:captures: the capture file of menu is not the one that was looked at'
    );

    // A person who looks at what it shows now settles it.
    expect((await cli(at, 'gate', 'accept', 'visual', '--note', 'the new menu')).exitCode).toBe(0);
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({ outcome: 'verified' });
    expect(await refAt(at)).toBe(second);
  }, 180_000);

  it('compares with the nearest ancestor that has a set, and in a feedback run', async () => {
    const at = await project(BASE, { documents: ['docs/**'], lanes: [LOOKS] });
    await verify(at);
    const first = await head(at);

    // A documents-only commit is verified without a lane, so it has no set of its own.
    const documents = await commit(at, { 'docs/notes.md': '# Notes\n' });
    expect(json(await cli(at, 'gate', '--json'))).toMatchObject({
      outcome: 'verified',
      basis: 'documents',
    });
    expect(await refAt(at)).toBe(documents);
    expect(await stored()).toEqual([first]);

    // A feedback run compares the working tree, committed or not, and records nothing.
    await writeTree(at.root, { 'shots/home.png': shot({ '1,1': RED }) });
    const feedback = await cli(at, 'gate', '--lane', 'captures', '--json');
    const feedbackDir = join(at.root, '.fireforge', 'gate', 'feedback', 'lane-captures');
    expect(feedback.stderr).toContain(`scenes: 4 compared with ${first.slice(0, 12)}: 1 changed`);
    expect(json(feedback)).toMatchObject({
      outcome: 'feedback',
      entries: [
        { id: 'build' },
        { id: 'lane:captures', scenes: { baseline: first, differing: 1 } },
      ],
    });
    expect(JSON.parse(await readFile(join(feedbackDir, 'scenes.json'), 'utf8'))).toMatchObject({
      commit: null,
      tree: null,
      baseline: first,
      changed: [{ name: 'home' }],
    });
    // The lane declares variants, so the page has one row per scene; the counts are of pictures.
    const rows = await readFile(join(feedbackDir, 'scenes.html'), 'utf8');
    expect(rows).toContain('3 the same; 1 differ in 1 row(s).');
    expect(rows).toContain('<article><h3>home</h3><div class="looks"><section><h4>home</h4>');
    expect(await stored()).toEqual([first]);

    // `--against` names another baseline; one without scenes is refused before a workspace is leased.
    const unstored = await cli(at, 'gate', '--lane', 'captures', '--against', documents);
    expect(unstored.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(unstored.stderr).toContain(
      `No stored scene set for ${documents.slice(0, 12)} on lane:captures.`
    );
    const unknown = await cli(at, 'gate', '--lane', 'captures', '--against', 'nowhere');
    expect(unknown.stderr).toContain('is neither an existing directory nor a git commit');
    const own = await cli(at, 'gate', '--lane', 'captures', '--against', feedbackDir);
    expect(own.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(own.stderr).toContain('which this run overwrites');
    const shots = join(at.root, 'shots');
    const against = await cli(at, 'gate', '--lane', 'captures', '--against', 'shots');
    expect(against.stderr).toContain(`scenes: 4 compared with ${shots}: 0 changed`);

    // The stored scenes come out by commit, and the verified one here has none.
    const out = join(dir(), 'out');
    const exported = await cli(at, 'scenes', 'export', first, 'home', '--to', out, '--json');
    expect(json(exported)).toMatchObject({
      commit: first,
      lane: 'captures',
      to: out,
      exported: ['home'],
    });
    expect((await readFile(join(out, 'home.png'))).equals(shot())).toBe(true);
    const latest = await cli(at, 'scenes', 'export', 'latest', '--to', out);
    expect(latest.stdout).toContain(`Exported 4 scene(s) from captures@${first.slice(0, 12)}`);
    const verified = await cli(at, 'scenes', 'export', 'verified', '--to', out);
    expect(verified.stderr).toContain(`No stored scene set for lane "captures" at ${documents}.`);

    // The comparison of a feedback run is not the gate's: the commit has none yet.
    const second = await commitAll(at.root, 'home');
    expect(json(await cli(at, 'gate', 'status', '--json'))).toMatchObject({ scenes: [] });
    const full = json(await cli(at, 'gate', '--json'));
    expect(full).toMatchObject({ outcome: 'pending', commit: second });
    expect((full['entries'] as Record<string, unknown>[])[2]).toMatchObject({
      scenes: { baseline: first, differing: 1 },
    });
  });

  it('writes the comparison of a lane whose validator is red, in a feedback run and in a gate', async () => {
    const at = await project(BASE);
    await verify(at);
    const first = await head(at);
    const feedbackDir = join(at.root, '.fireforge', 'gate', 'feedback', 'lane-captures');

    await writeTree(at.root, { 'shots/home.png': shot({ '1,1': RED }) });
    expect((await cli(at, 'gate', '--lane', 'captures')).exitCode).toBe(ExitCode.SUCCESS);
    expect(await exists(join(feedbackDir, 'scenes.html'))).toBe(true);

    // The validator now writes the same captures and fails: the lane is red and the comparison is made.
    await writeFile(join(dir(), 'red'), '');
    const red = await cli(at, 'gate', '--lane', 'captures', '--json');
    expect(red.exitCode).not.toBe(ExitCode.SUCCESS);
    expect(red.stderr).toContain(`scenes: 4 compared with ${first.slice(0, 12)}: 1 changed`);
    expect(JSON.parse(await readFile(join(feedbackDir, 'scenes.json'), 'utf8'))).toMatchObject({
      commit: null,
      baseline: first,
      changed: [{ name: 'home' }],
    });
    expect(await readFile(join(feedbackDir, 'scenes.html'), 'utf8')).toContain('home');
    // The red lane's entry says nothing of scenes.
    expect(json(red)).toMatchObject({ entries: [{ id: 'build' }, { id: 'lane:captures' }] });
    const entry = (json(red)['entries'] as Record<string, unknown>[])[1];
    expect(entry).not.toHaveProperty('scenes');

    // A full gate of a commit does the same, and the comparison is none that judges the commit.
    const second = await commitAll(at.root, 'home');
    const full = await cli(at, 'gate', '--json');
    expect(full.exitCode).not.toBe(ExitCode.SUCCESS);
    const document = join(at.root, '.fireforge', 'gate', second, 'lane-captures', 'scenes.json');
    expect(JSON.parse(await readFile(document, 'utf8'))).toMatchObject({
      commit: null,
      baseline: first,
      changed: [{ name: 'home' }],
    });
    expect(json(await cli(at, 'gate', 'status', '--json'))).toMatchObject({ scenes: [] });
    expect(await refAt(at)).toBe(first);
  }, 180_000);

  it('shows a scene renamed and changed at once as one changed row, and says when a declared rename does not apply', async () => {
    const renaming = (renames: Record<string, string>): Record<string, unknown> => ({
      ...LANE,
      scenes: { ...LANE.scenes, renames },
    });
    const at = await project(BASE, { lanes: [renaming({ menu: 'menu-new' })] });
    await verify(at);
    const first = await head(at);

    await commit(at, { 'shots/menu-new.png': shot({ '3,3': RED, '4,3': RED }) }, [
      'shots/menu.png',
    ]);
    const feedback = await cli(at, 'gate', '--lane', 'captures', '--json');
    expect(feedback.stderr).toContain(
      `scenes: 4 compared with ${first.slice(0, 12)}: 1 changed, 0 resized, 0 added, 0 removed`
    );
    expect(json(feedback)).toMatchObject({
      entries: [
        { id: 'build' },
        { id: 'lane:captures', scenes: { baseline: first, differing: 1 } },
      ],
    });
    const feedbackDir = join(at.root, '.fireforge', 'gate', 'feedback', 'lane-captures');
    expect(JSON.parse(await readFile(join(feedbackDir, 'scenes.json'), 'utf8'))).toMatchObject({
      changed: [{ name: 'menu-new', from: 'menu' }],
      added: [],
      removed: [],
      findings: [],
    });
    expect(await readFile(join(feedbackDir, 'scenes.html'), 'utf8')).toContain(
      'renamed from menu; '
    );

    // A rename that names a scene that still exists under its old name is a finding, and changes nothing.
    await writeFile(
      join(at.root, 'fireforge.json'),
      JSON.stringify(
        {
          ...JSON.parse(await readFile(join(at.root, 'fireforge.json'), 'utf8')),
          gate: { lanes: [renaming({ home: 'menu-new' })], acceptance: [VISUAL] },
        },
        null,
        2
      )
    );
    const stale = await cli(at, 'gate', '--lane', 'captures', '--json');
    expect(stale.stderr).toContain(
      'The rename of home to menu-new does not apply: home still exists under its old name.'
    );
  }, 180_000);

  it('lets a lane that writes no scene decide nothing', async () => {
    const at = await project({ 'notes.txt': 'no picture\n' });
    const early = await cli(at, 'gate');
    expect(early.stderr).toContain('scenes: lane:captures wrote no PNG file directly into ');
    await verify(at);
    expect(await storedScenes(await head(at))).toEqual(['set.json']);
    // Nothing compared with nothing is not a look at the change: its paths still decide.
    const second = await commit(at, { 'shots/notes.txt': 'still no picture\n' });
    const next = await cli(at, 'gate');
    expect(next.stdout).toMatch(/^lane:captures +pass .*scenes-changed=0$/m);
    expect(verdict(next)).toBe(
      `FIREFORGE-VERDICT: PASS result=pending commit=${second} accept=visual scenes-changed=0`
    );
  });

  it('stores the scenes of a deep lane only with the deep pass', async () => {
    const at = await project(BASE, {
      lanes: [{ ...LANE, deep: true }],
      acceptance: [{ id: VISUAL.id, reason: VISUAL.reason }],
    });
    const first = await head(at);
    const early = await cli(at, 'gate', 'accept', 'visual', '--note', 'unseen');
    expect(early.stderr).toContain('hint: Run "fireforge gate --deep" here first');
    const pending = await cli(at, 'gate', '--deep');
    expect(verdict(pending)).toContain(`result=pending commit=${first} accept=visual`);
    // Nobody accepted what the deep lane showed: it is no baseline for the commits after this one.
    expect(pending.stderr).not.toContain('scenes: stored');
    expect(await stored()).toEqual([]);

    expect((await cli(at, 'gate', 'accept', 'visual', '--note', 'seen')).exitCode).toBe(0);
    const deep = await cli(at, 'gate', '--deep');
    expect(verdict(deep)).toBe(`FIREFORGE-VERDICT: PASS result=verified commit=${first} deep=ran`);
    expect(deep.stderr).toContain('scenes: stored 4 scene(s) of lane:captures');
    expect(await stored()).toEqual([first]);
  });

  it('refuses an acceptance whose scenes the gate has not compared for the commit', async () => {
    const at = await project(BASE, {
      acceptance: [{ id: 'visual', reason: 'A person looks at the scenes that changed.' }],
    });
    const early = await cli(at, 'gate', 'accept', 'visual', '--note', 'unseen');
    expect(early.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(early.stderr).toContain(
      'error[gate-scenes-missing]: "visual" is decided by the scene comparison of lane:captures, which the gate has not made for this commit in this checkout'
    );
    expect(early.stderr).toContain('hint: Run "fireforge gate" here first');
    // An acceptance no lane names is recorded as before, without scenes.
    const config = JSON.parse(await readFile(join(at.root, 'fireforge.json'), 'utf8')) as {
      gate: { lanes: { scenes: { acceptance?: string } }[] };
    };
    delete config.gate.lanes[0]?.scenes.acceptance;
    await writeFile(join(at.root, 'fireforge.json'), `${JSON.stringify(config, null, 2)}\n`);
    await commitAll(at.root, 'the comparison decides nothing');
    const plain = json(await cli(at, 'gate', 'accept', 'visual', '--note', 'fine', '--json'));
    expect(plain['acceptance']).not.toHaveProperty('scenes');
  });
});

describe('fireforge scenes diff', () => {
  const sets = async (): Promise<{ before: string; after: string }> => {
    const [before, after] = [join(dir(), 'sets', 'before'), join(dir(), 'sets', 'after')];
    await writeTree(before, {
      'home.png': shot(),
      'clock.png': shot(),
      'about-1.png': shot(),
      'wide.png': shot(),
      'old.png': shot(),
      'dark-tab.png': shot({ '6,6': RED }),
    });
    await writeTree(after, {
      'wide.png': paintPng(24, 10, () => GREY),
      'home.png': shot({ '2,2': RED }),
      'clock.png': shot({ '18,0': RED }),
      'about-1.png': shot({ '0,0': RED }),
      'new.png': shot({ '9,9': RED }),
      'tab-dark.png': shot({ '6,6': RED }),
    });
    return { before, after };
  };

  it('compares two directories with the default tolerance outside a project', async () => {
    const { before, after } = await sets();
    const out = join(dir(), 'pages', 'diff.html');
    const result = await runCli(['scenes', 'diff', before, after, '--out', out], {
      cwd: dir(),
      env: { FIREFORGE_HOME: host().root },
    });
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(result.stdout.split('\n')).toEqual([
      '6 scene(s) compared with 6 before: 3 changed, 1 resized, 1 added, 1 removed, 1 renamed, 0 small, 0 volatile.',
      'changed   about-1  0.500% of the pixels, within [0, 0, 1, 1]',
      'changed   clock  0.500% of the pixels, within [18, 0, 1, 1]',
      'changed   home  0.500% of the pixels, within [2, 2, 1, 1]',
      'resized   wide  20x10 to 24x10',
      'added     new',
      'removed   old',
      'renamed   dark-tab to tab-dark',
      `Page: ${out}`,
      '',
    ]);
    const html = await readFile(out, 'utf8');
    expect(html).toContain(`src="${pathToFileURL(join(after, 'home.png')).href}"`);
    expect(html).toContain(`compared with ${before}`);
    expect(html).toContain('<h3>about-1</h3>');

    // --variant names the suffixes whose pictures share the row of their scene.
    await runCli(['scenes', 'diff', before, after, '--out', out, '--variant', '1'], {
      cwd: dir(),
      env: { FIREFORGE_HOME: host().root },
    });
    const grouped = await readFile(out, 'utf8');
    expect(grouped).toContain(
      '<article><h3>about</h3><div class="looks"><section><h4>about-1</h4>'
    );
    expect(grouped).toContain('6 differ in 6 row(s).');

    const document = json(
      await runCli(['scenes', 'diff', before, after, '--json'], {
        cwd: dir(),
        env: { FIREFORGE_HOME: host().root },
      })
    );
    expect(document).toMatchObject({
      schemaVersion: 1,
      lane: null,
      commit: null,
      baseline: null,
      before,
      after,
      differing: 6,
      added: ['new'],
      removed: ['old'],
      renamed: [{ from: 'dark-tab', to: 'tab-dark' }],
      counts: { added: 1, removed: 1, renamed: 1 },
      resized: [{ name: 'wide', before: [20, 10], after: [24, 10] }],
      page: null,
    });
  });

  it('applies the masks, the volatile scenes and the variants of the first lane that declares scenes', async () => {
    const at = await project(BASE, { lanes: [LOOKS] });
    const { before, after } = await sets();
    await mkdir(join(after, 'more'));
    const result = await cli(at, 'scenes', 'diff', before, after);
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(result.stdout.split('\n')).toEqual([
      '6 scene(s) compared with 6 before: 1 changed, 1 resized, 1 added, 1 removed, 1 renamed, 0 small, 1 volatile.',
      'changed   home  0.500% of the pixels, within [2, 2, 1, 1]',
      'resized   wide  20x10 to 24x10',
      'added     new',
      'removed   old',
      'renamed   dark-tab to tab-dark',
      'volatile  about-1  changed',
      '',
    ]);
    const out = join(dir(), 'pages', 'lane.html');
    await cli(at, 'scenes', 'diff', before, after, '--out', out);
    const html = await readFile(out, 'utf8');
    expect(html).toContain('4 differ in 4 row(s).');
    expect(html).toContain('<article><h3>about</h3><div class="looks"><section><h4>about-1</h4>');
    const same = await cli(at, 'scenes', 'diff', before, before);
    expect(same.stdout).toBe(
      '6 scene(s) compared with 6 before: 0 changed, 0 resized, 0 added, 0 removed, 0 renamed, 0 small, 0 volatile.\n'
    );
  });

  it('refuses a path that is not a directory', async () => {
    const { before } = await sets();
    const result = await runCli(['scenes', 'diff', before, join(dir(), 'nowhere')], {
      cwd: dir(),
      env: { FIREFORGE_HOME: host().root },
    });
    expect(result.exitCode).toBe(ExitCode.INVALID_ARGUMENT);
    expect(result.stderr).toContain('nowhere is not a directory');
  });
});

describe('fireforge scenes export', () => {
  it('says what comes first where nothing can be exported yet', async () => {
    const gate = { lanes: [LANE], acceptance: [VISUAL] };
    const at = await makeEngineProject(dir(), { config: { gate } });
    const exported = (): Promise<CliResult> =>
      cli(at, 'scenes', 'export', 'verified', '--to', join(dir(), 'out'));
    expect((await exported()).stderr).toContain('hint: Run "git init"');
    await initRepo(at.root);
    expect((await exported()).stderr).toContain('hint: Run "fireforge gate"');
  });
});
