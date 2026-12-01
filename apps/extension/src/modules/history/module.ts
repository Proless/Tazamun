/**
 * The history module (SRS 3.4, HIS-1…4, ADR-0005, ADR-0016). Each browser publishes one record
 * per page it visited, keyed with the account's ID key from its device ID and the normalized URL,
 * holding only its own visits. The newer version of a record stands, with removed time ranges
 * united (`merge.mergeHistory`, ADR-0017). Other browsers' history is kept in the mirror; Tazamun never writes
 * to the browser's own history (HIS-6): `apply` only updates the search index (HIS-12).
 *
 * Each run reads the browser from two cursors (`state.ts`), moved only after the engine committed
 * what they produced (`detectCommitted`):
 * - capture (HIS-4): pages visited since `captureFrom`, with their visits from `getVisits`. Few per
 *   run, so `getVisits` per URL is fine here. `onVisited` only schedules a run (rule 4); a run
 *   after the worker slept still finds every visit.
 * - import (HIS-3): one chunk of the last N days from `history.search` alone, newest first, one
 *   visit per page at its last visit time. While it isn't done, the module asks for another run;
 *   the debounce between runs keeps the browser responsive (PERF-3).
 *
 * Removals (HIS-8, HIS-10, ADR-0017, `removal.ts`): the user's removals and the pages this browser
 * deleted from its own history are applied to the records first; the capture then merges with the
 * result. They only change what Tazamun keeps: the browser's own history is never written.
 *
 * Private windows (HIS-5, PRIV-1): browsers don't record them in their history. Only when the user
 * turned on *Include private windows* for history, page loads in private windows are queued from
 * `tabs.onUpdated` in memory (`private.ts`) and published with `private: true`; otherwise they never
 * reach this module.
 */
import type { WxtBrowser } from 'wxt/browser';
import { history, merge, schema } from '@tazamun/core';
import { getSettings } from '../../account/store.ts';
import type {
  Capability,
  DetectContext,
  LocalChange,
  MirrorView,
  SyncModule,
  SyncRecord,
} from '../../engine/module.ts';
import { isSyncableUrl, parseExclusions, type Exclusion } from '../../lib/exclusions.ts';
import { IMPORTED_TRANSITION, historyChanges, type BrowserVisits } from './changes.ts';
import {
  REMOVALS_KEY,
  affectedRecords,
  applyRemoval,
  markClearedAll,
  removalQueue,
  removedUrlQueue,
  type Removal,
  type RemovedUrl,
} from './removal.ts';
import { PrivateQueue, isPrivatePageLoad, type UpdatedTab } from './private.ts';
import { historyCapability } from '../capabilities.ts';
import { entryFor, entryForData } from './search.ts';
import { openSearchIndex, type SearchIndex } from './search-index.ts';
import { initialState, loadState, saveState, type HistoryState } from './state.ts';

/** Visits come in bursts (redirects, a page and its frames); also the pause between import chunks. */
export const HISTORY_DEBOUNCE_MS = 2_000;
/**
 * PERF-3: the pause between import chunks. Long enough for the browser to stay responsive (each
 * chunk is mostly waiting on IndexedDB, crypto and the network), short enough that the pause
 * doesn't dominate: measured at 50,000 entries in Chromium, a 2 s pause was more than half the
 * import's time.
 */
export const IMPORT_PAUSE_MS = 250;
/** HIS-12: records per transaction when the search index is rebuilt from the mirror. */
export const REBUILD_BATCH = 2_000;
/** HIS-3, PERF-3: history entries per import run. */
export const IMPORT_CHUNK = 1_000;
/** HIS-4: pages per capture run; far more than anyone visits between two runs. */
export const CAPTURE_MAX_RESULTS = 10_000;

/**
 * HIS-10: a page deleted from the browser's history counts only if this browser visited it this
 * recently. Browsers also delete old pages on their own (expiry), and Chromium reports those to
 * extensions like any deletion; they must stay in Tazamun, which has its own retention (HIS-7).
 */
export const REMOVAL_RECENT_DAYS = 30;

type HistoryApi = Pick<
  NonNullable<WxtBrowser['history']>,
  'search' | 'getVisits' | 'onVisited' | 'onVisitRemoved'
>;

interface Pending {
  /** Undefined when the run had no history API, so it read nothing from the browser. */
  readonly state: HistoryState | undefined;
  readonly privateVisits: number;
  readonly removals: readonly Removal[];
  readonly removedUrls: readonly RemovedUrl[];
  /** The changes of the run, for the search index once they're committed. */
  readonly changes: readonly LocalChange<schema.HistoryData>[];
}

export class HistoryModule implements SyncModule<schema.HistoryData> {
  readonly collection = schema.COLLECTIONS.history;
  readonly debounceMs = HISTORY_DEBOUNCE_MS;
  readonly #browser: WxtBrowser;
  readonly #now: () => number;
  #notify: ((delayMs?: number) => void) | undefined;
  #listening = false;
  /** The cursors and queue entries of the last detect, settled once the engine committed. */
  #pending: Pending | undefined;
  readonly #private: PrivateQueue;
  readonly #removals: ReturnType<typeof removalQueue>;
  readonly #removedUrls: ReturnType<typeof removedUrlQueue>;

  readonly #openIndex: () => Promise<SearchIndex>;
  #index: Promise<SearchIndex> | undefined;

  constructor(
    browser: WxtBrowser,
    now: () => number = () => Date.now(),
    openIndex: () => Promise<SearchIndex> = () => openSearchIndex(),
  ) {
    this.#browser = browser;
    this.#now = now;
    this.#openIndex = openIndex;
    this.#private = new PrivateQueue(browser);
    this.#removals = removalQueue(browser);
    this.#removedUrls = removedUrlQueue(browser);
  }

  async detectLocalChanges(
    ctx: DetectContext<schema.HistoryData>,
  ): Promise<LocalChange<schema.HistoryData>[]> {
    this.#pending = undefined;
    const settings = await getSettings(this.#browser);
    const exclusions = parseExclusions(settings.exclusions);
    // Without the optional permission (or on Firefox for Android) there is no history API.
    const api = this.#api();

    // HIS-8, HIS-10: removals first; the capture below merges with their result.
    const edits = new Edits(ctx.mirror);
    const removals = await this.#removals.read();
    await this.#applyRemovals(removals, ctx, edits);
    const removedUrls = api === undefined ? [] : await this.#removedUrls.read();
    if (api !== undefined) await this.#applyDeleted(removedUrls, api, ctx, edits, exclusions);
    const removalChanges = edits.changes();
    await this.#ensureIndex(ctx);
    if (api === undefined) {
      this.#pending = {
        state: undefined,
        privateVisits: 0,
        removals,
        removedUrls,
        changes: removalChanges,
      };
      return removalChanges;
    }

    const scope = { accountId: ctx.accountId, deviceId: ctx.deviceId };
    const retention = settings.historyRetentionDays;
    // HIS-7: no point importing what would expire at once.
    const importDays =
      retention === 0
        ? settings.historyImportDays
        : Math.min(settings.historyImportDays, retention);
    const state =
      (await loadState(this.#browser, scope)) ?? initialState(scope, this.#now(), importDays);

    const entries: BrowserVisits[] = [];
    const captureFrom = await this.#capture(api, state.captureFrom, entries);
    const imported = state.import.done
      ? state.import
      : await this.#importChunk(api, state.import, entries);

    // HIS-5, PRIV-1: private-window visits only while the user includes them; otherwise drop any
    // that were queued before the switch went off.
    let privateVisits = 0;
    if (settings.includePrivate.history) {
      const queued = await this.#private.read();
      privateVisits = queued.length;
      for (const v of queued) {
        entries.push({
          url: v.url,
          title: v.title,
          visits: [{ time: v.time, transition: 'link', private: true }],
        });
      }
    } else {
      await this.#private.clear();
    }

    // HIS-7: visits already past retention are never published.
    const cutoff = retention === 0 ? -1 : this.#now() - retention * history.DAY_MS;
    const current = entries.map((e) => ({ ...e, visits: e.visits.filter((v) => v.time > cutoff) }));
    const captured = await historyChanges(current, { ...ctx, mirror: edits.view() }, exclusions);
    // A page both removed and visited in this run: the capture merged with the removal already.
    const byId = new Map(removalChanges.map((c) => [c.id, c]));
    for (const change of captured) byId.set(change.id, change);
    const changes = [...byId.values()];
    this.#pending = {
      state: { ...state, captureFrom, import: imported },
      privateVisits,
      removals,
      removedUrls,
      changes,
    };
    return changes;
  }

  async detectCommitted(): Promise<void> {
    const pending = this.#pending;
    this.#pending = undefined;
    if (pending === undefined) return;
    await this.#indexChanges(pending.changes);
    const handled = new Set(pending.removals.map((r) => r.key));
    await this.#removals.remove((r) => handled.has(r.key));
    if (pending.removedUrls.length > 0) {
      const urls = new Set(pending.removedUrls.map((r) => `${String(r.at)} ${r.url}`));
      await this.#removedUrls.remove((r) => urls.has(`${String(r.at)} ${r.url}`));
    }
    const { state } = pending;
    if (state === undefined) return;
    await saveState(this.#browser, state);
    await this.#private.consume(pending.privateVisits);
    // HIS-3: the next chunk after the debounce, not in this run, so the browser stays responsive.
    if (!state.import.done) this.#notify?.(IMPORT_PAUSE_MS);
  }

  /**
   * MOB-2, MOB-5: `write` with the `history` API, `read` without it (Firefox for Android, or no
   * access granted yet): then it records no visits but pulls, indexes and searches the others'.
   */
  capability(): Capability {
    return historyCapability(this.#browser);
  }

  merge(
    local: schema.Payload<schema.HistoryData> | undefined,
    remote: schema.Payload<schema.HistoryData>,
  ): schema.Payload<schema.HistoryData> {
    return merge.mergeHistory(local, remote);
  }

  /** HIS-7: a record expires `historyRetentionDays` after its latest visit or removal. */
  async expiry(): Promise<(payload: schema.LivePayload<schema.HistoryData>) => number | undefined> {
    const { historyRetentionDays } = await getSettings(this.#browser);
    return (payload) => history.historyExpiry(payload.data, historyRetentionDays);
  }

  /**
   * HIS-6: synced visits are never written into the browser's history. Records that changed
   * through a pull (or were dropped as expired or unreadable) update the search index (HIS-12).
   */
  async apply(records: SyncRecord<schema.HistoryData>[]): Promise<void> {
    const puts = [];
    const deletes = [];
    for (const record of records) {
      const entry = entryFor(record);
      if (entry === undefined) deletes.push(record.id);
      else puts.push(entry);
    }
    await (await this.#searchIndex()).update(puts, deletes);
  }

  /** HIS-12: this browser's own changes, once they're committed. */
  async #indexChanges(changes: readonly LocalChange<schema.HistoryData>[]): Promise<void> {
    const puts = [];
    const deletes = [];
    for (const change of changes) {
      const entry = change.deleted === true ? undefined : entryForData(change.id, change.data);
      if (entry === undefined) deletes.push(change.id);
      else puts.push(entry);
    }
    await (await this.#searchIndex()).update(puts, deletes);
  }

  /**
   * HIS-12: build the index from the mirror when it's missing, from an older format, or another
   * account's (the engine clears its mirror for a new account). Once per account and format.
   * In batches of REBUILD_BATCH records in ID order, each its own transaction, saving where it
   * got to: 100,000 entries take 40 s in Firefox, and Firefox may stop the event page midway. An
   * interrupted rebuild continues after its last batch on the next run.
   */
  async #ensureIndex(ctx: DetectContext<schema.HistoryData>): Promise<void> {
    const index = await this.#searchIndex();
    const state = await index.buildState(ctx.accountId);
    if (state.status === 'current') return;
    if (state.status === 'missing') await index.startBuild(ctx.accountId);
    const after = state.status === 'building' ? state.lastId : undefined;
    const records = (await ctx.mirror.all())
      .filter((r) => after === undefined || r.id > after)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (let i = 0; i < records.length; i += REBUILD_BATCH) {
      const batch = records.slice(i, i + REBUILD_BATCH);
      const last = batch.at(-1);
      if (last === undefined) continue;
      const entries = [];
      for (const record of batch) {
        const entry = entryFor(record);
        if (entry !== undefined) entries.push(entry);
      }
      await index.addBatch(entries, last.id);
    }
    await index.finishBuild(ctx.accountId);
  }

  #searchIndex(): Promise<SearchIndex> {
    this.#index ??= this.#openIndex();
    return this.#index;
  }

  /**
   * `onVisited` only schedules a run. The `history` API exists only once the optional permission
   * is granted, so the listener is added then too, without waiting for a restart.
   */
  watch(notify: (delayMs?: number) => void): void {
    this.#notify = notify;
    this.#listen();
    // HIS-5: private windows aren't in the browser's history; their page loads come from tabs.
    this.#browser.tabs.onUpdated.addListener((_id, change, tab) => {
      if (isPrivatePageLoad(change, tab)) void this.#queuePrivate(tab, notify);
    });
    // HIS-8: a page asked for a removal; apply it soon.
    this.#browser.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && REMOVALS_KEY in changes) notify();
    });
    // WXT's fake browser has no `permissions` API (apps/extension/CLAUDE.md).
    const permissions = (this.#browser as { permissions?: Partial<WxtBrowser['permissions']> })
      .permissions;
    permissions?.onAdded?.addListener((added) => {
      if (added.permissions?.includes('history') === true) {
        this.#listen();
        notify();
      }
    });
  }

  /** Queue a private page load, only if history and its private switch are on (PRIV-1). */
  async #queuePrivate(tab: UpdatedTab, notify: (delayMs?: number) => void): Promise<void> {
    const settings = await getSettings(this.#browser);
    if (!settings.modules.history || !settings.includePrivate.history || tab.url === undefined) {
      return;
    }
    await this.#private.add({ url: tab.url, title: tab.title ?? '', time: this.#now() });
    notify();
  }

  #listen(): void {
    const api = this.#api();
    if (api === undefined || this.#listening || this.#notify === undefined) return;
    const notify = this.#notify;
    api.onVisited.addListener(() => {
      notify();
    });
    // HIS-10: only queued here; the run decides what it means (rule 4).
    api.onVisitRemoved.addListener((removed) => {
      void this.#onDeleted(removed, notify);
    });
    this.#listening = true;
  }

  async #onDeleted(
    removed: { allHistory: boolean; urls?: string[] | undefined },
    notify: (delayMs?: number) => void,
  ): Promise<void> {
    const settings = await getSettings(this.#browser);
    if (!settings.modules.history) return;
    const at = this.#now();
    // HIS-10: clearing all history removes nothing from Tazamun by itself; the user is asked.
    if (removed.allHistory) {
      await markClearedAll(this.#browser, at);
      return;
    }
    const urls = removed.urls ?? [];
    if (urls.length === 0) return;
    await this.#removedUrls.add(urls.map((url) => ({ url, at })));
    notify();
  }

  /** HIS-8: the user's removals, over every record in the mirror. */
  async #applyRemovals(
    removals: readonly Removal[],
    ctx: DetectContext<schema.HistoryData>,
    edits: Edits,
  ): Promise<void> {
    if (removals.length === 0) return;
    const records = await edits.all();
    for (const removal of removals) {
      for (const { id, payload } of affectedRecords(records, removal, ctx.deviceId)) {
        if (payload.deleted) continue;
        edits.set(id, applyRemoval(payload.data, removal));
      }
    }
  }

  /**
   * HIS-10: a page deleted from this browser's own history leaves this browser's history in
   * Tazamun too: its own record, up to the deletion. Other browsers' records stay.
   */
  async #applyDeleted(
    deleted: readonly RemovedUrl[],
    api: HistoryApi,
    ctx: DetectContext<schema.HistoryData>,
    edits: Edits,
    exclusions: readonly Exclusion[],
  ): Promise<void> {
    const recent = this.#now() - REMOVAL_RECENT_DAYS * history.DAY_MS;
    for (const { url, at } of deleted) {
      if (!isSyncableUrl(url, exclusions)) continue;
      let normalized: string;
      try {
        normalized = history.normalizeHistoryUrl(url);
      } catch {
        continue;
      }
      // Rule 4: the event says "look again". Still in the browser's history: nothing to do.
      if ((await api.getVisits({ url })).length > 0) continue;
      const id = await ctx.keyedId(history.historyIdInput(ctx.deviceId, normalized));
      const data = await edits.get(id);
      if (data === undefined || data.visits.length === 0) continue;
      // Not visited here lately: likely the browser expiring old history, not the user.
      if (!data.visits.some((v) => v.time >= recent)) continue;
      edits.set(id, merge.removeHistory(data, { from: 0, to: at }));
    }
  }

  #api(): HistoryApi | undefined {
    const api = (this.#browser as { history?: HistoryApi }).history;
    return typeof api?.search === 'function' ? api : undefined;
  }

  /** HIS-4: visits at or after `from`. Returns the new cursor. */
  async #capture(api: HistoryApi, from: number, out: BrowserVisits[]): Promise<number> {
    let cursor = from;
    const items = await api.search({ text: '', startTime: from, maxResults: CAPTURE_MAX_RESULTS });
    for (const item of items) {
      if (item.url === undefined) continue;
      const visits: schema.Visit[] = [];
      for (const visit of await api.getVisits({ url: item.url })) {
        if (visit.visitTime === undefined) continue;
        const time = Math.floor(visit.visitTime);
        if (time < from) continue;
        visits.push({
          time,
          transition: visit.transition,
        });
        // Visits at the cursor are read again next time; the merge drops them as known.
        cursor = Math.max(cursor, time);
      }
      out.push({ url: item.url, title: item.title ?? '', visits });
    }
    return cursor;
  }

  /** HIS-3: the next chunk of the import window, newest first. Returns the new import state. */
  async #importChunk(
    api: HistoryApi,
    window: HistoryState['import'],
    out: BrowserVisits[],
  ): Promise<HistoryState['import']> {
    const items = await api.search({
      text: '',
      startTime: window.start,
      endTime: window.end,
      maxResults: IMPORT_CHUNK,
    });
    let imported = 0;
    for (const item of items) {
      if (item.url === undefined || item.lastVisitTime === undefined) continue;
      const time = Math.floor(item.lastVisitTime);
      // The page's last visit is after this window: it was imported with the window holding it,
      // or the capture has it (visited after the import began). Chrome reports these here too,
      // because an older visit falls in this window.
      if (time >= window.end) continue;
      imported++;
      out.push({
        url: item.url,
        title: item.title ?? '',
        visits: [{ time, transition: IMPORTED_TRANSITION }],
      });
    }
    const entries = window.entries + imported;
    // A short chunk means the window is exhausted.
    if (items.length < IMPORT_CHUNK) return { ...window, end: window.start, entries, done: true };
    // Otherwise continue below the last result's newest visit in the window (results come newest
    // first by that visit), including its millisecond: entries sharing it may be cut off, and
    // repeats are merged away.
    const edge = await this.#newestVisitIn(api, items.at(-1), window);
    if (edge === undefined) return { ...window, end: window.start, entries, done: true };
    const next = edge + 1 < window.end ? edge + 1 : edge;
    if (next <= window.start) return { ...window, end: window.start, entries, done: true };
    return { ...window, end: next, entries, done: false };
  }

  /**
   * A search result's newest visit within the import window. Its `lastVisitTime` is that visit
   * when it's before the window's end; otherwise the page was visited again later, and one
   * `getVisits` call (one per chunk at most, HIS-3) finds the visit in the window.
   */
  async #newestVisitIn(
    api: HistoryApi,
    item: { url?: string | undefined; lastVisitTime?: number | undefined } | undefined,
    window: HistoryState['import'],
  ): Promise<number | undefined> {
    if (item?.lastVisitTime === undefined || item.url === undefined) return undefined;
    const last = Math.floor(item.lastVisitTime);
    if (last < window.end) return last;
    const inWindow = (await api.getVisits({ url: item.url }))
      .map((v) => (v.visitTime === undefined ? undefined : Math.floor(v.visitTime)))
      .filter((t): t is number => t !== undefined && t >= window.start && t < window.end);
    return inWindow.length === 0 ? undefined : Math.max(...inWindow);
  }
}

/**
 * The records as this run changed them so far: removals first, then the capture merges with the
 * result through `view()`.
 */
class Edits {
  readonly #mirror: MirrorView<schema.HistoryData>;
  readonly #changed = new Map<string, schema.HistoryData>();

  constructor(mirror: MirrorView<schema.HistoryData>) {
    this.#mirror = mirror;
  }

  /** A live record's data as edited so far, or undefined. */
  async get(id: string): Promise<schema.HistoryData | undefined> {
    const edited = this.#changed.get(id);
    if (edited !== undefined) return edited;
    const payload = (await this.#mirror.get(id))?.payload;
    return payload === undefined || payload.deleted ? undefined : payload.data;
  }

  /** Every record, with this run's edits on top. */
  async all(): Promise<SyncRecord<schema.HistoryData>[]> {
    return (await this.#mirror.all()).map((record) => this.#overlay(record));
  }

  set(id: string, data: schema.HistoryData): void {
    this.#changed.set(id, data);
  }

  changes(): LocalChange<schema.HistoryData>[] {
    return [...this.#changed].map(([id, data]) => ({ id, data }));
  }

  /** The mirror with this run's edits on top. */
  view(): MirrorView<schema.HistoryData> {
    return {
      get: async (id) => {
        const record = await this.#mirror.get(id);
        return record === undefined ? undefined : this.#overlay(record);
      },
      all: () => this.all(),
    };
  }

  #overlay(record: SyncRecord<schema.HistoryData>): SyncRecord<schema.HistoryData> {
    const edited = this.#changed.get(record.id);
    if (edited === undefined) return record;
    return {
      id: record.id,
      payload: { v: 2, deleted: false, hlc: record.payload.hlc, data: edited },
    };
  }
}
