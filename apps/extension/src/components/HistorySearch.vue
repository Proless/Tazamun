<script setup lang="ts">
// HIS-11: search the history of every browser from the popup, or of one, and since when. Each page
// shows once, with the browsers that visited it. Opening a page is an action in this browser;
// removing it changes only what Tazamun keeps (HIS-8), after a confirmation (rule 6).
import { onUnmounted, ref, watch } from 'vue';
import { browser } from 'wxt/browser';
import type { schema } from '@tazamun/core';
import { t, uiLocale } from '../lib/i18n.ts';
import { requestRemoval } from '../modules/history/removal.ts';
import type { SearchFilters, SearchResult } from '../modules/history/search.ts';
import {
  POPUP_RESULTS,
  SINCE_CHOICES,
  browserNames,
  removalForResult,
  searchHistory,
  sinceFor,
  type SinceChoice,
} from '../modules/history/view.ts';
import { openTab, type OpenResult } from '../modules/tabs/open.ts';
import { displayHost, formatLastSeen } from '../modules/tabs/view.ts';

const props = defineProps<{ devices: schema.Device[] | undefined; selfId: string }>();

const text = ref('');
/** `all`, or one browser's device ID. */
const target = ref('all');
const since = ref<SinceChoice>('any');
const results = ref<SearchResult[]>([]);
const confirming = ref<string | undefined>();
const opened = ref<OpenResult | undefined>();
const locale = uiLocale();
let timer: ReturnType<typeof setTimeout> | undefined;
/** Only the latest search may set the results; an older, slower one is dropped. */
let generation = 0;

const SINCE_LABELS = {
  any: 'historySinceAny',
  day: 'historySinceDay',
  week: 'historySinceWeek',
  month: 'historySinceMonth',
} as const satisfies Record<SinceChoice, string>;

async function run(): Promise<void> {
  const mine = ++generation;
  const now = Date.now();
  const filters: SearchFilters = {
    ...(target.value === 'all' ? {} : { browsers: [target.value] }),
  };
  const from = sinceFor(since.value, now);
  const found = await searchHistory(
    text.value,
    from === undefined ? filters : { ...filters, since: from },
    POPUP_RESULTS,
  );
  if (mine === generation) results.value = found;
}

watch([text, target, since], () => {
  confirming.value = undefined;
  if (timer !== undefined) clearTimeout(timer);
  timer = setTimeout(() => void run(), 150);
});
void run();

onUnmounted(() => {
  if (timer !== undefined) clearTimeout(timer);
});

function names(result: SearchResult): string {
  return browserNames(result, props.devices, props.selfId, {
    thisBrowser: t('historyThisBrowser'),
    unknown: t('tabsUnknownDevice'),
  }).join(', ');
}

async function open(url: string): Promise<void> {
  opened.value = await openTab(browser, url, navigator.clipboard);
  if (opened.value === 'opened') window.close();
}

async function remove(result: SearchResult): Promise<void> {
  await requestRemoval(browser, removalForResult(result, Date.now()));
  confirming.value = undefined;
  results.value = results.value.filter((r) => r.url !== result.url);
}
</script>

<template>
  <section class="history-search">
    <h2>{{ t('historySearchHeading') }}</h2>
    <input
      v-model="text"
      type="search"
      class="query"
      :placeholder="t('historySearchPlaceholder')"
      :aria-label="t('historySearchHeading')"
    />
    <div class="filters">
      <select v-model="target" :aria-label="t('historyRemoveBrowser')">
        <option value="all">{{ t('historyRemoveAllBrowsers') }}</option>
        <option :value="selfId">{{ t('historyThisBrowser') }}</option>
        <template v-for="d in devices ?? []" :key="d.id">
          <option v-if="d.id !== selfId" :value="d.id">{{ d.name }}</option>
        </template>
      </select>
      <select v-model="since" :aria-label="t('historySince')">
        <option v-for="c in SINCE_CHOICES" :key="c" :value="c">{{ t(SINCE_LABELS[c]) }}</option>
      </select>
    </div>
    <p v-if="opened === 'copied'" role="status" class="muted hint">{{ t('tabsCopied') }}</p>
    <p v-if="results.length === 0" class="muted hint">{{ t('historyNoResults') }}</p>
    <ul>
      <li v-for="r in results" :key="r.url">
        <div class="row">
          <button type="button" class="page" @click="open(r.url)">
            <span class="title">{{ r.title === '' ? r.url : r.title }}</span>
            <span class="host muted">
              {{ displayHost(r.url) }} · {{ formatLastSeen(r.lastVisit, Date.now(), locale) }}
            </span>
            <span class="host muted">
              {{ names(r) }}<template v-if="r.private"> · {{ t('tabsPrivateWindow') }}</template>
            </span>
          </button>
          <button type="button" class="link" @click="confirming = r.url">
            {{ t('historyRemovePage') }}
          </button>
        </div>
        <div v-if="confirming === r.url" class="confirm" role="alertdialog">
          <p>{{ t('historyRemovePageConfirm') }}</p>
          <div class="actions">
            <button type="button" @click="remove(r)">{{ t('historyRemoveConfirm') }}</button>
            <button type="button" class="secondary" @click="confirming = undefined">
              {{ t('optionsCancel') }}
            </button>
          </div>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.history-search {
  margin-block-start: 0.75rem;
}

h2 {
  margin-block: 0 0.5rem;
  font-size: 1rem;
}

.query {
  inline-size: 100%;
  box-sizing: border-box;
}

.filters {
  display: flex;
  gap: 0.5rem;
  margin-block: 0.375rem;
}

ul {
  max-block-size: 20rem;
  overflow-y: auto;
  margin: 0;
  padding: 0;
  list-style: none;
}

.row {
  display: flex;
  align-items: start;
  gap: 0.25rem;
}

button.page {
  display: grid;
  flex: 1;
  min-inline-size: 0;
  padding: 0.3rem 0.4rem;
  border-radius: 4px;
  text-align: start;
  color: inherit;
  background: transparent;
}

button.page:hover,
button.page:focus-visible {
  background: color-mix(in srgb, var(--accent) 12%, transparent);
}

.title,
.host {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.host {
  font-size: 0.8rem;
}

.confirm {
  margin-block: 0.25rem 0.5rem;
  padding: 0.5rem 0.625rem;
  border-radius: 6px;
  background: var(--warning-bg);
  font-size: 0.85rem;
}
</style>
