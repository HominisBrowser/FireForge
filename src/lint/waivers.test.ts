// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import type { ChangeSet, LintIgnoreEntry } from '../project/changes.js';
import { textChangeSet } from '../testing/changes.js';
import type { Finding } from './rule.js';
import { applyWaivers } from './waivers.js';

const changes = (lintIgnore: LintIgnoreEntry[], other: LintIgnoreEntry[] = []): ChangeSet =>
  textChangeSet(
    [
      { path: 'browser/a.js', group: 'g', after: 'a\n' },
      { path: 'browser/shared.js', group: 'g', after: 'x\n' },
      { path: 'browser/shared.js', group: 'h', before: 'x\n', after: 'y\n' },
    ],
    [
      { id: 'g', meta: {}, lintIgnore },
      { id: 'h', meta: {}, lintIgnore: other },
    ]
  );

const finding = (overrides: Partial<Finding> = {}): Finding => ({
  rule: 'file-too-large',
  severity: 'warning',
  message: 'Too large.',
  path: 'browser/a.js',
  group: 'g',
  ...overrides,
});

describe('applyWaivers', () => {
  it('drops every finding of a bare waiver and reports it within', () => {
    const outcome = applyWaivers(changes(['file-too-large']), [finding({ measurement: 900 })]);
    expect(outcome.kept).toEqual([]);
    expect(outcome.suppressed).toHaveLength(1);
    expect(outcome.waivers).toEqual([
      expect.objectContaining({ group: 'g', rule: 'file-too-large', max: null, state: 'within' }),
    ]);
  });

  it('holds a ceiling: within at or below max, surfaced and annotated above it, closed without a measurement', () => {
    const ceiling = { rule: 'file-too-large', max: 500, reason: 'generated table' };
    const within = applyWaivers(changes([ceiling]), [finding({ measurement: 500 })]);
    expect(within.kept).toEqual([]);
    expect(within.waivers[0]).toMatchObject({ measurement: 500, state: 'within' });

    const grown = applyWaivers(changes([ceiling]), [finding({ measurement: 501 })]);
    expect(grown.kept).toHaveLength(1);
    expect(grown.kept[0]?.message).toBe(
      "Too large. This exceeds the waiver's ceiling for file-too-large (max 500: generated table)."
    );
    expect(grown.waivers[0]).toMatchObject({ state: 'exceeded' });

    const unmeasured = applyWaivers(changes([ceiling]), [finding()]);
    expect(unmeasured.kept).toHaveLength(1);
    expect(unmeasured.waivers[0]).toMatchObject({ measurement: null, state: 'exceeded' });
  });

  it('surfaces a notice past its ceiling unannotated, and marks a ceiling with nothing to waive removable', () => {
    const ceiling = { rule: 'file-too-large', max: 10, reason: 'r' };
    const notice = applyWaivers(changes([ceiling]), [
      finding({ severity: 'notice', measurement: 20 }),
    ]);
    expect(notice.kept.map((kept) => [kept.rule, kept.message])).toEqual([
      ['file-too-large', 'Too large.'],
      [
        'lint-ignore-removable',
        "The waiver's ceiling for file-too-large (max 10) is no longer needed: it judges no warning or error of the rule on g. Remove it.",
      ],
    ]);
    expect(notice.waivers[0]).toMatchObject({ state: 'removable' });
    // A bare waiver that waives nothing is removable too, but adds no notice.
    const bare = applyWaivers(changes(['relative-import']), []);
    expect(bare.waivers[0]).toMatchObject({ state: 'removable' });
    expect(bare.kept).toEqual([]);
  });

  it('matches a ceiling by share, preferring the one naming the finding share', () => {
    const entries: LintIgnoreEntry[] = [
      { rule: 'large-patch-lines', max: 100, reason: 'any' },
      { rule: 'large-patch-lines', max: 10, reason: 'tests', share: 'test' },
    ];
    const outcome = applyWaivers(changes(entries), [
      finding({ rule: 'large-patch-lines', path: undefined, measurement: 50, share: 'test' }),
      finding({ rule: 'large-patch-lines', path: undefined, measurement: 50, share: 'product' }),
    ]);
    expect(outcome.kept.map((kept) => kept.share)).toEqual(['test']);
    expect(outcome.suppressed.map((kept) => kept.share)).toEqual(['product']);
  });

  it('waives only the findings in the files a waiver names, at any size', () => {
    const vendored = { rule: 'raw-color-value', reason: 'vendored', files: ['vendor-*.js'] };
    const set = textChangeSet(
      [
        { path: 'toolkit/widgets/w/vendor-xterm.js', group: 'w', after: 'x\n' },
        { path: 'toolkit/widgets/w/w.css', group: 'w', after: 'y\n' },
      ],
      [{ id: 'w', meta: {}, lintIgnore: [vendored] }]
    );
    const outcome = applyWaivers(set, [
      finding({ rule: 'raw-color-value', path: 'toolkit/widgets/w/vendor-xterm.js', group: 'w' }),
      finding({ rule: 'raw-color-value', path: 'toolkit/widgets/w/w.css', group: 'w' }),
      // A finding that names no file is the group's, which the waiver does not cover.
      finding({ rule: 'raw-color-value', path: undefined, group: 'w' }),
    ]);
    expect(outcome.suppressed.map((kept) => kept.path)).toEqual([
      'toolkit/widgets/w/vendor-xterm.js',
    ]);
    expect(outcome.kept.map((kept) => kept.path)).toEqual(['toolkit/widgets/w/w.css', undefined]);
    expect(outcome.waivers).toEqual([
      {
        group: 'w',
        rule: 'raw-color-value',
        max: null,
        reason: 'vendored',
        files: ['vendor-*.js'],
        measurement: null,
        state: 'within',
      },
    ]);
  });

  it('holds a ceiling to the files it names and prefers it to the ceiling of the whole group', () => {
    const entries: LintIgnoreEntry[] = [
      { rule: 'file-too-large', max: 100, reason: 'whole group' },
      { rule: 'file-too-large', max: 900, reason: 'bundle', files: ['browser/a.js'] },
    ];
    const outcome = applyWaivers(changes(entries), [
      finding({ measurement: 900 }),
      finding({ path: 'browser/shared.js', measurement: 900 }),
      finding({ path: 'browser/shared.js', measurement: 100 }),
    ]);
    expect(outcome.suppressed.map((kept) => [kept.path, kept.measurement])).toEqual([
      ['browser/a.js', 900],
      ['browser/shared.js', 100],
    ]);
    expect(outcome.kept.map((kept) => kept.message)).toEqual([
      "Too large. This exceeds the waiver's ceiling for file-too-large (max 100: whole group).",
    ]);
    const grown = applyWaivers(changes(entries), [finding({ measurement: 901 })]);
    expect(grown.kept[0]?.message).toContain('(max 900: bundle)');
  });

  it.each<[string, LintIgnoreEntry]>([
    ['a file', { rule: 'file-too-large', max: 900, reason: 'bundle', files: ['browser/a.js'] }],
    ['a share', { rule: 'file-too-large', max: 900, reason: 'tests', share: 'test' }],
    ['the rule at any size', 'file-too-large'],
  ])('judges a ceiling only by the findings that no waiver of %s judges', (_, narrower) => {
    const broad: LintIgnoreEntry = { rule: 'file-too-large', max: 100, reason: 'whole group' };
    const outcome = applyWaivers(changes([broad, narrower]), [
      finding({ measurement: 900, share: 'test' }),
    ]);
    expect(outcome.kept.map((kept) => kept.rule)).toEqual(['lint-ignore-removable']);
    expect(outcome.waivers.map(({ measurement, state }) => [measurement, state])).toEqual([
      [null, 'removable'],
      [900, 'within'],
    ]);
  });

  it('reports a waiver whose files match no file of its group, and a file ceiling nothing reaches', () => {
    const outcome = applyWaivers(
      changes([
        { rule: 'raw-color-value', reason: 'vendored', files: ['vendor/**', '*.mjs'] },
        { rule: 'file-too-large', max: 10, reason: 'r', files: ['a.js'] },
        // A waiver at any size that names existing files stays silent, as one of a whole group does.
        { rule: 'relative-import', reason: 'r', files: ['a.js'] },
      ]),
      [finding({ rule: 'raw-color-value' })]
    );
    expect(outcome.kept.map((kept) => [kept.rule, kept.severity, kept.message])).toEqual([
      ['raw-color-value', 'warning', 'Too large.'],
      [
        'lint-ignore-removable',
        'notice',
        'The waiver for raw-color-value names files ("vendor/**", "*.mjs") that match no file of g. Correct the globs or remove it.',
      ],
      [
        'lint-ignore-removable',
        'notice',
        `The waiver's ceiling for file-too-large (max 10, files "a.js") is no longer needed: it judges no warning or error of the rule on those files of g. Remove it.`,
      ],
    ]);
    expect(outcome.waivers.map((waiver) => waiver.state)).toEqual([
      'removable',
      'removable',
      'removable',
    ]);
  });

  it('judges a finding against every group with a step on its path', () => {
    const outcome = applyWaivers(changes([], ['relative-import']), [
      finding({ rule: 'relative-import', path: 'browser/shared.js', group: 'g' }),
      finding({ rule: 'relative-import', path: 'browser/a.js', group: 'g' }),
    ]);
    expect(outcome.suppressed.map((kept) => kept.path)).toEqual(['browser/shared.js']);
    expect(outcome.kept.map((kept) => kept.path)).toEqual(['browser/a.js']);
  });
});
