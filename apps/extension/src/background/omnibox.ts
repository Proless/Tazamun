/**
 * UI-5: the `tz` address-bar keyword. Typing `tz` and a space or Tab, then words, suggests pages
 * from the history of every browser (HIS-11); Enter opens the chosen page, or the best match for
 * typed words. Opening a page is an action in this browser, which the user starts here (rule 8).
 *
 * Firefox for Android has no `omnibox` API (MOB-5): nothing is registered there.
 */
import type { WxtBrowser } from 'wxt/browser';
import { t } from '../lib/i18n.ts';
import type { SearchResult } from '../modules/history/search.ts';
import {
  OMNIBOX_RESULTS,
  omniboxSuggestions,
  omniboxTarget,
  searchHistory,
} from '../modules/history/view.ts';

type Search = (text: string, limit: number) => Promise<readonly SearchResult[]>;

const defaultSearch: Search = (text, limit) => searchHistory(text, {}, limit);

/** Register the listeners; call synchronously at the top level of the background script. */
export function registerOmnibox(
  browser: WxtBrowser,
  firefox: boolean,
  search: Search = defaultSearch,
): void {
  const omnibox = (browser as { omnibox?: WxtBrowser['omnibox'] }).omnibox;
  if (omnibox === undefined) return;
  try {
    void omnibox.setDefaultSuggestion({ description: t('omniboxDefault') });
  } catch {
    // Not every browser lets the default suggestion be set before the keyword is used.
  }
  omnibox.onInputChanged.addListener((text, suggest) => {
    void search(text, OMNIBOX_RESULTS)
      .then((results) => {
        suggest(omniboxSuggestions(results, firefox));
      })
      .catch(() => {
        suggest([]);
      });
  });
  omnibox.onInputEntered.addListener((text, disposition) => {
    void openEntered(browser, text, disposition, search);
  });
}

async function openEntered(
  browser: WxtBrowser,
  text: string,
  disposition: string,
  search: Search,
): Promise<void> {
  const url = await omniboxTarget(text, (words) => search(words, 1));
  if (url === undefined) return;
  if (disposition === 'currentTab') {
    await browser.tabs.update({ url });
  } else {
    await browser.tabs.create({ url, active: disposition !== 'newBackgroundTab' });
  }
}
