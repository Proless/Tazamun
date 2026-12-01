import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { serialize } from '../hlc/index.ts';
import {
  COLLECTIONS,
  type HistoryData,
  MAX_VISITS,
  type Payload,
  type RemovedRange,
  type Visit,
  decodePayload,
} from '../schema/index.ts';
import { canonicalJson } from './canonical.ts';
import { isRemovedPage, mergeHistory, removeHistory, withVisits } from './history.ts';

type HistoryPayload = Payload<HistoryData>;

const URL = 'https://example.org/';
const stamp = (wallTime: number, deviceId = 'dev_A', counter = 0) =>
  serialize({ wallTime, counter, deviceId });
const live = (hlc: string, visits: Visit[], extra: Partial<HistoryData> = {}): HistoryPayload => ({
  v: 2,
  deleted: false,
  hlc,
  data: { deviceId: 'dev_A', url: URL, title: `title ${hlc}`, visits, ...extra },
});
const tombstone = (hlc: string): HistoryPayload => ({ v: 2, deleted: true, hlc });
const visitAt = (time: number, transition = 'link'): Visit => ({ time, transition });

/**
 * Edits as devices make them, over small domains so equal visits, equal times and removals between
 * visits actually occur. `wide` makes more than MAX_VISITS visits likely, to exercise the cap.
 * Stamps come from several devices: the owner writes most versions, but any browser can remove a
 * range (HIS-8). One stamp is one write, so equal stamps carry equal content (`editPool`); merges
 * then produce versions that share a stamp but differ in what removals dropped.
 */
function editArb(wide: boolean): fc.Arbitrary<HistoryPayload> {
  const maxTime = wide ? 200 : 12;
  const time = fc.integer({ min: 0, max: maxTime });
  const visit: fc.Arbitrary<Visit> = fc
    .record({
      time,
      transition: fc.constantFrom('link', 'typed'),
      extra: fc.option(fc.constantFrom('x', 'y'), { nil: undefined }),
    })
    .map(({ extra, ...v }) => (extra === undefined ? v : { ...v, future: extra }));
  const range: fc.Arbitrary<RemovedRange> = fc
    .tuple(time, time)
    .map(([a, b]) => ({ from: Math.min(a, b), to: Math.max(a, b) }));
  const hlc = fc
    .record({
      wallTime: time,
      counter: fc.integer({ min: 0, max: 1 }),
      deviceId: fc.constantFrom('dev_A', 'dev_B'),
    })
    .map(serialize);
  const livePayload = fc
    .record({
      hlc,
      visits: fc.array(visit, { maxLength: wide ? MAX_VISITS : 6 }),
      title: fc.constantFrom('a', 'b'),
      removed: fc.array(range, { maxLength: 2 }),
    })
    .map(({ hlc: h, visits, title, removed }) => {
      const page = live(h, visits, { title });
      // A removal is applied to the visits of the version it was made on.
      return removed.reduce<HistoryPayload>(
        (p, r) => (p.deleted ? p : { ...p, data: removeHistory(p.data, r) }),
        page,
      );
    });
  return fc.oneof(
    { weight: 4, arbitrary: livePayload },
    { weight: 1, arbitrary: hlc.map(tombstone) },
  );
}

/** Up to `n` edits from a pool in which each stamp has one content. */
function editPool(wide: boolean, n: number): fc.Arbitrary<HistoryPayload[]> {
  return fc
    .uniqueArray(editArb(wide), { minLength: 1, maxLength: 6, selector: (e) => e.hlc })
    .chain((pool) => fc.array(fc.constantFrom(...pool), { minLength: n, maxLength: n }));
}

const json = (p: HistoryPayload | undefined) => canonicalJson(p);
const fold = (edits: readonly HistoryPayload[]) =>
  edits.reduce<HistoryPayload | undefined>((acc, e) => mergeHistory(acc, e), undefined);

function foldAll(edits: readonly HistoryPayload[]): HistoryPayload {
  const merged = fold(edits);
  if (merged === undefined) throw new Error('expected at least one edit');
  return merged;
}

function liveData(p: HistoryPayload): HistoryData {
  if (p.deleted) throw new Error('expected a live record');
  return p.data;
}

describe.each([
  ['small domains', false],
  ['wide domains', true],
])('mergeHistory properties, %s (REL-6)', (_name, wide) => {
  it('is commutative', () => {
    fc.assert(
      fc.property(editPool(wide, 2), ([a, b]) => {
        if (a === undefined || b === undefined) return;
        expect(json(mergeHistory(a, b))).toBe(json(mergeHistory(b, a)));
      }),
    );
  });

  it('is associative, also over merged versions', () => {
    fc.assert(
      fc.property(editPool(wide, 4), ([a, b, c, d]) => {
        if (a === undefined || b === undefined || c === undefined || d === undefined) return;
        // Merged versions share stamps with their inputs but differ in what removals dropped.
        const ab = mergeHistory(a, b);
        const cd = mergeHistory(c, d);
        expect(json(mergeHistory(mergeHistory(ab, c), cd))).toBe(
          json(mergeHistory(ab, mergeHistory(c, cd))),
        );
      }),
    );
  });

  it('is idempotent', () => {
    fc.assert(
      fc.property(editPool(wide, 1), ([a]) => {
        if (a === undefined) return;
        const once = mergeHistory(undefined, a);
        expect(json(mergeHistory(once, once))).toBe(json(once));
        expect(json(mergeHistory(once, a))).toBe(json(once));
      }),
    );
  });

  it('converges whatever order devices see the edits in', () => {
    fc.assert(
      fc.property(editPool(wide, 6), fc.integer(), (edits, seed) => {
        const shuffled = [...edits].sort(
          (x, y) => ((json(x).length * 31 + seed) % 7) - ((json(y).length * 31 + seed) % 7),
        );
        expect(json(fold(shuffled))).toBe(json(fold(edits)));
      }),
    );
  });

  it('always produces a valid payload: sorted, capped, ranges joined, nothing removed left', () => {
    fc.assert(
      fc.property(editPool(wide, 2), ([a, b]) => {
        if (a === undefined || b === undefined) return;
        const merged = mergeHistory(a, b);
        expect(decodePayload(COLLECTIONS.history, merged).status).toBe('ok');
        if (merged.deleted) return;
        const { visits, removed = [] } = merged.data;
        expect(visits.length).toBeLessThanOrEqual(MAX_VISITS);
        const times = visits.map((v) => v.time);
        expect(times).toEqual([...times].sort((x, y) => y - x));
        for (const v of visits) {
          expect(removed.some((r) => r.from <= v.time && v.time <= r.to)).toBe(false);
        }
        for (let i = 1; i < removed.length; i++) {
          expect(removed[i]?.from ?? 0).toBeGreaterThan((removed[i - 1]?.to ?? 0) + 1);
        }
      }),
    );
  });

  it('keeps only visits of the newest version: an older version never adds any', () => {
    fc.assert(
      fc.property(editPool(wide, 4), (edits) => {
        const merged = foldAll(edits);
        if (merged.deleted) return;
        const fromNewest = new Set(
          edits
            .filter((e) => !e.deleted && e.hlc === merged.hlc)
            .flatMap((e) => (e.deleted ? [] : e.data.visits))
            .map((v) => `${String(v.time)}|${v.transition}`),
        );
        for (const v of merged.data.visits) {
          expect(fromNewest.has(`${String(v.time)}|${v.transition}`)).toBe(true);
        }
      }),
    );
  });
});

describe('mergeHistory examples', () => {
  it("takes the newer version's visits and title (HIS-2)", () => {
    const older = live(stamp(5), [visitAt(1)], { title: 'Old' });
    const newer = live(stamp(8), [visitAt(7), visitAt(1)], { title: 'New' });
    for (const merged of [mergeHistory(older, newer), mergeHistory(newer, older)]) {
      expect(merged.hlc).toBe(newer.hlc);
      expect(liveData(merged)).toMatchObject({ title: 'New', visits: [visitAt(7), visitAt(1)] });
    }
  });

  it("keeps a removal by another browser over the owner's concurrent version (HIS-8)", () => {
    const owner = live(stamp(5), [visitAt(4), visitAt(2)]);
    // dev_B removed the time from 3 to 10, before it saw the owner's next version.
    const removal = {
      ...owner,
      hlc: stamp(10, 'dev_B'),
      data: removeHistory(liveData(owner), { from: 3, to: 10 }),
    };
    // The owner, not having seen the removal, publishes a new visit at 12 with its older visits.
    const ownerNext = live(stamp(12), [visitAt(12), visitAt(4), visitAt(2)]);
    for (const order of [
      [owner, removal, ownerNext],
      [owner, ownerNext, removal],
      [ownerNext, removal, owner],
    ]) {
      const merged = foldAll(order);
      expect(merged.hlc).toBe(ownerNext.hlc);
      expect(liveData(merged)).toMatchObject({
        removed: [{ from: 3, to: 10 }],
        visits: [visitAt(12), visitAt(2)],
      });
    }
  });

  it('joins overlapping and touching ranges, and keeps separate ones', () => {
    const a = live(stamp(1), [], {
      removed: [
        { from: 1, to: 3 },
        { from: 20, to: 25 },
      ],
    });
    const b = live(stamp(2), [], {
      removed: [
        { from: 4, to: 6 },
        { from: 22, to: 30 },
      ],
    });
    expect(liveData(mergeHistory(a, b)).removed).toEqual([
      { from: 1, to: 6 },
      { from: 20, to: 30 },
    ]);
  });

  it('treats a tombstone as removing everything up to its time, without taking over the title', () => {
    const record = live(stamp(5), [visitAt(2), visitAt(4), visitAt(12)]);
    const merged = mergeHistory(record, tombstone(stamp(10, 'dev_B')));
    expect(merged.hlc).toBe(record.hlc);
    expect(liveData(merged)).toMatchObject({
      visits: [visitAt(12)],
      removed: [{ from: 0, to: 10 }],
    });
  });

  it('merges two tombstones into the later one', () => {
    const a = tombstone(stamp(3));
    const b = tombstone(stamp(4, 'dev_B'));
    expect(mergeHistory(a, b)).toEqual(b);
    expect(mergeHistory(undefined, a)).toEqual(a);
  });

  it('keeps fields it does not know, on the record and on visits', () => {
    const newer = live(stamp(2), [{ ...visitAt(2), future: 1 }], { future: 'kept' });
    const older = live(stamp(1), [visitAt(1)]);
    const data = liveData(mergeHistory(older, newer)) as HistoryData & { future?: string };
    expect(data.future).toBe('kept');
    expect(data.visits).toEqual([{ ...visitAt(2), future: 1 }]);
  });

  it('sorts, deduplicates and caps a payload it receives first', () => {
    const unsorted = live(stamp(1), [visitAt(1), visitAt(3), visitAt(2), visitAt(3)]);
    expect(liveData(mergeHistory(undefined, unsorted)).visits.map((v) => v.time)).toEqual([
      3, 2, 1,
    ]);
    const many = live(
      stamp(1),
      Array.from({ length: MAX_VISITS + 5 }, (_, i) => visitAt(i)),
    );
    const capped = liveData(mergeHistory(undefined, many)).visits;
    expect(capped).toHaveLength(MAX_VISITS);
    expect(capped.at(-1)?.time).toBe(5);
  });
});

describe('withVisits (HIS-2, HIS-4)', () => {
  const page = { deviceId: 'dev_A', url: URL, title: 'Example' };

  it('starts a record for a page this browser has none for', () => {
    expect(withVisits(undefined, page, [visitAt(2), visitAt(5)])).toEqual({
      ...page,
      visits: [visitAt(5), visitAt(2)],
    });
  });

  it('adds new visits once, keeps the title when the new one is empty, and caps', () => {
    const existing = withVisits(undefined, page, [visitAt(2)]);
    const again = withVisits(existing, { ...page, title: '' }, [visitAt(2), visitAt(3)]);
    expect(again).toEqual({ ...page, visits: [visitAt(3), visitAt(2)] });
    const full = withVisits(
      existing,
      page,
      Array.from({ length: MAX_VISITS }, (_, i) => visitAt(100 + i)),
    );
    expect(full.visits).toHaveLength(MAX_VISITS);
    expect(full.visits.at(-1)?.time).toBe(100);
  });

  it('never adds visits in a removed range (HIS-8)', () => {
    const removed: HistoryData = { ...page, visits: [], removed: [{ from: 0, to: 10 }] };
    expect(withVisits(removed, page, [visitAt(8), visitAt(12)])).toEqual({
      ...page,
      visits: [visitAt(12)],
      removed: [{ from: 0, to: 10 }],
    });
  });
});

describe('removeHistory (HIS-8, ADR-0017)', () => {
  const data: HistoryData = {
    deviceId: 'dev_A',
    url: URL,
    title: 'Example',
    visits: [visitAt(30), visitAt(20), visitAt(10)],
  };

  it('drops only the visits in the range: a time range keeps older and newer visits', () => {
    const next = removeHistory(data, { from: 15, to: 25 });
    expect(next.visits).toEqual([visitAt(30), visitAt(10)]);
    expect(next.removed).toEqual([{ from: 15, to: 25 }]);
  });

  it('removes a whole page with the range from 0 to now', () => {
    const next = removeHistory(data, { from: 0, to: 40 });
    expect(next.visits).toEqual([]);
    expect(isRemovedPage({ v: 2, deleted: false, hlc: stamp(1), data: next })).toBe(true);
  });

  it('gives the same visits as merging the removal in', () => {
    const record = live(stamp(1), data.visits);
    const removal = {
      ...record,
      hlc: stamp(2, 'dev_B'),
      data: removeHistory(data, { from: 15, to: 25 }),
    };
    expect(liveData(mergeHistory(record, removal)).visits).toEqual(liveData(removal).visits);
  });

  it('rejects a range that ends before it starts', () => {
    expect(() => removeHistory(data, { from: 5, to: 4 })).toThrow(RangeError);
  });
});
