/**
 * `history` collection (HIS-1, HIS-2): one record per normalized URL. The record ID is an HMAC of
 * the normalized URL (`history.historyRecordKey`), so the same page from different browsers
 * merges without the server learning the URL. Version 1 uses URL normalization format v1
 * (ADR-0013); changing the normalization needs a new version.
 */
import { z } from 'zod';
import { defineCollection } from '../payload.ts';
import { browserUrl, deviceId, epochMs } from '../primitives.ts';

/** HIS-2: only the most recent visits are kept per URL. */
export const MAX_VISITS = 50;

export const visit = z.looseObject({
  deviceId,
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
  /** The normalized URL (`history.normalizeHistoryUrl`), the same on every device. */
  url: browserUrl,
  /** The most recent title. */
  title: z.string(),
  /** The newest visits, newest first (`merge.mergeHistory` keeps them sorted and capped). */
  visits: z.array(visit).max(MAX_VISITS),
  /**
   * HIS-8: the record was deleted at this time. Visits at or before it are dropped by the merge,
   * later ones bring the record back. A live record with no visits is a deleted page.
   */
  clearedAt: epochMs.optional(),
});
export type HistoryData = z.infer<typeof historyData>;

export const history = defineCollection({ name: 'history', version: 1, data: historyData });
