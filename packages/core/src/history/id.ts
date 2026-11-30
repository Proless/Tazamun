/** History record IDs (HIS-1): `base64url(HMAC-SHA256(idKey, normalizedUrl)[0..16])`. */
import { keyedId } from '../crypto/ids.ts';
import { normalizeHistoryUrl } from './url.ts';

export interface HistoryRecordKey {
  /** The record ID: the same page gives the same ID on every device of the account. */
  readonly id: string;
  /** The normalized URL, to store as the payload's `url`. */
  readonly url: string;
}

/**
 * Normalize `url` and derive its record ID with the account's history ID key
 * (`AccountKeys.historyIdKey()`). Throws `HistoryUrlError` for URLs history doesn't accept.
 */
export async function historyRecordKey(idKey: CryptoKey, url: string): Promise<HistoryRecordKey> {
  const normalized = normalizeHistoryUrl(url);
  return { id: await keyedId(idKey, normalized), url: normalized };
}
