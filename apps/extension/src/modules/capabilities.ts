/**
 * What each module can do on the current browser (MOB-2, ADR-0012), from the browser APIs it
 * needs, never from the user agent or platform name:
 *
 * - `write`: it publishes this browser's data and shows the other browsers'.
 * - `read`: it shows the other browsers' data but publishes nothing of this browser's. History is
 *   read only where the `history` API is missing: on Firefox for Android (MOB-5), and on a desktop
 *   browser while the user hasn't allowed access to its history.
 * - `none`: not available here; the engine leaves the module alone and never writes or deletes
 *   its records (MOB-6), and the options page shows it greyed out with the reason.
 *
 * Shared by the modules (`SyncModule.capability`) and the options page, so both agree.
 */
import type { WxtBrowser } from 'wxt/browser';
import type { ModuleName } from '../account/store.ts';
import type { Capability } from '../engine/module.ts';

export type { Capability } from '../engine/module.ts';

/** TAB-1: tabs need `tabs.query`; without `windows`, they're one window (MOB-3). */
export function tabsCapability(browser: WxtBrowser): Capability {
  const tabs = (browser as { tabs?: Partial<WxtBrowser['tabs']> }).tabs;
  return typeof tabs?.query === 'function' ? 'write' : 'none';
}

/**
 * HIS-3, MOB-5: recording visits needs the `history` API, which exists only once the optional
 * permission is granted, and not at all on Firefox for Android. Showing and searching other
 * browsers' history needs nothing from the browser.
 */
export function historyCapability(browser: WxtBrowser): Capability {
  const history = (browser as { history?: Partial<NonNullable<WxtBrowser['history']>> }).history;
  return typeof history?.search === 'function' ? 'write' : 'read';
}

export function moduleCapabilities(browser: WxtBrowser): Record<ModuleName, Capability> {
  return { tabs: tabsCapability(browser), history: historyCapability(browser) };
}
