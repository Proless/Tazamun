/**
 * History record IDs (HIS-1, ADR-0016): one record per browser and page,
 * `base64url(HMAC-SHA256(idKey, deviceId + "\n" + normalizedUrl)[0..16])`. The server learns
 * neither the URL nor that two browsers visited the same page.
 */
import { keyedId } from '../crypto/ids.ts';
import { normalizeHistoryUrl } from './url.ts';

export interface HistoryRecordKey {
  /** The record ID of this browser's record for the page. */
  readonly id: string;
  /** The normalized URL, to store as the payload's `url`; it groups the page across browsers. */
  readonly url: string;
}

/**
 * The HMAC input for a history record ID. Device IDs are base64url (no newline), so the input is
 * unambiguous. Modules that derive IDs through the engine (`ctx.keyedId`) pass this.
 */
export function historyIdInput(deviceId: string, normalizedUrl: string): string {
  return `${deviceId}\n${normalizedUrl}`;
}

/**
 * Normalize `url` and derive the record ID of `deviceId`'s record for it, with the account's
 * history ID key (`AccountKeys.historyIdKey()`). Throws `HistoryUrlError` for URLs history doesn't
 * accept.
 */
export async function historyRecordKey(
  idKey: CryptoKey,
  deviceId: string,
  url: string,
): Promise<HistoryRecordKey> {
  const normalized = normalizeHistoryUrl(url);
  return { id: await keyedId(idKey, historyIdInput(deviceId, normalized)), url: normalized };
}
