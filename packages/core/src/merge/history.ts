/**
 * History merge (HIS-2, HIS-8, ADR-0016). Each record belongs to one browser, so the version with
 * the larger HLC stands, as for tabs. The one exception is removal (HIS-8): any browser or the
 * dashboard may remove a page from Tazamun, so the latest removal time (`clearedAt`) is kept when
 * versions meet, and visits at or before it are dropped.
 *
 * - `clearedAt`: the latest of all inputs. A tombstone counts as a removal at its HLC's wall time.
 * - everything else, `hlc` and visits included: from the live payload with the largest HLC. Two
 *   live payloads with the same HLC are the same write seen twice, or a broken writer; their
 *   visits are united and the other fields broken by canonical JSON, so the result doesn't depend
 *   on order.
 * - visits are then deduplicated by (time, transition), sorted newest first and capped.
 *
 * A removal stays a live payload with `clearedAt` (and maybe no visits), not a tombstone, so the
 * owner's next version keeps it and the result doesn't depend on order. Only two tombstones merge
 * into a tombstone.
 *
 * Commutative, associative and idempotent (property-tested), so devices agree (REL-6). Dropping
 * visits by a time and capping to the newest commute, which keeps it so.
 */
import { compare, parse } from '../hlc/index.ts';
import {
  type HistoryData,
  type LivePayload,
  MAX_VISITS,
  type Payload,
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

  let clearedAt: number | undefined;
  for (const p of inputs) {
    const at = p.deleted ? parse(p.hlc).wallTime : p.data.clearedAt;
    if (at !== undefined && (clearedAt === undefined || at > clearedAt)) clearedAt = at;
  }

  const data: HistoryData = { ...base.data };
  delete data.clearedAt;
  if (clearedAt !== undefined) data.clearedAt = clearedAt;
  data.visits = normalizeVisits(
    newest.flatMap((p) => p.data.visits),
    clearedAt,
  );
  return { ...base, data };
}

/**
 * This browser's record for a page with `visits` added (HIS-2, HIS-4): the visits it had and the
 * new ones, without those at or before a removal, newest first and capped. The title is the new
 * one unless it's empty. Callers compare `visits` with the old ones to see whether anything
 * changed; re-reading known visits changes nothing.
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
    visits: normalizeVisits([...base.visits, ...visits], base.clearedAt),
  };
}

/**
 * Last writer wins. A tie is broken by the fields other than visits and `clearedAt` only: those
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
  return canonicalJson({ ...p, data: { ...p.data, visits: undefined, clearedAt: undefined } });
}

/** Visits after `clearedAt`, one per (time, transition), newest first, capped. */
function normalizeVisits(all: readonly Visit[], clearedAt: number | undefined): Visit[] {
  const byKey = new Map<string, { visit: Visit; json: string }>();
  for (const visit of all) {
    if (clearedAt !== undefined && visit.time <= clearedAt) continue;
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
