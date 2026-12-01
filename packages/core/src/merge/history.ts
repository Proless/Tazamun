/**
 * History merge (HIS-2, HIS-8, ADR-0016, ADR-0017). Each record belongs to one browser, so the
 * version with the larger HLC stands, as for tabs. The one exception is removal (HIS-8): any
 * browser or the dashboard may remove time ranges of a page from Tazamun, so the removed ranges of
 * every version are united when versions meet, and visits in them are dropped.
 *
 * - `removed`: the union of all inputs' ranges, sorted, with overlapping and touching ranges
 *   joined. A tombstone counts as removing everything up to its HLC's wall time.
 * - everything else, `hlc` and visits included: from the live payload with the largest HLC. Live
 *   payloads with the same HLC are one write, filtered by different removals on different devices;
 *   their visits are united (the removals drop the same ones again), and the other fields broken
 *   by canonical JSON, so the result doesn't depend on order.
 * - visits are then deduplicated by (time, transition), sorted newest first and capped.
 *
 * A removal stays a live payload with `removed` (and maybe no visits), not a tombstone, so the
 * owner's next version keeps it and the result doesn't depend on order. Only two tombstones merge
 * into a tombstone.
 *
 * Commutative, associative and idempotent (property-tested), so devices agree (REL-6): a union of
 * ranges is, and dropping visits by a union of ranges is the same as dropping them range by range.
 */
import { compare, parse } from '../hlc/index.ts';
import {
  type HistoryData,
  type LivePayload,
  MAX_VISITS,
  type Payload,
  type RemovedRange,
  type Visit,
} from '../schema/index.ts';
import { canonicalJson } from './canonical.ts';
import { lastWriterWins } from './lww.ts';

export function mergeHistory(
  local: Payload<HistoryData> | undefined,
  remote: Payload<HistoryData>,
): Payload<HistoryData> {
  const inputs = local === undefined ? [remote] : [local, remote];
  const lives = inputs.filter((p): p is LivePayload<HistoryData> => !p.deleted);
  if (lives.length === 0) return lastWriterWins(local, remote);

  const base = lives.reduce((a, b) => (compareBase(a, b) >= 0 ? a : b));
  const newest = lives.filter((p) => compare(parse(p.hlc), parse(base.hlc)) === 0);

  const removed = joinRanges(
    inputs.flatMap((p) =>
      p.deleted ? [{ from: 0, to: parse(p.hlc).wallTime }] : (p.data.removed ?? []),
    ),
  );
  const data = withRemoved({ ...base.data }, removed);
  data.visits = normalizeVisits(
    newest.flatMap((p) => p.data.visits),
    removed,
  );
  return { ...base, data };
}

/**
 * HIS-8 (ADR-0017): remove `range` from a record: visits in it are dropped, now and in every later
 * merge. Removing a whole page is the range from 0 to the time of removal. Returns new data; a
 * record with no visits left is a removed page.
 */
export function removeHistory(data: HistoryData, range: RemovedRange): HistoryData {
  if (range.from > range.to) throw new RangeError('from must not be after to');
  const removed = joinRanges([...(data.removed ?? []), { from: range.from, to: range.to }]);
  const next = withRemoved({ ...data }, removed);
  next.visits = normalizeVisits(data.visits, removed);
  return next;
}

/**
 * This browser's record for a page with `visits` added (HIS-2, HIS-4): the visits it had and the
 * new ones, without those in a removed range, newest first and capped. The title is the new one
 * unless it's empty. Callers compare `visits` with the old ones to see whether anything changed;
 * re-reading known visits changes nothing.
 */
export function withVisits(
  existing: HistoryData | undefined,
  page: { readonly deviceId: string; readonly url: string; readonly title: string },
  visits: readonly Visit[],
): HistoryData {
  const base: HistoryData = existing ?? { ...page, title: '', visits: [] };
  return {
    ...base,
    deviceId: page.deviceId,
    url: page.url,
    title: page.title !== '' ? page.title : base.title,
    visits: normalizeVisits([...base.visits, ...visits], base.removed ?? []),
  };
}

/** ADR-0014, ADR-0017: a tombstone, or a record whose visits were all removed. Views hide it. */
export function isRemovedPage(payload: Payload<HistoryData>): boolean {
  return payload.deleted || payload.data.visits.length === 0;
}

/** Whether `time` falls in one of `ranges`. */
export function isRemoved(time: number, ranges: readonly RemovedRange[]): boolean {
  return ranges.some((r) => r.from <= time && time <= r.to);
}

/**
 * Last writer wins. A tie is broken by the fields other than visits and `removed` only: those
 * change with every merge, so using them would make the winner depend on merge order.
 */
function compareBase(a: LivePayload<HistoryData>, b: LivePayload<HistoryData>): number {
  const order = compare(parse(a.hlc), parse(b.hlc));
  if (order !== 0) return order;
  const x = baseJson(a);
  const y = baseJson(b);
  return x === y ? 0 : x > y ? 1 : -1;
}

function baseJson(p: LivePayload<HistoryData>): string {
  return canonicalJson({ ...p, data: { ...p.data, visits: undefined, removed: undefined } });
}

function withRemoved(data: HistoryData, removed: RemovedRange[]): HistoryData {
  delete data.removed;
  if (removed.length > 0) data.removed = removed;
  return data;
}

/**
 * The union of `ranges` in canonical form: sorted, with overlapping and touching ranges (times are
 * whole milliseconds) joined, as plain `{from, to}` objects.
 */
function joinRanges(ranges: readonly RemovedRange[]): RemovedRange[] {
  const sorted = ranges
    .map((r) => ({ from: r.from, to: r.to }))
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const out: RemovedRange[] = [];
  for (const range of sorted) {
    const last = out.at(-1);
    if (last !== undefined && range.from <= last.to + 1) last.to = Math.max(last.to, range.to);
    else out.push(range);
  }
  return out;
}

/** Visits outside `removed`, one per (time, transition), newest first, capped. */
function normalizeVisits(all: readonly Visit[], removed: readonly RemovedRange[]): Visit[] {
  const byKey = new Map<string, { visit: Visit; json: string }>();
  for (const visit of all) {
    if (isRemoved(visit.time, removed)) continue;
    const key = `${String(visit.time)}\u0000${visit.transition}`;
    const json = canonicalJson(visit);
    const seen = byKey.get(key);
    // Same visit with different unknown fields (from different client versions): pick one
    // deterministically, so every device keeps the same.
    if (seen === undefined || json > seen.json) byKey.set(key, { visit, json });
  }
  return [...byKey.values()]
    .map((entry) => entry.visit)
    .sort(newestFirst)
    .slice(0, MAX_VISITS);
}

function newestFirst(a: Visit, b: Visit): number {
  if (a.time !== b.time) return b.time - a.time;
  if (a.transition !== b.transition) return a.transition < b.transition ? -1 : 1;
  return 0;
}
