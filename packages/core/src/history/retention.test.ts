import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { HistoryData } from '../schema/index.ts';
import { DAY_MS, historyExpiry } from './retention.ts';

const data = (times: number[], clearedAt?: number): HistoryData => ({
  url: 'https://example.org/',
  title: '',
  visits: times.map((time) => ({ deviceId: 'dev_A', time, transition: 'link' })),
  ...(clearedAt === undefined ? {} : { clearedAt }),
});

describe('historyExpiry (HIS-7)', () => {
  it('expires the retention period after the latest visit', () => {
    expect(historyExpiry(data([5, 1_000, 20]), 365)).toBe(1_000 + 365 * DAY_MS);
  });

  it('keeps a deleted page until visits from before the deletion have expired too', () => {
    expect(historyExpiry(data([1_000], 5_000), 30)).toBe(5_000 + 30 * DAY_MS);
    expect(historyExpiry(data([], 5_000), 30)).toBe(5_000 + 30 * DAY_MS);
    expect(historyExpiry({ ...data([1_000]), clearedBy: { dev_B: 7_000 } }, 30)).toBe(
      7_000 + 30 * DAY_MS,
    );
  });

  it('keeps everything forever with 0 days', () => {
    expect(historyExpiry(data([1_000]), 0)).toBeUndefined();
  });

  it('rejects negative and fractional days', () => {
    expect(() => historyExpiry(data([1]), -1)).toThrow(RangeError);
    expect(() => historyExpiry(data([1]), 1.5)).toThrow(RangeError);
  });

  it('never expires a record before any of its visits is out of retention', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 4e12 }), { minLength: 1, maxLength: 50 }),
        fc.integer({ min: 1, max: 3650 }),
        (times, days) => {
          const expiry = historyExpiry(data(times), days);
          expect(expiry).toBeDefined();
          for (const t of times) expect(expiry).toBeGreaterThanOrEqual(t + days * DAY_MS);
        },
      ),
    );
  });
});
