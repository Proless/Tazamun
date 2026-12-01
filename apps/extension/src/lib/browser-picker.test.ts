import { beforeEach, describe, expect, it } from 'vitest';
import { browser } from 'wxt/browser';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { schema } from '@tazamun/core';
import { loadChoice, pickerEntries, saveChoice } from './browser-picker.ts';

const device = (id: string, name: string, lastSeenAt: string): schema.Device => ({
  id,
  name,
  browser: { family: 'chrome', version: '140' },
  createdAt: '2026-11-01T00:00:00Z',
  lastSeenAt,
  current: false,
});

beforeEach(() => {
  fakeBrowser.reset();
});

describe('browser picker (UI-1, ADR-0016)', () => {
  const devices = [
    device('dev_old', 'Old laptop', '2026-11-20T00:00:00Z'),
    device('dev_self', 'Me', '2026-12-01T12:00:00Z'),
    device('dev_new', 'Work Edge', '2026-12-01T11:00:00Z'),
  ];

  it('lists all browsers, the others by last seen, then this one', () => {
    expect(pickerEntries(devices, [], 'dev_self')).toEqual([
      { id: 'all', name: undefined, self: false },
      { id: 'dev_new', name: 'Work Edge', self: false },
      { id: 'dev_old', name: 'Old laptop', self: false },
      { id: 'dev_self', name: undefined, self: true },
    ]);
  });

  it('falls back to the browsers known from the mirror when offline', () => {
    expect(pickerEntries(undefined, ['dev_x', 'dev_self'], 'dev_self').map((e) => e.id)).toEqual([
      'all',
      'dev_x',
      'dev_self',
    ]);
  });

  it('remembers the choice while it is still a browser of the account', async () => {
    const entries = pickerEntries(devices, [], 'dev_self');
    expect(await loadChoice(browser, entries)).toBe('all');
    await saveChoice(browser, 'dev_new');
    expect(await loadChoice(browser, entries)).toBe('dev_new');
    await saveChoice(browser, 'dev_revoked');
    expect(await loadChoice(browser, entries)).toBe('all');
  });
});
