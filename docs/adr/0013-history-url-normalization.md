# 0013. History URL normalization, format v1

- Status: Accepted; the record ID includes the device ID since [0016](0016-browser-centric-view.md)
- Date: 2026-11-30

## Context

HIS-1 gives each page one history record, with the ID `HMAC-SHA256(idKey, normalizedUrl)`. The normalization decides which visits merge into one record. If it is too loose, different pages share a record. If it is too strict, the same page splits between browsers. Every record ID depends on it, so it can't change without re-keying every history record. That makes it a stored format, like the HLC and the crypto parameters.

Browsers report URLs that have already been parsed by their own WHATWG-style parsers. These mostly agree on scheme and host case, ports, dot segments and punycode. They don't agree on fragments (they're part of the visited URL), and they keep percent-escapes as the page wrote them (`%c3%a9` or `%C3%A9`).

## Decision

`normalizeHistoryUrl` in `packages/core/src/history/url.ts` defines format v1:

1. Parse with the WHATWG `URL` parser (Node and browsers share it). It lowercases scheme and host, converts international hosts to punycode, canonicalizes IPv4 and IPv6 addresses, drops the default port, resolves `.` and `..`, turns an empty path into `/`, and percent-encodes characters such as spaces and non-ASCII.
2. Accept only `http`, `https` and `ftp`, the schemes TAB-3 allows. Throw `HistoryUrlError` for anything else, and for unparseable input.
3. Drop the user name and password. A URL with credentials must never be synced (passwords are out of scope, SRS 1.2).
4. Drop the fragment. `#section` links within one page are one page.
5. Uppercase the hex digits of percent-escapes (RFC 3986 6.2.2.1). This is lossless.

Deliberately **kept**: the path's case, trailing slashes, the whole query (order, empty `?`, and tracking parameters such as `utm_*`), and a trailing dot in the host. Unreserved percent-escapes (`%7E`) are not decoded. Each of these can tell different pages apart, or would need site-specific knowledge. Stripping tracking parameters is lossy and can be done at display time instead.

The payload's `url` is the normalized URL, so all devices agree on it. Opening a history entry therefore loses the fragment.

The HMAC input is the normalized URL alone, with no version prefix, as SRS HIS-1 says. The version (`URL_NORMALIZATION_VERSION = 1`) is tied to `history` collection version 1. `test/vectors/tazamun-history-url-v1.json` pins the rules and the resulting IDs.

## Consequences

- Visits to the same page from Chrome, Edge and Firefox merge, including when only the fragment, the default port, credentials or the case of escapes differ.
- Pages that differ only in tracking parameters stay separate records. That's more records, but nothing is lost.
- A browser whose parser disagrees with WHATWG on some URL splits that page into two records. Nothing is lost, and the vectors run in Node, Chromium and Firefox to catch it.
- Changing any rule changes record IDs. A format v2 needs a new ADR, a `history` collection version bump, and a migration that re-keys records and tombstones the old IDs.
