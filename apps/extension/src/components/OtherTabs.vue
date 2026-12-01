<script setup lang="ts">
// TAB-6: the picked browser's tabs (UI-1), or every other browser's, grouped by device and window,
// with device name and last-seen time;
// "open now" or "open when last seen" (TAB-11), and the recently closed ones (TAB-10).
// Click a tab to open it here, or open a whole window. Favicons aren't loaded: fetching them from
// the sites would be a third-party request (PRIV-4).
import { computed, ref } from 'vue';
import { browser } from 'wxt/browser';
import type { schema } from '@tazamun/core';
import { t, uiLocale } from '../lib/i18n.ts';
import { openTab, openWindow, type OpenResult } from '../modules/tabs/open.ts';
import {
  browserTabs,
  displayHost,
  formatLastSeen,
  otherDevicesTabs,
  type DeviceTabs,
} from '../modules/tabs/view.ts';
import type { BrowserChoice } from '../lib/browser-picker.ts';
import { clearRecentTabs, removeRecentTab } from '../modules/tabs/recent-removal.ts';
import type { SyncRecord } from '../engine/module.ts';

const props = defineProps<{
  records: SyncRecord<schema.TabsData>[];
  devices: schema.Device[] | undefined;
  selfId: string;
  /** UI-1: every other browser, or the one picked. */
  choice: BrowserChoice;
}>();

const result = ref<OpenResult | undefined>();
/** TAB-12: entries removed here, hidden at once until the next update confirms it. */
const removed = ref(new Set<string>());
const confirmingClear = ref(false);
const now = Date.now();
const locale = uiLocale();

const groups = computed<DeviceTabs[]>(() =>
  props.choice === 'all'
    ? otherDevicesTabs(props.records, props.devices, props.selfId, now)
    : browserTabs(props.records, props.devices, props.choice, now),
);

function closedLabel(closedAt: number): string {
  return t('tabsClosedAgo', [formatLastSeen(closedAt, now, locale)]);
}

function deviceLabel(group: DeviceTabs): string {
  const name = group.name ?? t('tabsUnknownDevice');
  return group.lastSeenAt === undefined
    ? name
    : t('tabsDeviceSeen', [name, formatLastSeen(group.lastSeenAt, now, locale)]);
}

const entryKey = (tab: schema.RecentTab) => `${String(tab.closedAt)} ${tab.url}`;

/** The recently closed tabs to show: without those just removed or cleared here. */
function visibleRecent(group: DeviceTabs): schema.RecentTab[] {
  return group.recent.filter((tab) => !removed.value.has(entryKey(tab)));
}

/** TAB-12: only this browser's own list; the tabs module applies it in its next run. */
async function removeRecent(tab: schema.RecentTab): Promise<void> {
  removed.value = new Set([...removed.value, entryKey(tab)]);
  await removeRecentTab(browser, tab);
}

async function clearRecent(group: DeviceTabs): Promise<void> {
  confirmingClear.value = false;
  removed.value = new Set([...removed.value, ...group.recent.map(entryKey)]);
  await clearRecentTabs(browser);
}

async function open(url: string): Promise<void> {
  result.value = await openTab(browser, url, navigator.clipboard);
  if (result.value === 'opened') window.close();
}

/** TAB-6: every open tab of a browser, one new window per window, in their order. */
async function openBrowser(group: DeviceTabs): Promise<void> {
  for (const w of group.windows) {
    result.value = await openWindow(
      browser,
      w.tabs.map((tab) => tab.url),
      navigator.clipboard,
    );
    if (result.value !== 'opened') return;
  }
  window.close();
}

async function openAll(w: schema.TabWindow): Promise<void> {
  result.value = await openWindow(
    browser,
    w.tabs.map((tab) => tab.url),
    navigator.clipboard,
  );
  if (result.value === 'opened') window.close();
}
</script>

<template>
  <section class="other-tabs">
    <h2>{{ choice === 'all' ? t('tabsHeading') : t('tabsHeadingOne') }}</h2>
    <p v-if="groups.length === 0" class="muted hint">
      {{ choice === 'all' ? t('tabsNone') : t('tabsNoneOne') }}
    </p>
    <div v-for="group in groups" :key="group.deviceId" class="device">
      <h3>{{ group.deviceId === selfId ? t('historyThisBrowser') : deviceLabel(group) }}</h3>
      <div v-if="group.tabCount > 0" class="window-head">
        <span class="section muted">
          {{
            group.live === false
              ? t('tabsOpenWhenLastSeen', [String(group.tabCount)])
              : t('tabsOpenNow', [String(group.tabCount)])
          }}
        </span>
        <button
          v-if="group.deviceId !== selfId && group.windows.length > 1"
          type="button"
          class="link"
          @click="openBrowser(group)"
        >
          {{ t('tabsOpenAllBrowser') }}
        </button>
      </div>
      <div v-for="(w, i) in group.windows" :key="i" class="window">
        <div v-if="group.windows.length > 1 || w.tabs.length > 1 || w.private" class="window-head">
          <span class="muted">
            {{ t('tabsWindow', [String(i + 1), String(w.tabs.length)]) }}
            <template v-if="w.private"> · {{ t('tabsPrivateWindow') }}</template>
          </span>
          <button type="button" class="link" @click="openAll(w)">{{ t('tabsOpenAll') }}</button>
        </div>
        <ul>
          <li v-for="(tab, j) in w.tabs" :key="j">
            <button type="button" class="tab" :title="tab.url" @click="open(tab.url)">
              <span class="title">{{ tab.title || displayHost(tab.url) }}</span>
              <span class="host muted">{{ displayHost(tab.url) }}</span>
            </button>
          </li>
        </ul>
      </div>
      <details v-if="visibleRecent(group).length > 0" class="recent">
        <summary class="muted">
          {{ t('tabsRecentlyClosed', [String(visibleRecent(group).length)]) }}
        </summary>
        <div v-if="group.deviceId === selfId" class="recent-actions">
          <button
            v-if="!confirmingClear"
            type="button"
            class="link"
            @click="confirmingClear = true"
          >
            {{ t('tabsRecentClear') }}
          </button>
          <div v-else class="confirm" role="alertdialog" aria-labelledby="clear-recent">
            <p id="clear-recent">{{ t('tabsRecentClearConfirm') }}</p>
            <div class="actions">
              <button type="button" @click="clearRecent(group)">{{ t('tabsRecentClear') }}</button>
              <button type="button" class="secondary" @click="confirmingClear = false">
                {{ t('optionsCancel') }}
              </button>
            </div>
          </div>
        </div>
        <ul>
          <li v-for="tab in visibleRecent(group)" :key="entryKey(tab)" class="recent-row">
            <button type="button" class="tab" :title="tab.url" @click="open(tab.url)">
              <span class="title">{{ tab.title || displayHost(tab.url) }}</span>
              <span class="host muted">
                {{ displayHost(tab.url) }} · {{ closedLabel(tab.closedAt) }}
                <template v-if="tab.private"> · {{ t('tabsPrivateWindow') }}</template>
              </span>
            </button>
            <button
              v-if="group.deviceId === selfId"
              type="button"
              class="link remove"
              :aria-label="t('tabsRecentRemoveLabel', [tab.title || displayHost(tab.url)])"
              @click="removeRecent(tab)"
            >
              {{ t('historyRemovePage') }}
            </button>
          </li>
        </ul>
      </details>
    </div>
    <p v-if="result === 'copied'" role="status" class="hint">{{ t('tabsCopied') }}</p>
    <p v-if="result === 'failed'" role="alert" class="error">{{ t('tabsOpenFailed') }}</p>
  </section>
</template>

<style scoped>
.recent-actions {
  margin-block: 0.25rem;
  font-size: 0.8rem;
}

.recent-row {
  display: flex;
  align-items: start;
  gap: 0.25rem;
}

.recent-row button.tab {
  flex: 1;
  min-inline-size: 0;
}

button.remove {
  padding-block-start: 0.3rem;
  font-size: 0.8rem;
}

.confirm {
  padding: 0.5rem 0.625rem;
  border-radius: 6px;
  background: var(--warning-bg);
}

.other-tabs {
  max-block-size: 26rem;
  overflow-y: auto;
  margin-block-start: 0.75rem;
}

h2 {
  margin-block: 0 0.5rem;
  font-size: 1rem;
}

h3 {
  margin-block: 0.75rem 0.25rem;
  font-size: 0.9rem;
}

.section {
  margin-block: 0 0.125rem;
  font-size: 0.8rem;
}

.recent summary {
  margin-block-start: 0.375rem;
  font-size: 0.8rem;
  cursor: pointer;
}

.window-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  font-size: 0.8rem;
}

ul {
  margin: 0;
  padding: 0;
  list-style: none;
}

button.tab {
  display: grid;
  inline-size: 100%;
  padding: 0.3rem 0.4rem;
  border-radius: 4px;
  text-align: start;
  color: inherit;
  background: transparent;
}

button.tab:hover,
button.tab:focus-visible {
  background: color-mix(in srgb, var(--accent) 12%, transparent);
}

.title,
.host {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.host {
  font-size: 0.75rem;
}

button.link {
  padding: 0;
  color: var(--accent);
  background: transparent;
  font-size: 0.8rem;
}
</style>
