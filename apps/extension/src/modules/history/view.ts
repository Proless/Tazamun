/**
 * Showing history search results (HIS-11, UI-5): in the popup and in the address bar (`tz`).
 * Pages and the background only read the search index; the history module writes it.
 */
import { openSearchIndex } from './search-index.ts';
import type { RemovalRequest } from './removal.ts';
import type { SearchFilters, SearchResult } from './search.ts';

/** Results the popup shows at once. */
export const POPUP_RESULTS = 50;
/** Suggestions the address bar shows; browsers show about six. */
export const OMNIBOX_RESULTS = 6;

/** Date filters the popup offers. */
export const SINCE_CHOICES = ['any', 'day', 'week', 'month'] as const;
export type SinceChoice = (typeof SINCE_CHOICES)[number];

const SINCE_MS: Record<Exclude<SinceChoice, 'any'>, number> = {
  day: 86_400_000,
  week: 7 * 86_400_000,
  month: 30 * 86_400_000,
};

/** The `since` filter for a choice; none for `any`. */
export function sinceFor(choice: SinceChoice, now: number): number | undefined {
  return choice === 'any' ? undefined : now - SINCE_MS[choice];
}

/** Search the index, opening and closing it around the query (pages are short-lived). */
export async function searchHistory(
  text: string,
  filters: SearchFilters,
  limit: number,
): Promise<SearchResult[]> {
  const index = await openSearchIndex();
  try {
    return await index.search(text, filters, limit);
  } finally {
    index.close();
  }
}

/** Chromium's suggestion descriptions are XML: `&`, `<`, `>`, quotes must be escaped. */
function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Address-bar suggestions (UI-5): the URL to open, and the title with the URL. Chromium reads the
 * description as XML with `<url>` and `<dim>` markup; Firefox shows it as plain text.
 */
export function omniboxSuggestions(
  results: readonly SearchResult[],
  firefox: boolean,
): { content: string; description: string }[] {
  return results.map((r) => {
    const title = r.title === '' ? r.url : r.title;
    const description = firefox
      ? `${title} — ${r.url}`
      : `${escapeXml(title)} <dim>—</dim> <url>${escapeXml(r.url)}</url>`;
    return { content: r.url, description };
  });
}

/**
 * What the address bar opens when the user presses Enter: a suggestion (its URL), or for typed
 * words, the best match. Only web URLs, so nothing from the index can open a privileged page.
 */
export async function omniboxTarget(
  text: string,
  search: (text: string) => Promise<readonly SearchResult[]> = (t) => searchHistory(t, {}, 1),
): Promise<string | undefined> {
  const trimmed = text.trim();
  if (isWebUrl(trimmed)) return trimmed;
  const [best] = await search(trimmed);
  return best !== undefined && isWebUrl(best.url) ? best.url : undefined;
}

function isWebUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'ftp:';
  } catch {
    return false;
  }
}

/**
 * The browsers that visited a result, by name, newest first: this one as `thisBrowser`, devices
 * no longer on the account (revoked) as `unknown`.
 */
export function browserNames(
  result: SearchResult,
  devices: readonly { readonly id: string; readonly name: string }[] | undefined,
  selfId: string,
  labels: { readonly thisBrowser: string; readonly unknown: string },
): string[] {
  const names = new Map((devices ?? []).map((d) => [d.id, d.name]));
  return result.browsers.map((b) =>
    b.deviceId === selfId ? labels.thisBrowser : (names.get(b.deviceId) ?? labels.unknown),
  );
}

/**
 * HIS-8: remove a result's page from Tazamun: everything up to `now` in the records shown, which
 * are those of the browsers the search was filtered to (all, when not filtered).
 */
export function removalForResult(result: SearchResult, now: number): RemovalRequest {
  return { from: 0, to: now, browsers: 'all', ids: [...result.ids] };
}
