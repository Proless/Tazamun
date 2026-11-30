/**
 * History URL normalization, format v1 (HIS-1, ADR-0013). The normalized URL is the input of the
 * history record ID and the `url` stored in the payload, so the same page from different browsers
 * becomes one record.
 *
 * This is a stored format: every history record ID depends on it. Changing a rule changes IDs, so
 * it needs a new version, a migration and an ADR. `test/vectors/tazamun-history-url-v1.json`
 * pins it.
 */

/** The version of the rules below. Bump it only together with a migration (rule 4). */
export const URL_NORMALIZATION_VERSION = 1;

/** Schemes history accepts, the same as TAB-3 allows. Anything else never becomes a record. */
export const HISTORY_URL_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:', 'ftp:']);

export class HistoryUrlError extends RangeError {
  readonly reason: 'invalid' | 'scheme';

  constructor(reason: HistoryUrlError['reason']) {
    // Never include the URL itself: it would end up in logs (rule 5).
    super(`URL can't be used for history (${reason})`);
    this.name = 'HistoryUrlError';
    this.reason = reason;
  }
}

/**
 * Normalize a URL as the browser reports it (format v1):
 *
 * 1. Parse it with the WHATWG URL parser, which lowercases the scheme and host, converts
 *    international hosts to punycode, canonicalizes IP addresses, drops the default port,
 *    resolves `.` and `..` segments, turns an empty path into `/`, and percent-encodes
 *    characters such as spaces.
 * 2. Accept only `http`, `https` and `ftp`; throw `HistoryUrlError` for anything else.
 * 3. Drop the user name and password, so credentials in a URL are never synced.
 * 4. Drop the fragment (`#…`).
 * 5. Uppercase the hex digits of percent-escapes (`%c3%a9` becomes `%C3%A9`, RFC 3986 6.2.2.1).
 *
 * Kept as they are: the path's case, a trailing slash, the query (order, tracking parameters and
 * an empty `?`), and a trailing dot in the host. Removing any of them would merge pages that
 * may differ.
 */
export function normalizeHistoryUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new HistoryUrlError('invalid');
  }
  if (!HISTORY_URL_SCHEMES.has(url.protocol)) throw new HistoryUrlError('scheme');
  if (url.hostname === '') throw new HistoryUrlError('invalid');
  url.username = '';
  url.password = '';
  url.hash = '';
  return url.href.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase());
}
