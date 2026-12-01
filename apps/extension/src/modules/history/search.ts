/**
 * History search (HIS-11, HIS-12): the pure parts. Each history record (one browser's history of
 * one page, ADR-0016) becomes one index entry with the words of its title and URL; a search
 * matches entries whose words start with every word of the query, then groups them by page, so a
 * page visited in several browsers shows once with all of them.
 *
 * The IndexedDB side is `search-index.ts`.
 */
import type { schema } from '@tazamun/core';
import type { SyncRecord } from '../../engine/module.ts';

/** Words per entry: titles and URLs rarely have more; a pathological one can't bloat the index. */
export const MAX_TOKENS = 64;
/** Longer words are cut; a prefix of 32 characters is as good as the whole word for search. */
export const MAX_TOKEN_LENGTH = 32;

/** One browser's history of one page, as the search index keeps it. */
export interface IndexEntry {
  /** The record ID. */
  readonly id: string;
  /** The browser (device) whose history this is. */
  readonly deviceId: string;
  /** The normalized URL, shared by every browser's record for the page. */
  readonly url: string;
  readonly title: string;
  /** This browser's latest visit to the page. */
  readonly lastVisit: number;
  /** `-lastVisit`, so the index lists the newest first. */
  readonly rank: number;
  /** This browser's visits kept for the page (at most 50, HIS-2). */
  readonly visits: number;
  /** Whether any of those visits was in a private window (HIS-5). */
  readonly private: boolean;
  /** Lowercase words of the title and URL, for the index. */
  readonly tokens: readonly string[];
}

export interface SearchFilters {
  /** Only these browsers' history; every browser when absent. */
  readonly browsers?: readonly string[];
  /** Only pages visited at or after this time (by the chosen browsers). */
  readonly since?: number;
}

/** A page in the results, with every chosen browser that visited it. */
export interface SearchResult {
  readonly url: string;
  /** The title from the browser that visited the page last. */
  readonly title: string;
  readonly lastVisit: number;
  readonly browsers: readonly { readonly deviceId: string; readonly lastVisit: number }[];
  /** The records behind this result, for removing the page (HIS-8). */
  readonly ids: readonly string[];
  readonly private: boolean;
}

/**
 * Lowercase words (letters and digits of any script), each at most MAX_TOKEN_LENGTH characters,
 * without duplicates, in order of appearance.
 */
export function tokenize(text: string): string[] {
  const words =
    text
      .toLowerCase()
      .normalize('NFKC')
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words.map((w) => w.slice(0, MAX_TOKEN_LENGTH)))];
}

/** Words of a URL: host without `www`, path and query; the scheme says nothing. */
function urlWords(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, '');
    return `${host} ${decodeSafe(parsed.pathname)} ${decodeSafe(parsed.search)}`;
  } catch {
    return url;
  }
}

function decodeSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The index entry for a record, or undefined for a tombstone or a removed page (no visits). */
export function entryFor(record: SyncRecord<schema.HistoryData>): IndexEntry | undefined {
  return record.payload.deleted ? undefined : entryForData(record.id, record.payload.data);
}

/** The index entry for a record's data, or undefined when no visits are left (removed). */
export function entryForData(id: string, data: schema.HistoryData): IndexEntry | undefined {
  const { deviceId, url, title, visits } = data;
  if (visits.length === 0) return undefined;
  const lastVisit = Math.max(...visits.map((v) => v.time));
  return {
    id,
    deviceId,
    url,
    title,
    lastVisit,
    rank: -lastVisit,
    visits: visits.length,
    private: visits.some((v) => v.private === true),
    tokens: tokenize(`${title} ${urlWords(url)}`).slice(0, MAX_TOKENS),
  };
}

/** Every query word is the start of a word of the entry, and the filters hold. */
export function matches(
  entry: IndexEntry,
  query: readonly string[],
  filters: SearchFilters,
): boolean {
  if (filters.browsers !== undefined && !filters.browsers.includes(entry.deviceId)) return false;
  if (filters.since !== undefined && entry.lastVisit < filters.since) return false;
  return query.every((q) => entry.tokens.some((t) => t.startsWith(q)));
}

/**
 * Group matching entries by page, newest first, at most `limit` pages. The title comes from the
 * browser that visited the page last.
 */
export function groupResults(entries: readonly IndexEntry[], limit: number): SearchResult[] {
  const byUrl = new Map<string, IndexEntry[]>();
  for (const entry of entries) {
    const group = byUrl.get(entry.url);
    if (group === undefined) byUrl.set(entry.url, [entry]);
    else group.push(entry);
  }
  const results: SearchResult[] = [];
  for (const [url, group] of byUrl) {
    const sorted = [...group].sort(
      (a, b) => b.lastVisit - a.lastVisit || (a.deviceId < b.deviceId ? -1 : 1),
    );
    const newest = sorted[0];
    if (newest === undefined) continue;
    results.push({
      url,
      title: newest.title,
      lastVisit: newest.lastVisit,
      browsers: sorted.map((e) => ({ deviceId: e.deviceId, lastVisit: e.lastVisit })),
      ids: sorted.map((e) => e.id),
      private: sorted.some((e) => e.private),
    });
  }
  return results
    .sort((a, b) => b.lastVisit - a.lastVisit || (a.url < b.url ? -1 : 1))
    .slice(0, limit);
}
