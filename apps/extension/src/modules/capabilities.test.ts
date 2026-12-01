import { beforeEach, describe, expect, it } from 'vitest';
import { browser } from 'wxt/browser';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { historyCapability, moduleCapabilities, tabsCapability } from './capabilities.ts';
import { HistoryModule } from './history/module.ts';
import { TabsModule } from './tabs/module.ts';

beforeEach(() => {
  fakeBrowser.reset();
});

describe('module capabilities (MOB-2, ADR-0012)', () => {
  it('desktop with history access: both write', () => {
    fakeBrowser.history.search = () => Promise.resolve([]);
    expect(moduleCapabilities(browser)).toEqual({ tabs: 'write', history: 'write' });
    expect(new HistoryModule(browser).capability()).toBe('write');
    expect(new TabsModule(browser).capability()).toBe('write');
  });

  it('no history API (Firefox for Android, or access not granted): history is read only', () => {
    fakeBrowser.history.search = undefined as never;
    expect(historyCapability(browser)).toBe('read');
    const withoutHistory = { ...browser, history: undefined } as unknown as typeof browser;
    expect(historyCapability(withoutHistory)).toBe('read');
    expect(new HistoryModule(withoutHistory).capability()).toBe('read');
  });

  it('no tabs API: tabs are not available', () => {
    const withoutTabs = { ...browser, tabs: undefined } as unknown as typeof browser;
    expect(tabsCapability(withoutTabs)).toBe('none');
  });
});
