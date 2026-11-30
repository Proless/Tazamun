/**
 * History retention (HIS-7). A record expires `retentionDays` after its latest visit, or after its
 * deletion time (`clearedAt` or a device's `clearedBy`, ADR-0014, ADR-0016) when that is later: by then any visit the deletion
 * removed has expired too, so the record can't come back.
 */
import type { HistoryData } from '../schema/index.ts';

export const DAY_MS = 86_400_000;

/** HIS-7: the default retention, one year. */
export const DEFAULT_RETENTION_DAYS = 365;

/**
 * When a history record expires, in ms since the epoch, or undefined to keep it forever
 * (`retentionDays` 0). Throws RangeError for a negative or fractional number of days.
 */
export function historyExpiry(data: HistoryData, retentionDays: number): number | undefined {
  if (!Number.isInteger(retentionDays) || retentionDays < 0) {
    throw new RangeError('retentionDays must be a whole number of days, 0 or more');
  }
  if (retentionDays === 0) return undefined;
  let latest = data.clearedAt ?? 0;
  for (const at of Object.values(data.clearedBy ?? {})) latest = Math.max(latest, at);
  for (const visit of data.visits) latest = Math.max(latest, visit.time);
  return latest + retentionDays * DAY_MS;
}
