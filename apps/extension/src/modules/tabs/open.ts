/**
 * Opening another device's tabs here (TAB-6), with the TAB-8 fallback: if the browser refuses a
 * URL, copy it to the clipboard instead and say so.
 */
import type { WxtBrowser } from 'wxt/browser';

export type OpenResult = 'opened' | 'copied' | 'failed';

export async function openTab(
  browser: WxtBrowser,
  url: string,
  clipboard: Pick<Clipboard, 'writeText'>,
): Promise<OpenResult> {
  try {
    await browser.tabs.create({ url, active: true });
    return 'opened';
  } catch {
    return copy(clipboard, url);
  }
}

/**
 * All tabs of one window, in a new window, in their order. Without a `windows` API (Firefox for
 * Android, MOB-4), as separate tabs, the first one active.
 */
export async function openWindow(
  browser: WxtBrowser,
  urls: readonly string[],
  clipboard: Pick<Clipboard, 'writeText'>,
): Promise<OpenResult> {
  if (urls.length === 0) return 'failed';
  const windows = (browser as { windows?: Partial<WxtBrowser['windows']> }).windows;
  try {
    if (typeof windows?.create === 'function') {
      await windows.create({ url: [...urls], focused: true });
    } else {
      for (const [i, url] of urls.entries()) await browser.tabs.create({ url, active: i === 0 });
    }
    return 'opened';
  } catch {
    return copy(clipboard, urls.join('\n'));
  }
}

async function copy(clipboard: Pick<Clipboard, 'writeText'>, text: string): Promise<OpenResult> {
  try {
    await clipboard.writeText(text);
    return 'copied';
  } catch {
    return 'failed';
  }
}
