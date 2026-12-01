/**
 * TAB-12: removing tabs from this browser's *Recently closed* list (TAB-10), one entry or all of
 * them. Only the browser the list belongs to can do it (rule 9: only the owner writes its record);
 * other browsers see the change with their next update.
 *
 * The popup queues the request in `storage.local` (`tabsRecentRemovals`); the tabs module applies
 * it to its own record in its next run and empties the queue once that's committed, as the history
 * module does with removals. The entries hold URLs of tabs this browser already published.
 */
import type { WxtBrowser } from 'wxt/browser';
import { z } from 'zod';
import type { schema } from '@tazamun/core';
import { StoredList } from '../../lib/stored-list.ts';

export const RECENT_REMOVALS_KEY = 'tabsRecentRemovals';

const time = z.number().int().min(0);

const recentRemoval = z.union([
  /** One entry: the URL and the time it closed identify it. */
  z.object({ key: z.string(), url: z.string().min(1), closedAt: time }),
  /** *Clear all*: every entry closed at or before `upTo`, the moment the user cleared the list. */
  z.object({ key: z.string(), upTo: time }),
]);
export type RecentRemoval = z.infer<typeof recentRemoval>;

export function recentRemovalQueue(browser: WxtBrowser): StoredList<RecentRemoval> {
  return new StoredList(browser, 'local', RECENT_REMOVALS_KEY, z.array(recentRemoval));
}

/** The recently closed list without the entries the removals name. */
export function withoutRemoved(
  recent: readonly schema.RecentTab[],
  removals: readonly RecentRemoval[],
): schema.RecentTab[] {
  return recent.filter(
    (entry) =>
      !removals.some((r) =>
        'upTo' in r
          ? entry.closedAt <= r.upTo
          : r.url === entry.url && r.closedAt === entry.closedAt,
      ),
  );
}

/** TAB-12: remove one entry from this browser's recently closed list. */
export async function removeRecentTab(
  browser: WxtBrowser,
  entry: Pick<schema.RecentTab, 'url' | 'closedAt'>,
): Promise<void> {
  await recentRemovalQueue(browser).add([
    { key: globalThis.crypto.randomUUID(), url: entry.url, closedAt: entry.closedAt },
  ]);
}

/** TAB-12: clear this browser's recently closed list, up to now. */
export async function clearRecentTabs(browser: WxtBrowser, now = Date.now()): Promise<void> {
  await recentRemovalQueue(browser).add([{ key: globalThis.crypto.randomUUID(), upTo: now }]);
}
