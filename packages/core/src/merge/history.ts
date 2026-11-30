/**
 * History merge (HIS-2, HIS-8, ADR-0014): a set union of visits, capped at the newest
 * `MAX_VISITS`, with deletions as a time watermark.
 *
 * A record's state is its visits, its deletion time (`clearedAt`; a tombstone counts as a deletion
 * at its HLC's wall time) and the fields of the live payload with the largest HLC (url, title and
 * anything a newer client added). Merging:
 *
 * - `clearedAt`: the later of the two.
 * - `visits`: the union, without visits at or before `clearedAt`, deduplicated by
 *   (time, device, transition), sorted newest first, then capped.
 * - everything else, `hlc` included: from the live payload with the larger HLC (last writer
 *   wins). A tombstone's HLC only sets `clearedAt`; it isn't the time of the title.
 *
 * A deletion is kept as `clearedAt` on a live record, not turned into a tombstone, so the result
 * doesn't depend on the order devices see the edits in. Only two tombstones merge into a tombstone.
 *
 * Commutative, associative and idempotent (property-tested), so devices converge (REL-6).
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

  let clearedAt: number | undefined;
  for (const p of inputs) {
    const at = p.deleted ? parse(p.hlc).wallTime : p.data.clearedAt;
    if (at !== undefined && (clearedAt === undefined || at > clearedAt)) clearedAt = at;
  }

  const visits = mergeVisits(
    lives.flatMap((p) => p.data.visits),
    clearedAt,
  );
  const data: HistoryData = { ...base.data, visits };
  if (clearedAt === undefined) delete data.clearedAt;
  else data.clearedAt = clearedAt;
  return { ...base, data };
}

/**
 * Last writer wins for the fields other than visits and `clearedAt`. A tie is broken by those
 * fields only: visits and `clearedAt` change with every merge, so using them would make the winner
 * depend on merge order.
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

/** Union of visits after `clearedAt`, one per (time, device, transition), newest first, capped. */
function mergeVisits(all: readonly Visit[], clearedAt: number | undefined): Visit[] {
  const byKey = new Map<string, { visit: Visit; json: string }>();
  for (const visit of all) {
    if (clearedAt !== undefined && visit.time <= clearedAt) continue;
    const key = `${String(visit.time)}\u0000${visit.deviceId}\u0000${visit.transition}`;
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
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  if (a.transition !== b.transition) return a.transition < b.transition ? -1 : 1;
  return 0;
}
