/**
 * History merge (HIS-2, HIS-8, HIS-10, ADR-0014, ADR-0016): a set union of visits, capped at the
 * newest `MAX_VISITS_PER_DEVICE` of each device, with deletions as time watermarks.
 *
 * A record's state is its visits, its deletion time (`clearedAt`; a tombstone counts as a deletion
 * at its HLC's wall time) and the fields of the live payload with the largest HLC (url, title and
 * anything a newer client added). Merging:
 *
 * - `clearedAt` and `nativeClearedAt`: the later of the two.
 * - `clearedBy` (per-device deletion times, ADR-0016): the later time for each device.
 * - `visits`: the union, without visits at or before `clearedAt` or their device's `clearedBy`,
 *   deduplicated by (time, device, transition), capped per device, sorted newest first. The cap is
 *   per device because a deletion of one device's visits removes that device's newest visits; with
 *   a total cap, visits of other devices cut off earlier would be lost on some devices only.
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
  MAX_VISITS_PER_DEVICE,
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
  let nativeClearedAt: number | undefined;
  const clearedBy: Record<string, number> = {};
  for (const p of inputs) {
    if (p.deleted) {
      clearedAt = later(clearedAt, parse(p.hlc).wallTime);
      continue;
    }
    clearedAt = later(clearedAt, p.data.clearedAt);
    nativeClearedAt = later(nativeClearedAt, p.data.nativeClearedAt);
    for (const [device, at] of Object.entries(p.data.clearedBy ?? {})) {
      clearedBy[device] = later(clearedBy[device], at) ?? at;
    }
  }

  const data: HistoryData = { ...base.data };
  delete data.clearedAt;
  delete data.clearedBy;
  delete data.nativeClearedAt;
  if (clearedAt !== undefined) data.clearedAt = clearedAt;
  if (Object.keys(clearedBy).length > 0) data.clearedBy = sortedKeys(clearedBy);
  if (nativeClearedAt !== undefined) data.nativeClearedAt = nativeClearedAt;
  data.visits = mergeVisits(
    lives.flatMap((p) => p.data.visits),
    data,
  );
  return { ...base, data };
}

/**
 * HIS-8: delete a page at `at`. Visits at or before it are dropped, later ones bring the page
 * back. With `fromBrowsers` (HIS-9) every device with history on also removes the page from its
 * browser's own history. Returns new data; a page with no visits left counts as deleted.
 */
export function clearHistoryPage(
  data: HistoryData,
  at: number,
  options: { readonly fromBrowsers?: boolean } = {},
): HistoryData {
  const next: HistoryData = { ...data, clearedAt: Math.max(at, data.clearedAt ?? at) };
  if (options.fromBrowsers === true) {
    next.nativeClearedAt = Math.max(at, data.nativeClearedAt ?? at);
  }
  next.visits = data.visits.filter((v) => !isCleared(v, next));
  return next;
}

/**
 * HIS-10 (ADR-0016): remove one device's visits at or before `at`, keeping the others'. Returns
 * new data; a page with no visits left counts as deleted.
 */
export function clearHistoryDevice(data: HistoryData, deviceId: string, at: number): HistoryData {
  const previous = data.clearedBy?.[deviceId];
  const clearedBy = sortedKeys({
    ...data.clearedBy,
    [deviceId]: Math.max(at, previous ?? at),
  });
  const next: HistoryData = { ...data, clearedBy };
  next.visits = data.visits.filter((v) => !isCleared(v, next));
  return next;
}

/** ADR-0014: a page whose record has no visits left was deleted; lists and search hide it. */
export function isDeletedPage(payload: Payload<HistoryData>): boolean {
  return payload.deleted || payload.data.visits.length === 0;
}

function later(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

/** Same keys in sorted order, so equal records serialize the same on every device. */
function sortedKeys(record: Readonly<Record<string, number>>): Record<string, number> {
  const entries = Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries);
}

function isCleared(visit: Visit, data: HistoryData): boolean {
  if (data.clearedAt !== undefined && visit.time <= data.clearedAt) return true;
  const own = data.clearedBy?.[visit.deviceId];
  return own !== undefined && visit.time <= own;
}

/**
 * Last writer wins for the fields other than visits and the deletion times. A tie is broken by
 * those fields only: visits and deletion times change with every merge, so using them would make the winner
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
  return canonicalJson({
    ...p,
    data: {
      ...p.data,
      visits: undefined,
      clearedAt: undefined,
      clearedBy: undefined,
      nativeClearedAt: undefined,
    },
  });
}

/**
 * Union of the visits not cleared, one per (time, device, transition), the newest
 * `MAX_VISITS_PER_DEVICE` of each device, newest first.
 */
function mergeVisits(all: readonly Visit[], watermarks: HistoryData): Visit[] {
  const byKey = new Map<string, { visit: Visit; json: string }>();
  for (const visit of all) {
    if (isCleared(visit, watermarks)) continue;
    const key = `${String(visit.time)}\u0000${visit.deviceId}\u0000${visit.transition}`;
    const json = canonicalJson(visit);
    const seen = byKey.get(key);
    // Same visit with different unknown fields (from different client versions): pick one
    // deterministically, so every device keeps the same.
    if (seen === undefined || json > seen.json) byKey.set(key, { visit, json });
  }
  const sorted = [...byKey.values()].map((entry) => entry.visit).sort(newestFirst);
  const perDevice = new Map<string, number>();
  return sorted.filter((visit) => {
    const count = perDevice.get(visit.deviceId) ?? 0;
    perDevice.set(visit.deviceId, count + 1);
    return count < MAX_VISITS_PER_DEVICE;
  });
}

function newestFirst(a: Visit, b: Visit): number {
  if (a.time !== b.time) return b.time - a.time;
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  if (a.transition !== b.transition) return a.transition < b.transition ? -1 : 1;
  return 0;
}
