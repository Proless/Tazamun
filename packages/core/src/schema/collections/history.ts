/**
 * `history` collection (HIS-1, HIS-2, ADR-0016): one record per browser and page, owned by that
 * browser. The record ID is an HMAC of the device ID and the normalized URL
 * (`history.historyRecordKey`), so the server learns neither the URL nor which browsers visited
 * the same page; clients group pages by the normalized `url` after decryption.
 *
 * Version 2 (ADR-0016). Version 1 was one record per page shared by every browser (ADR-0014); it
 * has no migration, because its records can't be split by browser. Clients ignore version-1
 * records and they expire on the server. URL normalization is format v1 (ADR-0013); changing it
 * needs a new version.
 */
import { z } from 'zod';
import { defineCollection } from '../payload.ts';
import { browserUrl, deviceId, epochMs } from '../primitives.ts';

/** HIS-2: only the most recent visits are kept per browser and page. */
export const MAX_VISITS = 50;

/**
 * A bound on a record's removed ranges, so a payload can't grow without limit. Overlapping and
 * touching ranges are joined (`merge.mergeHistory`), so only removals at separate times count.
 */
export const MAX_REMOVED_RANGES = 500;

/**
 * HIS-8 (ADR-0017): visits from `from` to `to`, both included, were removed from Tazamun. The
 * merge rebuilds ranges as plain `{from, to}` when it joins them, so a new field on a range would
 * be lost by older clients' merges: adding one needs a version bump.
 */
export const removedRange = z
  .looseObject({ from: epochMs, to: epochMs })
  .refine((r) => r.from <= r.to, { error: 'from must not be after to' });
export type RemovedRange = z.infer<typeof removedRange>;

/** One visit by the owning browser. */
export const visit = z.looseObject({
  time: epochMs,
  /**
   * The browser's transition type (`link`, `typed`, `reload`, …). Kept as a string because
   * browsers add values over time; an unknown value must not invalidate the record.
   */
  transition: z.string().min(1).max(32),
  /** HIS-5, PRIV-1: the visit was in a private or incognito window (included by the user's choice). */
  private: z.literal(true).optional(),
});
export type Visit = z.infer<typeof visit>;

export const historyData = z.looseObject({
  /** The browser that owns this record and whose visits it holds (ADR-0016). */
  deviceId,
  /** The normalized URL (`history.normalizeHistoryUrl`): how pages group across browsers. */
  url: browserUrl,
  /** The most recent title. */
  title: z.string(),
  /** The owner's newest visits, newest first (`merge.withVisits` keeps them sorted and capped). */
  visits: z.array(visit).max(MAX_VISITS),
  /**
   * HIS-8 (ADR-0017): time ranges removed from Tazamun, by the owner or by any other browser or
   * the dashboard, sorted and not overlapping. Visits in them are dropped, whichever version of
   * the record stands; later visits bring the page back. Removing a whole page is the range from
   * 0 to the time of removal. A live record with no visits is a removed page.
   */
  removed: z.array(removedRange).max(MAX_REMOVED_RANGES).optional(),
});
export type HistoryData = z.infer<typeof historyData>;

export const history = defineCollection({ name: 'history', version: 2, data: historyData });
