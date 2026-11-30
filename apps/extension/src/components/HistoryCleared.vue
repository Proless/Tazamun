<script setup lang="ts">
// HIS-10: after this browser's history was cleared, ask what happens to synced history instead of
// wiping it: remove this browser's visits, remove everything up to then (confirmed first), or keep
// it. Shown in the popup and the options page until answered.
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { browser } from 'wxt/browser';
import { t, uiLocale } from '../lib/i18n.ts';
import { answerClearedAll, readClearedAll, watchClearedAll } from '../modules/history/deletions.ts';

const clearedAt = ref<number | undefined>();
const confirmingAll = ref(false);
let stop: (() => void) | undefined;

const when = computed(() =>
  clearedAt.value === undefined
    ? ''
    : new Date(clearedAt.value).toLocaleString(uiLocale(), {
        dateStyle: 'medium',
        timeStyle: 'short',
      }),
);

onMounted(async () => {
  stop = watchClearedAll(browser, (at) => {
    clearedAt.value = at;
    confirmingAll.value = false;
  });
  clearedAt.value = await readClearedAll(browser);
});

onUnmounted(() => {
  stop?.();
});

async function answer(choice: 'device' | 'all' | 'keep'): Promise<void> {
  // The history module notices the queued deletion and publishes it in its next run.
  await answerClearedAll(browser, choice);
}
</script>

<template>
  <div v-if="clearedAt !== undefined" class="cleared" role="alertdialog" aria-labelledby="cleared">
    <template v-if="!confirmingAll">
      <p id="cleared">{{ t('historyClearedQuestion', [when]) }}</p>
      <div class="actions">
        <button type="button" @click="answer('device')">{{ t('historyClearedDevice') }}</button>
        <button type="button" class="secondary" @click="confirmingAll = true">
          {{ t('historyClearedAll') }}
        </button>
        <button type="button" class="secondary" @click="answer('keep')">
          {{ t('historyClearedKeep') }}
        </button>
      </div>
    </template>
    <template v-else>
      <p id="cleared">{{ t('historyClearedAllConfirm', [when]) }}</p>
      <div class="actions">
        <button type="button" @click="answer('all')">{{ t('historyClearedAllYes') }}</button>
        <button type="button" class="secondary" @click="confirmingAll = false">
          {{ t('optionsCancel') }}
        </button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.cleared {
  margin-block: 0.5rem;
  padding: 0.75rem;
  border-radius: 6px;
  background: var(--warning-bg);
}
</style>
