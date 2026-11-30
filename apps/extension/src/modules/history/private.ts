/**
 * Private-window visits (HIS-5, PRIV-1, ADR-0011). Browsers never write them into their history,
 * so the history API can't see them. When the user turned on *Include private windows* for
 * history, page loads in private windows are taken from `tabs.onUpdated` instead and queued here
 * until the next run.
 *
 * The queue is in `storage.session`: memory only, cleared when the browser closes, never on disk.
 * A private visit the browser closes on before a sync is lost, which suits private browsing.
 */
import type { WxtBrowser } from 'wxt/browser';
import { z } from 'zod';

export const PRIVATE_QUEUE_KEY = 'historyPrivateVisits';
/** A bound on memory if sync stays off for a long time; the oldest visits go first. */
export const PRIVATE_QUEUE_MAX = 5_000;

const queuedVisit = z.object({
  url: z.string().min(1),
  title: z.string(),
  time: z.number().int().min(0),
});
export type QueuedVisit = z.infer<typeof queuedVisit>;
const queue = z.array(queuedVisit);

/** The tab fields `tabs.onUpdated` reports that matter here. */
export interface UpdatedTab {
  readonly incognito: boolean;
  readonly url?: string | undefined;
  readonly title?: string | undefined;
}

/** A finished page load in a private window: worth recording. */
export function isPrivatePageLoad(change: { status?: string }, tab: UpdatedTab): boolean {
  return tab.incognito && change.status === 'complete' && tab.url !== undefined;
}

export async function readQueue(browser: WxtBrowser): Promise<QueuedVisit[]> {
  const raw = (await browser.storage.session.get(PRIVATE_QUEUE_KEY))[PRIVATE_QUEUE_KEY];
  const parsed = queue.safeParse(raw ?? []);
  return parsed.success ? parsed.data : [];
}

async function writeQueue(browser: WxtBrowser, visits: QueuedVisit[]): Promise<void> {
  if (visits.length === 0) await browser.storage.session.remove(PRIVATE_QUEUE_KEY);
  else await browser.storage.session.set({ [PRIVATE_QUEUE_KEY]: visits });
}

/**
 * Serializes the read-modify-write steps on the queue within this background context, so an
 * event arriving during a run can't overwrite what the run removes, or the other way round.
 */
export class PrivateQueue {
  readonly #browser: WxtBrowser;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(browser: WxtBrowser) {
    this.#browser = browser;
  }

  add(visit: QueuedVisit): Promise<void> {
    return this.#run(async () => {
      const visits = await readQueue(this.#browser);
      visits.push(visit);
      await writeQueue(this.#browser, visits.slice(-PRIVATE_QUEUE_MAX));
    });
  }

  /** Remove the visits a run consumed (the first `count`); visits added since stay. */
  consume(count: number): Promise<void> {
    if (count === 0) return Promise.resolve();
    return this.#run(async () => {
      await writeQueue(this.#browser, (await readQueue(this.#browser)).slice(count));
    });
  }

  clear(): Promise<void> {
    return this.#run(() => writeQueue(this.#browser, []));
  }

  read(): Promise<QueuedVisit[]> {
    return this.#run(() => readQueue(this.#browser));
  }

  #run<T>(step: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(step, step);
    this.#tail = next.catch(() => undefined);
    return next;
  }
}
