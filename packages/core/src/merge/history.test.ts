import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { serialize } from '../hlc/index.ts';
import {
  COLLECTIONS,
  type HistoryData,
  MAX_VISITS_PER_DEVICE,
  type Payload,
  type Visit,
  decodePayload,
} from '../schema/index.ts';
import { canonicalJson } from './canonical.ts';
import { clearHistoryDevice, clearHistoryPage, isDeletedPage, mergeHistory } from './history.ts';

type HistoryPayload = Payload<HistoryData>;

const URL = 'https://example.org/';
const stamp = (wallTime: number, deviceId = 'dev_A', counter = 0) =>
  serialize({ wallTime, counter, deviceId });
const live = (hlc: string, visits: Visit[], extra: Partial<HistoryData> = {}): HistoryPayload => ({
  v: 1,
  deleted: false,
  hlc,
  data: { url: URL, title: `title ${hlc}`, visits, ...extra },
});
const tombstone = (hlc: string): HistoryPayload => ({ v: 1, deleted: true, hlc });
const visitAt = (time: number, deviceId = 'dev_A', transition = 'link'): Visit => ({
  deviceId,
  time,
  transition,
});

/**
 * Small domains, so equal visits, equal stamps and deletions between visits actually occur.
 * `wide` makes unions larger than MAX_VISITS_PER_DEVICE likely, to exercise the cap.
 */
function payloadArb(wide: boolean): fc.Arbitrary<HistoryPayload> {
  const maxTime = wide ? 200 : 12;
  const time = fc.integer({ min: 0, max: maxTime });
  const visit: fc.Arbitrary<Visit> = fc
    .record({
      deviceId: fc.constantFrom('dev_A', 'dev_B', 'dev_C'),
      time: fc.integer({ min: 0, max: maxTime }),
      transition: fc.constantFrom('link', 'typed'),
      extra: fc.option(fc.constantFrom('x', 'y'), { nil: undefined }),
    })
    .map(({ extra, ...v }) => (extra === undefined ? v : { ...v, future: extra }));
  const hlc = fc
    .record({
      wallTime: fc.integer({ min: 0, max: maxTime }),
      counter: fc.integer({ min: 0, max: 1 }),
      deviceId: fc.constantFrom('dev_A', 'dev_B', 'dev_C'),
    })
    .map(serialize);
  const livePayload = fc
    .record({
      hlc,
      visits: fc.array(visit, { maxLength: wide ? MAX_VISITS_PER_DEVICE : 6 }),
      title: fc.constantFrom('a', 'b'),
      clearedAt: fc.option(time, { nil: undefined }),
      clearedBy: fc.option(
        fc.dictionary(fc.constantFrom('dev_A', 'dev_B', 'dev_C'), time, { maxKeys: 2 }),
        { nil: undefined },
      ),
      nativeClearedAt: fc.option(time, { nil: undefined }),
    })
    .map(({ hlc: h, visits, title, clearedAt, clearedBy, nativeClearedAt }) =>
      live(h, visits, {
        title,
        ...(clearedAt === undefined ? {} : { clearedAt }),
        ...(clearedBy === undefined || Object.keys(clearedBy).length === 0 ? {} : { clearedBy }),
        ...(nativeClearedAt === undefined ? {} : { nativeClearedAt }),
      }),
    );
  return fc.oneof(
    { weight: 4, arbitrary: livePayload },
    { weight: 1, arbitrary: hlc.map(tombstone) },
  );
}

const json = (p: HistoryPayload | undefined) => canonicalJson(p);

/** Whether the deletion times in `data` remove `v`. */
function cleared(v: Visit, data: HistoryData): boolean {
  if (data.clearedAt !== undefined && v.time <= data.clearedAt) return true;
  const own = data.clearedBy?.[v.deviceId];
  return own !== undefined && v.time <= own;
}
const fold = (edits: readonly HistoryPayload[]) =>
  edits.reduce<HistoryPayload | undefined>((acc, e) => mergeHistory(acc, e), undefined);

function foldAll(edits: readonly HistoryPayload[]): HistoryPayload {
  const merged = fold(edits);
  if (merged === undefined) throw new Error('expected at least one edit');
  return merged;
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

  it('always produces a valid payload, sorted, capped and without deleted visits', () => {
    fc.assert(
      fc.property(arb, arb, (a, b) => {
        const merged = mergeHistory(a, b);
        expect(decodePayload(COLLECTIONS.history, merged).status).toBe('ok');
        if (merged.deleted) return;
        const { visits } = merged.data;
        for (const device of ['dev_A', 'dev_B', 'dev_C']) {
          expect(visits.filter((v) => v.deviceId === device).length).toBeLessThanOrEqual(
            MAX_VISITS_PER_DEVICE,
          );
        }
        const times = visits.map((v) => v.time);
        expect(times).toEqual([...times].sort((x, y) => y - x));
        expect(visits.every((v) => !cleared(v, merged.data))).toBe(true);
      }),
    );
  });

  it('keeps every visit that survives, up to the cap: none are lost to merge order', () => {
    fc.assert(
      fc.property(fc.array(arb, { minLength: 1, maxLength: 4 }), (edits) => {
        const merged = foldAll(edits);
        if (merged.deleted) return;
        const survivors = new Map<string, Set<string>>();
        for (const v of edits.flatMap((e) => (e.deleted ? [] : e.data.visits))) {
          if (cleared(v, merged.data)) continue;
          const set = survivors.get(v.deviceId) ?? new Set();
          set.add(`${String(v.time)}|${v.transition}`);
          survivors.set(v.deviceId, set);
        }
        let expected = 0;
        for (const set of survivors.values()) expected += Math.min(set.size, MAX_VISITS_PER_DEVICE);
        expect(merged.data.visits.length).toBe(expected);
      }),
    );
  });
});

describe('mergeHistory examples', () => {
  it('unions visits from two browsers, newest first, without duplicates (HIS-2)', () => {
    const a = live(stamp(10, 'dev_A'), [visitAt(5, 'dev_A'), visitAt(1, 'dev_A')]);
    const b = live(stamp(8, 'dev_B'), [visitAt(3, 'dev_B'), visitAt(1, 'dev_A')]);
    const merged = mergeHistory(a, b);
    expect(merged.deleted).toBe(false);
    if (merged.deleted) return;
    expect(merged.data.visits).toEqual([
      visitAt(5, 'dev_A'),
      visitAt(3, 'dev_B'),
      visitAt(1, 'dev_A'),
    ]);
    expect(merged.hlc).toBe(a.hlc);
  });

  it('keeps only the 50 newest visits of each device (ADR-0016)', () => {
    const a = live(
      stamp(1),
      Array.from({ length: MAX_VISITS_PER_DEVICE }, (_, i) => visitAt(i * 2)),
    );
    const moreA = live(
      stamp(1, 'dev_A', 1),
      Array.from({ length: 10 }, (_, i) => visitAt(200 + i)),
    );
    const b = live(
      stamp(2, 'dev_B'),
      Array.from({ length: MAX_VISITS_PER_DEVICE }, (_, i) => visitAt(i * 2 + 1, 'dev_B')),
    );
    const merged = foldAll([a, moreA, b]);
    if (merged.deleted) throw new Error('expected a live record');
    const ofA = merged.data.visits.filter((v) => v.deviceId === 'dev_A');
    const ofB = merged.data.visits.filter((v) => v.deviceId === 'dev_B');
    expect(ofA).toHaveLength(MAX_VISITS_PER_DEVICE);
    expect(ofA.at(0)?.time).toBe(209);
    expect(ofA.at(-1)?.time).toBe(20);
    expect(ofB).toHaveLength(MAX_VISITS_PER_DEVICE);
  });

  it("removes one device's visits and keeps the others', whatever the order (HIS-10)", () => {
    // dev_A's newest visits fill its cap; dev_B has one old visit. Clearing dev_A must leave
    // dev_B's visit on every device, which a total cap would have cut off on some.
    const a = live(
      stamp(5),
      Array.from({ length: MAX_VISITS_PER_DEVICE }, (_, i) => visitAt(100 + i)),
    );
    const b = live(stamp(1, 'dev_B'), [visitAt(1, 'dev_B')]);
    const clear = live(stamp(300), [], { clearedBy: { dev_A: 200 } });
    for (const order of [
      [a, b, clear],
      [clear, a, b],
      [b, clear, a],
    ]) {
      const merged = foldAll(order);
      if (merged.deleted) throw new Error('expected a live record');
      expect(merged.data.visits).toEqual([visitAt(1, 'dev_B')]);
      expect(merged.data.clearedBy).toEqual({ dev_A: 200 });
    }
  });

  it('keeps the later deletion times per device and for the browsers (HIS-9)', () => {
    const x = live(stamp(1), [], { clearedBy: { dev_B: 5, dev_A: 9 }, nativeClearedAt: 3 });
    const y = live(stamp(2), [], { clearedBy: { dev_A: 7, dev_C: 1 }, nativeClearedAt: 8 });
    const merged = mergeHistory(x, y);
    if (merged.deleted) throw new Error('expected a live record');
    expect(merged.data.clearedBy).toEqual({ dev_A: 9, dev_B: 5, dev_C: 1 });
    expect(Object.keys(merged.data.clearedBy ?? {})).toEqual(['dev_A', 'dev_B', 'dev_C']);
    expect(merged.data.nativeClearedAt).toBe(8);
  });

  it('takes the title from the payload with the later HLC', () => {
    const older = live(stamp(1), [visitAt(1)], { title: 'Old title' });
    const newer = live(stamp(2, 'dev_B'), [visitAt(2, 'dev_B')], { title: 'New title' });
    for (const merged of [mergeHistory(older, newer), mergeHistory(newer, older)]) {
      if (merged.deleted) throw new Error('expected a live record');
      expect(merged.data.title).toBe('New title');
      expect(merged.data.visits).toHaveLength(2);
    }
  });

  it('drops visits before a deletion and keeps later ones (HIS-8)', () => {
    const record = live(stamp(5), [visitAt(2), visitAt(4)]);
    const deletion = tombstone(stamp(10, 'dev_B'));
    const merged = mergeHistory(record, deletion);
    if (merged.deleted) throw new Error('expected a live record');
    expect(merged.data.visits).toEqual([]);
    expect(merged.data.clearedAt).toBe(10);
    expect(merged.hlc).toBe(record.hlc);

    const revisit = live(stamp(12), [visitAt(12)]);
    const again = mergeHistory(merged, revisit);
    if (again.deleted) throw new Error('expected a live record');
    expect(again.data.visits).toEqual([visitAt(12)]);
  });

  it("doesn't bring deleted visits back, whatever the order", () => {
    const old = live(stamp(5), [visitAt(3)]);
    const deletion = tombstone(stamp(6, 'dev_B'));
    const revisit = live(stamp(8, 'dev_C'), [visitAt(8, 'dev_C')]);
    const orders = [
      [old, deletion, revisit],
      [deletion, revisit, old],
      [revisit, old, deletion],
      [revisit, deletion, old],
    ];
    for (const order of orders) {
      const merged = foldAll(order);
      if (merged.deleted) throw new Error('expected a live record');
      expect(merged.data.visits).toEqual([visitAt(8, 'dev_C')]);
    }
  });

  it('merges two tombstones into the later one', () => {
    const a = tombstone(stamp(3));
    const b = tombstone(stamp(4, 'dev_B'));
    expect(mergeHistory(a, b)).toEqual(b);
    expect(mergeHistory(undefined, a)).toEqual(a);
  });

  it('keeps fields it does not know, on the record and on visits', () => {
    const newer = live(stamp(2), [{ ...visitAt(2), future: 1 }], { future: 'kept' });
    const older = live(stamp(1, 'dev_B'), [visitAt(1, 'dev_B')]);
    const merged = mergeHistory(older, newer);
    if (merged.deleted) throw new Error('expected a live record');
    expect((merged.data as Record<string, unknown>)['future']).toBe('kept');
    expect(merged.data.visits[0]).toEqual({ ...visitAt(2), future: 1 });
  });

  it('sorts and caps a payload it receives first', () => {
    const unsorted = live(stamp(1), [visitAt(1), visitAt(3), visitAt(2), visitAt(3)]);
    const merged = mergeHistory(undefined, unsorted);
    if (merged.deleted) throw new Error('expected a live record');
    expect(merged.data.visits.map((v) => v.time)).toEqual([3, 2, 1]);
  });
});

describe('deleting history', () => {
  const data = (visits: Visit[], extra: Partial<HistoryData> = {}): HistoryData => ({
    url: URL,
    title: 'Example',
    visits,
    ...extra,
  });

  it('clearHistoryPage drops visits up to the deletion and records it (HIS-8)', () => {
    const page = clearHistoryPage(data([visitAt(12), visitAt(8, 'dev_B'), visitAt(3)]), 10);
    expect(page.visits).toEqual([visitAt(12)]);
    expect(page.clearedAt).toBe(10);
    expect(page.nativeClearedAt).toBeUndefined();
  });

  it('clearHistoryPage keeps a later deletion time and marks browsers when asked (HIS-9)', () => {
    const page = clearHistoryPage(data([], { clearedAt: 20, nativeClearedAt: 2 }), 10, {
      fromBrowsers: true,
    });
    expect(page.clearedAt).toBe(20);
    expect(page.nativeClearedAt).toBe(10);
  });

  it("clearHistoryDevice drops only that device's visits (HIS-10)", () => {
    const page = clearHistoryDevice(
      data([visitAt(12), visitAt(8, 'dev_B'), visitAt(3)], { clearedBy: { dev_C: 1 } }),
      'dev_A',
      10,
    );
    expect(page.visits).toEqual([visitAt(12), visitAt(8, 'dev_B')]);
    expect(page.clearedBy).toEqual({ dev_A: 10, dev_C: 1 });
  });

  it('agrees with the merge: a deletion merged in gives the same result', () => {
    const before = data([visitAt(12), visitAt(8, 'dev_B'), visitAt(3)]);
    const record = live(stamp(1), before.visits);
    for (const after of [clearHistoryPage(before, 10), clearHistoryDevice(before, 'dev_A', 10)]) {
      const merged = mergeHistory(record, live(stamp(2), after.visits, after));
      if (merged.deleted) throw new Error('expected a live record');
      expect(merged.data.visits).toEqual(after.visits);
    }
  });

  it('isDeletedPage is true for a tombstone or a record without visits (ADR-0014)', () => {
    expect(isDeletedPage(tombstone(stamp(1)))).toBe(true);
    expect(isDeletedPage(live(stamp(1), []))).toBe(true);
    expect(isDeletedPage(live(stamp(1), [visitAt(1)]))).toBe(false);
  });
});
