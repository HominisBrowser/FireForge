// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { applyFileDiff } from './apply.js';
import { parseLoosePatch } from './loose.js';

const BEFORE = Buffer.from('one\ntwo\nthree\n');

/** What the first section of a diff leaves of {@link BEFORE}. */
const applied = (diff: string): string | undefined => {
  const [file] = parseLoosePatch(diff).files;
  return file === undefined ? undefined : applyFileDiff(file, BEFORE)?.toString('utf8');
};

const HUNK = ['@@ -1,3 +1,3 @@', ' one', '-two', '+TWO', ' three', ''];

describe('parseLoosePatch', () => {
  it("reads git's own form as parsePatch does", () => {
    const patch = parseLoosePatch(
      ['diff --git a/dir/f.txt b/dir/f.txt', '--- a/dir/f.txt', '+++ b/dir/f.txt', ...HUNK].join(
        '\n'
      )
    );
    expect(patch.files).toHaveLength(1);
    expect(patch.files[0]).toMatchObject({
      oldPath: 'dir/f.txt',
      newPath: 'dir/f.txt',
      path: 'dir/f.txt',
      status: 'modified',
    });
    expect(patch.named).toEqual(['a/dir/f.txt', 'b/dir/f.txt']);
  });

  it('reads the swapped prefixes git diff -R writes, and applies the section as written', () => {
    const diff = [
      'diff --git b/dir/f.txt a/dir/f.txt',
      '--- b/dir/f.txt',
      '+++ a/dir/f.txt',
      ...HUNK,
    ];
    expect(parseLoosePatch(diff.join('\n')).files[0]).toMatchObject({
      oldPath: 'dir/f.txt',
      newPath: 'dir/f.txt',
    });
    expect(applied(diff.join('\n'))).toBe('one\nTWO\nthree\n');
  });

  it('reads a plain unified diff with no diff --git line, with or without a timestamp', () => {
    expect(applied(['--- a/dir/f.txt', '+++ b/dir/f.txt', ...HUNK].join('\n'))).toBe(
      'one\nTWO\nthree\n'
    );
    const stamped = parseLoosePatch(
      ['--- dir/f.txt\t2026-01-01 10:00:00', '+++ dir/f.txt\t2026-01-01 10:00:01', ...HUNK].join(
        '\n'
      )
    );
    expect(stamped.files[0]).toMatchObject({ oldPath: 'dir/f.txt', status: 'modified' });
    expect(stamped.named).toEqual(['dir/f.txt']);
  });

  it('keeps a path without a git prefix whole, also when it starts like one', () => {
    const diff = ['--- src/browser/f.txt', '+++ src/browser/f.txt', ...HUNK].join('\n');
    expect(parseLoosePatch(diff).files[0]?.oldPath).toBe('src/browser/f.txt');
    const components = ['--- components/x/f.css', '+++ components/x/f.css', ...HUNK].join('\n');
    expect(parseLoosePatch(components).files[0]?.oldPath).toBe('components/x/f.css');
  });

  it('reads both sections of one file, and each file of several', () => {
    const patch = parseLoosePatch(
      [
        '--- a/f.txt',
        '+++ b/f.txt',
        '@@ -1 +1 @@',
        '-one',
        '+ONE',
        '--- a/f.txt',
        '+++ b/f.txt',
        '@@ -3 +3 @@',
        '-three',
        '+THREE',
        '--- a/g.txt',
        '+++ b/g.txt',
        '@@ -1 +1 @@',
        '-x',
        '+y',
        '',
      ].join('\n')
    );
    expect(patch.files.map((file) => file.path)).toEqual(['f.txt', 'f.txt', 'g.txt']);
    const [first, second] = patch.files;
    const once = first === undefined ? undefined : applyFileDiff(first, BEFORE);
    const twice = second === undefined ? undefined : applyFileDiff(second, once);
    expect(twice?.toString('utf8')).toBe('ONE\ntwo\nTHREE\n');
  });

  it('does not take a removed line that reads like a file header for one', () => {
    const patch = parseLoosePatch(
      [
        '--- a/f.txt',
        '+++ b/f.txt',
        '@@ -1,2 +1,2 @@',
        '--- dashes',
        '+++ pluses',
        ' kept',
        '',
      ].join('\n')
    );
    expect(patch.files).toHaveLength(1);
    expect(patch.files[0]?.hunks[0]?.lines).toEqual(['--- dashes', '+++ pluses', ' kept']);
  });

  it('reads an added and a deleted file from /dev/null sides', () => {
    const added = parseLoosePatch(
      ['--- /dev/null', '+++ b/new.txt', '@@ -0,0 +1 @@', '+hello', ''].join('\n')
    );
    expect(added.files[0]).toMatchObject({ status: 'added', path: 'new.txt' });
    expect(
      added.files[0] === undefined ? undefined : applyFileDiff(added.files[0], undefined)
    ).toEqual(Buffer.from('hello\n'));
    const deleted = parseLoosePatch(
      ['--- a/old.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye', ''].join('\n')
    );
    expect(deleted.files[0]).toMatchObject({ status: 'deleted', path: 'old.txt' });
  });

  it('keeps what git said about a section: a rename, a binary change', () => {
    const renamed = parseLoosePatch(
      [
        'diff --git a/old.txt b/new.txt',
        'similarity index 100%',
        'rename from old.txt',
        'rename to new.txt',
        '',
      ].join('\n')
    );
    expect(renamed.files[0]).toMatchObject({ status: 'renamed', oldPath: 'old.txt' });
    const binary = parseLoosePatch(
      [
        'diff --git a/x.png b/x.png',
        'index 1111111..2222222 100644',
        'Binary files a/x.png and b/x.png differ',
        '',
      ].join('\n')
    );
    expect(binary.files[0]?.binary).toBe('stub');
  });

  it('reads CRLF patch files and bytes that are not UTF-8', () => {
    const crlf = ['--- a/f.txt', '+++ b/f.txt', ...HUNK].join('\r\n');
    expect(applied(crlf)).toBe('one\nTWO\nthree\n');
    expect(applied(crlf.slice(0, -2))).toBe('one\nTWO\nthree\n');
    const latin = Buffer.concat([
      Buffer.from('--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-caf'),
      Buffer.from([0xe9]),
      Buffer.from('\n+tea\n'),
    ]);
    const [file] = parseLoosePatch(latin).files;
    const before = Buffer.concat([Buffer.from('caf'), Buffer.from([0xe9]), Buffer.from('\n')]);
    expect(file === undefined ? undefined : applyFileDiff(file, before)).toEqual(
      Buffer.from('tea\n')
    );
  });

  it('keeps both readings of a section whose two sides carry the same prefix', () => {
    const same = parseLoosePatch(['--- a/file.js', '+++ a/file.js', ...HUNK].join('\n'));
    expect(same.files[0]).toMatchObject({ path: 'file.js', unstripped: 'a/file.js' });
    const reversedRelative = parseLoosePatch(
      ['diff --git a/dir/f.txt a/dir/f.txt', '--- a/dir/f.txt', '+++ a/dir/f.txt', ...HUNK].join(
        '\n'
      )
    );
    expect(reversedRelative.files[0]).toMatchObject({
      path: 'dir/f.txt',
      unstripped: 'a/dir/f.txt',
    });
    // git's own prefixes, swapped or not, read one way only.
    for (const [old, next] of [
      ['a/', 'b/'],
      ['b/', 'a/'],
    ]) {
      const [file] = parseLoosePatch(
        [`--- ${old ?? ''}f.txt`, `+++ ${next ?? ''}f.txt`, ...HUNK].join('\n')
      ).files;
      expect(file?.path).toBe('f.txt');
      expect(file).not.toHaveProperty('unstripped');
    }
  });

  it('finds no file in text that is no diff, and says which paths it read', () => {
    expect(parseLoosePatch('diff a\n')).toEqual({ files: [], named: [] });
    expect(parseLoosePatch('')).toEqual({ files: [], named: [] });
    const commentary = parseLoosePatch(
      ['From: someone', 'Subject: a change', '', '--- a/f.txt', '+++ b/f.txt', ...HUNK].join('\n')
    );
    expect(commentary.files).toHaveLength(1);
  });
});
