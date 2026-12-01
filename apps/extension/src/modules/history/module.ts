/**
 * The history module (SRS 3.4, HIS-1…4, ADR-0005, ADR-0016). Each browser publishes one record
 * per page it visited, keyed with the account's ID key from its device ID and the normalized URL,
 * holding only its own visits. The newer version of a record stands, with the latest removal time
 * kept (`merge.mergeHistory`). Other browsers' history is kept in the mirror; Tazamun never writes
 * to the browser's own history (HIS-6): `apply` is empty.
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
 * Private windows (HIS-5, PRIV-1): browsers don't record them in their history. Only when the user
 * turned on *Include private windows* for history, page loads in private windows are queued from
 * `tabs.onUpdated` in memory (`private.ts`) and published with `private: true`; otherwise they never
 * reach this module.
 */
import type { WxtBrowser } from 'wxt/browser';
import { history, merge, schema } from '@tazamun/core';
import { getSettings } from '../../account/store.ts';
import type { DetectContext, LocalChange, SyncModule, SyncRecord } from '../../engine/module.ts';
import { parseExclusions } from '../../lib/exclusions.ts';
import { IMPORTED_TRANSITION, historyChanges, type BrowserVisits } from './changes.ts';
import { PrivateQueue, isPrivatePageLoad, type UpdatedTab } from './private.ts';
import { initialState, loadState, saveState, type HistoryState } from './state.ts';

/** Visits come in bursts (redirects, a page and its frames); also the pause between import chunks. */
export const HISTORY_DEBOUNCE_MS = 2_000;
/** HIS-3, PERF-3: history entries per import run. */
export const IMPORT_CHUNK = 1_000;
/** HIS-4: pages per capture run; far more than anyone visits between two runs. */
export const CAPTURE_MAX_RESULTS = 10_000;

type HistoryApi = Pick<NonNullable<WxtBrowser['history']>, 'search' | 'getVisits' | 'onVisited'>;

export class HistoryModule implements SyncModule<schema.HistoryData> {
  readonly collection = schema.COLLECTIONS.history;
  readonly debounceMs = HISTORY_DEBOUNCE_MS;
  readonly #browser: WxtBrowser;
  readonly #now: () => number;
  #notify: (() => void) | undefined;
  #listening = false;
  /** The cursors after the last detect, saved once the engine committed its changes. */
  #pending: { state: HistoryState; privateVisits: number } | undefined;
  readonly #private: PrivateQueue;

  constructor(browser: WxtBrowser, now: () => number = () => Date.now()) {
    this.#browser = browser;
    this.#now = now;
    this.#private = new PrivateQueue(browser);
  }

  async detectLocalChanges(
    ctx: DetectContext<schema.HistoryData>,
  ): Promise<LocalChange<schema.HistoryData>[]> {
    this.#pending = undefined;
    // Without the optional permission (or on Firefox for Android) there is no history API.
    const api = this.#api();
    if (api === undefined) return [];
    const settings = await getSettings(this.#browser);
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
    const changes = await historyChanges(current, ctx, parseExclusions(settings.exclusions));
    this.#pending = { state: { ...state, captureFrom, import: imported }, privateVisits };
    return changes;
  }

  async detectCommitted(): Promise<void> {
    const pending = this.#pending;
    this.#pending = undefined;
    if (pending === undefined) return;
    const { state } = pending;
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

  /** HIS-6: synced visits are never written into the browser's history. */
  apply(_records: SyncRecord<schema.HistoryData>[]): Promise<void> {
    return Promise.resolve();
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
    this.#listening = true;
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
    let oldest = window.end;
    for (const item of items) {
      if (item.url === undefined || item.lastVisitTime === undefined) continue;
      const time = Math.floor(item.lastVisitTime);
      oldest = Math.min(oldest, time);
      out.push({
        url: item.url,
        title: item.title ?? '',
        visits: [{ time, transition: IMPORTED_TRANSITION }],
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
