/**
 * The tabs module (SRS 3.3, TAB-1…5). Each device owns one record, ID = its device ID, holding its
 * windows and tabs. Other devices only read these records, so there are no conflicts (ADR-0003,
 * "owned by one device") and nothing is ever written to the browser from them: `apply` is empty,
 * and the popup reads other devices' tabs from the mirror.
 */
import type { WxtBrowser } from 'wxt/browser';
import { merge, schema } from '@tazamun/core';
import { getSettings } from '../../account/store.ts';
import { isSyncableUrl, parseExclusions } from '../../lib/exclusions.ts';
import type {
  Capability,
  DetectContext,
  LocalChange,
  SyncModule,
  SyncRecord,
} from '../../engine/module.ts';
import { tabsCapability } from '../capabilities.ts';
import {
  RECENT_REMOVALS_KEY,
  recentRemovalQueue,
  withoutRemoved,
  type RecentRemoval,
} from './recent-removal.ts';
import {
  buildTabsData,
  windowsFromTabs,
  withRecent,
  type BrowserTab,
  type BrowserWindow,
} from './snapshot.ts';

type WindowsApi = Partial<
  Pick<WxtBrowser['windows'], 'getAll' | 'onCreated' | 'onRemoved' | 'onFocusChanged'>
>;

/** TAB-5: tab events come in bursts (a page loading fires several); wait for them to settle. */
export const TABS_DEBOUNCE_MS = 5_000;

export class TabsModule implements SyncModule<schema.TabsData> {
  readonly collection = schema.COLLECTIONS.tabs;
  readonly debounceMs = TABS_DEBOUNCE_MS;
  readonly #browser: WxtBrowser;
  readonly #now: () => number;

  readonly #removals: ReturnType<typeof recentRemovalQueue>;
  /** TAB-12: the removals the last detect applied, emptied from the queue once committed. */
  #pending: readonly RecentRemoval[] = [];

  constructor(browser: WxtBrowser, now: () => number = () => Date.now()) {
    this.#browser = browser;
    this.#now = now;
    this.#removals = recentRemovalQueue(browser);
  }

  /** MOB-2: tabs work wherever `tabs.query` does. */
  capability(): Capability {
    return tabsCapability(this.#browser);
  }

  /**
   * Rule 4: the browser's current state is the truth; events only say "look again". The diff
   * against this device's own record in the mirror decides whether anything changed (TAB-5).
   */
  async detectLocalChanges(
    ctx: DetectContext<schema.TabsData>,
  ): Promise<LocalChange<schema.TabsData>[]> {
    const [windows, settings] = await Promise.all([
      this.#readWindows(),
      getSettings(this.#browser),
    ]);
    const exclusions = parseExclusions(settings.exclusions);
    const includePrivate = settings.includePrivate.tabs;
    const live = buildTabsData(windows, { exclusions, includePrivate });
    const current = await ctx.mirror.get(ctx.deviceId);
    const previous =
      current === undefined || current.payload.deleted ? undefined : current.payload.data;
    // TAB-12: entries the user removed from the recently closed list leave it before it's rebuilt.
    const removals = await this.#removals.read();
    this.#pending = removals;
    const kept =
      previous === undefined || removals.length === 0
        ? previous
        : { ...previous, recent: withoutRemoved(previous.recent ?? [], removals) };
    // TAB-10: what was open before and isn't now moves to the recently closed list.
    const data = withRecent(
      live,
      kept,
      this.#now(),
      (entry) => (includePrivate || entry.private !== true) && isSyncableUrl(entry.url, exclusions),
    );
    if (previous !== undefined && merge.jsonEqual(previous, data)) return [];
    return [{ id: ctx.deviceId, data }];
  }

  /** The browser's windows with their tabs; without a `windows` API, built from `tabs.query` (MOB-3). */
  async #readWindows(): Promise<BrowserWindow[]> {
    const windows = this.#windows();
    if (typeof windows?.getAll === 'function') {
      return (await windows.getAll({ populate: true, windowTypes: ['normal'] })) as BrowserWindow[];
    }
    return windowsFromTabs((await this.#browser.tabs.query({})) as BrowserTab[]);
  }

  /** WXT's types say `windows` always exists; Firefox for Android has none. */
  #windows(): WindowsApi | undefined {
    return (this.#browser as { windows?: WindowsApi }).windows;
  }

  /** TAB-12: the removals are in the committed record now; empty them from the queue. */
  async detectCommitted(): Promise<void> {
    const handled = new Set(this.#pending.map((r) => r.key));
    this.#pending = [];
    if (handled.size > 0) await this.#removals.remove((r) => handled.has(r.key));
  }

  merge(
    local: schema.Payload<schema.TabsData> | undefined,
    remote: schema.Payload<schema.TabsData>,
  ): schema.Payload<schema.TabsData> {
    return merge.lastWriterWins(local, remote);
  }

  /** PRIV-2: turning tabs off deletes this browser's tabs record from the server. */
  async retire(ctx: DetectContext<schema.TabsData>): Promise<LocalChange<schema.TabsData>[]> {
    const current = await ctx.mirror.get(ctx.deviceId);
    return current === undefined || current.payload.deleted
      ? []
      : [{ id: ctx.deviceId, deleted: true }];
  }

  /** Other devices' tabs are shown, never opened automatically (SRS 3.3). */
  apply(_records: SyncRecord<schema.TabsData>[]): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Register the browser events that may change this device's tabs. Called synchronously at the
   * top level of the background script (MV3). Events that don't touch synced fields are ignored;
   * the diff catches anything that slips through either way.
   */
  watch(notify: () => void): void {
    const tabs = this.#browser.tabs;
    tabs.onCreated.addListener(notify);
    tabs.onRemoved.addListener(notify);
    tabs.onMoved.addListener(notify);
    tabs.onAttached.addListener(notify);
    tabs.onDetached.addListener(notify);
    tabs.onActivated.addListener(notify);
    tabs.onReplaced.addListener(notify);
    // TAB-12: the popup queued a removal from the recently closed list.
    this.#browser.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && RECENT_REMOVALS_KEY in changes) notify();
    });
    tabs.onUpdated.addListener((_id, change) => {
      if (
        change.url !== undefined ||
        change.title !== undefined ||
        change.pinned !== undefined ||
        change.favIconUrl !== undefined ||
        change.status === 'complete'
      ) {
        notify();
      }
    });
    // MOB-3: without a `windows` API, the tab events above are all there is.
    const windows = this.#windows();
    windows?.onCreated?.addListener(notify);
    windows?.onRemoved?.addListener(notify);
    windows?.onFocusChanged?.addListener(notify);
  }
}
