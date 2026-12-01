import { describe, expect, it } from 'vitest';
import type { schema } from '@tazamun/core';
import type { SyncRecord } from '../../engine/module.ts';
import { affectedRecords, countAffectedPages, periodRange } from './removal.ts';

const T = Date.UTC(2026, 11, 1, 12);
const HLC = '001795000000000:00000000:dev_A';

function rec(
  id: string,
  deviceId: string,
  url: string,
  times: number[],
): SyncRecord<schema.HistoryData> {
  return {
    id,
    payload: {
      v: 2,
      deleted: false,
      hlc: HLC,
      data: {
        deviceId,
        url,
        title: '',
        visits: times.map((time) => ({ time, transition: 'link' })),
      },
    },
  };
}

const records = [
  rec('a1', 'dev_A', 'https://one.example/', [T - 10]),
  rec('b1', 'dev_B', 'https://one.example/', [T - 20]),
  rec('a2', 'dev_A', 'https://two.example/', [T - 5_000_000]),
  { id: 'gone', payload: { v: 2, deleted: true, hlc: HLC } } as SyncRecord<schema.HistoryData>,
];

describe('periodRange (HIS-8)', () => {
  it('ends now and reaches back the period; all starts at 0', () => {
    expect(periodRange('hour', T)).toEqual({ from: T - 3_600_000, to: T });
    expect(periodRange('month', T)).toEqual({ from: T - 28 * 86_400_000, to: T });
    expect(periodRange('all', T)).toEqual({ from: 0, to: T });
  });
});

describe('affectedRecords and countAffectedPages (HIS-8)', () => {
  const lastHour = periodRange('hour', T);

  it('picks live records of the chosen browsers with a visit in the range', () => {
    const ids = (browsers: 'all' | 'self' | string[]) =>
      affectedRecords(records, { ...lastHour, browsers }, 'dev_A').map((r) => r.id);
    expect(ids('self')).toEqual(['a1']);
    expect(ids(['dev_B'])).toEqual(['b1']);
    expect(ids('all')).toEqual(['a1', 'b1']);
    expect(
      affectedRecords(
        records,
        { ...periodRange('all', T), browsers: 'all', ids: ['a2'] },
        'dev_A',
      ).map((r) => r.id),
    ).toEqual(['a2']);
  });

  it('counts a page visited in several browsers once', () => {
    expect(countAffectedPages(records, { ...lastHour, browsers: 'all' }, 'dev_A')).toBe(1);
    expect(
      countAffectedPages(records, { ...periodRange('all', T), browsers: 'all' }, 'dev_A'),
    ).toBe(2);
  });
});
