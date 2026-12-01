<script setup lang="ts">
// HIS-8: remove a period of history from Tazamun, for this browser, another one or all. Shows how
// many pages lose visits and changes nothing until the user confirms (rule 6). Browsers' own
// history is never changed (HIS-6).
import { computed, ref } from 'vue';
import { browser } from 'wxt/browser';
import type { schema } from '@tazamun/core';
import { t } from '../lib/i18n.ts';
import { readMirror } from '../lib/sync-client.ts';
import {
  REMOVAL_PERIODS,
  countAffectedPages,
  periodRange,
  requestRemoval,
  type RemovalPeriod,
  type RemovalRequest,
} from '../modules/history/removal.ts';

const props = defineProps<{ devices: schema.Device[] | undefined; selfId: string }>();

const period = ref<RemovalPeriod>('hour');
/** `self`, `all`, or another device's ID. */
const target = ref('self');
const pending = ref<{ request: RemovalRequest; pages: number } | undefined>();
const done = ref(false);

const others = computed(() => (props.devices ?? []).filter((d) => d.id !== props.selfId));

const PERIOD_LABELS = {
  hour: 'historyRemovePeriod_hour',
  day: 'historyRemovePeriod_day',
  week: 'historyRemovePeriod_week',
  month: 'historyRemovePeriod_month',
  all: 'historyRemovePeriod_all',
} as const satisfies Record<RemovalPeriod, string>;

function periodLabel(p: RemovalPeriod): string {
  return t(PERIOD_LABELS[p]);
}

async function preview(): Promise<void> {
  done.value = false;
  const browsers =
    target.value === 'self' || target.value === 'all' ? target.value : [target.value];
  const request: RemovalRequest = { ...periodRange(period.value, Date.now()), browsers };
  const records = await readMirror<schema.HistoryData>('history');
  pending.value = { request, pages: countAffectedPages(records, request, props.selfId) };
}

async function confirm(): Promise<void> {
  if (pending.value === undefined) return;
  await requestRemoval(browser, pending.value.request);
  pending.value = undefined;
  done.value = true;
}
</script>

<template>
  <div class="removal">
    <h3>{{ t('historyRemoveHeading') }}</h3>
    <p class="muted hint">{{ t('historyRemoveHelp') }}</p>
    <div class="row">
      <label>
        {{ t('historyRemovePeriod') }}
        <select v-model="period" @change="pending = undefined">
          <option v-for="p in REMOVAL_PERIODS" :key="p" :value="p">{{ periodLabel(p) }}</option>
        </select>
      </label>
      <label>
        {{ t('historyRemoveBrowser') }}
        <select v-model="target" @change="pending = undefined">
          <option value="self">{{ t('historyRemoveThisBrowser') }}</option>
          <option v-for="d in others" :key="d.id" :value="d.id">{{ d.name }}</option>
          <option value="all">{{ t('historyRemoveAllBrowsers') }}</option>
        </select>
      </label>
      <button type="button" class="secondary" @click="preview">
        {{ t('historyRemoveButton') }}
      </button>
    </div>
    <div v-if="pending" class="confirm" role="alertdialog" aria-labelledby="removal-preview">
      <template v-if="pending.pages === 0">
        <p id="removal-preview">{{ t('historyRemoveNothing') }}</p>
        <button type="button" class="secondary" @click="pending = undefined">
          {{ t('optionsCancel') }}
        </button>
      </template>
      <template v-else>
        <p id="removal-preview">{{ t('historyRemovePreview', [String(pending.pages)]) }}</p>
        <div class="actions">
          <button type="button" @click="confirm">{{ t('historyRemoveConfirm') }}</button>
          <button type="button" class="secondary" @click="pending = undefined">
            {{ t('optionsCancel') }}
          </button>
        </div>
      </template>
    </div>
    <p v-if="done" role="status" class="muted hint">{{ t('historyRemoveDone') }}</p>
  </div>
</template>

<style scoped>
.removal {
  margin-block-start: 1rem;
}

h3 {
  margin-block: 0 0.25rem;
  font-size: 1rem;
}

.row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem 1rem;
  align-items: end;
}

.confirm {
  margin-block: 0.5rem;
  padding: 0.75rem;
  border-radius: 6px;
  background: var(--warning-bg);
}
</style>
