<script setup lang="ts">
// HIS-10: after this browser's history was cleared, ask whether to remove this browser's history
// from Tazamun too, instead of removing anything by itself. Shown in the popup and the options
// page until answered. Other browsers' history in Tazamun is never touched by this.
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { browser } from 'wxt/browser';
import { t, uiLocale } from '../lib/i18n.ts';
import { answerClearedAll, readClearedAll, watchClearedAll } from '../modules/history/removal.ts';

const clearedAt = ref<number | undefined>();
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
  });
  clearedAt.value = await readClearedAll(browser);
});

onUnmounted(() => {
  stop?.();
});

async function answer(choice: 'remove' | 'keep'): Promise<void> {
  // The history module notices a queued removal and applies it in its next run.
  await answerClearedAll(browser, choice);
}
</script>

<template>
  <div v-if="clearedAt !== undefined" class="cleared" role="alertdialog" aria-labelledby="cleared">
    <p id="cleared">{{ t('historyClearedQuestion', [when]) }}</p>
    <div class="actions">
      <button type="button" @click="answer('remove')">{{ t('historyClearedRemove') }}</button>
      <button type="button" class="secondary" @click="answer('keep')">
        {{ t('historyClearedKeep') }}
      </button>
    </div>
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
