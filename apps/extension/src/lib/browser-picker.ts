/**
 * UI-1 (ADR-0016): the popup is organized by browser. The user picks one of their connected
 * browsers, or *All browsers*, and sees what it published: its tabs, its history. The choice is
 * remembered for the next time the popup opens (a convenience, in `storage.local`).
 */
import type { WxtBrowser } from 'wxt/browser';
import type { schema } from '@tazamun/core';

export const PICKER_KEY = 'popupBrowser';

/** `all`, or a device ID. */
export type BrowserChoice = 'all' | (string & {});

export interface PickerEntry {
  readonly id: BrowserChoice;
  /** Undefined for `all` and this browser, which have their own labels. */
  readonly name: string | undefined;
  readonly self: boolean;
}

/**
 * *All browsers*, then the other browsers by when they were last seen, then this browser. Other
 * browsers come from the device list; without one (offline), from the browsers whose tabs are in
 * the mirror, unnamed.
 */
export function pickerEntries(
  devices: readonly schema.Device[] | undefined,
  knownIds: readonly string[],
  selfId: string,
): PickerEntry[] {
  const others =
    devices === undefined
      ? knownIds.filter((id) => id !== selfId).map((id) => ({ id, name: undefined }))
      : [...devices]
          .filter((d) => d.id !== selfId)
          .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))
          .map((d) => ({ id: d.id, name: d.name }));
  return [
    { id: 'all', name: undefined, self: false },
    ...others.map((o) => ({ ...o, self: false })),
    { id: selfId, name: undefined, self: true },
  ];
}

/** The remembered choice, if it's still one of `entries`; otherwise *All browsers*. */
export async function loadChoice(
  browser: WxtBrowser,
  entries: readonly PickerEntry[],
): Promise<BrowserChoice> {
  try {
    const saved = (await browser.storage.local.get(PICKER_KEY))[PICKER_KEY];
    return typeof saved === 'string' && entries.some((e) => e.id === saved) ? saved : 'all';
  } catch {
    return 'all';
  }
}

export async function saveChoice(browser: WxtBrowser, choice: BrowserChoice): Promise<void> {
  try {
    await browser.storage.local.set({ [PICKER_KEY]: choice });
  } catch {
    // Only a convenience: the popup works without it.
  }
}
