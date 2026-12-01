import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import {
  entryForData,
  groupResults,
  matches,
  tokenize,
  MAX_TOKEN_LENGTH,
  type IndexEntry,
} from './search.ts';
import { INDEX_FORMAT, LOOKUP_LIMIT, READ_DIRECTLY, openSearchIndex } from './search-index.ts';

const T = Date.UTC(2026, 11, 1, 12);

function entry(id: string, deviceId: string, url: string, title: string, lastVisit: number) {
  const e = entryForData(id, {
    deviceId,
    url,
    title,
    visits: [{ time: lastVisit, transition: 'link' }],
  });
  if (e === undefined) throw new Error('expected an entry');
  return e;
}

describe('tokenize (HIS-11)', () => {
  it('lowercases, splits on anything but letters and digits, keeps each word once', () => {
    expect(tokenize('Über-Café: café 2026, ÜBER!')).toEqual(['über', 'café', '2026']);
    expect(tokenize('تزامن والمزامنة')).toEqual(['تزامن', 'والمزامنة']);
    expect(tokenize('x'.repeat(50))[0]).toHaveLength(MAX_TOKEN_LENGTH);
    expect(tokenize('  ')).toEqual([]);
  });
});

describe('entryForData (HIS-12)', () => {
  it('indexes title, host without www, path and query, and the latest visit', () => {
    const e = entryForData('r1', {
      deviceId: 'dev_A',
      url: 'https://www.Example.org/docs/Getting%20Started?lang=en',
      title: 'Welcome',
      visits: [
        { time: T - 5, transition: 'link', private: true },
        { time: T, transition: 'typed' },
      ],
    });
    expect(e).toMatchObject({ lastVisit: T, visits: 2, private: true });
    expect(e?.tokens).toEqual([
      'welcome',
      'example',
      'org',
      'docs',
      'getting',
      'started',
      'lang',
      'en',
    ]);
  });

  it('gives no entry for a removed page (no visits left)', () => {
    expect(
      entryForData('r', { deviceId: 'd', url: 'https://a.example/', title: '', visits: [] }),
    ).toBe(undefined);
  });
});

describe('matches and groupResults', () => {
  const a = entry('a', 'dev_A', 'https://news.example/today', 'Daily news', T - 10);
  const b = entry('b', 'dev_B', 'https://news.example/today', 'Daily News (B)', T);
  const c = entry('c', 'dev_A', 'https://shop.example/', 'Shop', T - 20);

  it('needs every query word as the start of some word, and the filters', () => {
    expect(matches(a, ['dai', 'new'], {})).toBe(true);
    expect(matches(a, ['aily'], {})).toBe(false);
    expect(matches(a, [], { browsers: ['dev_B'] })).toBe(false);
    expect(matches(a, [], { since: T - 9 })).toBe(false);
  });

  it('groups by page, newest first, with the newest browser’s title', () => {
    expect(groupResults([c, a, b], 10)).toEqual([
      {
        url: 'https://news.example/today',
        title: 'Daily News (B)',
        lastVisit: T,
        browsers: [
          { deviceId: 'dev_B', lastVisit: T },
          { deviceId: 'dev_A', lastVisit: T - 10 },
        ],
        ids: ['b', 'a'],
        private: false,
      },
      {
        url: 'https://shop.example/',
        title: 'Shop',
        lastVisit: T - 20,
        browsers: [{ deviceId: 'dev_A', lastVisit: T - 20 }],
        ids: ['c'],
        private: false,
      },
    ]);
    expect(groupResults([c, a, b], 1)).toHaveLength(1);
  });
});

describe('SearchIndex (HIS-12)', () => {
  const open = () => openSearchIndex({ indexedDB: new IDBFactory(), IDBKeyRange });

  it('looks up rare words, intersects common ones, and walks by recency when that is too many', async () => {
    const index = await open();
    const common: IndexEntry[] = Array.from({ length: LOOKUP_LIMIT + 10 }, (_, i) =>
      entry(`p${String(i)}`, 'dev_A', `https://site.example/p${String(i)}`, 'Page', T + i),
    );
    const rare = entry('rare', 'dev_B', 'https://rare.example/', 'Zebra', T - 1);
    await index.rebuild('acct', [...common, rare]);
    expect((await index.search('zeb', {}, 5)).map((r) => r.url)).toEqual(['https://rare.example/']);
    // "page" and "site" each match every common entry: no lookup narrows them, so the walk
    // finds the newest. With "p2", the intersection is small and found by lookup.
    expect((await index.search('p2 site', {}, 50)).every((r) => r.url.includes('/p2'))).toBe(true);
    // "site" is in more than LOOKUP_LIMIT entries: the newest still come first.
    expect((await index.search('site', {}, 3)).map((r) => r.url)).toEqual([
      `https://site.example/p${String(LOOKUP_LIMIT + 9)}`,
      `https://site.example/p${String(LOOKUP_LIMIT + 8)}`,
      `https://site.example/p${String(LOOKUP_LIMIT + 7)}`,
    ]);
    // An empty query lists the newest pages, with the filters.
    expect((await index.search('', { browsers: ['dev_B'] }, 5)).map((r) => r.url)).toEqual([
      'https://rare.example/',
    ]);
    index.close();
  }, 60_000);

  it('walks keys for many candidates, newest first, and stops at the since filter', async () => {
    const index = await open();
    // READ_DIRECTLY + 50 entries share the rare word "zeta"; every third is dev_B's.
    const n = READ_DIRECTLY + 50;
    await index.rebuild(
      'acct',
      Array.from({ length: n }, (_, i) =>
        entry(
          `z${String(i)}`,
          i % 3 === 0 ? 'dev_B' : 'dev_A',
          `https://z.example/${String(i)}`,
          'Zeta',
          T + i,
        ),
      ),
    );
    const newest = await index.search('zeta', {}, 2);
    expect(newest.map((r) => r.url)).toEqual([
      `https://z.example/${String(n - 1)}`,
      `https://z.example/${String(n - 2)}`,
    ]);
    const recentB = await index.search('zeta', { browsers: ['dev_B'], since: T + n - 10 }, 50);
    expect(recentB.every((r) => r.lastVisit >= T + n - 10)).toBe(true);
    expect(recentB.map((r) => r.browsers[0]?.deviceId)).toEqual(recentB.map(() => 'dev_B'));
    expect(recentB.length).toBeGreaterThan(0);
    index.close();
  });

  it('completes a page with every chosen browser, even those the walk did not reach', async () => {
    const index = await open();
    await index.rebuild('acct', [
      entry('new', 'dev_A', 'https://a.example/', 'A', T),
      entry('old', 'dev_B', 'https://a.example/', 'A', T - 1000),
      entry('mid', 'dev_A', 'https://b.example/', 'B', T - 10),
    ]);
    const [first] = await index.search('', {}, 1);
    expect(first?.browsers.map((x) => x.deviceId)).toEqual(['dev_A', 'dev_B']);
    index.close();
  });

  it('updates and removes entries, and knows whose index it is', async () => {
    const index = await open();
    expect(await index.isCurrent('acct')).toBe(false);
    await index.rebuild('acct', [entry('x', 'dev_A', 'https://x.example/', 'X', T)]);
    expect(await index.isCurrent('acct')).toBe(true);
    expect(await index.isCurrent('other')).toBe(false);
    expect(INDEX_FORMAT).toBe(1);
    await index.update([entry('y', 'dev_A', 'https://y.example/', 'Y', T + 1)], ['x']);
    expect((await index.search('', {}, 5)).map((r) => r.url)).toEqual(['https://y.example/']);
    index.close();
  });
});

describe('rebuilding in batches (HIS-12)', () => {
  const open = () => openSearchIndex({ indexedDB: new IDBFactory(), IDBKeyRange });

  it('is current only once finished, and remembers where it got to', async () => {
    const index = await open();
    expect(await index.buildState('acct')).toEqual({ status: 'missing' });
    await index.startBuild('acct');
    expect(await index.buildState('acct')).toEqual({ status: 'building', lastId: undefined });
    await index.addBatch([entry('a', 'dev_A', 'https://a.example/', 'A', T)], 'a');
    expect(await index.buildState('acct')).toEqual({ status: 'building', lastId: 'a' });
    expect(await index.isCurrent('acct')).toBe(false);
    // Searching while it's built shows what's there so far.
    expect(await index.search('', {}, 5)).toHaveLength(1);
    expect(await index.buildState('other')).toEqual({ status: 'missing' });
    await index.finishBuild('acct');
    expect(await index.buildState('acct')).toEqual({ status: 'current' });
    index.close();
  });
});
