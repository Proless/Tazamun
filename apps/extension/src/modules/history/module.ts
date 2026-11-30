/**
 * The history module (SRS 3.4, HIS-1…4, ADR-0005). One record per normalized URL, keyed with the
 * account's ID key, merged by visit union (`merge.mergeHistory`). Synced history is kept in the
 * mirror and never written into the browser's own history (HIS-6).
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
 * Deletions (HIS-8…10, ADR-0016, `deletions.ts`): the user's deletions in Tazamun, pages the browser
 * removed from its own history, and the answer to "this browser's history was cleared" are applied
 * to the records first; the capture then merges with the result. `apply` removes pages from the
 * browser's own history only for deletions that asked for it (HIS-9, ADR-0015).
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
  DetectContext,
  LocalChange,
  MirrorView,
  SyncModule,
  SyncRecord,
} from '../../engine/module.ts';
import { isSyncableUrl, parseExclusions, type Exclusion } from '../../lib/exclusions.ts';
import { IMPORTED_TRANSITION, historyChanges, type BrowserVisits } from './changes.ts';
import {
  DELETIONS_KEY,
  ECHO_WINDOW_MS,
  deletionQueue,
  markClearedAll,
  readNativeDeleted,
  removedUrlQueue,
  saveNativeDeleted,
  type Deletion,
  type RemovedUrl,
} from './deletions.ts';
import { PrivateQueue, isPrivatePageLoad, type UpdatedTab } from './private.ts';
import { initialState, loadState, saveState, type HistoryState } from './state.ts';

/** Visits come in bursts (redirects, a page and its frames); also the pause between import chunks. */
export const HISTORY_DEBOUNCE_MS = 2_000;
/** HIS-3, PERF-3: history entries per import run. */
export const IMPORT_CHUNK = 1_000;
/** HIS-4: pages per capture run; far more than anyone visits between two runs. */
export const CAPTURE_MAX_RESULTS = 10_000;
/**
 * HIS-10: a page the browser removed counts as a deletion by the user only if this browser visited
 * it this recently. Browsers also remove old pages on their own (expiry), and Chromium reports
 * those to extensions like any deletion; that must not remove them from synced history, which has
 * its own retention (HIS-7).
 */
export const REMOVAL_RECENT_DAYS = 30;
/** HIS-9: pages read per host to find the browser's own entries for a page. */
const NATIVE_SEARCH_MAX = 1_000;

type HistoryApi = Pick<
  NonNullable<WxtBrowser['history']>,
  'search' | 'getVisits' | 'onVisited' | 'deleteUrl' | 'onVisitRemoved'
>;

/** HIS-9: a page this browser removes from its own history once the deletion is committed. */
interface NativeDeletion {
  readonly id: string;
  readonly url: string;
  readonly cleared: number;
}

interface Pending {
  /** Undefined when the run had no history API, so it read nothing from the browser. */
  readonly state: HistoryState | undefined;
  readonly privateVisits: number;
  readonly deletions: readonly Deletion[];
  readonly removed: readonly RemovedUrl[];
  readonly native: readonly NativeDeletion[];
}

export class HistoryModule implements SyncModule<schema.HistoryData> {
  readonly collection = schema.COLLECTIONS.history;
  readonly debounceMs = HISTORY_DEBOUNCE_MS;
  readonly #browser: WxtBrowser;
  readonly #now: () => number;
  #notify: (() => void) | undefined;
  #listening = false;
  /** The cursors and queue entries of the last detect, settled once the engine committed. */
  #pending: Pending | undefined;
  readonly #private: PrivateQueue;
  readonly #deletions: ReturnType<typeof deletionQueue>;
  readonly #removed: ReturnType<typeof removedUrlQueue>;

  constructor(browser: WxtBrowser, now: () => number = () => Date.now()) {
    this.#browser = browser;
    this.#now = now;
    this.#private = new PrivateQueue(browser);
    this.#deletions = deletionQueue(browser);
    this.#removed = removedUrlQueue(browser);
  }

  async detectLocalChanges(
    ctx: DetectContext<schema.HistoryData>,
  ): Promise<LocalChange<schema.HistoryData>[]> {
    this.#pending = undefined;
    const settings = await getSettings(this.#browser);
    const exclusions = parseExclusions(settings.exclusions);
    // Without the optional permission (or on Firefox for Android) there is no history API.
    const api = this.#api();

    // HIS-8…10: deletions first; the capture below merges with their result.
    const edits = new Edits(ctx.mirror);
    const deletions = await this.#deletions.read();
    const native = await this.#applyDeletions(deletions, ctx, edits, api);
    const removed = api === undefined ? [] : await this.#removed.read();
    if (api !== undefined) await this.#applyRemovals(removed, api, ctx, edits, exclusions);
    const deletionChanges = edits.changes();
    const handled = { deletions, removed, native };

    if (api === undefined) {
      this.#pending = { state: undefined, privateVisits: 0, ...handled };
      return deletionChanges;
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
    const captureFrom = await this.#capture(api, state.captureFrom, ctx.deviceId, entries);
    const imported = state.import.done
      ? state.import
      : await this.#importChunk(api, state.import, ctx.deviceId, entries);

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
          visits: [{ deviceId: ctx.deviceId, time: v.time, transition: 'link', private: true }],
        });
      }
    } else {
      await this.#private.clear();
    }

    // HIS-7: visits already past retention are never published.
    const cutoff = retention === 0 ? -1 : this.#now() - retention * history.DAY_MS;
    const current = entries.map((e) => ({ ...e, visits: e.visits.filter((v) => v.time > cutoff) }));
    const captured = await historyChanges(current, { ...ctx, mirror: edits.view() }, exclusions);
    this.#pending = {
      state: { ...state, captureFrom, import: imported },
      privateVisits,
      ...handled,
    };
    // A page both deleted and visited in this run: the capture merged with the deletion already.
    const byId = new Map(deletionChanges.map((c) => [c.id, c]));
    for (const change of captured) byId.set(change.id, change);
    return [...byId.values()];
  }

  async detectCommitted(): Promise<void> {
    const pending = this.#pending;
    this.#pending = undefined;
    if (pending === undefined) return;
    const handledKeys = new Set(pending.deletions.map((d) => d.key));
    await this.#deletions.remove((d) => handledKeys.has(d.key));
    if (pending.removed.length > 0) {
      const keys = new Set(pending.removed.map((r) => `${String(r.at)} ${r.url}`));
      await this.#removed.remove((r) => keys.has(`${String(r.at)} ${r.url}`));
    }
    // HIS-9: this browser's own copy, once the deletion is safely in the outbox.
    const api = this.#api();
    if (api !== undefined && pending.native.length > 0)
      await this.#deleteNative(api, pending.native);
    const { state } = pending;
    if (state === undefined) return;
    await saveState(this.#browser, state);
    await this.#private.consume(pending.privateVisits);
    // HIS-3: the next chunk after the debounce, not in this run, so the browser stays responsive.
    if (!state.import.done) this.#notify?.();
  }

  merge(
    local: schema.Payload<schema.HistoryData> | undefined,
    remote: schema.Payload<schema.HistoryData>,
  ): schema.Payload<schema.HistoryData> {
    return merge.mergeHistory(local, remote);
  }

  /** HIS-7: a record expires `historyRetentionDays` after its latest visit or deletion. */
  async expiry(): Promise<(payload: schema.LivePayload<schema.HistoryData>) => number | undefined> {
    const { historyRetentionDays } = await getSettings(this.#browser);
    return (payload) => history.historyExpiry(payload.data, historyRetentionDays);
  }

  /**
   * HIS-6: synced visits are never written into the browser's history. The one change a pull
   * makes to it (HIS-9, ADR-0015): a page deleted with *Delete from my browsers' history* is
   * removed from this browser's history, once per deletion.
   */
  async apply(records: SyncRecord<schema.HistoryData>[]): Promise<void> {
    const api = this.#api();
    if (api === undefined) return;
    const done = await readNativeDeleted(this.#browser);
    const todo: NativeDeletion[] = [];
    for (const { id, payload } of records) {
      if (payload.deleted || payload.data.nativeClearedAt === undefined) continue;
      const cleared = payload.data.nativeClearedAt;
      if ((done[id]?.cleared ?? -1) >= cleared) continue;
      todo.push({ id, url: payload.data.url, cleared });
    }
    if (todo.length > 0) await this.#deleteNative(api, todo);
  }

  /**
   * `onVisited` only schedules a run. The `history` API exists only once the optional permission
   * is granted, so the listener is added then too, without waiting for a restart.
   */
  watch(notify: () => void): void {
    this.#notify = notify;
    this.#listen();
    // HIS-5: private windows aren't in the browser's history; their page loads come from tabs.
    this.#browser.tabs.onUpdated.addListener((_id, change, tab) => {
      if (isPrivatePageLoad(change, tab)) void this.#queuePrivate(tab, notify);
    });
    // WXT's fake browser has no `permissions` API (apps/extension/CLAUDE.md).
    const permissions = (this.#browser as { permissions?: Partial<WxtBrowser['permissions']> })
      .permissions;
    // HIS-8: a page asked a deletion; publish it soon.
    this.#browser.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && DELETIONS_KEY in changes) notify();
    });
    permissions?.onAdded?.addListener((added) => {
      if (added.permissions?.includes('history') === true) {
        this.#listen();
        notify();
      }
    });
  }

  /** Queue a private page load, only if history and its private switch are on (PRIV-1). */
  async #queuePrivate(tab: UpdatedTab, notify: () => void): Promise<void> {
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
      void this.#onRemoved(removed, notify);
    });
    this.#listening = true;
  }

  async #onRemoved(
    removed: { allHistory: boolean; urls?: string[] | undefined },
    notify: () => void,
  ): Promise<void> {
    const settings = await getSettings(this.#browser);
    if (!settings.modules.history) return;
    const at = this.#now();
    // HIS-10: clearing all history never wipes synced history; the user is asked instead.
    if (removed.allHistory) {
      await markClearedAll(this.#browser, at);
      return;
    }
    const urls = removed.urls ?? [];
    if (urls.length === 0) return;
    await this.#removed.add(urls.map((url) => ({ url, at })));
    notify();
  }

  /** HIS-8…10: the user's deletions. Returns the pages to remove from this browser too (HIS-9). */
  async #applyDeletions(
    deletions: readonly Deletion[],
    ctx: DetectContext<schema.HistoryData>,
    edits: Edits,
    api: HistoryApi | undefined,
  ): Promise<NativeDeletion[]> {
    const native: NativeDeletion[] = [];
    for (const d of deletions) {
      if (d.kind === 'page') {
        const data = await edits.get(d.id);
        if (data === undefined) continue;
        const next = merge.clearHistoryPage(data, d.at, { fromBrowsers: d.fromBrowsers });
        edits.set(d.id, next);
        if (d.fromBrowsers && api !== undefined && next.nativeClearedAt !== undefined) {
          native.push({ id: d.id, url: next.url, cleared: next.nativeClearedAt });
        }
        continue;
      }
      // HIS-10, after the browser's history was cleared: every page with visits up to then.
      for (const { id } of await ctx.mirror.all()) {
        const data = await edits.get(id);
        if (data === undefined) continue;
        const next =
          d.kind === 'device'
            ? merge.clearHistoryDevice(data, ctx.deviceId, d.at)
            : merge.clearHistoryPage(data, d.at);
        // Only pages that lose visits: the others needn't be pushed again.
        if (next.visits.length !== data.visits.length) edits.set(id, next);
      }
    }
    return native;
  }

  /**
   * HIS-10: pages the browser removed from its own history lose this browser's visits in synced
   * history; other browsers' visits stay, as they're still in those browsers' history.
   */
  async #applyRemovals(
    removed: readonly RemovedUrl[],
    api: HistoryApi,
    ctx: DetectContext<schema.HistoryData>,
    edits: Edits,
    exclusions: readonly Exclusion[],
  ): Promise<void> {
    if (removed.length === 0) return;
    const now = this.#now();
    const echoes = await readNativeDeleted(this.#browser);
    const recent = now - REMOVAL_RECENT_DAYS * history.DAY_MS;
    for (const { url, at } of removed) {
      if (!isSyncableUrl(url, exclusions)) continue;
      let normalized: string;
      try {
        normalized = history.normalizeHistoryUrl(url);
      } catch {
        continue;
      }
      const id = await ctx.keyedId(normalized);
      // This browser removed it itself (HIS-9): not a new deletion.
      const echo = echoes[id];
      if (echo !== undefined && now - echo.at < ECHO_WINDOW_MS) continue;
      // Rule 4: the event says "look again". Still in the browser's history: nothing to do.
      if ((await api.getVisits({ url })).length > 0) continue;
      const data = await edits.get(id);
      if (data === undefined) continue;
      const own = data.visits.filter((v) => v.deviceId === ctx.deviceId);
      // Not visited here lately: likely the browser expiring old history, not the user.
      if (!own.some((v) => v.time >= recent)) continue;
      edits.set(id, merge.clearHistoryDevice(data, ctx.deviceId, at));
    }
  }

  /**
   * HIS-9: remove pages from this browser's own history. Every entry that normalizes to the page,
   * but only if not visited since the deletion: those visits came after the user asked, and may
   * not be synced yet (rule 6).
   */
  async #deleteNative(api: HistoryApi, pages: readonly NativeDeletion[]): Promise<void> {
    const done = await readNativeDeleted(this.#browser);
    for (const page of pages) {
      let host: string;
      try {
        host = new URL(page.url).hostname;
      } catch {
        continue;
      }
      const items = await api.search({ text: host, startTime: 0, maxResults: NATIVE_SEARCH_MAX });
      const urls = new Set<string>();
      for (const item of items) {
        if (item.url === undefined || item.lastVisitTime === undefined) continue;
        if (Math.floor(item.lastVisitTime) > page.cleared) continue;
        try {
          if (history.normalizeHistoryUrl(item.url) === page.url) urls.add(item.url);
        } catch {
          continue;
        }
      }
      // Mark first: the removal events these cause are recognized as this browser's own.
      done[page.id] = { cleared: page.cleared, at: this.#now() };
      await saveNativeDeleted(this.#browser, done);
      for (const url of urls) await api.deleteUrl({ url });
    }
  }

  #api(): HistoryApi | undefined {
    const api = (this.#browser as { history?: HistoryApi }).history;
    return typeof api?.search === 'function' ? api : undefined;
  }

  /** HIS-4: visits at or after `from`. Returns the new cursor. */
  async #capture(
    api: HistoryApi,
    from: number,
    deviceId: string,
    out: BrowserVisits[],
  ): Promise<number> {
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
          deviceId,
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
    deviceId: string,
    out: BrowserVisits[],
  ): Promise<HistoryState['import']> {
    const items = await api.search({
      text: '',
      startTime: window.start,
      endTime: window.end,
      maxResults: IMPORT_CHUNK,
    });
    let oldest = window.end;
    for (const item of items) {
      if (item.url === undefined || item.lastVisitTime === undefined) continue;
      const time = Math.floor(item.lastVisitTime);
      oldest = Math.min(oldest, time);
      out.push({
        url: item.url,
        title: item.title ?? '',
        visits: [{ deviceId, time, transition: IMPORTED_TRANSITION }],
      });
    }
    const entries = window.entries + items.length;
    // A short chunk means the window is exhausted. Otherwise continue below the oldest entry,
    // including its millisecond (entries sharing it may be cut off); repeats are merged away.
    const next = oldest + 1 < window.end ? oldest + 1 : oldest;
    if (items.length < IMPORT_CHUNK || next <= window.start || next >= window.end) {
      return { ...window, end: window.start, entries, done: true };
    }
    return { ...window, end: next, entries, done: false };
  }
}

/**
 * The records as this run changed them so far: deletions first, then the capture merges with the
 * result through `view()`. Only live records with visits can be deleted.
 */
class Edits {
  readonly #mirror: MirrorView<schema.HistoryData>;
  readonly #changed = new Map<string, schema.HistoryData>();

  constructor(mirror: MirrorView<schema.HistoryData>) {
    this.#mirror = mirror;
  }

  async get(id: string): Promise<schema.HistoryData | undefined> {
    const edited = this.#changed.get(id);
    if (edited !== undefined) return edited;
    const payload = (await this.#mirror.get(id))?.payload;
    return payload === undefined || payload.deleted ? undefined : payload.data;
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
        const edited = this.#changed.get(id);
        // Edits exist only for records in the mirror.
        if (edited === undefined || record === undefined) return record;
        return { id, payload: { v: 1, deleted: false, hlc: record.payload.hlc, data: edited } };
      },
      all: () => this.#mirror.all(),
    };
  }
}
