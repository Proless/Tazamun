/**
 * Turn visits read from the browser into local changes for the history collection (HIS-1, HIS-2):
 * filter (TAB-3 schemes, PRIV-3 exclusions), normalize, key, and merge with the mirror. Only
 * records that gain a visit become changes, so re-reading the same visits changes nothing (PERF-5,
 * and safe after a crash before the cursor moved).
 */
import { history, hlc, merge, type schema } from '@tazamun/core';
import type { DetectContext, LocalChange } from '../../engine/module.ts';
import { isSyncableUrl, type Exclusion } from '../../lib/exclusions.ts';

/**
 * HIS-3: the import reads only `history.search` (no `getVisits` per URL), which gives the last
 * visit but not how the page was reached. Imported visits get this transition.
 */
export const IMPORTED_TRANSITION = 'imported';

export interface BrowserVisits {
  readonly url: string;
  readonly title: string;
  readonly visits: readonly schema.Visit[];
}

interface Group {
  url: string;
  title: string;
  titleTime: number;
  visits: schema.Visit[];
}

export async function historyChanges(
  entries: readonly BrowserVisits[],
  ctx: DetectContext<schema.HistoryData>,
  exclusions: readonly Exclusion[],
): Promise<LocalChange<schema.HistoryData>[]> {
  // Several browser URLs can normalize to one record (fragments, default ports): group first.
  const groups = new Map<string, Group>();
  for (const entry of entries) {
    if (entry.visits.length === 0 || !isSyncableUrl(entry.url, exclusions)) continue;
    let url: string;
    try {
      url = history.normalizeHistoryUrl(entry.url);
    } catch {
      continue;
    }
    const id = await ctx.keyedId(url);
    const latest = Math.max(...entry.visits.map((v) => v.time));
    const group = groups.get(id) ?? { url, title: '', titleTime: -1, visits: [] };
    group.visits.push(...entry.visits);
    if (entry.title !== '' && latest > group.titleTime) {
      group.title = entry.title;
      group.titleTime = latest;
    }
    groups.set(id, group);
  }

  const changes: LocalChange<schema.HistoryData>[] = [];
  const zero = hlc.serialize({ wallTime: 0, counter: 0, deviceId: ctx.deviceId });
  for (const [id, group] of groups) {
    const existing = (await ctx.mirror.get(id))?.payload;
    const previous = existing === undefined || existing.deleted ? undefined : existing.data;
    // An imported visit is a visit this device may already have recorded with its real
    // transition (history turned off and on again): don't count it twice.
    const own = new Set(
      (previous?.visits ?? []).filter((v) => v.deviceId === ctx.deviceId).map((v) => v.time),
    );
    const visits = group.visits.filter(
      (v) => v.transition !== IMPORTED_TRANSITION || !own.has(v.time),
    );
    if (visits.length === 0) continue;
    const merged = merge.mergeHistory(existing, {
      v: 1,
      deleted: false,
      hlc: existing?.hlc ?? zero,
      data: { url: group.url, title: group.title, visits },
    });
    if (merged.deleted) continue;
    // Nothing new survived (already known, or before a deletion): no change, not even the title.
    if (merge.jsonEqual(merged.data.visits, previous?.visits ?? [])) continue;
    const title = group.title !== '' ? group.title : (previous?.title ?? '');
    changes.push({ id, data: { ...merged.data, url: group.url, title } });
  }
  return changes;
}
