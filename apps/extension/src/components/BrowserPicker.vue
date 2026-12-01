<script setup lang="ts">
// UI-1 (ADR-0016): pick the browser whose data the popup shows: all of them, another one, or this
// one. Buttons rather than a select, so the browsers are visible at a glance and reachable by touch.
import { t } from '../lib/i18n.ts';
import type { BrowserChoice, PickerEntry } from '../lib/browser-picker.ts';

defineProps<{ entries: readonly PickerEntry[]; modelValue: BrowserChoice }>();
const emit = defineEmits<{ 'update:modelValue': [choice: BrowserChoice] }>();

function label(entry: PickerEntry): string {
  if (entry.id === 'all') return t('pickerAll');
  if (entry.self) return t('historyThisBrowser');
  return entry.name ?? t('tabsUnknownDevice');
}
</script>

<template>
  <nav class="picker" :aria-label="t('pickerLabel')">
    <button
      v-for="entry in entries"
      :key="entry.id"
      type="button"
      class="choice"
      :aria-pressed="entry.id === modelValue"
      @click="emit('update:modelValue', entry.id)"
    >
      {{ label(entry) }}
    </button>
  </nav>
</template>

<style scoped>
.picker {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
  margin-block: 0.75rem 0.25rem;
}

button.choice {
  min-block-size: 2rem;
  padding: 0.25rem 0.625rem;
  border-radius: 999px;
  font-size: 0.85rem;
  color: inherit;
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--border);
}

button.choice[aria-pressed='true'] {
  color: var(--accent-fg);
  background: var(--accent);
  box-shadow: none;
}
</style>
