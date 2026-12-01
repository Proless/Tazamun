/** History URL normalization and record IDs (HIS-1). The vectors are a stored format. */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import kat from '../../test/vectors/tazamun-history-url-v1.json' with { type: 'json' };
import { deriveAccountKeys, generateAccountKey } from '../crypto/keys.ts';
import { keyedId } from '../crypto/ids.ts';
import { historyIdInput, historyRecordKey } from './id.ts';
import { HistoryUrlError, normalizeHistoryUrl } from './url.ts';

const hex = (value: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array((value.match(/../g) ?? []).map((byte) => Number.parseInt(byte, 16)));

const webUrl = fc.webUrl({
  validSchemes: ['http', 'https', 'ftp'],
  withQueryParameters: true,
  withFragments: true,
});

describe('normalizeHistoryUrl, format v1', () => {
  it.each(kat.normalize)('$note', ({ input, expected }) => {
    expect(normalizeHistoryUrl(input)).toBe(expected);
  });

  it.each(kat.reject)('rejects $input ($reason)', ({ input, reason }) => {
    expect(() => normalizeHistoryUrl(input)).toThrow(HistoryUrlError);
    try {
      normalizeHistoryUrl(input);
    } catch (error) {
      expect((error as HistoryUrlError).reason).toBe(reason);
      // Rule 5: the URL never appears in the error.
      if (input !== '') expect((error as Error).message).not.toContain(input);
    }
  });

  it('is idempotent', () => {
    fc.assert(
      fc.property(webUrl, (url) => {
        const once = normalizeHistoryUrl(url);
        expect(normalizeHistoryUrl(once)).toBe(once);
      }),
    );
  });

  it('ignores the fragment and credentials', () => {
    fc.assert(
      fc.property(
        webUrl,
        fc.stringMatching(/^[a-z0-9]{0,8}$/),
        fc.stringMatching(/^[a-z0-9]{1,8}$/),
        (url, fragment, user) => {
          const base = normalizeHistoryUrl(url);
          expect(normalizeHistoryUrl(`${base}#${fragment}`)).toBe(base);
          const withUser = base.replace('://', `://${user}:secret@`);
          expect(normalizeHistoryUrl(withUser)).toBe(base);
        },
      ),
    );
  });

  it('never keeps a fragment, credentials or lowercase percent-escapes', () => {
    fc.assert(
      fc.property(webUrl, (url) => {
        const normalized = new URL(normalizeHistoryUrl(url));
        expect(normalized.hash).toBe('');
        expect(normalized.username).toBe('');
        expect(normalized.password).toBe('');
        expect(normalized.href).not.toMatch(/%[0-9A-F]?[a-f]/);
      }),
    );
  });
});

describe('historyRecordKey (ADR-0016)', () => {
  it.each(kat.ids)(
    'derives the pinned ID for $input on $deviceId',
    async ({ input, deviceId, url, id }) => {
      const idKey = await (await deriveAccountKeys(hex(kat.accountKeyHex))).historyIdKey();
      expect(await historyRecordKey(idKey, deviceId, input)).toEqual({ id, url });
    },
  );

  it('gives one ID per browser and page: same page and browser agree, others differ', async () => {
    const idKey = await (await deriveAccountKeys(generateAccountKey())).historyIdKey();
    const a = await historyRecordKey(idKey, 'dev_A', 'HTTPS://Example.org:443/page#one');
    const b = await historyRecordKey(idKey, 'dev_A', 'https://example.org/page#two');
    const c = await historyRecordKey(idKey, 'dev_A', 'https://example.org/page/');
    const otherBrowser = await historyRecordKey(idKey, 'dev_B', 'https://example.org/page');
    expect(a).toEqual(b);
    expect(c.id).not.toBe(a.id);
    // Same page in another browser: another record, but the same URL to group by.
    expect(otherBrowser.id).not.toBe(a.id);
    expect(otherBrowser.url).toBe(a.url);
    expect(a.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it('derives the ID from historyIdInput, as modules do through the engine', async () => {
    const idKey = await (await deriveAccountKeys(hex(kat.accountKeyHex))).historyIdKey();
    const [vector] = kat.ids;
    if (vector === undefined) throw new Error('expected a vector');
    expect(await keyedId(idKey, historyIdInput(vector.deviceId, vector.url))).toBe(vector.id);
  });

  it('rejects URLs history does not accept', async () => {
    const idKey = await (await deriveAccountKeys(generateAccountKey())).historyIdKey();
    await expect(historyRecordKey(idKey, 'dev_A', 'chrome://history/')).rejects.toThrow(
      HistoryUrlError,
    );
  });
});
