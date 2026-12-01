import { beforeEach, describe, expect, it } from 'vitest';
import { browser } from 'wxt/browser';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { SearchResult } from '../modules/history/search.ts';
import { omniboxSuggestions, omniboxTarget } from '../modules/history/view.ts';
import { registerOmnibox } from './omnibox.ts';

const result = (url: string, title: string): SearchResult => ({
  url,
  title,
  lastVisit: 1,
  browsers: [{ deviceId: 'dev_A', lastVisit: 1 }],
  ids: ['r'],
  private: false,
});

describe('omnibox suggestions (UI-5)', () => {
  it('escapes titles and URLs as XML for Chromium, and shows plain text in Firefox', () => {
    const r = result('https://a.example/?x=1&y=<2>', 'Tom & "Jerry"');
    expect(omniboxSuggestions([r], false)).toEqual([
      {
        content: 'https://a.example/?x=1&y=<2>',
        description:
          'Tom &amp; &quot;Jerry&quot; <dim>—</dim> <url>https://a.example/?x=1&amp;y=&lt;2&gt;</url>',
      },
    ]);
    expect(omniboxSuggestions([r], true)[0]?.description).toBe(
      'Tom & "Jerry" — https://a.example/?x=1&y=<2>',
    );
    expect(omniboxSuggestions([result('https://b.example/', '')], true)[0]?.description).toBe(
      'https://b.example/ — https://b.example/',
    );
  });

  it('opens a chosen URL, or the best match for typed words, and only web pages', async () => {
    const search = (text: string) =>
      Promise.resolve(text === 'news' ? [result('https://news.example/', 'News')] : []);
    expect(await omniboxTarget('https://x.example/', search)).toBe('https://x.example/');
    expect(await omniboxTarget('  news ', search)).toBe('https://news.example/');
    expect(await omniboxTarget('nothing', search)).toBeUndefined();
    expect(
      await omniboxTarget('x', () => Promise.resolve([result('javascript:alert(1)', 'bad')])),
    ).toBeUndefined();
  });
});

describe('registerOmnibox (UI-5)', () => {
  type Changed = (text: string, suggest: (s: unknown[]) => void) => void;
  type Entered = (text: string, disposition: string) => void;
  let changed: Changed | undefined;
  let entered: Entered | undefined;

  beforeEach(() => {
    fakeBrowser.reset();
    changed = undefined;
    entered = undefined;
    fakeBrowser.i18n.getMessage = () => 'Search history';
    fakeBrowser.omnibox.setDefaultSuggestion = () => Promise.resolve();
    fakeBrowser.omnibox.onInputChanged.addListener = (l: Changed) => {
      changed = l;
    };
    fakeBrowser.omnibox.onInputEntered.addListener = (l: Entered) => {
      entered = l;
    };
  });

  it('suggests matches and opens the chosen one as the browser asks', async () => {
    const search = (text: string) =>
      Promise.resolve(text === 'news' ? [result('https://news.example/', 'News')] : []);
    registerOmnibox(browser, true, search);
    const suggestions = await new Promise<unknown[]>((resolve) => {
      changed?.('news', resolve);
    });
    expect(suggestions).toHaveLength(1);

    const before = (await browser.tabs.query({})).length;
    entered?.('news', 'newForegroundTab');
    await expect.poll(async () => (await browser.tabs.query({})).length).toBe(before + 1);
    const tabs = await browser.tabs.query({ url: 'https://news.example/' });
    expect(tabs[0]?.active).toBe(true);
  });

  it('does nothing where there is no omnibox API (Firefox for Android)', () => {
    const withoutOmnibox = { ...browser, omnibox: undefined } as unknown as typeof browser;
    expect(() => {
      registerOmnibox(withoutOmnibox, true);
    }).not.toThrow();
  });
});
