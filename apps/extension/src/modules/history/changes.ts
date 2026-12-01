/**
 * Turn visits read from the browser into local changes for the history collection (HIS-1, HIS-2,
 * ADR-0016): filter (TAB-3 schemes, PRIV-3 exclusions), normalize, key this browser's record for
 * each page, and add the visits to it. Only records that gain a visit become changes, so re-reading
 * the same visits changes nothing (PERF-5, and safe after a crash before the cursor moved).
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
    const id = await ctx.keyedId(history.historyIdInput(ctx.deviceId, url));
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
  for (const [id, group] of groups) {
    const existing = (await ctx.mirror.get(id))?.payload;
    // A tombstone counts as a removal at its time (HIS-8), as in the merge.
    const previous: schema.HistoryData | undefined =
      existing === undefined
        ? undefined
        : existing.deleted
          ? {
              deviceId: ctx.deviceId,
              url: group.url,
              title: '',
              visits: [],
              clearedAt: hlc.parse(existing.hlc).wallTime,
            }
          : existing.data;
    // An imported visit is a visit this browser may already have recorded with its real
    // transition (history turned off and on again): don't count it twice.
    const known = new Set((previous?.visits ?? []).map((v) => v.time));
    const visits = group.visits.filter(
      (v) => v.transition !== IMPORTED_TRANSITION || !known.has(v.time),
    );
    if (visits.length === 0) continue;
    const next = merge.withVisits(
      previous,
      { deviceId: ctx.deviceId, url: group.url, title: group.title },
      visits,
    );
    // Nothing new survived (already known, or before a removal): no change, not even the title.
    if (merge.jsonEqual(next.visits, previous?.visits ?? [])) continue;
    changes.push({ id, data: next });
  }
  return changes;
}
