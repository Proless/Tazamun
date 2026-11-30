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
import { mergeHistory } from './history.ts';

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
 * `wide` makes unions larger than MAX_VISITS likely, to exercise the cap.
 */
function payloadArb(wide: boolean): fc.Arbitrary<HistoryPayload> {
  const maxTime = wide ? 200 : 12;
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
      visits: fc.array(visit, { maxLength: wide ? MAX_VISITS : 6 }),
      title: fc.constantFrom('a', 'b'),
      clearedAt: fc.option(fc.integer({ min: 0, max: maxTime }), { nil: undefined }),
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

  it('keeps every visit that survives, up to the cap: none are lost to merge order', () => {
    fc.assert(
      fc.property(fc.array(arb, { minLength: 1, maxLength: 4 }), (edits) => {
        const merged = foldAll(edits);
        if (merged.deleted) return;
        const clearedAt = merged.data.clearedAt ?? -1;
        const expected = new Set(
          edits
            .flatMap((e) => (e.deleted ? [] : e.data.visits))
            .filter((v) => v.time > clearedAt)
            .map((v) => `${String(v.time)}|${v.deviceId}|${v.transition}`),
        );
        expect(merged.data.visits.length).toBe(Math.min(expected.size, MAX_VISITS));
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

  it('keeps only the 50 newest visits', () => {
    const a = live(
      stamp(1),
      Array.from({ length: MAX_VISITS }, (_, i) => visitAt(i * 2)),
    );
    const b = live(
      stamp(2, 'dev_B'),
      Array.from({ length: MAX_VISITS }, (_, i) => visitAt(i * 2 + 1, 'dev_B')),
    );
    const merged = mergeHistory(a, b);
    if (merged.deleted) throw new Error('expected a live record');
    expect(merged.data.visits).toHaveLength(MAX_VISITS);
    expect(merged.data.visits.at(0)?.time).toBe(99);
    expect(merged.data.visits.at(-1)?.time).toBe(50);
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
