/**
 * The history search index in IndexedDB (HIS-12). Its own database, so the engine's store stays
 * generic (rule 2). One object store of index entries (`search.ts`), keyed by record ID, with
 * three indexes: `tokens` (multiEntry: one key per word), `recent` (newest first) and `url`.
 *
 * The history module keeps it up to date: pulled records through `apply`, its own changes after
 * they're committed, and a full rebuild from the mirror when the index is missing, from an older
 * version, or another account's. Pages and the background only read it.
 *
 * A search counts each query word's entries as a prefix in `tokens` (cheap) and intersects the
 * keys of the selective ones (in at most LOOKUP_LIMIT entries), so a rare combination of common
 * words is found at once. Reading whole entries is what costs, so it reads few: a small set of
 * candidates directly, a large one by walking `recent` keys from the newest and reading only the
 * candidates it meets until enough pages match. When every word is common, it walks entries from
 * the newest in batches instead; such matches come early. Either way, the pages found are
 * completed with every chosen browser's entry through `url`.
 */
import type { IdbEnvironment } from '../../engine/idb-store.ts';
import {
  groupResults,
  matches,
  tokenize,
  type IndexEntry,
  type SearchFilters,
  type SearchResult,
} from './search.ts';

const DB_NAME = 'tazamun-history-index';
const DB_VERSION = 1;
const ENTRIES = 'entries';
const META = 'meta';
const META_KEY = 'meta';
/** Bump to rebuild every index after a change to `entryFor` or the tokens. */
export const INDEX_FORMAT = 1;
/** A query word in more entries than this is too common to look up; it's checked on candidates. */
export const LOOKUP_LIMIT = 20_000;
/** Candidates read one by one at most; more are met by walking keys from the newest. */
export const READ_DIRECTLY = 200;
/** Keys read per request when walking keys by recency. */
export const KEY_BATCH = 5_000;
/** Entries read per request when walking by recency. */
export const WALK_BATCH = 500;
/** The upper end of a prefix range: every word starting with the prefix sorts below it. */
const LAST_CHAR = String.fromCharCode(0xffff);

interface IndexMeta {
  readonly format: number;
  /** The account the entries belong to (the engine's mirror is per account). */
  readonly owner: string;
  /** False while a rebuild is under way; the index counts as current only once it's done. */
  readonly complete: boolean;
  /** During a rebuild: the record ID of the last entry written, in ID order. */
  readonly lastId?: string;
}

/** Where a rebuild stands for an account: done, under way (resume after `lastId`), or not started. */
export type BuildState =
  | { readonly status: 'current' }
  | { readonly status: 'building'; readonly lastId: string | undefined }
  | { readonly status: 'missing' };

function promisify<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(request.error ?? new Error('IndexedDB request failed'));
    };
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => {
      resolve();
    };
    tx.onabort = () => {
      reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    };
    tx.onerror = () => {
      reject(tx.error ?? new Error('IndexedDB transaction failed'));
    };
  });
}

const defaultEnv = (): IdbEnvironment => ({
  indexedDB: globalThis.indexedDB,
  IDBKeyRange: globalThis.IDBKeyRange,
});

export async function openSearchIndex(env: IdbEnvironment = defaultEnv()): Promise<SearchIndex> {
  const request = env.indexedDB.open(DB_NAME, DB_VERSION);
  request.onupgradeneeded = () => {
    const db = request.result;
    const entries = db.createObjectStore(ENTRIES, { keyPath: 'id' });
    entries.createIndex('tokens', 'tokens', { multiEntry: true });
    // Newest first, with the ID to page through equal times exactly.
    entries.createIndex('recent', ['rank', 'id']);
    entries.createIndex('url', 'url');
    db.createObjectStore(META);
  };
  return new SearchIndex(await promisify(request), env.IDBKeyRange);
}

export class SearchIndex {
  readonly #db: IDBDatabase;
  readonly #range: typeof IDBKeyRange;

  constructor(db: IDBDatabase, range: typeof IDBKeyRange) {
    this.#db = db;
    this.#range = range;
  }

  close(): void {
    this.#db.close();
  }

  /** Whether the index holds all of `owner`'s entries in the current format. */
  async isCurrent(owner: string): Promise<boolean> {
    return (await this.buildState(owner)).status === 'current';
  }

  /** Where a rebuild for `owner` stands; another account's or format's index counts as missing. */
  async buildState(owner: string): Promise<BuildState> {
    const tx = this.#db.transaction(META, 'readonly');
    const meta = (await promisify(tx.objectStore(META).get(META_KEY))) as IndexMeta | undefined;
    if (meta?.format !== INDEX_FORMAT || meta.owner !== owner) return { status: 'missing' };
    return meta.complete ? { status: 'current' } : { status: 'building', lastId: meta.lastId };
  }

  /** Start a rebuild for `owner`: no entries, and not current until `finishBuild`. */
  async startBuild(owner: string): Promise<void> {
    const tx = this.#db.transaction([ENTRIES, META], 'readwrite');
    tx.objectStore(ENTRIES).clear();
    const meta: IndexMeta = { format: INDEX_FORMAT, owner, complete: false };
    tx.objectStore(META).put(meta, META_KEY);
    await done(tx);
  }

  /**
   * Write one batch of a rebuild and remember its last record ID in the same transaction, so an
   * interrupted rebuild continues after it (Firefox stops an idle event page after about 30 s).
   */
  async addBatch(entries: readonly IndexEntry[], lastId: string): Promise<void> {
    const tx = this.#db.transaction([ENTRIES, META], 'readwrite');
    const store = tx.objectStore(ENTRIES);
    for (const entry of entries) store.put(entry);
    const meta = tx.objectStore(META);
    const get = meta.get(META_KEY);
    get.onsuccess = () => {
      const current = get.result as IndexMeta | undefined;
      if (current !== undefined) meta.put({ ...current, lastId } satisfies IndexMeta, META_KEY);
    };
    await done(tx);
  }

  /** The rebuild is done: the index is current. */
  async finishBuild(owner: string): Promise<void> {
    const tx = this.#db.transaction(META, 'readwrite');
    const meta: IndexMeta = { format: INDEX_FORMAT, owner, complete: true };
    tx.objectStore(META).put(meta, META_KEY);
    await done(tx);
  }

  /** Replace everything with `entries` of `owner` (tests and small indexes). */
  async rebuild(owner: string, entries: readonly IndexEntry[]): Promise<void> {
    await this.startBuild(owner);
    const last = entries.at(-1);
    if (last !== undefined) await this.addBatch(entries, last.id);
    await this.finishBuild(owner);
  }

  /** Add or replace `puts` and remove the entries of `deletes` (record IDs), in one transaction. */
  async update(puts: readonly IndexEntry[], deletes: readonly string[]): Promise<void> {
    if (puts.length === 0 && deletes.length === 0) return;
    const tx = this.#db.transaction(ENTRIES, 'readwrite');
    const store = tx.objectStore(ENTRIES);
    for (const id of deletes) store.delete(id);
    for (const entry of puts) store.put(entry);
    await done(tx);
  }

  /** HIS-11: pages matching `text` and `filters`, newest first, at most `limit`. */
  async search(text: string, filters: SearchFilters, limit: number): Promise<SearchResult[]> {
    const query = tokenize(text);
    const tx = this.#db.transaction(ENTRIES, 'readonly');
    const store = tx.objectStore(ENTRIES);
    const found =
      (await this.#byWords(store, query, filters, limit)) ??
      (await this.#byRecency(store, query, filters, limit));
    const pages = groupResults(found, limit);
    // Complete each page with every chosen browser's entry, which a walk may not have reached.
    const complete = await Promise.all(
      pages.map((page) => promisify(store.index('url').getAll(page.url)) as Promise<IndexEntry[]>),
    );
    return groupResults(
      complete.flat().filter((e) => matches(e, [], filters)),
      limit,
    );
  }

  /**
   * The entries matching the query, found through its selective words: those in at most
   * LOOKUP_LIMIT entries. Their keys are intersected (keys are cheap; whole entries are not).
   * Few candidates are read directly; many are met by walking keys from the newest and reading
   * only candidates, until enough pages match. Undefined when no word is selective: walk entries
   * by recency instead, where matches for such common words come early.
   */
  async #byWords(
    store: IDBObjectStore,
    query: readonly string[],
    filters: SearchFilters,
    limit: number,
  ): Promise<IndexEntry[] | undefined> {
    const tokens = store.index('tokens');
    const ranges = query.map((word) => this.#range.bound(word, `${word}${LAST_CHAR}`));
    const counts = await Promise.all(ranges.map((range) => promisify(tokens.count(range))));
    const selective = ranges.filter((_, i) => (counts[i] ?? 0) <= LOOKUP_LIMIT);
    if (selective.length === 0) return undefined;
    const keySets = (
      await Promise.all(selective.map((range) => promisify(tokens.getAllKeys(range))))
    )
      .map((keys) => new Set(keys as string[]))
      .sort((a, b) => a.size - b.size);
    const [smallest, ...others] = keySets;
    const candidates = new Set(
      [...(smallest ?? [])].filter((key) => others.every((set) => set.has(key))),
    );
    if (candidates.size <= READ_DIRECTLY) {
      const entries = await this.#read(store, [...candidates]);
      return entries.filter((e) => matches(e, query, filters));
    }
    return this.#walkCandidates(store, candidates, query, filters, limit);
  }

  /** Walk keys from the newest visit, reading only `candidates`, until `limit` pages match. */
  async #walkCandidates(
    store: IDBObjectStore,
    candidates: ReadonlySet<string>,
    query: readonly string[],
    filters: SearchFilters,
    limit: number,
  ): Promise<IndexEntry[]> {
    const recent = store.index('recent');
    const found: IndexEntry[] = [];
    const urls = new Set<string>();
    let after: [number, string] | undefined;
    let left = candidates.size;
    while (left > 0) {
      const keys = (await promisify(
        recent.getAllKeys(this.#recentRange(after, filters), KEY_BATCH),
      )) as string[];
      const wanted = keys.filter((key) => candidates.has(key));
      left -= wanted.length;
      // In small groups, so reading stops soon after enough pages match.
      for (let i = 0; i < wanted.length; i += READ_DIRECTLY) {
        for (const entry of await this.#read(store, wanted.slice(i, i + READ_DIRECTLY))) {
          if (!matches(entry, query, filters)) continue;
          found.push(entry);
          urls.add(entry.url);
        }
        if (urls.size >= limit) return found;
      }
      const lastKey = keys.at(-1);
      if (keys.length < KEY_BATCH || lastKey === undefined) return found;
      const [last] = await this.#read(store, [lastKey]);
      if (last === undefined) return found;
      after = [last.rank, last.id];
    }
    return found;
  }

  /** `recent` from just after `after` (newest first), and not older than `filters.since`. */
  #recentRange(
    after: [number, string] | undefined,
    filters: SearchFilters,
  ): IDBKeyRange | undefined {
    const upper = filters.since === undefined ? undefined : [-filters.since, LAST_CHAR];
    if (after === undefined) {
      return upper === undefined ? undefined : this.#range.upperBound(upper);
    }
    return upper === undefined
      ? this.#range.lowerBound(after, true)
      : this.#range.bound(after, upper, true, false);
  }

  /** The entries of `keys`, in that order; one request each, in one transaction. */
  async #read(store: IDBObjectStore, keys: readonly string[]): Promise<IndexEntry[]> {
    const entries = await Promise.all(
      keys.map((key) => promisify(store.get(key)) as Promise<IndexEntry | undefined>),
    );
    // Same transaction, so every key has its entry; the check keeps the type honest.
    return entries.filter((e): e is IndexEntry => e !== undefined);
  }

  /**
   * Walk entries from the newest visit, WALK_BATCH at a time (one request each, far faster than a
   * cursor step per entry), until `limit` pages match or the `since` filter ends the walk.
   */
  async #byRecency(
    store: IDBObjectStore,
    query: readonly string[],
    filters: SearchFilters,
    limit: number,
  ): Promise<IndexEntry[]> {
    const recent = store.index('recent');
    const found: IndexEntry[] = [];
    const urls = new Set<string>();
    let after: [number, string] | undefined;
    for (;;) {
      const range = after === undefined ? undefined : this.#range.lowerBound(after, true);
      const batch = (await promisify(recent.getAll(range, WALK_BATCH))) as IndexEntry[];
      for (const entry of batch) {
        if (filters.since !== undefined && entry.lastVisit < filters.since) return found;
        if (!matches(entry, query, filters)) continue;
        found.push(entry);
        urls.add(entry.url);
        if (urls.size >= limit) return found;
      }
      const last = batch.at(-1);
      if (batch.length < WALK_BATCH || last === undefined) return found;
      after = [last.rank, last.id];
    }
  }
}
