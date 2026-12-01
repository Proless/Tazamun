import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { browser } from 'wxt/browser';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { api, crypto as tzCrypto, history as coreHistory, type schema } from '@tazamun/core';
import { getSettings, saveSettings } from '../../account/store.ts';
import { SyncEngine } from '../../engine/engine.ts';
import type { DetectContext, SyncRecord } from '../../engine/module.ts';
import { MemoryStore } from '../../engine/store.ts';
import { FakeServer } from '../../engine/testing.ts';
import { IMPORTED_TRANSITION } from './changes.ts';
import { HistoryModule, IMPORT_CHUNK, IMPORT_PAUSE_MS, REBUILD_BATCH } from './module.ts';
import { readQueue } from './private.ts';
import { openSearchIndex } from './search-index.ts';
import {
  CLEARED_ALL_KEY,
  REMOVALS_KEY,
  REMOVED_URLS_KEY,
  affectedRecords,
  answerClearedAll,
  readClearedAll,
  requestRemoval,
} from './removal.ts';
import {
  DAY_MS,
  HISTORY_STATE_KEY,
  importProgress,
  initialState,
  loadState,
  resetState,
} from './state.ts';

const NOW = Date.UTC(2026, 10, 30, 12);

interface FakeVisit {
  url: string;
  title: string;
  time: number;
  transition: string;
}

/** The browser's own history, served through `history.search` and `history.getVisits`. */
let visits: FakeVisit[];
type RemovedListener = (removed: { allHistory: boolean; urls?: string[] }) => void;
let removedListeners: RemovedListener[];

function installFakeHistory(): void {
  visits = [];
  removedListeners = [];
  // The fake browser leaves these unimplemented; the module only registers listeners on them.
  fakeBrowser.history.onVisited.addListener = () => undefined;
  fakeBrowser.history.onVisitRemoved.addListener = (listener: RemovedListener) => {
    removedListeners.push(listener);
  };
  // HIS-6: Tazamun never writes to the browser's history; any call fails the test.
  for (const name of ['deleteUrl', 'deleteRange', 'deleteAll', 'addUrl'] as const) {
    fakeBrowser.history[name] = () => {
      throw new Error(`history.${name} must never be called (HIS-6)`);
    };
  }
  fakeBrowser.permissions.onAdded.addListener = () => undefined;
  // Like Chrome (checked in a real browser): pages with a visit in the range, newest first by
  // that visit, but `lastVisitTime` is the page's newest visit overall, which can be later.
  fakeBrowser.history.search = ((query: {
    startTime?: number;
    endTime?: number;
    maxResults?: number;
  }) => {
    const start = query.startTime ?? 0;
    const end = query.endTime ?? Number.POSITIVE_INFINITY;
    const inRange = new Map<string, FakeVisit>();
    const newest = new Map<string, FakeVisit>();
    for (const v of visits) {
      const seen = newest.get(v.url);
      if (seen === undefined || v.time > seen.time) newest.set(v.url, v);
      if (v.time < start || v.time >= end) continue;
      const matched = inRange.get(v.url);
      if (matched === undefined || v.time > matched.time) inRange.set(v.url, v);
    }
    const items = [...inRange.values()]
      .sort((a, b) => b.time - a.time)
      .slice(0, query.maxResults ?? 100)
      .map((v) => {
        const last = newest.get(v.url) ?? v;
        return { id: v.url, url: v.url, title: last.title, lastVisitTime: last.time + 0.25 };
      });
    return Promise.resolve(items);
  }) as never;
  fakeBrowser.history.getVisits = ((details: { url: string }) =>
    Promise.resolve(
      visits
        .filter((v) => v.url === details.url)
        .map((v) => ({
          id: v.url,
          visitId: '1',
          visitTime: v.time + 0.5,
          transition: v.transition,
        })),
    )) as never;
}

function visit(url: string, time: number, transition = 'link', title = `Title of ${url}`): void {
  visits.push({ url, title, time, transition });
}

const accountId = tzCrypto.randomId();
const accountKey = tzCrypto.generateAccountKey();

/** A search index in a fresh in-memory IndexedDB. */
const freshIndex = () => openSearchIndex({ indexedDB: new IDBFactory(), IDBKeyRange });

function setup(server: FakeServer, deviceId: string, now: () => number = () => NOW) {
  const store = new MemoryStore();
  // Each browser has its own search index (HIS-12).
  const index = freshIndex();
  const module = new HistoryModule(browser, now, () => index);
  let notified = 0;
  const delays: (number | undefined)[] = [];
  module.watch((delayMs) => {
    notified++;
    delays.push(delayMs);
  });
  const engine = new SyncEngine({
    store,
    modules: [module],
    session: () =>
      Promise.resolve({
        serverUrl: 'https://s.example',
        accountId,
        deviceId,
        token: 't',
        accountKey,
      }),
    switches: () => Promise.resolve({ paused: false, modules: {} }),
    client: (baseUrl, token) => new api.ApiClient({ baseUrl, token, fetch: server.fetch }),
    onUnauthorized: () => Promise.resolve(),
    publishStatus: () => Promise.resolve(),
    clientVersion: '0.1.0',
    now: () => Date.now(),
    random: () => 0.5,
  });
  return { store, module, engine, index, notified: () => notified, delays };
}

/** The ID of `deviceId`'s record for `url` (HIS-1, ADR-0016). */
async function idFor(url: string, deviceId = 'dev_A'): Promise<string> {
  const keys = await tzCrypto.deriveAccountKeys(accountKey);
  return (await coreHistory.historyRecordKey(await keys.historyIdKey(), deviceId, url)).id;
}

/** `ctx.keyedId` as the engine provides it: the account's ID key over any input. */
async function keyed(input: string): Promise<string> {
  const keys = await tzCrypto.deriveAccountKeys(accountKey);
  return tzCrypto.keyedId(await keys.historyIdKey(), input);
}

async function record(
  store: MemoryStore,
  url: string,
  deviceId = 'dev_A',
): Promise<schema.HistoryData | undefined> {
  const payload = (await store.getMirror('history', await idFor(url, deviceId)))?.payload as
    schema.Payload<schema.HistoryData> | undefined;
  return payload === undefined || payload.deleted ? undefined : payload.data;
}

beforeEach(() => {
  fakeBrowser.reset();
  installFakeHistory();
});

describe('history import (HIS-3, PERF-3)', () => {
  it('imports the last 90 days in chunks, one visit per page, and asks for the next chunk', async () => {
    const server = new FakeServer();
    const total = IMPORT_CHUNK * 2 + 300;
    for (let i = 0; i < total; i++)
      visit(`https://example.org/page/${String(i)}`, NOW - 1000 - i * 60_000);
    visit('https://old.example/', NOW - 91 * DAY_MS);
    const a = setup(server, 'dev_A');

    await a.engine.sync('startup');
    expect(server.collection('history').size).toBe(IMPORT_CHUNK);
    expect(a.notified()).toBe(1);
    // PERF-3: the next chunk after a short pause, not the 2 s change debounce.
    expect(a.delays).toEqual([IMPORT_PAUSE_MS]);
    expect(importProgress(await loadState(browser))?.done).toBe(false);

    for (let run = 0; run < 5 && importProgress(await loadState(browser))?.done !== true; run++) {
      await a.engine.sync('local-change');
    }
    const progress = importProgress(await loadState(browser));
    expect(progress).toMatchObject({ done: true, percent: 100 });
    expect(server.collection('history').size).toBe(total);
    expect(await record(a.store, 'https://old.example/')).toBeUndefined();

    const imported = await record(a.store, 'https://example.org/page/0');
    expect(imported?.visits).toEqual([{ time: NOW - 1000, transition: IMPORTED_TRANSITION }]);
    expect(imported?.title).toBe('Title of https://example.org/page/0');

    // Done: no more chunks, nothing pushed again.
    const seq = server.seq;
    const notified = a.notified();
    await a.engine.sync('alarm');
    expect(server.seq).toBe(seq);
    expect(a.notified()).toBe(notified);
  });

  it('reads each page once, at its last visit, when pages were visited in many windows (PERF-3)', async () => {
    const server = new FakeServer();
    const pages = IMPORT_CHUNK * 2 + 300;
    // Every page was visited twice, far apart, so each turns up in two parts of the import window.
    for (let i = 0; i < pages; i++) {
      visit(`https://example.org/p/${String(i)}`, NOW - 1000 - i * 60_000);
      visit(`https://example.org/p/${String(i)}`, NOW - 60 * DAY_MS - i * 60_000);
    }
    const a = setup(server, 'dev_A');
    await a.engine.sync('startup');
    for (let run = 0; run < 10 && importProgress(await loadState(browser))?.done !== true; run++) {
      await a.engine.sync('local-change');
    }
    const progress = importProgress(await loadState(browser));
    expect(progress?.done).toBe(true);
    // The entry at each chunk's cut-off millisecond is read again on purpose: one per chunk.
    expect(progress?.entries).toBeGreaterThanOrEqual(pages);
    expect(progress?.entries).toBeLessThanOrEqual(pages + Math.ceil(pages / IMPORT_CHUNK));
    expect(server.collection('history').size).toBe(pages);
    expect((await record(a.store, 'https://example.org/p/7'))?.visits).toEqual([
      { time: NOW - 1000 - 7 * 60_000, transition: IMPORTED_TRANSITION },
    ]);
  });

  it('uses the number of days from the settings', async () => {
    await saveSettings(browser, { ...(await getSettings(browser)), historyImportDays: 30 });
    visit('https://recent.example/', NOW - 29 * DAY_MS);
    visit('https://older.example/', NOW - 31 * DAY_MS);
    const a = setup(new FakeServer(), 'dev_A');
    await a.engine.sync('startup');
    expect(await record(a.store, 'https://recent.example/')).toBeDefined();
    expect(await record(a.store, 'https://older.example/')).toBeUndefined();
  });

  it('starts over for another account or device', async () => {
    const scope = { accountId: 'other', deviceId: 'dev_A' };
    await browser.storage.local.set({
      historyState: {
        ...initialState(scope, NOW, 90),
        import: { ...initialState(scope, NOW, 90).import, done: true },
      },
    });
    visit('https://example.org/', NOW - DAY_MS);
    const a = setup(new FakeServer(), 'dev_A');
    await a.engine.sync('startup');
    expect(await record(a.store, 'https://example.org/')).toBeDefined();
  });

  it("doesn't count a visit twice when history is turned on again", async () => {
    let now = NOW;
    const a = setup(new FakeServer(), 'dev_A', () => now);
    await a.engine.sync('startup');
    visit('https://example.org/', NOW + 1000, 'typed');
    now = NOW + 5000;
    await a.engine.sync('local-change');
    // Off and on again: a fresh import reads the same visit, now as "imported".
    await resetState(browser);
    now = NOW + 10_000;
    await a.engine.sync('local-change');
    expect((await record(a.store, 'https://example.org/'))?.visits).toEqual([
      { time: NOW + 1000, transition: 'typed' },
    ]);
  });
});

describe('history capture (HIS-4)', () => {
  it('records new visits with their transition, once', async () => {
    const server = new FakeServer();
    let now = NOW;
    const a = setup(server, 'dev_A', () => now);
    await a.engine.sync('startup');
    expect(server.seq).toBe(0);

    visit('https://example.org/a', NOW + 1000, 'typed');
    visit('https://example.org/a', NOW + 2000, 'link');
    visit('https://example.org/b#section', NOW + 3000, 'link');
    now = NOW + 10_000;
    await a.engine.sync('local-change');
    expect((await record(a.store, 'https://example.org/a'))?.visits).toEqual([
      { time: NOW + 2000, transition: 'link' },
      { time: NOW + 1000, transition: 'typed' },
    ]);
    // The fragment is not part of the record (HIS-1, ADR-0013).
    expect((await record(a.store, 'https://example.org/b'))?.url).toBe('https://example.org/b');

    // PERF-5: nothing new, nothing pushed, even though the cursor's last visit is read again.
    const seq = server.seq;
    await a.engine.sync('alarm');
    expect(server.seq).toBe(seq);

    visit('https://example.org/a', NOW + 20_000, 'reload');
    await a.engine.sync('local-change');
    expect((await record(a.store, 'https://example.org/a'))?.visits).toHaveLength(3);
    expect(server.seq).toBe(seq + 1);
  });

  it('publishes the same page as one record per browser, both with its URL (HIS-1, ADR-0016)', async () => {
    const server = new FakeServer();
    let now = NOW;
    const a = setup(server, 'dev_A', () => now);
    await a.engine.sync('startup');
    visit('https://Example.org:443/page#top', NOW + 1000, 'link', 'Old title');
    now = NOW + 5000;
    await a.engine.sync('local-change');

    // B is another browser: its own history and its own saved cursors (the fake browser has one
    // of each, so the test swaps them).
    const stateA = await loadState(browser);
    const visitsA = visits;
    await resetState(browser);
    visits = [];
    const b = setup(server, 'dev_B', () => now);
    await b.engine.sync('startup');
    visit('https://example.org/page', NOW + 6000, 'typed', 'New title');
    now = NOW + 10_000;
    await b.engine.sync('local-change');

    await browser.storage.local.set({ historyState: stateA });
    visits = visitsA;
    await a.engine.sync('alarm');
    expect(server.collection('history').size).toBe(2);
    for (const store of [a.store, b.store]) {
      expect(await record(store, 'https://example.org/page', 'dev_A')).toEqual({
        deviceId: 'dev_A',
        url: 'https://example.org/page',
        title: 'Old title',
        visits: [{ time: NOW + 1000, transition: 'link' }],
      });
      expect(await record(store, 'https://example.org/page', 'dev_B')).toEqual({
        deviceId: 'dev_B',
        url: 'https://example.org/page',
        title: 'New title',
        visits: [{ time: NOW + 6000, transition: 'typed' }],
      });
    }
    // A's record holds only A's visits, even though A has B's record in its mirror: nothing to push.
    const seq = server.seq;
    await a.engine.sync('alarm');
    expect(server.seq).toBe(seq);
  });

  it('never syncs privileged, local or excluded pages (TAB-3, PRIV-3)', async () => {
    await saveSettings(browser, { ...(await getSettings(browser)), exclusions: ['bank.example'] });
    visit('https://bank.example/login', NOW - 1000);
    visit('chrome://settings/', NOW - 1000);
    visit('file:///home/me/notes.txt', NOW - 1000);
    visit('https://user:secret@example.org/', NOW - 1000);
    const server = new FakeServer();
    const a = setup(server, 'dev_A');
    await a.engine.sync('startup');
    expect(server.collection('history').size).toBe(1);
    // Credentials never leave the device (ADR-0013).
    expect((await record(a.store, 'https://example.org/'))?.url).toBe('https://example.org/');
  });

  it('does nothing without the history permission', async () => {
    // Without the permission the browser has no history API; the module checks for `search`.
    fakeBrowser.history.search = undefined as never;
    const server = new FakeServer();
    const a = setup(server, 'dev_A');
    await a.engine.sync('startup');
    expect(server.seq).toBe(0);
    expect(await loadState(browser)).toBeUndefined();
  });
});

describe('history cursors (REL-3)', () => {
  function context(store: MemoryStore): DetectContext<schema.HistoryData> {
    return {
      accountId,
      deviceId: 'dev_A',
      mirror: {
        get: async (id) => {
          const e = await store.getMirror('history', id);
          return e?.payload === undefined ? undefined : { id, payload: e.payload as never };
        },
        all: () => Promise.resolve([]),
      },
      keyedId: keyed,
    };
  }

  it('moves its cursors only after the engine committed the changes', async () => {
    visit('https://example.org/', NOW - 1000);
    const store = new MemoryStore();
    const first = new HistoryModule(browser, () => NOW, freshIndex);
    expect(await first.detectLocalChanges(context(store))).toHaveLength(1);
    // The worker dies before the commit: nothing saved, the same visit is found again.
    expect(await loadState(browser)).toBeUndefined();
    const second = new HistoryModule(browser, () => NOW, freshIndex);
    expect(await second.detectLocalChanges(context(store))).toHaveLength(1);
    await second.detectCommitted();
    expect((await loadState(browser))?.import.done).toBe(true);
  });

  it('reports import progress by time read', () => {
    const state = initialState({ accountId, deviceId: 'dev_A' }, NOW, 100);
    expect(importProgress(state)).toEqual({ done: false, percent: 0, entries: 0 });
    const half = { ...state, import: { ...state.import, end: NOW - 50 * DAY_MS, entries: 10 } };
    expect(importProgress(half)).toEqual({ done: false, percent: 50, entries: 10 });
    expect(importProgress(undefined)).toBeUndefined();
  });
});

describe('history filters (HIS-5, PRIV-1, PRIV-3)', () => {
  /** A page load finishing in a tab, as `tabs.onUpdated` reports it. */
  async function pageLoad(url: string, incognito: boolean): Promise<void> {
    const tab = { id: 1, index: 0, url, title: `Title of ${url}`, incognito } as never;
    await fakeBrowser.tabs.onUpdated.trigger(1, { status: 'complete' }, tab);
  }

  async function turnOn(includePrivate: boolean, exclusions: string[] = []): Promise<void> {
    const settings = await getSettings(browser);
    await saveSettings(browser, {
      ...settings,
      exclusions,
      modules: { ...settings.modules, history: true },
      includePrivate: { ...settings.includePrivate, history: includePrivate },
    });
  }

  it('leaves private windows out by default', async () => {
    await turnOn(false);
    const server = new FakeServer();
    const a = setup(server, 'dev_A');
    await a.engine.sync('startup');
    await pageLoad('https://private.example/', true);
    await a.engine.sync('local-change');
    expect(await readQueue(browser)).toEqual([]);
    expect(server.collection('history').size).toBe(0);
  });

  it('records private-window page loads, marked private, when the user turned that on', async () => {
    await turnOn(true, ['bank.example']);
    const server = new FakeServer();
    const a = setup(server, 'dev_A');
    await a.engine.sync('startup');
    await pageLoad('https://private.example/page#x', true);
    await pageLoad('https://bank.example/login', true);
    // Normal windows come from the browser's history, not from tab events.
    await pageLoad('https://normal.example/', false);
    await vi.waitFor(async () => {
      expect(await readQueue(browser)).toHaveLength(2);
    });
    expect(a.notified()).toBeGreaterThan(0);

    await a.engine.sync('local-change');
    expect((await record(a.store, 'https://private.example/page'))?.visits).toEqual([
      { time: NOW, transition: 'link', private: true },
    ]);
    // PRIV-3 applies to private windows as to any other.
    expect(await record(a.store, 'https://bank.example/login')).toBeUndefined();
    expect(await record(a.store, 'https://normal.example/')).toBeUndefined();
    // Consumed once committed; the memory-only queue is empty again.
    expect(await readQueue(browser)).toEqual([]);
  });

  it('drops queued private visits when the switch goes off before the next sync', async () => {
    await turnOn(true);
    const server = new FakeServer();
    const a = setup(server, 'dev_A');
    await a.engine.sync('startup');
    await pageLoad('https://private.example/', true);
    await vi.waitFor(async () => {
      expect(await readQueue(browser)).toHaveLength(1);
    });
    await turnOn(false);
    await a.engine.sync('local-change');
    expect(await readQueue(browser)).toEqual([]);
    expect(server.collection('history').size).toBe(0);
  });

  it('keeps private visits queued during a run for the next one', async () => {
    await turnOn(true);
    const store = new MemoryStore();
    const module = new HistoryModule(browser, () => NOW, freshIndex);
    module.watch(() => undefined);
    await pageLoad('https://one.example/', true);
    await vi.waitFor(async () => {
      expect(await readQueue(browser)).toHaveLength(1);
    });
    const ctx = {
      accountId,
      deviceId: 'dev_A',
      mirror: {
        get: async (id: string) => {
          const e = await store.getMirror('history', id);
          return e?.payload === undefined ? undefined : { id, payload: e.payload as never };
        },
        all: () => Promise.resolve([]),
      },
      keyedId: keyed,
    };
    expect(await module.detectLocalChanges(ctx)).toHaveLength(1);
    await pageLoad('https://two.example/', true);
    await vi.waitFor(async () => {
      expect(await readQueue(browser)).toHaveLength(2);
    });
    await module.detectCommitted();
    expect((await readQueue(browser)).map((v) => v.url)).toEqual(['https://two.example/']);
  });
});

describe('history retention (HIS-7)', () => {
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

  it('pushes each page with an expiry one year after its latest visit', async () => {
    visit('https://example.org/', NOW - 10 * DAY_MS);
    visit('https://example.org/', NOW - 3 * DAY_MS);
    const server = new FakeServer();
    const a = setup(server, 'dev_A');
    await a.engine.sync('startup');
    const id = await idFor('https://example.org/');
    expect(server.collection('history').get(id)?.expiresAt).toBe(
      iso(NOW - 3 * DAY_MS + 365 * DAY_MS),
    );
  });

  it("doesn't import or publish visits already past retention", async () => {
    await saveSettings(browser, {
      ...(await getSettings(browser)),
      historyImportDays: 365,
      historyRetentionDays: 30,
    });
    visit('https://recent.example/', NOW - 20 * DAY_MS);
    visit('https://stale.example/', NOW - 40 * DAY_MS);
    const a = setup(new FakeServer(), 'dev_A');
    await a.engine.sync('startup');
    expect(await record(a.store, 'https://recent.example/')).toBeDefined();
    expect(await record(a.store, 'https://stale.example/')).toBeUndefined();
    // The import window itself was clamped to the retention period.
    expect((await loadState(browser))?.import.start).toBe(NOW - 30 * DAY_MS);
  });

  it('keeps history forever with retention 0', async () => {
    await saveSettings(browser, { ...(await getSettings(browser)), historyRetentionDays: 0 });
    visit('https://example.org/', NOW - DAY_MS);
    const server = new FakeServer();
    const a = setup(server, 'dev_A');
    await a.engine.sync('startup');
    const id = await idFor('https://example.org/');
    expect(server.collection('history').get(id)?.expiresAt).toBeUndefined();
  });
});

/**
 * The fake browser has one history and one `storage.local`. To act as another browser, save the
 * current one's history and the module's keys and load the other's.
 */
const LOCAL_KEYS = [HISTORY_STATE_KEY, REMOVALS_KEY, CLEARED_ALL_KEY];
function browsers() {
  const saved = new Map<string, { visits: FakeVisit[]; local: Record<string, unknown> }>();
  let current = 'dev_A';
  return async (name: string): Promise<void> => {
    if (name === current) return;
    saved.set(current, { visits, local: await browser.storage.local.get(LOCAL_KEYS) });
    await browser.storage.local.remove(LOCAL_KEYS);
    const next = saved.get(name) ?? { visits: [], local: {} };
    visits = next.visits;
    await browser.storage.local.set(next.local);
    current = name;
  };
}

/** The module reacts to deletion events only while history is on in this browser's settings. */
async function historyOn(): Promise<void> {
  const settings = await getSettings(browser);
  await saveSettings(browser, { ...settings, modules: { ...settings.modules, history: true } });
}

/** Tell the module the browser deleted pages from its history, and wait until it queued them. */
async function browserDeleted(removed: { allHistory: boolean; urls?: string[] }): Promise<void> {
  for (const url of removed.urls ?? []) visits = visits.filter((v) => v.url !== url);
  for (const listener of removedListeners) listener(removed);
  await vi.waitFor(async () => {
    const key = removed.allHistory ? CLEARED_ALL_KEY : REMOVED_URLS_KEY;
    const area = removed.allHistory ? browser.storage.local : browser.storage.session;
    expect((await area.get(key))[key]).toBeDefined();
  });
}

/**
 * A and B both visited https://example.org/ (A at +1 s and +20 s, B at +35 s); A also visited
 * /other. Both browsers have pulled everything. A is the current browser.
 */
async function twoBrowsers() {
  const server = new FakeServer();
  const use = browsers();
  let now = NOW;
  const clock = () => now;
  const a = setup(server, 'dev_A', clock);
  await a.engine.sync('startup');
  visit('https://example.org/', NOW + 1000);
  visit('https://example.org/', NOW + 20_000);
  visit('https://example.org/other', NOW + 1000);
  now = NOW + 30_000;
  await a.engine.sync('local-change');
  await use('dev_B');
  const b = setup(server, 'dev_B', clock);
  await b.engine.sync('startup');
  visit('https://example.org/', NOW + 35_000);
  now = NOW + 40_000;
  await b.engine.sync('local-change');
  await use('dev_A');
  await a.engine.sync('alarm');
  const setNow = (t: number) => {
    now = t;
  };
  return { server, a, b, use, setNow };
}

const times = (data: schema.HistoryData | undefined) => data?.visits.map((v) => v.time - NOW);

describe('removing history from Tazamun (HIS-8, ADR-0017)', () => {
  beforeEach(historyOn);

  it("removes a time range of one browser's history, keeping older and newer visits", async () => {
    const { server, a, b, use } = await twoBrowsers();
    // From A, remove A's visits between +10 s and +25 s.
    await requestRemoval(browser, { from: NOW + 10_000, to: NOW + 25_000, browsers: ['dev_A'] });
    await vi.waitFor(() => {
      expect(a.notified()).toBeGreaterThan(0);
    });
    await a.engine.sync('local-change');
    expect(times(await record(a.store, 'https://example.org/', 'dev_A'))).toEqual([1000]);
    // Other browsers' records and pages without visits in the range stay as they were.
    expect(times(await record(a.store, 'https://example.org/', 'dev_B'))).toEqual([35_000]);
    expect(times(await record(a.store, 'https://example.org/other', 'dev_A'))).toEqual([1000]);
    expect((await browser.storage.local.get(REMOVALS_KEY))[REMOVALS_KEY]).toBeUndefined();
    const seq = server.seq;
    await a.engine.sync('alarm');
    expect(server.seq).toBe(seq);

    // B sees it too.
    await use('dev_B');
    await b.engine.sync('alarm');
    expect(times(await record(b.store, 'https://example.org/', 'dev_A'))).toEqual([1000]);
  });

  it("removes another browser's history, and the owner doesn't bring it back", async () => {
    const { a, b, use, setNow } = await twoBrowsers();
    // From A, remove all of B's history.
    await requestRemoval(browser, { from: 0, to: NOW + 50_000, browsers: ['dev_B'] });
    setNow(NOW + 50_000);
    await a.engine.sync('local-change');
    expect(times(await record(a.store, 'https://example.org/', 'dev_B'))).toEqual([]);

    // B, which still has the visit in its own history, pulls the removal, then visits again and
    // turns history off and on (a fresh import). Only the new visit comes back.
    await use('dev_B');
    await b.engine.sync('alarm');
    visit('https://example.org/', NOW + 60_000);
    setNow(NOW + 70_000);
    await b.engine.sync('local-change');
    await resetState(browser);
    await b.engine.sync('local-change');
    expect(times(await record(b.store, 'https://example.org/', 'dev_B'))).toEqual([60_000]);
    await use('dev_A');
    await a.engine.sync('alarm');
    expect(times(await record(a.store, 'https://example.org/', 'dev_B'))).toEqual([60_000]);
  });

  it('removes chosen pages only, for all browsers', async () => {
    const { a } = await twoBrowsers();
    const ids = [
      await idFor('https://example.org/', 'dev_A'),
      await idFor('https://example.org/', 'dev_B'),
    ];
    await requestRemoval(browser, { from: 0, to: NOW + 50_000, browsers: 'all', ids });
    await a.engine.sync('local-change');
    expect(times(await record(a.store, 'https://example.org/', 'dev_A'))).toEqual([]);
    expect(times(await record(a.store, 'https://example.org/', 'dev_B'))).toEqual([]);
    expect(times(await record(a.store, 'https://example.org/other', 'dev_A'))).toEqual([1000]);
  });

  it('previews the same records the run changes', async () => {
    const { a } = await twoBrowsers();
    const mirror = (await a.store.listMirror('history')).map((e) => ({
      id: e.id,
      payload: e.payload as schema.Payload<schema.HistoryData>,
    }));
    const request = { from: NOW + 2000, to: NOW + 50_000, browsers: 'all' as const };
    const preview = affectedRecords(mirror, request, 'dev_A').map((r) => r.id);
    expect(preview.sort()).toEqual(
      [
        await idFor('https://example.org/', 'dev_A'),
        await idFor('https://example.org/', 'dev_B'),
      ].sort(),
    );
    await requestRemoval(browser, request);
    const before = new Map(mirror.map((r) => [r.id, JSON.stringify(r.payload)]));
    await a.engine.sync('local-change');
    const changed = (await a.store.listMirror('history'))
      .filter((e) => before.get(e.id) !== JSON.stringify(e.payload))
      .map((e) => e.id);
    expect(changed.sort()).toEqual(preview.sort());
  });

  it('applies removals even without the history API on this browser (read-only, MOB-5)', async () => {
    const { a } = await twoBrowsers();
    fakeBrowser.history.search = undefined as never;
    await requestRemoval(browser, { from: 0, to: NOW + 50_000, browsers: ['dev_B'] });
    await a.engine.sync('local-change');
    expect(times(await record(a.store, 'https://example.org/', 'dev_B'))).toEqual([]);
  });
});

describe("deleting in the browser's own history (HIS-10)", () => {
  beforeEach(historyOn);

  it("removes this browser's history of a page it deleted, and keeps the others'", async () => {
    const { server, a, setNow } = await twoBrowsers();
    setNow(NOW + 50_000);
    await browserDeleted({ allHistory: false, urls: ['https://example.org/'] });
    await a.engine.sync('local-change');
    const own = await record(a.store, 'https://example.org/', 'dev_A');
    expect(own?.visits).toEqual([]);
    expect(own?.removed).toEqual([{ from: 0, to: NOW + 50_000 }]);
    expect(times(await record(a.store, 'https://example.org/', 'dev_B'))).toEqual([35_000]);
    expect((await browser.storage.session.get(REMOVED_URLS_KEY))[REMOVED_URLS_KEY]).toBeUndefined();
    const seq = server.seq;
    await a.engine.sync('alarm');
    expect(server.seq).toBe(seq);
  });

  it('ignores a page still in the browser, or one not visited here lately (expiry)', async () => {
    const { server, a, setNow } = await twoBrowsers();
    const seq = server.seq;
    // Reported deleted, but the browser still has visits: nothing to do (rule 4).
    for (const listener of removedListeners) {
      listener({ allHistory: false, urls: ['https://example.org/other'] });
    }
    await vi.waitFor(async () => {
      expect((await browser.storage.session.get(REMOVED_URLS_KEY))[REMOVED_URLS_KEY]).toBeDefined();
    });
    await a.engine.sync('local-change');
    expect(server.seq).toBe(seq);

    // Last visited here 31 days ago: the browser expiring old history; it stays in Tazamun.
    setNow(NOW + 31 * DAY_MS + 30_000);
    await browserDeleted({ allHistory: false, urls: ['https://example.org/'] });
    await a.engine.sync('local-change');
    expect(server.seq).toBe(seq);
  });

  it('asks instead of removing anything when all history is cleared; keep changes nothing', async () => {
    const { server, a, setNow } = await twoBrowsers();
    setNow(NOW + 50_000);
    const seq = server.seq;
    await browserDeleted({ allHistory: true, urls: [] });
    await a.engine.sync('local-change');
    expect(server.seq).toBe(seq);
    expect(await readClearedAll(browser)).toBe(NOW + 50_000);

    await answerClearedAll(browser, 'keep');
    expect(await readClearedAll(browser)).toBeUndefined();
    await a.engine.sync('local-change');
    expect(server.seq).toBe(seq);
  });

  it("removes this browser's history up to then when the user chooses so", async () => {
    const { a, setNow } = await twoBrowsers();
    setNow(NOW + 50_000);
    await browserDeleted({ allHistory: true, urls: [] });
    await answerClearedAll(browser, 'remove');
    expect(await readClearedAll(browser)).toBeUndefined();
    await a.engine.sync('local-change');
    expect(times(await record(a.store, 'https://example.org/', 'dev_A'))).toEqual([]);
    expect(times(await record(a.store, 'https://example.org/other', 'dev_A'))).toEqual([]);
    expect(times(await record(a.store, 'https://example.org/', 'dev_B'))).toEqual([35_000]);
  });

  it("doesn't react while history is turned off", async () => {
    await saveSettings(browser, {
      ...(await getSettings(browser)),
      modules: { tabs: true, history: false },
    });
    setup(new FakeServer(), 'dev_A');
    for (const listener of removedListeners) listener({ allHistory: true, urls: [] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await readClearedAll(browser)).toBeUndefined();
  });
});

describe('history search (HIS-11, HIS-12)', () => {
  beforeEach(historyOn);

  it('finds pages from every browser by words of title and URL, grouped by page', async () => {
    const { a, b, use, setNow } = await twoBrowsers();
    const index = await a.index;
    const all = await index.search('example', {}, 10);
    expect(all.map((r) => r.url)).toEqual(['https://example.org/', 'https://example.org/other']);
    expect(all[0]?.browsers.map((x) => x.deviceId)).toEqual(['dev_B', 'dev_A']);
    expect(all[0]?.lastVisit).toBe(NOW + 35_000);
    // Prefixes of words, in any order, all of them.
    expect((await index.search('oth exam', {}, 10)).map((r) => r.url)).toEqual([
      'https://example.org/other',
    ]);
    expect(await index.search('nothing', {}, 10)).toEqual([]);

    // Filters: one browser, and visited since a time.
    expect((await index.search('example', { browsers: ['dev_B'] }, 10)).map((r) => r.url)).toEqual([
      'https://example.org/',
    ]);
    const since = await index.search('example', { since: NOW + 25_000 }, 10);
    expect(since.map((r) => r.url)).toEqual(['https://example.org/']);
    expect(since[0]?.browsers.map((x) => x.deviceId)).toEqual(['dev_B']);

    // B's index follows a removal made in A (through `apply`).
    await requestRemoval(browser, { from: 0, to: NOW + 50_000, browsers: ['dev_B'] });
    setNow(NOW + 50_000);
    await a.engine.sync('local-change');
    expect((await index.search('example', {}, 10))[0]?.browsers.map((x) => x.deviceId)).toEqual([
      'dev_A',
    ]);
    await use('dev_B');
    await b.engine.sync('alarm');
    expect(
      (await (await b.index).search('example', {}, 10))[0]?.browsers.map((x) => x.deviceId),
    ).toEqual(['dev_A']);
  });

  it('read only without the history API: finds other browsers’ pages, records none (MOB-5)', async () => {
    const { server, b, use } = await twoBrowsers();
    await use('dev_B');
    // B loses its history API (Firefox for Android has none; on desktop, access not granted).
    fakeBrowser.history.search = undefined as never;
    expect(b.module.capability()).toBe('read');
    visit('https://example.org/never-recorded', NOW + 45_000);
    const seq = server.seq;
    await b.engine.sync('local-change');
    expect(server.seq).toBe(seq);
    const found = await (await b.index).search('example', {}, 10);
    expect(found.map((r) => r.url)).toEqual(['https://example.org/', 'https://example.org/other']);
  });

  it('rebuilds in batches and resumes after an interruption (Firefox event page)', async () => {
    const count = REBUILD_BATCH * 2 + 500;
    const records = Array.from({ length: count }, (_, i) => ({
      id: `r${String(i).padStart(6, '0')}`,
      payload: {
        v: 2,
        deleted: false,
        hlc: '001795000000000:00000000:dev_B',
        data: {
          deviceId: 'dev_B',
          url: `https://site.example/${String(i)}`,
          title: `Page ${String(i)}`,
          visits: [{ time: NOW - i, transition: 'link' }],
        },
      },
    })) as SyncRecord<schema.HistoryData>[];
    const ctx: DetectContext<schema.HistoryData> = {
      accountId,
      deviceId: 'dev_A',
      mirror: {
        get: (id) => Promise.resolve(records.find((r) => r.id === id)),
        // Not in ID order, as a mirror may list them.
        all: () => Promise.resolve([...records].reverse()),
      },
      keyedId: keyed,
    };
    const index = await freshIndex();
    const batches: number[] = [];
    let failOnce = true;
    const addBatch = index.addBatch.bind(index);
    index.addBatch = async (entries, lastId) => {
      if (batches.length === 1 && failOnce) {
        failOnce = false;
        throw new Error('event page stopped');
      }
      batches.push(entries.length);
      await addBatch(entries, lastId);
    };
    // A browser without the history API, so a run does nothing but the index.
    fakeBrowser.history.search = undefined as never;
    const module = new HistoryModule(
      browser,
      () => NOW,
      () => Promise.resolve(index),
    );
    await expect(module.detectLocalChanges(ctx)).rejects.toThrow('event page stopped');
    expect(await index.buildState(accountId)).toEqual({
      status: 'building',
      lastId: `r${String(REBUILD_BATCH - 1).padStart(6, '0')}`,
    });
    await module.detectLocalChanges(ctx);
    // The first batch isn't written again.
    expect(batches).toEqual([REBUILD_BATCH, REBUILD_BATCH, 500]);
    expect(await index.isCurrent(accountId)).toBe(true);
    expect(await index.search('page', {}, count)).toHaveLength(count);
  }, 60_000);

  it('builds the index from the mirror when it has none, or another account’s', async () => {
    const { a } = await twoBrowsers();
    const index = await a.index;
    await index.rebuild('another account', []);
    expect(await index.search('example', {}, 10)).toEqual([]);
    await a.engine.sync('alarm');
    expect(await index.search('example', {}, 10)).toHaveLength(2);
  });
});
