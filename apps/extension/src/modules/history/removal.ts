/**
 * Removing history from Tazamun (HIS-8, HIS-10, ADR-0016, ADR-0017). Tazamun never writes to a
 * browser's own history (HIS-6); these only change what Tazamun keeps.
 *
 * Pages and the background write these queues; the history module reads them in its next run and
 * removes only what that run handled, in `detectCommitted`, as it does with its cursors.
 *
 * - `historyRemovals` (`storage.local`): the user's removals: a time range, for some browsers or
 *   all, and optionally only some pages. Record IDs, device IDs and times only.
 * - `historyRemovedUrls` (`storage.session`, memory only): URLs this browser reported deleted from
 *   its own history (`onVisitRemoved`). They are pages the user just deleted, so they never touch
 *   the disk.
 * - `historyClearedAll` (`storage.local`): this browser's history was cleared; the user still has
 *   to say whether to remove its history from Tazamun too (HIS-10). A time only.
 */
import type { WxtBrowser } from 'wxt/browser';
import { z } from 'zod';
import { StoredList } from '../../lib/stored-list.ts';
import { merge, type schema } from '@tazamun/core';
import type { SyncRecord } from '../../engine/module.ts';

export const REMOVALS_KEY = 'historyRemovals';
export const REMOVED_URLS_KEY = 'historyRemovedUrls';
export const CLEARED_ALL_KEY = 'historyClearedAll';

/** A bound on memory if the extension can't publish for a long time; the oldest entries go. */
export const REMOVED_URLS_MAX = 5_000;

const time = z.number().int().min(0);

const removal = z.object({
  key: z.string(),
  from: time,
  to: time,
  /** Whose history: device IDs, `self` (this browser, resolved in the run) or every browser. */
  browsers: z.union([z.literal('all'), z.literal('self'), z.array(z.string())]),
  /** Only these records (record IDs); every page when absent. */
  ids: z.array(z.string()).optional(),
});
export type Removal = z.infer<typeof removal>;
export type RemovalRequest = Omit<Removal, 'key'>;

const removedUrl = z.object({ url: z.string().min(1), at: time });
export type RemovedUrl = z.infer<typeof removedUrl>;

const clearedAll = z.object({ at: time });

/**
 * The records a removal changes: live records of the chosen browsers (and pages) with at least one
 * visit in the range. Used for the preview the user confirms and by the run itself, so both agree.
 */
export function affectedRecords(
  records: readonly SyncRecord<schema.HistoryData>[],
  request: RemovalRequest,
  selfId: string,
): SyncRecord<schema.HistoryData>[] {
  const ids = request.ids === undefined ? undefined : new Set(request.ids);
  return records.filter(({ id, payload }) => {
    if (payload.deleted) return false;
    if (ids !== undefined && !ids.has(id)) return false;
    if (!ownedBy(payload.data.deviceId, request.browsers, selfId)) return false;
    return payload.data.visits.some((v) => v.time >= request.from && v.time <= request.to);
  });
}

function ownedBy(owner: string, browsers: Removal['browsers'], selfId: string): boolean {
  if (browsers === 'all') return true;
  if (browsers === 'self') return owner === selfId;
  return browsers.includes(owner);
}

/** Periods the options page offers for removing history (HIS-8). */
export const REMOVAL_PERIODS = ['hour', 'day', 'week', 'month', 'all'] as const;
export type RemovalPeriod = (typeof REMOVAL_PERIODS)[number];

const PERIOD_MS: Record<Exclude<RemovalPeriod, 'all'>, number> = {
  hour: 3_600_000,
  day: 86_400_000,
  week: 7 * 86_400_000,
  month: 28 * 86_400_000,
};

/** The time range of a period ending `now`; `all` is everything up to now. */
export function periodRange(period: RemovalPeriod, now: number): { from: number; to: number } {
  return { from: period === 'all' ? 0 : Math.max(0, now - PERIOD_MS[period]), to: now };
}

/**
 * The preview the user confirms (rule 6): how many pages lose visits. A page visited in several of
 * the chosen browsers counts once.
 */
export function countAffectedPages(
  records: readonly SyncRecord<schema.HistoryData>[],
  request: RemovalRequest,
  selfId: string,
): number {
  const urls = new Set<string>();
  for (const { payload } of affectedRecords(records, request, selfId)) {
    if (!payload.deleted) urls.add(payload.data.url);
  }
  return urls.size;
}

/** HIS-8: `data` with the request's range removed. */
export function applyRemoval(
  data: schema.HistoryData,
  request: RemovalRequest,
): schema.HistoryData {
  return merge.removeHistory(data, { from: request.from, to: request.to });
}

export function removalQueue(browser: WxtBrowser): StoredList<Removal> {
  return new StoredList(browser, 'local', REMOVALS_KEY, z.array(removal));
}

export function removedUrlQueue(browser: WxtBrowser): StoredList<RemovedUrl> {
  return new StoredList(
    browser,
    'session',
    REMOVED_URLS_KEY,
    z.array(removedUrl),
    REMOVED_URLS_MAX,
  );
}

/**
 * HIS-8: remove a time range from Tazamun, for some browsers or all, and optionally only some
 * pages. The history module applies it in its next run; it notices the queue changing.
 */
export async function requestRemoval(browser: WxtBrowser, request: RemovalRequest): Promise<void> {
  if (request.from > request.to) throw new RangeError('from must not be after to');
  await removalQueue(browser).add([{ ...request, key: globalThis.crypto.randomUUID() }]);
}

/** HIS-10: when this browser's history was cleared, while the user hasn't answered yet. */
export async function readClearedAll(browser: WxtBrowser): Promise<number | undefined> {
  const raw = (await browser.storage.local.get(CLEARED_ALL_KEY))[CLEARED_ALL_KEY];
  const parsed = clearedAll.safeParse(raw);
  return parsed.success ? parsed.data.at : undefined;
}

/** HIS-10: remember that this browser's history was cleared at `at`, to ask the user. */
export async function markClearedAll(browser: WxtBrowser, at: number): Promise<void> {
  await browser.storage.local.set({ [CLEARED_ALL_KEY]: { at } });
}

/**
 * HIS-10: after this browser's history was cleared, remove this browser's history up to then
 * from Tazamun too (`remove`), or keep it there (`keep`).
 */
export async function answerClearedAll(
  browser: WxtBrowser,
  choice: 'remove' | 'keep',
): Promise<void> {
  const at = await readClearedAll(browser);
  if (at === undefined) return;
  if (choice === 'remove') await requestRemoval(browser, { from: 0, to: at, browsers: 'self' });
  await browser.storage.local.remove(CLEARED_ALL_KEY);
}

/** HIS-10: calls `listener` whenever the question appears or is answered. Returns the stop function. */
export function watchClearedAll(
  browser: WxtBrowser,
  listener: (at: number | undefined) => void,
): () => void {
  const onChanged = (changes: Record<string, unknown>, area: string) => {
    if (area !== 'local' || !(CLEARED_ALL_KEY in changes)) return;
    void readClearedAll(browser).then(listener);
  };
  browser.storage.onChanged.addListener(onChanged);
  return () => {
    browser.storage.onChanged.removeListener(onChanged);
  };
}
