/**
 * History deletions (HIS-8…10, ADR-0015, ADR-0016): what the user asked to delete, what the
 * browser removed from its own history, and which pages this browser already removed from its own
 * history for a *Delete from my browsers' history* deletion.
 *
 * Pages and the background write these queues; the history module reads them in its next run and
 * removes only what that run handled, in `detectCommitted`, as it does with its cursors.
 *
 * - `historyDeletions` (`storage.local`): the user's deletions. Record IDs and times only.
 * - `historyRemovedUrls` (`storage.session`, memory only): URLs the browser reported removed
 *   (`onVisitRemoved`). They are pages the user just deleted, so they never touch the disk.
 * - `historyClearedAll` (`storage.local`): the browser's history was cleared; the user still has
 *   to choose what happens to synced history (HIS-10). A time only.
 * - `historyNativeDeleted` (`storage.local`): per record ID, the deletion time this browser
 *   already applied to its own history (HIS-9), and when, to recognize its own removal events.
 */
import type { WxtBrowser } from 'wxt/browser';
import { z } from 'zod';

export const DELETIONS_KEY = 'historyDeletions';
export const REMOVED_URLS_KEY = 'historyRemovedUrls';
export const CLEARED_ALL_KEY = 'historyClearedAll';
export const NATIVE_DELETED_KEY = 'historyNativeDeleted';

/** A bound on memory if sync stays off for a long time; the oldest entries go first. */
export const REMOVED_URLS_MAX = 5_000;
/**
 * Removal events this soon after this browser removed a page itself (HIS-9) are its own echo,
 * not a new deletion by the user.
 */
export const ECHO_WINDOW_MS = 10 * 60_000;

const time = z.number().int().min(0);

const deletion = z.discriminatedUnion('kind', [
  /** HIS-8, HIS-9: one page deleted in Tazamun. */
  z.object({
    key: z.string(),
    kind: z.literal('page'),
    id: z.string(),
    at: time,
    fromBrowsers: z.boolean(),
  }),
  /** HIS-10: this browser's history was cleared; remove its visits up to `at`. */
  z.object({ key: z.string(), kind: z.literal('device'), at: time }),
  /** HIS-10: … and the user chose to delete all synced history up to `at`. */
  z.object({ key: z.string(), kind: z.literal('all'), at: time }),
]);
export type Deletion = z.infer<typeof deletion>;

const removedUrl = z.object({ url: z.string().min(1), at: time });
export type RemovedUrl = z.infer<typeof removedUrl>;

const clearedAll = z.object({ at: time });

const nativeDeleted = z.record(z.string(), z.object({ cleared: time, at: time }));
export type NativeDeleted = z.infer<typeof nativeDeleted>;

type Area = 'local' | 'session';

/**
 * A list in extension storage with serialized read-modify-write steps, so an event arriving
 * during a run can't overwrite what the run removes, or the other way round. Pages write to
 * `historyDeletions` from their own context; they only append, and a run removes entries by key.
 */
class StoredList<T> {
  readonly #browser: WxtBrowser;
  readonly #area: Area;
  readonly #key: string;
  readonly #schema: z.ZodType<T[]>;
  readonly #max: number;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(
    browser: WxtBrowser,
    area: Area,
    key: string,
    schema: z.ZodType<T[]>,
    max = Number.POSITIVE_INFINITY,
  ) {
    this.#browser = browser;
    this.#area = area;
    this.#key = key;
    this.#schema = schema;
    this.#max = max;
  }

  read(): Promise<T[]> {
    return this.#run(() => this.#read());
  }

  add(items: readonly T[]): Promise<void> {
    return this.#run(async () => {
      const list = [...(await this.#read()), ...items];
      await this.#write(list.slice(-this.#max));
    });
  }

  /** Remove the entries `handled` says were handled; entries added since stay. */
  remove(handled: (item: T) => boolean): Promise<void> {
    return this.#run(async () => {
      const list = await this.#read();
      const kept = list.filter((item) => !handled(item));
      // No write when nothing changed: every write fires `storage.onChanged`, which asks for a run.
      if (kept.length !== list.length) await this.#write(kept);
    });
  }

  async #read(): Promise<T[]> {
    const raw = (await this.#browser.storage[this.#area].get(this.#key))[this.#key];
    const parsed = this.#schema.safeParse(raw ?? []);
    return parsed.success ? parsed.data : [];
  }

  async #write(list: T[]): Promise<void> {
    if (list.length === 0) await this.#browser.storage[this.#area].remove(this.#key);
    else await this.#browser.storage[this.#area].set({ [this.#key]: list });
  }

  #run<R>(step: () => Promise<R>): Promise<R> {
    const next = this.#tail.then(step, step);
    this.#tail = next.catch(() => undefined);
    return next;
  }
}

export function deletionQueue(browser: WxtBrowser): StoredList<Deletion> {
  return new StoredList(browser, 'local', DELETIONS_KEY, z.array(deletion));
}

export function removedUrlQueue(browser: WxtBrowser): StoredList<RemovedUrl> {
  return new StoredList(
    browser,
    'session',
    REMOVED_URLS_KEY,
    z.array(removedUrl),
    REMOVED_URLS_MAX,
  );
}

function newKey(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * HIS-8, HIS-9: delete a page from synced history, by its record ID. With `fromBrowsers`, every
 * browser with history turned on also removes it from its own history, this one included. The
 * history module publishes it in its next run; the caller asks for one (`local-change`).
 */
export async function requestPageDeletion(
  browser: WxtBrowser,
  id: string,
  options: { readonly fromBrowsers: boolean; readonly now?: number },
): Promise<void> {
  await deletionQueue(browser).add([
    {
      key: newKey(),
      kind: 'page',
      id,
      at: options.now ?? Date.now(),
      fromBrowsers: options.fromBrowsers,
    },
  ]);
}

/** HIS-10: the time this browser's history was cleared, while the user hasn't answered yet. */
export async function readClearedAll(browser: WxtBrowser): Promise<number | undefined> {
  const raw = (await browser.storage.local.get(CLEARED_ALL_KEY))[CLEARED_ALL_KEY];
  const parsed = clearedAll.safeParse(raw);
  return parsed.success ? parsed.data.at : undefined;
}

/** HIS-10: calls `listener` whenever the question appears or is answered. Returns the stop function. */
export function watchClearedAll(
  browser: WxtBrowser,
  listener: (at: number | undefined) => void,
): () => void {
  const onChanged = (changes: Record<string, unknown>, area: string) => {
    if (area !== 'local' || !(CLEARED_ALL_KEY in changes)) return;
    void readClearedAll(browser).then(listener);
  };
  browser.storage.onChanged.addListener(onChanged);
  return () => {
    browser.storage.onChanged.removeListener(onChanged);
  };
}

/** HIS-10: remember that the browser's history was cleared at `at`, to ask the user. */
export async function markClearedAll(browser: WxtBrowser, at: number): Promise<void> {
  await browser.storage.local.set({ [CLEARED_ALL_KEY]: { at } });
}

/**
 * HIS-10: what to do with synced history after this browser's history was cleared: remove this
 * browser's visits (`device`), remove everything up to then (`all`), or keep it (`keep`). The
 * history module publishes the deletions in its next run; the caller asks for one.
 */
export async function answerClearedAll(
  browser: WxtBrowser,
  choice: 'device' | 'all' | 'keep',
): Promise<void> {
  const at = await readClearedAll(browser);
  if (at === undefined) return;
  if (choice !== 'keep') await deletionQueue(browser).add([{ key: newKey(), kind: choice, at }]);
  await browser.storage.local.remove(CLEARED_ALL_KEY);
}

export async function readNativeDeleted(browser: WxtBrowser): Promise<NativeDeleted> {
  const raw = (await browser.storage.local.get(NATIVE_DELETED_KEY))[NATIVE_DELETED_KEY];
  const parsed = nativeDeleted.safeParse(raw ?? {});
  return parsed.success ? parsed.data : {};
}

export async function saveNativeDeleted(browser: WxtBrowser, map: NativeDeleted): Promise<void> {
  if (Object.keys(map).length === 0) await browser.storage.local.remove(NATIVE_DELETED_KEY);
  else await browser.storage.local.set({ [NATIVE_DELETED_KEY]: map });
}
