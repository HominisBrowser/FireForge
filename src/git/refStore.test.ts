// SPDX-License-Identifier: EUPL-1.2
import { describe, expect, it } from 'vitest';

import { type Infer, s } from '../kernel/schema.js';
import { damageObject, git, gitBytes, initRepo } from '../testing/git.js';
import { useTempDir } from '../testing/temp.js';
import { createRefStore } from './refStore.js';

const dir = useTempDir();
const REF = 'refs/fireforge/test';

const recordSchema = s.object({ at: s.string(), value: s.string() });
type Entry = Infer<typeof recordSchema>;

const store = createRefStore<Entry>({
  ref: REF,
  field: 'records',
  version: 2,
  itemSchema: recordSchema,
  maxPerKey: 2,
  maxKeys: 3,
  identity: (item) => item.value,
});

const entry = (value: string, day: number): Entry => ({
  value,
  at: `2026-01-${String(day).padStart(2, '0')}T00:00:00.000Z`,
});

/** Points the ref at a blob with exactly this content. */
async function pointAt(content: string): Promise<string> {
  const id = (await gitBytes(dir(), ['hash-object', '-w', '--stdin'], content)).toString().trim();
  await git(dir(), ['update-ref', REF, id]);
  return id;
}

const stored = async (): Promise<unknown> =>
  JSON.parse(await git(dir(), ['cat-file', 'blob', REF])) as unknown;

describe('a store of records behind a ref', () => {
  it('merges what is added with what is there, newest first and bounded', async () => {
    await initRepo(dir());
    expect(await store.merge(dir(), { one: [entry('a', 1)] })).toBe(true);
    expect(await store.merge(dir(), { one: [entry('b', 2)], two: [entry('c', 3)] })).toBe(true);
    // The same record again replaces the older one, and the oldest of three goes.
    expect(await store.merge(dir(), { one: [entry('b', 5), entry('d', 4)] })).toBe(true);
    expect(await store.merge(dir(), { three: [entry('e', 6)], four: [entry('f', 7)] })).toBe(true);
    const { entries, foreign, malformed } = await store.read(dir());
    expect({ foreign, malformed }).toEqual({ foreign: false, malformed: false });
    expect(entries).toEqual({
      one: [entry('b', 5), entry('d', 4)],
      three: [entry('e', 6)],
      four: [entry('f', 7)],
    });
  });

  it('keeps a record it cannot read through a merge, and shows it to no reader', async () => {
    await initRepo(dir());
    const later = { ...entry('later', 9), since: 'a field of a later build' };
    await pointAt(
      JSON.stringify({ version: 2, records: { one: [entry('a', 1), later], two: [later] } })
    );
    expect((await store.read(dir())).entries).toEqual({ one: [entry('a', 1)] });
    expect(await store.merge(dir(), { one: [entry('b', 2)] })).toBe(true);
    expect(await stored()).toEqual({
      version: 2,
      records: { one: [entry('b', 2), entry('a', 1), later], two: [later] },
    });
  });

  it('changes the records it is told to, and none it cannot read', async () => {
    await initRepo(dir());
    const later = { ...entry('later', 9), since: 'a field of a later build' };
    const records = { one: [entry('b', 2), entry('a', 1), later], two: [entry('c', 3)] };
    await pointAt(JSON.stringify({ version: 2, records }));
    const newest = ([first]: readonly Entry[]): Promise<Entry[]> =>
      Promise.resolve(first === undefined ? [] : [first]);
    expect(await store.revise(dir(), 'one', newest)).toBe(true);
    expect(await store.revise(dir(), 'two', () => Promise.resolve([]))).toBe(true);
    expect(await stored()).toEqual({ version: 2, records: { one: [entry('b', 2), later] } });
  });

  it('fails when git cannot read the object, and leaves the ref where it is', async () => {
    await initRepo(dir());
    await store.merge(dir(), { one: [entry('a', 1)], two: [entry('b', 2)] });
    const id = (await git(dir(), ['rev-parse', REF])).trim();
    const repair = await damageObject(dir(), REF);
    await expect(store.read(dir())).rejects.toMatchObject({ code: 'git-object-unreadable' });
    await expect(store.merge(dir(), { one: [entry('c', 3)] })).rejects.toMatchObject({
      code: 'git-object-unreadable',
    });
    expect((await git(dir(), ['rev-parse', REF])).trim()).toBe(id);
    // Nothing was lost: once the blob reads again, a merge adds to what it held.
    await repair();
    expect(await store.merge(dir(), { one: [entry('c', 3)] })).toBe(true);
    expect((await store.read(dir())).entries).toEqual({
      one: [entry('c', 3), entry('a', 1)],
      two: [entry('b', 2)],
    });
  });

  it('replaces a blob that is no document of its own', async () => {
    await initRepo(dir());
    for (const content of ['not json', '[]', '{"version":1,"records":{}}', '{"version":2}']) {
      await pointAt(content);
      expect(await store.read(dir())).toMatchObject({
        entries: {},
        foreign: false,
        malformed: true,
      });
      expect(await store.merge(dir(), { one: [entry('a', 1)] })).toBe(true);
      expect(await stored()).toEqual({ version: 2, records: { one: [entry('a', 1)] } });
    }
  });

  it('leaves the document of a newer format alone', async () => {
    await initRepo(dir());
    const id = await pointAt('{"version":3,"records":{"one":[]}}');
    expect(await store.read(dir())).toMatchObject({ entries: {}, foreign: true });
    expect(await store.merge(dir(), { one: [entry('a', 1)] })).toBe(false);
    expect((await git(dir(), ['rev-parse', REF])).trim()).toBe(id);
  });
});
