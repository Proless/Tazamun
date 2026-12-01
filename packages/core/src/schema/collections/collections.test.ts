import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decodePayload, livePayload } from '../payload.ts';
import { extensions } from './extensions.ts';
import { MAX_REMOVED_RANGES, MAX_VISITS, history } from './history.ts';
import { MAX_FAVICON_URL_LENGTH, tabs } from './tabs.ts';

const HLC = '001795000000000:00000000:dev-a';
const T = 1_795_000_000_000;
const decode = (collection: Parameters<typeof decodePayload>[0], data: unknown) =>
  decodePayload(collection, JSON.parse(JSON.stringify({ v: 1, deleted: false, hlc: HLC, data })));

const tab = (extra: object = {}) => ({
  url: 'https://example.org/',
  title: 'Example',
  pinned: false,
  active: true,
  ...extra,
});

describe('tabs', () => {
  it('accepts windows with tabs and optional fields', () => {
    const data = {
      windows: [
        {
          focused: true,
          tabs: [tab({ lastAccessed: T, favIconUrl: 'https://example.org/f.ico' })],
        },
        { focused: false, tabs: [] },
      ],
    };
    expect(decode(tabs, data).status).toBe('ok');
  });

  it('accepts private windows and recently closed tabs, and records without them (TAB-2, TAB-10)', () => {
    const data = {
      windows: [{ focused: true, private: true, tabs: [] }],
      recent: [{ url: 'https://a.example/', title: 'A', closedAt: T, private: true }],
    };
    expect(decode(tabs, data).status).toBe('ok');
    expect(decode(tabs, { windows: [] }).status).toBe('ok');
    expect(
      decode(tabs, { ...data, recent: [{ url: 'https://a.example/', title: 'A' }] }).status,
    ).toBe('invalid');
  });

  it('rejects data: favicons and favicon URLs over 512 characters (TAB-4)', () => {
    const long = `https://example.org/${'a'.repeat(MAX_FAVICON_URL_LENGTH)}`;
    expect(
      decode(tabs, {
        windows: [{ focused: true, tabs: [tab({ favIconUrl: 'DATA:image/png;base64,AAAA' })] }],
      }).status,
    ).toBe('invalid');
    expect(
      decode(tabs, { windows: [{ focused: true, tabs: [tab({ favIconUrl: long })] }] }).status,
    ).toBe('invalid');
  });

  it('round-trips any valid tabs record', () => {
    const tabArb = fc.record(
      {
        url: fc.webUrl(),
        title: fc.string(),
        pinned: fc.boolean(),
        active: fc.boolean(),
        lastAccessed: fc.integer({ min: 0, max: 2 * T }),
      },
      { requiredKeys: ['url', 'title', 'pinned', 'active'] },
    );
    const dataArb = fc.record({
      windows: fc.array(
        fc.record({ focused: fc.boolean(), tabs: fc.array(tabArb, { maxLength: 5 }) }),
        { maxLength: 3 },
      ),
    });
    fc.assert(
      fc.property(dataArb, (data) => {
        const payload = livePayload(tabs, HLC, data);
        expect(decode(tabs, data)).toEqual({ status: 'ok', payload });
      }),
    );
  });
});

describe('history (version 2, ADR-0016)', () => {
  const visit = { time: T, transition: 'link' };
  const page = { deviceId: 'dev-a', url: 'https://example.org/', title: 'Example' };
  const decode2 = (data: unknown, v = 2) =>
    decodePayload(history, JSON.parse(JSON.stringify({ v, deleted: false, hlc: HLC, data })));

  it('accepts up to 50 visits of the owning browser (HIS-2)', () => {
    const visits = Array.from({ length: MAX_VISITS }, (_, i) => ({ ...visit, time: T + i }));
    expect(decode2({ ...page, visits }).status).toBe('ok');
    expect(decode2({ ...page, visits: [...visits, visit] }).status).toBe('invalid');
  });

  it('needs the owner, a valid device ID', () => {
    expect(decode2({ url: page.url, title: page.title, visits: [] }).status).toBe('invalid');
    expect(decode2({ ...page, deviceId: 'dev a', visits: [] }).status).toBe('invalid');
  });

  it('rejects version-1 records, which were shared by every browser (ADR-0014)', () => {
    const shared = { url: page.url, title: '', visits: [{ ...visit, deviceId: 'dev-a' }] };
    expect(decode2(shared, 1)).toEqual({
      status: 'invalid',
      issues: [{ path: ['v'], code: 'unsupported_version' }],
    });
  });

  it('accepts transition types it has never seen', () => {
    const data = { ...page, visits: [{ ...visit, transition: 'some_future_type' }] };
    expect(decode2(data).status).toBe('ok');
  });

  it('marks private-window visits with private: true only (HIS-5)', () => {
    const data = (extra: object) => ({ ...page, visits: [{ ...visit, ...extra }] });
    expect(decode2(data({ private: true })).status).toBe('ok');
    expect(decode2(data({ private: false })).status).toBe('invalid');
  });

  it('accepts removed ranges and no visits (HIS-8, ADR-0017)', () => {
    const data = { ...page, visits: [], removed: [{ from: 0, to: T }] };
    expect(decode2(data).status).toBe('ok');
    expect(decode2({ ...data, removed: [{ from: -1, to: T }] }).status).toBe('invalid');
    expect(decode2({ ...data, removed: [{ from: T, to: T - 1 }] }).status).toBe('invalid');
    const tooMany = Array.from({ length: MAX_REMOVED_RANGES + 1 }, (_, i) => ({
      from: i * 2,
      to: i * 2,
    }));
    expect(decode2({ ...data, removed: tooMany }).status).toBe('invalid');
  });

  it('keeps fields it does not know, on the record and on visits', () => {
    const data = { ...page, visits: [{ ...visit, future: 1 }], future: 'kept' };
    const result = decode2(data);
    expect(result.status === 'ok' && !result.payload.deleted && result.payload.data).toEqual(data);
  });
});

describe('extensions', () => {
  const item = {
    id: 'abcdefghijklmnopabcdefghijklmnop',
    name: 'Ext',
    version: '1.2.3',
    enabled: true,
    kind: 'extension',
    installType: 'normal',
  };

  it('accepts extensions and themes with every install type (EXT-1, EXT-2)', () => {
    for (const installType of ['normal', 'development', 'admin', 'sideload', 'other']) {
      expect(
        decode(extensions, {
          items: [
            { ...item, installType },
            { ...item, kind: 'theme' },
          ],
        }).status,
      ).toBe('ok');
    }
  });

  it('rejects unknown kinds', () => {
    expect(decode(extensions, { items: [{ ...item, kind: 'app' }] }).status).toBe('invalid');
  });
});
