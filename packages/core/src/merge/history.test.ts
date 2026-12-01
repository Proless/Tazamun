import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { serialize } from '../hlc/index.ts';
import {
  COLLECTIONS,
  type HistoryData,
  MAX_VISITS,
  type Payload,
  type Visit,
  decodePayload,
} from '../schema/index.ts';
import { canonicalJson } from './canonical.ts';
import { mergeHistory, withVisits } from './history.ts';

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
 * Small domains, so equal visits, equal stamps and removals between visits actually occur.
 * `wide` makes more than MAX_VISITS visits likely, to exercise the cap. Stamps come from several
 * devices: the owner writes most versions, but any browser can remove a page (HIS-8).
 */
function payloadArb(wide: boolean): fc.Arbitrary<HistoryPayload> {
  const maxTime = wide ? 200 : 12;
  const time = fc.integer({ min: 0, max: maxTime });
  const visit: fc.Arbitrary<Visit> = fc
    .record({
      time,
      transition: fc.constantFrom('link', 'typed'),
      extra: fc.option(fc.constantFrom('x', 'y'), { nil: undefined }),
    })
    .map(({ extra, ...v }) => (extra === undefined ? v : { ...v, future: extra }));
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
      clearedAt: fc.option(time, { nil: undefined }),
    })
    .map(({ hlc: h, visits, title, clearedAt }) =>
      live(h, visits, clearedAt === undefined ? { title } : { title, clearedAt }),
    );
  return fc.oneof(
    { weight: 4, arbitrary: livePayload },
    { weight: 1, arbitrary: hlc.map(tombstone) },
  );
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
  const arb = payloadArb(wide);

  it('is commutative', () => {
    fc.assert(
      fc.property(arb, arb, (a, b) => {
        expect(json(mergeHistory(a, b))).toBe(json(mergeHistory(b, a)));
      }),
    );
  });

  it('is associative', () => {
    fc.assert(
      fc.property(arb, arb, arb, (a, b, c) => {
        expect(json(mergeHistory(mergeHistory(a, b), c))).toBe(
          json(mergeHistory(a, mergeHistory(b, c))),
        );
      }),
    );
  });

  it('is idempotent', () => {
    fc.assert(
      fc.property(arb, (a) => {
        const once = mergeHistory(undefined, a);
        expect(json(mergeHistory(once, once))).toBe(json(once));
        expect(json(mergeHistory(once, a))).toBe(json(once));
      }),
    );
  });

  it('converges whatever order devices see the edits in', () => {
    fc.assert(
      fc.property(fc.array(arb, { minLength: 1, maxLength: 6 }), fc.integer(), (edits, seed) => {
        const shuffled = [...edits].sort(
          (x, y) => ((json(x).length * 31 + seed) % 7) - ((json(y).length * 31 + seed) % 7),
        );
        expect(json(fold(shuffled))).toBe(json(fold(edits)));
      }),
    );
  });

  it('always produces a valid payload, sorted, capped and without removed visits', () => {
    fc.assert(
      fc.property(arb, arb, (a, b) => {
        const merged = mergeHistory(a, b);
        expect(decodePayload(COLLECTIONS.history, merged).status).toBe('ok');
        if (merged.deleted) return;
        const { visits, clearedAt } = merged.data;
        expect(visits.length).toBeLessThanOrEqual(MAX_VISITS);
        const times = visits.map((v) => v.time);
        expect(times).toEqual([...times].sort((x, y) => y - x));
        if (clearedAt !== undefined) {
          expect(visits.every((v) => v.time > clearedAt)).toBe(true);
        }
      }),
    );
  });

  it('keeps only visits of the newest version: an older version never adds any', () => {
    fc.assert(
      fc.property(fc.array(arb, { minLength: 1, maxLength: 4 }), (edits) => {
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
    // dev_B removed the page at 10, before it saw the owner's next version.
    const removal = live(stamp(10, 'dev_B'), [], { clearedAt: 10 });
    // The owner, not having seen the removal, publishes a new visit at 12 with an older visit.
    const ownerNext = live(stamp(12), [visitAt(12), visitAt(4), visitAt(2)]);
    for (const order of [
      [owner, removal, ownerNext],
      [owner, ownerNext, removal],
      [ownerNext, removal, owner],
    ]) {
      const merged = foldAll(order);
      expect(merged.hlc).toBe(ownerNext.hlc);
      expect(liveData(merged)).toMatchObject({ clearedAt: 10, visits: [visitAt(12)] });
    }
  });

  it('treats a tombstone as a removal at its time, without taking over the title', () => {
    const record = live(stamp(5), [visitAt(2), visitAt(4)]);
    const merged = mergeHistory(record, tombstone(stamp(10, 'dev_B')));
    expect(merged.hlc).toBe(record.hlc);
    expect(liveData(merged)).toMatchObject({ visits: [], clearedAt: 10 });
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

  it('never adds visits from before a removal (HIS-8)', () => {
    const removed: HistoryData = { ...page, visits: [], clearedAt: 10 };
    expect(withVisits(removed, page, [visitAt(8), visitAt(12)])).toEqual({
      ...page,
      visits: [visitAt(12)],
      clearedAt: 10,
    });
  });
});
