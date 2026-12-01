import { describe, expect, it } from 'vitest';
import type { SearchResult } from './search.ts';
import { browserNames, removalForResult, sinceFor } from './view.ts';

const T = Date.UTC(2026, 11, 1, 12);
const result: SearchResult = {
  url: 'https://a.example/',
  title: 'A',
  lastVisit: T,
  browsers: [
    { deviceId: 'dev_B', lastVisit: T },
    { deviceId: 'dev_A', lastVisit: T - 1 },
    { deviceId: 'dev_gone', lastVisit: T - 2 },
  ],
  ids: ['b', 'a', 'gone'],
  private: false,
};

describe('history view helpers (HIS-8, HIS-11)', () => {
  it('names the browsers of a result, this one and revoked ones included', () => {
    const devices = [
      { id: 'dev_A', name: 'Firefox' },
      { id: 'dev_B', name: 'Edge' },
    ];
    const labels = { thisBrowser: 'This browser', unknown: 'Removed browser' };
    expect(browserNames(result, devices, 'dev_A', labels)).toEqual([
      'Edge',
      'This browser',
      'Removed browser',
    ]);
    expect(browserNames(result, undefined, 'dev_A', labels)).toEqual([
      'Removed browser',
      'This browser',
      'Removed browser',
    ]);
  });

  it('removes exactly the records shown, everything up to now', () => {
    expect(removalForResult(result, T)).toEqual({
      from: 0,
      to: T,
      browsers: 'all',
      ids: ['b', 'a', 'gone'],
    });
  });

  it('turns date choices into a since time', () => {
    expect(sinceFor('any', T)).toBeUndefined();
    expect(sinceFor('day', T)).toBe(T - 86_400_000);
    expect(sinceFor('month', T)).toBe(T - 30 * 86_400_000);
  });
});
