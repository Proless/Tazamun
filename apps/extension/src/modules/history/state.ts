/**
 * Where the history module is in reading the browser's history (HIS-3, HIS-4), in `storage.local`
 * under `historyState`. Holds times and counts only, never URLs (rule 5).
 *
 * - `captureFrom`: visits at or after this time are read with `getVisits` on the next run (HIS-4).
 * - `import`: the first import's window, read from the newest end backwards in chunks (HIS-3).
 *   `end` moves towards `start` with each chunk; `done` once a chunk comes back short.
 *
 * The state belongs to one account and device: another one starts over with a fresh import.
 */
import type { WxtBrowser } from 'wxt/browser';
import { z } from 'zod';

export const HISTORY_STATE_KEY = 'historyState';

const historyState = z.object({
  accountId: z.string(),
  deviceId: z.string(),
  captureFrom: z.number().int().min(0),
  import: z.object({
    start: z.number().int().min(0),
    /** Where the import began (the first `end`), for the progress. */
    from: z.number().int().min(0),
    end: z.number().int().min(0),
    /** History entries read so far. */
    entries: z.number().int().min(0),
    done: z.boolean(),
  }),
});
export type HistoryState = z.infer<typeof historyState>;

export const DAY_MS = 86_400_000;

export function initialState(
  scope: { accountId: string; deviceId: string },
  now: number,
  importDays: number,
): HistoryState {
  const start = Math.max(0, now - importDays * DAY_MS);
  return {
    ...scope,
    captureFrom: now,
    import: { start, from: now, end: now, entries: 0, done: false },
  };
}

/** The saved state, or undefined when there is none, it's corrupted, or it's another account's. */
export async function loadState(
  browser: WxtBrowser,
  scope?: { accountId: string; deviceId: string },
): Promise<HistoryState | undefined> {
  const raw = (await browser.storage.local.get(HISTORY_STATE_KEY))[HISTORY_STATE_KEY];
  const parsed = historyState.safeParse(raw);
  if (!parsed.success) return undefined;
  if (
    scope !== undefined &&
    (parsed.data.accountId !== scope.accountId || parsed.data.deviceId !== scope.deviceId)
  ) {
    return undefined;
  }
  return parsed.data;
}

export async function saveState(browser: WxtBrowser, state: HistoryState): Promise<void> {
  await browser.storage.local.set({ [HISTORY_STATE_KEY]: state });
}

/** Forget the state, so the next run starts a fresh import (history turned on again). */
export async function resetState(browser: WxtBrowser): Promise<void> {
  await browser.storage.local.remove(HISTORY_STATE_KEY);
}

export interface ImportProgress {
  readonly done: boolean;
  /** 0–100, by how much of the time window was read. */
  readonly percent: number;
  readonly entries: number;
}

/** PERF-3: the import's progress for the options page. */
export function importProgress(state: HistoryState | undefined): ImportProgress | undefined {
  if (state === undefined) return undefined;
  const { start, from, end, entries, done } = state.import;
  const span = from - start;
  const percent = done || span <= 0 ? 100 : Math.floor(((from - end) / span) * 100);
  return { done, percent: Math.min(100, Math.max(0, percent)), entries };
}
