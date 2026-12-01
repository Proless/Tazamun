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
   * HIS-8: the page was removed from Tazamun at this time, by the owner or by any other browser
   * or the dashboard. Visits at or before it are dropped, whichever version of the record stands;
   * later ones bring the page back. A live record with no visits is a removed page.
   */
  clearedAt: epochMs.optional(),
});
export type HistoryData = z.infer<typeof historyData>;

export const history = defineCollection({ name: 'history', version: 2, data: historyData });
